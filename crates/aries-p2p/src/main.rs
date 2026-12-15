//! `aries-p2p`: the Mac's endpoint for peer to peer, run by the desktop
//! app beside its bridge (`desktop/src/main/bridge/p2p.ts`); and, as
//! `dial`, its way to other computers peer to peer, as a phone's.
//!
//!   aries-p2p host <bridge port> [relay url]
//!   aries-p2p dial
//!
//! The bridge's key comes on standard input, its first line (base64, as
//! `bridge.json` keeps it): not in the arguments, where any process could
//! read it. Each session a device opens goes to `127.0.0.1:<bridge port>`,
//! the bridge's loopback listener for peer to peer. Without a relay, n0's
//! public ones.
//!
//! On standard output, a line of JSON for each thing worth knowing:
//! `{"id": …}` once bound, `{"online": true}` once at home on its relay.
//! Standard input ending (the app quit, or crashed) ends it.
//!
//! `dial` reads a line of JSON for each thing asked, and answers each
//! `forward` with a line of the same `n`:
//!   {"op": "forward", "n": 1, "id": …, "relay": … | null, "ms": 8000}
//!     → {"n": 1, "port": 54321} (a loopback port whose connections are
//!       sessions with that computer) or {"n": 1, "error": "…"}
//!   {"op": "warm", "relay": … | null}   the endpoint made now
//!   {"op": "network_changed"}           made anew, on fresh sockets
//! It ends when standard input does.

use std::net::SocketAddr;

use tokio::io::{AsyncBufReadExt, BufReader};

fn say(v: serde_json::Value) {
    println!("{v}");
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (port, relay) = match args.as_slice() {
        [mode, port, rest @ ..] if mode == "host" && rest.len() <= 1 => match port.parse::<u16>() {
            Ok(p) => (p, rest.first().cloned()),
            Err(_) => usage(),
        },
        [mode] if mode == "dial" => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("a runtime");
            runtime.block_on(dial());
            return;
        }
        [flag] if flag == "--version" => {
            println!("aries-p2p {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        _ => usage(),
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("a runtime");
    if let Err(e) = runtime.block_on(host(port, relay)) {
        eprintln!("aries-p2p: {e}");
        std::process::exit(1);
    }
}

fn usage() -> ! {
    eprintln!("usage: aries-p2p host <bridge port> [relay url]   (the key on standard input)");
    eprintln!(
        "       aries-p2p dial                                (what to reach on standard input)"
    );
    std::process::exit(2);
}

async fn host(port: u16, relay: Option<String>) -> Result<(), String> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let first = lines
        .next_line()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("no key on standard input")?;
    let secret =
        aries_p2p::secret_from_b64(&first).ok_or("the key on standard input is not one")?;
    let endpoint = aries_p2p::bind_host(secret, relay.as_deref()).await?;
    say(serde_json::json!({ "id": endpoint.id().to_string(), "relay": relay }));
    let online = endpoint.clone();
    tokio::spawn(async move {
        online.online().await;
        say(serde_json::json!({ "online": true }));
    });
    let serving = endpoint.clone();
    let to = SocketAddr::from(([127, 0, 0, 1], port));
    tokio::spawn(async move { aries_p2p::serve(&serving, to).await });
    // Until standard input ends: the app that started it is gone.
    while let Ok(Some(_)) = lines.next_line().await {}
    endpoint.close().await;
    Ok(())
}

/// Other computers, reached peer to peer as asked on standard input.
async fn dial() {
    let dialer = std::sync::Arc::new(aries_p2p::Dialer::default());
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let relay = v["relay"].as_str().map(str::to_owned);
        match v["op"].as_str() {
            Some("forward") => {
                let n = v["n"].clone();
                let id = v["id"].as_str().unwrap_or_default().to_owned();
                let ms = v["ms"].as_u64().unwrap_or(8000);
                let dialer = dialer.clone();
                tokio::spawn(async move {
                    say(match dialer.forward(&id, relay.as_deref(), ms).await {
                        Ok(port) => serde_json::json!({ "n": n, "port": port }),
                        Err(e) => serde_json::json!({ "n": n, "error": e }),
                    });
                });
            }
            Some("warm") => {
                let dialer = dialer.clone();
                tokio::spawn(async move {
                    if let Err(e) = dialer.warm(relay.as_deref()).await {
                        eprintln!("aries-p2p: {e}");
                    }
                });
            }
            Some("network_changed") => {
                dialer.paths_changed();
                let dialer = dialer.clone();
                tokio::spawn(async move { dialer.refresh().await });
            }
            _ => {}
        }
    }
}
