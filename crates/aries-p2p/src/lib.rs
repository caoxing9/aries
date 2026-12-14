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
    sync::Mutex,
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
#[derive(Default)]
pub struct Dialer {
    endpoints: Mutex<HashMap<Option<String>, Endpoint>>,
    forwards: Mutex<HashMap<Peer, Arc<Forward>>>,
    /// Counts the device's network changes and returns to the foreground:
    /// a connection made before the last one is not trusted for new sessions.
    paths: Arc<AtomicU64>,
}

/// A computer reached through a loopback port.
struct Forward {
    port: u16,
    endpoint: Endpoint,
    to: EndpointAddr,
    /// The connection now, and the [`Dialer::paths`] count it was made at:
    /// made again when it closed, or when the paths changed since.
    connection: Mutex<Option<(Connection, u64)>>,
    paths: Arc<AtomicU64>,
    /// Whether the loopback port still takes sessions. A phone's app
    /// suspended in the background has its listening sockets taken back
    /// (iOS does): the port is then dead, and a new one is made.
    listening: AtomicBool,
}

impl Forward {
    async fn connection(&self, ms: u64) -> Result<Connection, String> {
        let mut held = self.connection.lock().await;
        let now = self.paths.load(Ordering::SeqCst);
        if let Some((c, _)) = held
            .as_ref()
            .filter(|(c, at)| *at == now && c.close_reason().is_none())
        {
            return Ok(c.clone());
        }
        let connecting = self.endpoint.connect(self.to.clone(), ALPN);
        let c = tokio::time::timeout(Duration::from_millis(ms), connecting)
            .await
            .map_err(|_| "The computer did not answer peer to peer".to_owned())?
            .map_err(|e| e.to_string())?;
        // Sessions open on the one replaced go on: each holds it still.
        *held = Some((c.clone(), now));
        Ok(c)
    }
}

impl Dialer {
    /// The endpoint on `relay`, made now (in the background is how a
    /// device should call it, as soon as it knows it may need it).
    pub async fn warm(&self, relay: Option<&str>) -> Result<Endpoint, String> {
        let key = relay.map(str::to_owned);
        let mut endpoints = self.endpoints.lock().await;
        if let Some(e) = endpoints.get(&key) {
            return Ok(e.clone());
        }
        let e = builder(relay)?.bind().await.map_err(|e| e.to_string())?;
        endpoints.insert(key, e.clone());
        Ok(e)
    }

    /// A loopback port (on 127.0.0.1) whose connections are sessions with
    /// the computer whose endpoint is `id`, found through `relay` (its
    /// home, the one its link names), else by its id (n0's lookup). The
    /// computer is reached first, within `ms`: an error says it was not.
    pub async fn forward(&self, id: &str, relay: Option<&str>, ms: u64) -> Result<u16, String> {
        let key = (id.to_owned(), relay.map(str::to_owned));
        let existing = self.forwards.lock().await.get(&key).cloned();
        if let Some(f) = existing {
            if f.listening.load(Ordering::SeqCst) {
                f.connection(ms).await?;
                return Ok(f.port);
            }
            // Its port is dead: forgotten, and a new one made for the same
            // computer (its addresses as they were).
            let mut forwards = self.forwards.lock().await;
            if forwards.get(&key).is_some_and(|g| Arc::ptr_eq(g, &f)) {
                forwards.remove(&key);
            }
            drop(forwards);
            return self.forward_to(key, f.to.clone(), relay, ms).await;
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
        let endpoint = self.warm(relay).await?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let forward = Arc::new(Forward {
            port,
            endpoint,
            to,
            connection: Mutex::new(None),
            paths: self.paths.clone(),
            listening: AtomicBool::new(true),
        });
        forward.connection(ms).await?;
        let mut forwards = self.forwards.lock().await;
        // Asked twice at once: the first one made, while it listens, stays.
        if let Some(f) = forwards
            .get(&key)
            .filter(|f| f.listening.load(Ordering::SeqCst))
        {
            return Ok(f.port);
        }
        forwards.insert(key, forward.clone());
        drop(forwards);
        tokio::spawn(async move {
            loop {
                let tcp = match listener.accept().await {
                    Ok((tcp, _)) => tcp,
                    Err(e) => {
                        log::info!("peer to peer: the loopback port {port} closed: {e}");
                        forward.listening.store(false, Ordering::SeqCst);
                        return;
                    }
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
        self.endpoints
            .lock()
            .await
            .insert(relay.map(str::to_owned), endpoint);
    }

    /// The device's network changed, or its app is back in front: the
    /// connections made before are not used for new sessions (one may have
    /// died silently while the app was suspended), at once, without waiting.
    /// [`Self::network_changed`] then has the endpoints look again.
    pub fn paths_changed(&self) {
        self.paths.fetch_add(1, Ordering::SeqCst);
    }

    /// The device's network changed (another Wi-Fi, cellular): its
    /// endpoints look for their paths again, rather than waiting to notice.
    pub async fn network_changed(&self) {
        let endpoints: Vec<Endpoint> = self.endpoints.lock().await.values().cloned().collect();
        for e in endpoints {
            e.network_change().await;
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
