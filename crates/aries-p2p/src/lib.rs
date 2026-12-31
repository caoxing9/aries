//! Peer to peer between a device and its paired computer (iroh: QUIC, hole
//! punching, through a relay when it cannot be direct). Tried after the LAN,
//! and after Aries's relay when the pairing has one and it did not answer.
//!
//! What goes over it is what the bridge serves on the LAN, byte for byte:
//! one bidirectional stream per session, a WebSocket over it, then the
//! bridge's own Noise handshake and pairing token. iroh's TLS authenticates
//! the computer by its endpoint id (the pairing link's `p2p=`); the bridge
//! still decides who may in, by token. Neither end reads what it carries:
//! the computer hands each stream to the bridge's loopback port
//! ([`serve`]), a device takes one from a loopback port of its own
//! ([`Dialer::forward`]).

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl, SecretKey,
    endpoint::{Builder, Connection, presets},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, copy_bidirectional, join},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Notify},
};

/// The protocol a bridge's endpoint accepts. Sophon's phones, which the
/// bridge refuses anyway, dial `sophon/bridge/1` and are turned away here.
pub const ALPN: &[u8] = b"aries/bridge/1";

/// Aries's own relay for peer to peer (`relay/p2p-setup.sh`), in China:
/// what a computer whose relay server hosts none is found through.
pub const DEFAULT_RELAY: &str = "https://47.119.154.134:3443";

/// An endpoint's setup: on `relay` alone when one is given (nothing
/// overseas is asked, not n0's relays nor its address lookup, so finding
/// each other and punching through take the least time), else n0's public
/// relays and lookup.
pub fn builder(relay: Option<&str>) -> Result<Builder, String> {
    Ok(match relay {
        Some(url) => {
            let url: RelayUrl = url
                .parse()
                .map_err(|_| format!("Not a relay address: {url}"))?;
            Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Custom(RelayMap::from(url)))
        }
        None => Endpoint::builder(presets::N0),
    })
}

/// The id of the endpoint `secret` makes: what pairing links carry.
pub fn id_of(secret: &[u8; 32]) -> String {
    SecretKey::from_bytes(secret).public().to_string()
}

/// A new endpoint key, for a bridge that has none yet.
pub fn new_secret() -> [u8; 32] {
    SecretKey::generate().to_bytes()
}

/// The computer's endpoint, under the key the bridge keeps (the same id
/// across restarts, the one pairing links name), at home on `relay`.
pub async fn bind_host(secret: [u8; 32], relay: Option<&str>) -> Result<Endpoint, String> {
    builder(relay)?
        .secret_key(SecretKey::from_bytes(&secret))
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| e.to_string())
}

/// Each stream a device opens on `endpoint`, a session of its own, handed
/// to `to` (the bridge's loopback port); until the endpoint closes.
pub async fn serve(endpoint: &Endpoint, to: SocketAddr) {
    while let Some(incoming) = endpoint.accept().await {
        tokio::spawn(async move {
            let Ok(connection) = incoming.await else {
                return;
            };
            while let Ok((send, recv)) = connection.accept_bi().await {
                tokio::spawn(async move {
                    match TcpStream::connect(to).await {
                        Ok(tcp) => pipe(join(recv, send), tcp).await,
                        Err(e) => log::info!("peer to peer: the bridge at {to}: {e}"),
                    }
                });
            }
        });
    }
}

/// Bytes both ways, until either side ends.
async fn pipe(mut stream: impl AsyncRead + AsyncWrite + Unpin, mut tcp: TcpStream) {
    let _ = tcp.set_nodelay(true);
    let _ = copy_bidirectional(&mut stream, &mut tcp).await;
}

/// A computer as a device reaches it: its id and the relay it is found through.
type Peer = (String, Option<String>);

/// A device's side: its endpoint (one per relay: binding one joins the
/// relay, which takes a while), and for each computer it reaches a
/// loopback port whose every connection is a session with that computer.
///
/// Each is made for the device's paths as they are ([`Self::paths`]): once
/// they change (another network, or the app back in front after iOS
/// suspended it, which may take its sockets back), endpoints and ports are
/// made anew. An endpoint whose UDP socket died otherwise stays reachable
/// through the relay alone, never punching through again.
#[derive(Default)]
pub struct Dialer {
    endpoints: Mutex<HashMap<Option<String>, (Endpoint, u64)>>,
    binding: Mutex<HashMap<Option<String>, Arc<Mutex<()>>>>,
    forwards: Mutex<HashMap<Peer, Arc<Forward>>>,
    known_addrs: Mutex<HashMap<Peer, EndpointAddr>>,
    paths: AtomicU64,
    #[cfg(test)]
    loopback: bool,
}

