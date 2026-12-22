//! The Rust side of the bridge, as the earlier phone app speaks it, run
//! against the Electron app's TypeScript (`desktop/src/main/bridge`). The
//! channel (Noise NK, its records, the legacy box) and the pairing links are
//! `relay.rs` beside this file; push is `crates/aries-push`. What runs
//! around them (a phone's session, a bridge's serving, a pairing request)
//! goes step for step as the earlier app's did.
//!
//! Each command prints JSON lines (`{"event": …}`) for the test to read.
//!
//!   phone <link> <lan|relay> <device>     a phone's session through a bridge
//!   pair <host:port> <key> <device>       a phone asking a bridge to pair
//!   bridge <service ws url> <credential>  a Mac's bridge in front of a service
//!   legacy                                an old daemon: the legacy box channel
//!   link <link>                           a pairing link as Rust reads it
//!   format <addrs> <key> <token> <relay link|-> <name|->
//!   push-read <service home> <record>     push files as Rust reads them
//!   push-open <secret> <sealed>           push sealing, both ways
//!   push-seal <public key> <text>

use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite;

/// What `relay.rs` sees of a WebSocket frame.
mod rt {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub enum Message {
        Text(String),
        Binary(Vec<u8>),
        Close(Option<CloseFrame>),
        Ping(Vec<u8>),
        Pong(Vec<u8>),
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct CloseFrame {
        pub code: u16,
        pub reason: String,
    }
}

/// The channel and pairing links of the phone app before the Expo one (kept
/// here as it was): phones not updated yet
/// still speak it, so the Mac app's bridge is tested against it.
#[allow(dead_code)]
mod relay;

use rt::Message;

fn to_ws(m: Message) -> tungstenite::Message {
    match m {
        Message::Text(t) => tungstenite::Message::Text(t.into()),
        Message::Binary(b) => tungstenite::Message::Binary(b.into()),
        Message::Ping(b) => tungstenite::Message::Ping(b.into()),
        Message::Pong(b) => tungstenite::Message::Pong(b.into()),
        Message::Close(_) => tungstenite::Message::Close(None),
    }
}

fn from_ws(m: tungstenite::Message) -> Message {
    match m {
        tungstenite::Message::Text(t) => Message::Text(t.as_str().to_owned()),
        tungstenite::Message::Binary(b) => Message::Binary(b.to_vec()),
        tungstenite::Message::Ping(b) => Message::Ping(b.to_vec()),
        tungstenite::Message::Pong(b) => Message::Pong(b.to_vec()),
        _ => Message::Close(None),
    }
}

fn say(v: Value) {
    println!("{v}");
}

fn key(b64: &str) -> [u8; 32] {
    B64.decode(b64.trim())
        .expect("base64")
        .try_into()
        .expect("32 bytes")
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let result = match arg(0).as_str() {
        "phone" => phone(&arg(1), &arg(2), &arg(3)).await,
        "pair" => pair(&arg(1), key(&arg(2)), &arg(3)).await,
        "bridge" => bridge(&arg(1), &arg(2)).await,
        "legacy" => legacy().await,
        "link" => {
            link(&arg(1));
            Ok(())
        }
        "format" => {
            let opt = |s: String| Some(s).filter(|s| s != "-");
            let relay_link = opt(arg(4));
            let name = opt(arg(5));
            say(
                json!({ "event": "link", "link": relay::PairingLink::format_named(Some((&arg(1), &key(&arg(2)), &arg(3))), relay_link.as_deref(), name.as_deref(), None) }),
            );
            Ok(())
        }
        "push-read" => {
            let home = std::path::PathBuf::from(arg(1));
            let file = aries_push::ServiceFile::load(&home);
            let record = aries_push::Record::from_json(
                &serde_json::from_str(&std::fs::read_to_string(arg(2)).unwrap_or_default())
                    .unwrap_or(Value::Null),
            );
            let space = Some(arg(3)).filter(|s| !s.is_empty());
            say(
                json!({ "event": "push", "service": file.to_json(), "record": record.to_json(), "spaceId": record.space_id(space.as_deref()), "wanting": record.wanting(space.as_deref()).len() }),
            );
            Ok(())
        }
        "push-open" => {
            let opened = aries_push::open(&key(&arg(1)), &arg(2))
                .map(|b| String::from_utf8_lossy(&b).into_owned());
            say(json!({ "event": "opened", "text": opened }));
            Ok(())
        }
        "push-seal" => {
            say(
                json!({ "event": "sealed", "sealed": aries_push::seal(&key(&arg(1)), arg(2).as_bytes()) }),
            );
            Ok(())
        }
        other => Err(format!("unknown command {other:?}")),
    };
    if let Err(e) = result {
        say(json!({ "event": "error", "error": e }));
        std::process::exit(1);
    }
}

/// A pairing link as `relay.rs` reads it.
fn link(input: &str) {
    let Some(l) = relay::PairingLink::parse(input) else {
        return say(json!({ "event": "link", "parsed": null }));
    };
    let relay = l.relay.as_ref().map(|o| {
        json!({ "serverId": o.server_id, "key": B64.encode(o.daemon_key), "endpoint": o.endpoint, "useTls": o.use_tls, "password": o.password, "wsUrl": o.ws_url() })
    });
    let lan = l
        .lan
        .as_ref()
        .map(|(addrs, k, token)| json!({ "addrs": addrs, "key": B64.encode(k), "token": token }));
    say(
        json!({ "event": "link", "parsed": { "lan": lan, "relay": relay, "name": l.name, "p2p": l.p2p, "p2pRelay": l.p2p_relay } }),
    );
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The handshake as the phone runs it:
/// the hello every second until the other end is ready.
async fn handshake(
    ws: &mut Ws,
    offer: &relay::RelayOffer,
) -> Result<(relay::Sender, relay::Receiver), String> {
    let mut hs = relay::Handshake::start(offer)?;
    let hello = hs.hello().to_owned();
    let mut retry = tokio::time::interval(Duration::from_secs(1));
    let deadline = tokio::time::sleep(Duration::from_secs(20));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => return Err("no ready".into()),
            _ = retry.tick() => ws.send(to_ws(Message::Text(hello.clone()))).await.map_err(|e| e.to_string())?,
            frame = ws.next() => match frame.map(|f| f.map(from_ws)) {
                Some(Ok(Message::Text(t))) => match hs.finish(&t) {
                    Ok(Some(pair)) => return Ok(pair),
                    Ok(None) => return Err("handshake".into()),
                    Err((back, e)) if e.is_empty() => hs = back,
                    Err((_, e)) => return Err(e),
                },
                Some(Ok(_)) => {}
                other => return Err(format!("closed: {other:?}")),
            },
        }
    }
}