/// A computer reached through a loopback port.
struct Forward {
    port: u16,
    endpoint: Endpoint,
    to: EndpointAddr,
    /// The [`Dialer::paths`] count it was made at.
    paths: u64,
    /// The connection now, made again when it closed.
    connection: Mutex<Option<Connection>>,
    /// Whether the loopback port still takes sessions. A phone's app
    /// suspended in the background has its listening sockets taken back
    /// (iOS does): the port is then dead, and a new one is made.
    listening: AtomicBool,
    /// Tells its port to stop taking sessions: a new one replaced it.
    retired: Notify,
}

impl Forward {
    async fn connection(&self, ms: u64) -> Result<Connection, String> {
        let mut held = self.connection.lock().await;
        if let Some(c) = held.as_ref().filter(|c| c.close_reason().is_none()) {
            return Ok(c.clone());
        }
        let connecting = self.endpoint.connect(self.to.clone(), ALPN);
        let c = tokio::time::timeout(Duration::from_millis(ms), connecting)
            .await
            .map_err(|_| "The computer did not answer peer to peer".to_owned())?
            .map_err(|e| e.to_string())?;
        *held = Some(c.clone());
        Ok(c)
    }

    fn retire(&self) {
        self.listening.store(false, Ordering::SeqCst);
        self.retired.notify_one();
    }

    fn release(self: &Arc<Self>) {
        self.retire();
        if let Ok(mut held) = self.connection.try_lock() {
            *held = None;
            return;
        }
        let forward = self.clone();
        tokio::spawn(async move { *forward.connection.lock().await = None });
    }
}

impl Dialer {
    fn now(&self) -> u64 {
        self.paths.load(Ordering::SeqCst)
    }

    async fn bind(&self, relay: Option<&str>) -> Result<Endpoint, String> {
        #[cfg(test)]
        if self.loopback {
            return Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Disabled)
                .bind_addr("127.0.0.1:0")
                .map_err(|e| e.to_string())?
                .bind()
                .await
                .map_err(|e| e.to_string());
        }
        builder(relay)?.bind().await.map_err(|e| e.to_string())
    }

    pub async fn warm(&self, relay: Option<&str>) -> Result<Endpoint, String> {
        let key = relay.map(str::to_owned);
        let now = self.now();
        {
            let endpoints = self.endpoints.lock().await;
            if let Some((e, at)) = endpoints.get(&key)
                && *at == now
            {
                return Ok(e.clone());
            }
        }
        let relay_lock = {
            let mut binding = self.binding.lock().await;
            binding.entry(key.clone()).or_default().clone()
        };
        let _guard = relay_lock.lock().await;
        let now = self.now();
        {
            let endpoints = self.endpoints.lock().await;
            if let Some((e, at)) = endpoints.get(&key)
                && *at == now
            {
                return Ok(e.clone());
            }
        }
        let e = self.bind(relay).await?;
        let mut endpoints = self.endpoints.lock().await;
        if let Some((existing, at)) = endpoints.get(&key)
            && *at >= now
        {
            let kept = existing.clone();
            drop(endpoints);
            tokio::spawn(async move { e.close().await });
            return Ok(kept);
        }
        if let Some((old, _)) = endpoints.insert(key, (e.clone(), now)) {
            tokio::spawn(async move { old.close().await });
        }
        Ok(e)
    }

    pub async fn forward(&self, id: &str, relay: Option<&str>, ms: u64) -> Result<u16, String> {
        tokio::time::timeout(Duration::from_millis(ms), self.reach(id, relay, ms))
            .await
            .map_err(|_| "The computer did not answer peer to peer".to_owned())?
    }

    async fn reach(&self, id: &str, relay: Option<&str>, ms: u64) -> Result<u16, String> {
        let key = (id.to_owned(), relay.map(str::to_owned));
        let existing = self.forwards.lock().await.get(&key).cloned();
        if let Some(f) = existing {
            if f.listening.load(Ordering::SeqCst) && f.paths == self.now() {
                f.connection(ms).await?;
                return Ok(f.port);
            }
            f.release();
            let mut forwards = self.forwards.lock().await;
            if forwards.get(&key).is_some_and(|g| Arc::ptr_eq(g, &f)) {
                forwards.remove(&key);
            }
            drop(forwards);
            return self.forward_to(key, f.to.clone(), relay, ms).await;
        }
        if let Some(to) = self.known_addrs.lock().await.remove(&key) {
            return self.forward_to(key, to, relay, ms).await;
        }
        let peer: EndpointId = id.parse().map_err(|_| "Not a peer to peer id".to_owned())?;
        let mut to = EndpointAddr::new(peer);
        if let Some(url) = relay.and_then(|r| r.parse::<RelayUrl>().ok()) {
            to = to.with_relay_url(url);
        }
        self.forward_to(key, to, relay, ms).await
    }

    async fn forward_to(
        &self,
        key: Peer,
        to: EndpointAddr,
        relay: Option<&str>,
        ms: u64,
    ) -> Result<u16, String> {
        let paths = self.now();
        let endpoint = self.warm(relay).await?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let forward = Arc::new(Forward {
            port,
            endpoint,
            to,
            paths,
            connection: Mutex::new(None),
            listening: AtomicBool::new(true),
            retired: Notify::new(),
        });
        forward.connection(ms).await?;
        let mut forwards = self.forwards.lock().await;
        // Asked twice at once: the first one made, while it is good, stays.
        if let Some(f) = forwards
            .get(&key)
            .filter(|f| f.listening.load(Ordering::SeqCst) && f.paths == paths)
        {
            return Ok(f.port);
        }
        if let Some(old) = forwards.insert(key, forward.clone()) {
            old.retire();
        }
        drop(forwards);
        tokio::spawn(async move {
            loop {
                let tcp = tokio::select! {
                    accepted = listener.accept() => match accepted {
                        Ok((tcp, _)) => tcp,
                        Err(e) => {
                            log::info!("peer to peer: the loopback port {port} closed: {e}");
                            forward.listening.store(false, Ordering::SeqCst);
                            return;
                        }
                    },
                    () = forward.retired.notified() => return,
                };
                let forward = forward.clone();
                tokio::spawn(async move {
                    let stream = match forward.connection(10_000).await {
                        Ok(c) => c.open_bi().await.map_err(|e| e.to_string()),
                        Err(e) => Err(e),
                    };
                    match stream {
                        Ok((send, recv)) => pipe(join(recv, send), tcp).await,
                        Err(e) => log::info!("peer to peer: {e}"),
                    }
                });
            }
        });
        Ok(port)
    }

    /// An endpoint made elsewhere, used for `relay` (tests: one on
    /// loopback, or trusting a test relay's certificate).
    #[cfg(test)]
    async fn use_endpoint(&self, relay: Option<&str>, endpoint: Endpoint) {
        let now = self.now();
        self.endpoints
            .lock()
            .await
            .insert(relay.map(str::to_owned), (endpoint, now));
    }

    /// The device's network changed, or its app is back in front after
    /// being suspended: what is made from now on is made anew (at once,
    /// without waiting: the next [`Self::forward`] does not take a port or
    /// endpoint made before). [`Self::refresh`] then replaces them.
    pub fn paths_changed(&self) {
        self.paths.fetch_add(1, Ordering::SeqCst);
    }

    pub async fn refresh(&self) {
        let now = self.now();
        let retired: Vec<(Peer, Arc<Forward>)> = {
            let mut forwards = self.forwards.lock().await;
            let stale_keys: Vec<Peer> = forwards
                .iter()
                .filter(|(_, f)| f.paths != now)
                .map(|(k, _)| k.clone())
                .collect();
            let mut removed = Vec::with_capacity(stale_keys.len());
            for key in stale_keys {
                if let Some(f) = forwards.remove(&key) {
                    removed.push((key, f));
                }
            }
            removed
        };
        let mut preserved_addrs = Vec::new();
        for (key, f) in retired {
            f.release();
            if f.to.ip_addrs().next().is_some() {
                preserved_addrs.push((key, f.to.clone()));
            }
        }
        if !preserved_addrs.is_empty() {
            let mut known = self.known_addrs.lock().await;
            for (key, to) in preserved_addrs {
                known.insert(key, to);
            }
        }
        let stale: Vec<Option<String>> = self
            .endpoints
            .lock()
            .await
            .iter()
            .filter(|(_, (_, at))| *at != now)
            .map(|(k, _)| k.clone())
            .collect();
        for relay in stale {
            if let Err(e) = self.warm(relay.as_deref()).await {
                log::info!("peer to peer: {e}");
            }
        }
    }
}

/// The computer's key as the bridge's file keeps it (`bridge.json`'s
/// `p2p`, base64): `None` when it is not one.
pub fn secret_from_b64(text: &str) -> Option<[u8; 32]> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .ok()?
        .try_into()
        .ok()
}

pub mod ffi;

#[cfg(test)]
mod tests;