async fn send(ws: &mut Ws, seal: &mut relay::Sender, v: Value) -> Result<(), String> {
    ws.send(to_ws(seal.seal(Message::Text(v.to_string()))?))
        .await
        .map_err(|e| e.to_string())
}

/// The next opened text frame `want` accepts.
async fn wait_for(
    ws: &mut Ws,
    unseal: &mut relay::Receiver,
    want: impl Fn(&Value) -> bool,
) -> Result<Value, String> {
    tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(frame) = ws.next().await {
            let frame = from_ws(frame.map_err(|e| e.to_string())?);
            if let Some(Message::Text(t)) = unseal.open(frame)?
                && let Ok(v) = serde_json::from_str::<Value>(&t)
                && want(&v)
            {
                return Ok(v);
            }
        }
        Err("closed".to_owned())
    })
    .await
    .map_err(|_| "timed out".to_owned())?
}

/// A phone's session with a paired Mac: through its LAN bridge, or its
/// place at the relay, the
/// handshake, the pairing token, the hello, then requests to the service.
async fn phone(input: &str, via: &str, device: &str) -> Result<(), String> {
    let link = relay::PairingLink::parse(input).ok_or("not a pairing link")?;
    let (lan_addr, lan_key, token) = link.lan.clone().ok_or("no LAN part")?;
    let (url, offer) = if via == "relay" {
        let offer = link.relay.clone().ok_or("no relay part")?;
        if offer.daemon_key != lan_key {
            return Err("the relay's key is not the bridge's".into());
        }
        (offer.ws_url(), offer)
    } else {
        let addr = lan_addr.split(',').next().unwrap_or_default().to_owned();
        (
            format!("ws://{addr}/ws"),
            relay::RelayOffer {
                server_id: "bridge".into(),
                daemon_key: lan_key,
                endpoint: addr,
                use_tls: false,
                password: None,
            },
        )
    };
    let (mut ws, _) = tokio_tungstenite::connect_async(url.as_str())
        .await
        .map_err(|e| e.to_string())?;
    let (mut seal, mut unseal) = handshake(&mut ws, &offer).await?;
    say(json!({ "event": "secured", "protected": seal.protected(), "code": seal.pairing_code() }));
    send(
        &mut ws,
        &mut seal,
        json!({ "type": "aries_bridge_auth", "token": token, "device": device, "p2p": true }),
    )
    .await?;
    send(&mut ws, &mut seal, json!({ "type": "hello", "clientId": "cid_interop", "clientType": "mobile", "protocolVersion": 1, "appVersion": "aries/interop" })).await?;
    let info = wait_for(&mut ws, &mut unseal, |v| {
        v.pointer("/message/payload/status") == Some(&json!("server_info"))
    })
    .await?;
    say(json!({ "event": "server_info", "hostname": info.pointer("/message/payload/hostname") }));
    // A frame several records long (chunks of 65513 bytes), to the service.
    let pad = "x".repeat(150_000);
    send(&mut ws, &mut seal, json!({ "type": "session", "message": { "type": "project.list.request", "requestId": "interop-1", "pad": pad } })).await?;
    let projects = wait_for(&mut ws, &mut unseal, |v| {
        v.pointer("/message/payload/requestId") == Some(&json!("interop-1"))
    })
    .await?;
    say(
        json!({ "event": "projects", "type": projects.pointer("/message/type"), "payload": projects.pointer("/message/payload") }),
    );
    // Push: on the list, told where actions go.
    send(&mut ws, &mut seal, json!({ "type": "aries_push_register", "device": "dev-interop", "token": "a1b2c3", "env": "development", "lang": "en", "hide": false, "events": { "finished": false } })).await?;
    let push = wait_for(&mut ws, &mut unseal, |v| {
        v.get("type") == Some(&json!("aries_push_info"))
    })
    .await?;
    say(json!({ "event": "push_info", "info": push }));
    // The bridge's own answers.
    send(&mut ws, &mut seal, json!({ "type": "aries_pictures_request", "messageId": "m-none", "text": "nothing kept", "cwd": "" })).await?;
    let pictures = wait_for(&mut ws, &mut unseal, |v| {
        v.get("type") == Some(&json!("aries_pictures"))
    })
    .await?;
    say(json!({ "event": "pictures", "answer": pictures }));
    // A ping, as the phone sends every 10 s, answered by the service.
    send(&mut ws, &mut seal, json!({ "type": "ping" })).await?;
    let pong = wait_for(&mut ws, &mut unseal, |v| {
        v.get("type") == Some(&json!("pong"))
    })
    .await?;
    say(json!({ "event": "pong", "frame": pong }));
    // Staying a while (`INTEROP_STAY_MS`), pinging as a phone does: the
    // Mac lists it as connected meanwhile.
    let stay = std::env::var("INTEROP_STAY_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let until = std::time::Instant::now() + Duration::from_millis(stay);
    while std::time::Instant::now() < until {
        send(&mut ws, &mut seal, json!({ "type": "ping" })).await?;
        let _ = tokio::time::timeout(Duration::from_millis(1500), ws.next()).await;
    }
    let _ = ws.close(None).await;
    say(json!({ "event": "done" }));
    Ok(())
}

/// A phone asking a Mac's bridge to pair.
async fn pair(addr: &str, key: [u8; 32], device: &str) -> Result<(), String> {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
        .await
        .map_err(|e| e.to_string())?;
    let offer = relay::RelayOffer {
        server_id: "bridge".into(),
        daemon_key: key,
        endpoint: addr.to_owned(),
        use_tls: false,
        password: None,
    };
    let (mut seal, mut unseal) = handshake(&mut ws, &offer).await?;
    say(json!({ "event": "code", "code": seal.pairing_code() }));
    send(
        &mut ws,
        &mut seal,
        json!({ "type": "aries_pair_request", "device": device }),
    )
    .await?;
    let answer = tokio::time::timeout(Duration::from_secs(60), async {
        while let Some(frame) = ws.next().await {
            if let Some(Message::Text(t)) =
                unseal.open(from_ws(frame.map_err(|e| e.to_string())?))?
            {
                return Ok(serde_json::from_str::<Value>(&t).unwrap_or(Value::Null));
            }
        }
        Err::<Value, String>("closed".into())
    })
    .await
    .map_err(|_| "timed out".to_owned())??;
    say(json!({ "event": "answer", "answer": answer }));
    if let Some(l) = answer.get("link").and_then(Value::as_str) {
        link(l);
    }
    Ok(())
}

/// A Mac's bridge serving a device (without the app's own answers): the
/// handshake, the
/// token, then frames both ways with the local credential in the hello.
async fn bridge(service_url: &str, credential: &str) -> Result<(), String> {
    let (private, public) = relay::generate_key();
    let token = "interop-token".to_owned();
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let addr = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .to_string();
    let link = relay::PairingLink::format(Some((&addr, &public, &token)), None);
    say(
        json!({ "event": "bridge", "addr": addr, "key": B64.encode(public), "token": token, "link": link }),
    );
    loop {
        let (stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let (service_url, credential, token) =
            (service_url.to_owned(), credential.to_owned(), token.clone());
        tokio::spawn(async move {
            let served = async {
                let mut phone = tokio_tungstenite::accept_async(stream)
                    .await
                    .map_err(|e| e.to_string())?;
                let (ready, mut seal, mut unseal) = loop {
                    let frame = phone
                        .next()
                        .await
                        .ok_or("closed")?
                        .map_err(|e| e.to_string())?;
                    if let Message::Text(t) = from_ws(frame)
                        && let Ok(done) = relay::respond(&private, &t)
                    {
                        break done;
                    }
                };
                phone
                    .send(to_ws(Message::Text(ready.clone())))
                    .await
                    .map_err(|e| e.to_string())?;
                let first = loop {
                    let frame = phone
                        .next()
                        .await
                        .ok_or("closed")?
                        .map_err(|e| e.to_string())?;
                    match unseal.open(from_ws(frame))? {
                        None => phone
                            .send(to_ws(Message::Text(ready.clone())))
                            .await
                            .map_err(|e| e.to_string())?,
                        Some(Message::Text(t)) => {
                            break serde_json::from_str::<Value>(&t).unwrap_or(Value::Null);
                        }
                        Some(_) => return Err("unexpected frame".to_owned()),
                    }
                };
                if first.get("type") != Some(&json!("aries_bridge_auth"))
                    || first.get("token") != Some(&json!(token))
                {
                    return Err("wrong pairing token".to_owned());
                }
                say(json!({ "event": "device", "device": first.get("device") }));
                let (mut service, _) = tokio_tungstenite::connect_async(service_url.as_str())
                    .await
                    .map_err(|e| e.to_string())?;
                loop {
                    tokio::select! {
                        frame = phone.next() => {
                            let Some(Ok(frame)) = frame else { break };
                            let Some(mut plain) = unseal.open(from_ws(frame))? else { continue };
                            if let Message::Text(t) = &plain
                                && let Ok(mut v) = serde_json::from_str::<Value>(t)
                                && v.get("type") == Some(&json!("hello"))
                            {
                                v["auth"] = json!({ "kind": "localCredential", "token": credential });
                                plain = Message::Text(v.to_string());
                            }
                            if let Message::Close(_) = plain { break; }
                            service.send(to_ws(plain)).await.map_err(|e| e.to_string())?;
                        }
                        frame = service.next() => {
                            let Some(Ok(frame)) = frame else { break };
                            let frame = from_ws(frame);
                            if let Message::Close(_) = frame { break; }
                            phone.send(to_ws(seal.seal(frame)?)).await.map_err(|e| e.to_string())?;
                        }
                    }
                }
                Ok::<(), String>(())
            };
            if let Err(e) = served.await {
                say(json!({ "event": "served", "error": e }));
            }
        });
    }
}

/// A daemon from before the protected channel: it reads the hello's legacy
/// key and answers on NaCl's box (`relay.rs`'s legacy mode), echoing.
async fn legacy() -> Result<(), String> {
    use crypto_box::{
        PublicKey, SalsaBox, SecretKey,
        aead::{Aead, AeadCore, OsRng},
    };
    let secret = SecretKey::generate(&mut OsRng);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let addr = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .to_string();
    say(
        json!({ "event": "legacy", "addr": addr, "key": B64.encode(secret.public_key().as_bytes()) }),
    );
    let (stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
    let mut ws = tokio_tungstenite::accept_async(stream)
        .await
        .map_err(|e| e.to_string())?;
    let mut b: Option<SalsaBox> = None;
    while let Some(Ok(frame)) = ws.next().await {
        match (from_ws(frame), &b) {
            (Message::Text(t), None) => {
                let v: Value = serde_json::from_str(&t).map_err(|e| e.to_string())?;
                let client: [u8; 32] = B64
                    .decode(v["key"].as_str().ok_or("no key")?)
                    .map_err(|e| e.to_string())?
                    .try_into()
                    .map_err(|_| "key")?;
                b = Some(SalsaBox::new(&PublicKey::from(client), &secret));
                ws.send(to_ws(Message::Text(
                    json!({ "type": "e2ee_ready", "capabilities": { "binaryCiphertext": true } })
                        .to_string(),
                )))
                .await
                .map_err(|e| e.to_string())?;
            }
            (frame, Some(b)) => {
                let (wire, binary) = match frame {
                    Message::Text(t) => (B64.decode(t.trim()).map_err(|e| e.to_string())?, false),
                    Message::Binary(w) => (w, true),
                    _ => break,
                };
                let plain = b
                    .decrypt(crypto_box::Nonce::from_slice(&wire[..24]), &wire[24..])
                    .map_err(|_| "legacy open")?;
                let reply = if binary {
                    plain.iter().rev().copied().collect::<Vec<u8>>()
                } else {
                    format!("echo:{}", String::from_utf8_lossy(&plain)).into_bytes()
                };
                let nonce = SalsaBox::generate_nonce(&mut OsRng);
                let mut out = nonce.to_vec();
                out.extend_from_slice(
                    &b.encrypt(&nonce, reply.as_slice())
                        .map_err(|_| "legacy seal")?,
                );
                let msg = if binary {
                    Message::Binary(out)
                } else {
                    Message::Text(B64.encode(out))
                };
                ws.send(to_ws(msg)).await.map_err(|e| e.to_string())?;
            }
            _ => {}
        }
    }
    Ok(())
}
