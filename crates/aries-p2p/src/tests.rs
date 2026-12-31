use super::*;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// An endpoint on loopback only: no relay, no address lookup.
async fn local(secret: Option<[u8; 32]>) -> Endpoint {
    let mut b = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind_addr("127.0.0.1:0")
        .unwrap();
    if let Some(secret) = secret {
        b = b
            .secret_key(SecretKey::from_bytes(&secret))
            .alpns(vec![ALPN.to_vec()]);
    }
    b.bind().await.unwrap()
}

/// What stands for the bridge: a loopback port that answers each line
/// with `echo <line>`.
async fn echo_bridge() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut tcp, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                while let Ok(n) = tcp.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut out = b"echo ".to_vec();
                    out.extend_from_slice(&buf[..n]);
                    if tcp.write_all(&out).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    at
}

/// A session through the device's loopback port: what it says comes back.
async fn say(port: u16, what: &str) -> String {
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tcp.write_all(what.as_bytes()).await.unwrap();
    let mut buf = vec![0u8; 256];
    let n = tokio::time::timeout(Duration::from_secs(10), tcp.read(&mut buf))
        .await
        .expect("an answer in time")
        .unwrap();
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

/// The device's loopback port reaches the bridge's, each connection a
/// session of its own over one connection to the computer, which is known
/// by the id its kept key makes.
#[tokio::test(flavor = "multi_thread")]
async fn sessions_go_peer_to_peer() {
    let secret = new_secret();
    let computer = local(Some(secret)).await;
    assert_eq!(computer.id().to_string(), id_of(&secret));
    let at = computer
        .bound_sockets()
        .into_iter()
        .find(|a| a.is_ipv4())
        .unwrap();
    let bridge = echo_bridge().await;
    let serving = computer.clone();
    tokio::spawn(async move { serve(&serving, bridge).await });

    let dialer = Dialer::default();
    dialer.use_endpoint(None, local(None).await).await;
    let id = id_of(&secret);
    let to = EndpointAddr::new(id.parse().unwrap()).with_ip_addr(at);
    let port = dialer
        .forward_to((id.clone(), None), to, None, 5000)
        .await
        .unwrap();
    assert_eq!(say(port, "one").await, "echo one");
    assert_eq!(say(port, "two").await, "echo two");
    // Asked again: the same port.
    assert_eq!(dialer.forward(&id, None, 5000).await.unwrap(), port);

    // The connection gone (the computer's app restarted, the network
    // changed): the next session makes it again.
    let held = dialer
        .forwards
        .lock()
        .await
        .values()
        .next()
        .unwrap()
        .connection
        .lock()
        .await
        .clone()
        .unwrap();
    held.close(0u32.into(), b"gone");
    assert_eq!(say(port, "three").await, "echo three");
}

/// A computer serving the echo bridge on loopback, and a dialer reaching it
/// (whose endpoints, made again, bind loopback too).
async fn reached() -> (Endpoint, Dialer, String, u16) {
    let secret = new_secret();
    let computer = local(Some(secret)).await;
    let at = computer
        .bound_sockets()
        .into_iter()
        .find(|a| a.is_ipv4())
        .unwrap();
    let bridge = echo_bridge().await;
    let serving = computer.clone();
    tokio::spawn(async move { serve(&serving, bridge).await });
    let dialer = Dialer {
        loopback: true,
        ..Dialer::default()
    };
    dialer.use_endpoint(None, local(None).await).await;
    let id = id_of(&secret);
    let to = EndpointAddr::new(id.parse().unwrap()).with_ip_addr(at);
    let port = dialer
        .forward_to((id.clone(), None), to, None, 5000)
        .await
        .unwrap();
    (computer, dialer, id, port)
}

/// The device's endpoint for `relay` now.
async fn endpoint_now(dialer: &Dialer) -> Endpoint {
    dialer.endpoints.lock().await.get(&None).unwrap().0.clone()
}

/// Back in front after being suspended (or on another network): the
/// endpoint is made again on fresh sockets (iOS may have taken the old
/// ones, leaving it the relay alone), the old one closed so its sessions
/// end and are made again, and the computer is reached on a new port.
#[tokio::test(flavor = "multi_thread")]
async fn everything_is_made_anew_once_paths_changed() {
    let (_computer, dialer, id, port) = reached().await;
    let mut open = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    open.write_all(b"before").await.unwrap();
    let mut buf = vec![0u8; 64];
    let n = open.read(&mut buf).await.unwrap();
    assert_eq!(&buf[..n], b"echo before");
    let before = endpoint_now(&dialer).await;

    dialer.paths_changed();
    dialer.refresh().await;
    let after = endpoint_now(&dialer).await;
    assert_ne!(before.bound_sockets(), after.bound_sockets());
    // The old endpoint closes: the session over it ends.
    let ended = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match open.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "the session over the old endpoint ended");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !before.is_closed() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the old endpoint closed");

    let again = dialer.forward(&id, None, 5000).await.unwrap();
    assert_ne!(again, port);
    assert_eq!(say(again, "after").await, "echo after");
    // The old port takes no more sessions.
    assert!(
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut tcp = TcpStream::connect(("127.0.0.1", port)).await?;
            tcp.write_all(b"x").await?;
            let n = tcp.read(&mut buf).await?;
            Ok::<_, std::io::Error>(n)
        })
        .await
        .map_or(true, |r| matches!(r, Ok(0) | Err(_)))
    );
}

/// Asked again with the paths as they were, the same port: nothing is
/// made anew for nothing.
#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_made_anew_while_paths_stay() {
    let (_computer, dialer, id, port) = reached().await;
    let before = endpoint_now(&dialer).await;
    dialer.refresh().await;
    assert_eq!(dialer.forward(&id, None, 5000).await.unwrap(), port);
    assert!(!before.is_closed());
}

/// The loopback port stopped taking sessions (iOS takes a suspended app's
/// listening sockets back): asked again, the dialer gives a new port that
/// works, not the dead one.
#[tokio::test(flavor = "multi_thread")]
async fn a_dead_port_is_made_again() {
    let (_computer, dialer, id, port) = reached().await;
    dialer
        .forwards
        .lock()
        .await
        .get(&(id.clone(), None))
        .unwrap()
        .listening
        .store(false, Ordering::SeqCst);
    let again = dialer.forward(&id, None, 5000).await.unwrap();
    assert_ne!(again, port);
    assert_eq!(say(again, "again").await, "echo again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dial_stuck_on_the_old_paths_does_not_hold_up_the_new_one() {
    let (_computer, dialer, id, port) = reached().await;
    let old = dialer
        .forwards
        .lock()
        .await
        .get(&(id.clone(), None))
        .unwrap()
        .clone();
    let _dialing = old.connection.lock().await;
    dialer.paths_changed();
    let again = dialer.forward(&id, None, 3000).await.unwrap();
    assert_ne!(again, port);
    assert_eq!(say(again, "again").await, "echo again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_forward_ends_within_its_time() {
    let (_computer, dialer, id, _port) = reached().await;
    let held = dialer
        .forwards
        .lock()
        .await
        .get(&(id.clone(), None))
        .unwrap()
        .clone();
    let _dialing = held.connection.lock().await;
    let asked = tokio::time::timeout(Duration::from_secs(5), dialer.forward(&id, None, 300))
        .await
        .expect("an answer in time");
    assert!(asked.is_err());
}

/// Another endpoint at the computer's address is not the computer paired:
/// it is not reached.
#[tokio::test(flavor = "multi_thread")]
async fn another_id_is_not_the_computer() {
    let computer = local(Some(new_secret())).await;
    let at = computer
        .bound_sockets()
        .into_iter()
        .find(|a| a.is_ipv4())
        .unwrap();
    let bridge = echo_bridge().await;
    let serving = computer.clone();
    tokio::spawn(async move { serve(&serving, bridge).await });

    let dialer = Dialer::default();
    dialer.use_endpoint(None, local(None).await).await;
    let other = id_of(&new_secret());
    let to = EndpointAddr::new(other.parse().unwrap()).with_ip_addr(at);
    assert!(
        dialer
            .forward_to((other, None), to, None, 3000)
            .await
            .is_err()
    );
}

/// Through a relay of one's own alone (as the relay server's, in China):
/// neither side asks n0 anything, the device is given no address of the
/// computer, only its id and relay, and finds it there.
#[tokio::test(flavor = "multi_thread")]
async fn sessions_go_through_a_relay_of_ones_own() {
    let (map, relay, _server) = iroh::test_utils::run_relay_server().await.unwrap();
    let own = |secret: Option<[u8; 32]>| {
        let map = map.clone();
        async move {
            let mut b = Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Custom(map))
                .ca_tls_config(iroh_relay::tls::CaTlsConfig::insecure_skip_verify());
            if let Some(secret) = secret {
                b = b
                    .secret_key(SecretKey::from_bytes(&secret))
                    .alpns(vec![ALPN.to_vec()]);
            }
            b.bind().await.unwrap()
        }
    };
    let secret = new_secret();
    let computer = own(Some(secret)).await;
    computer.online().await;
    let bridge = echo_bridge().await;
    let serving = computer.clone();
    tokio::spawn(async move { serve(&serving, bridge).await });

    let relay = relay.to_string();
    let dialer = Dialer::default();
    dialer.use_endpoint(Some(&relay), own(None).await).await;
    let port = dialer
        .forward(&id_of(&secret), Some(&relay), 10_000)
        .await
        .unwrap();
    assert_eq!(say(port, "hi").await, "echo hi");
}

/// Through the deployed relay server's relay (`ARIES_P2P_RELAY`, e.g.
/// `https://47.119.154.134:3443`), as Aries sets it up: its certificate
/// checked, nothing else asked, the computer found by its id there.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn sessions_go_through_the_deployed_relay_live() {
    let relay = std::env::var("ARIES_P2P_RELAY").unwrap_or_else(|_| DEFAULT_RELAY.to_owned());
    let secret = new_secret();
    let started = std::time::Instant::now();
    let computer = bind_host(secret, Some(&relay)).await.unwrap();
    computer.online().await;
    println!(
        "computer on the relay in {} ms",
        started.elapsed().as_millis()
    );
    let bridge = echo_bridge().await;
    let serving = computer.clone();
    tokio::spawn(async move { serve(&serving, bridge).await });
    let started = std::time::Instant::now();
    let port = Dialer::default()
        .forward(&id_of(&secret), Some(&relay), 15_000)
        .await
        .unwrap();
    assert_eq!(say(port, "hi").await, "echo hi");
    println!(
        "device reached it, a round trip done, in {} ms",
        started.elapsed().as_millis()
    );
}

/// The id a key makes, as the desktop app works it out from `bridge.json`
/// on its own (`desktop/src/main/bridge/p2p.test.ts` has the same pair).
#[test]
fn an_id_is_the_public_key_in_hex() {
    let id = id_of(&[7u8; 32]);
    assert_eq!(
        id,
        "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c"
    );
    assert_eq!(id_of(&[7u8; 32]), id);
    assert_ne!(id_of(&new_secret()), id);
    assert!(id.parse::<EndpointId>().is_ok());
}

#[test]
fn a_kept_key_is_read_back() {
    use base64::Engine;
    let secret = new_secret();
    let text = base64::engine::general_purpose::STANDARD.encode(secret);
    assert_eq!(secret_from_b64(&text), Some(secret));
    assert_eq!(secret_from_b64("not a key"), None);
    assert_eq!(secret_from_b64("AAAA"), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn refresh_drains_retired_forwards_and_clears_connections() {
    let (_computer, dialer, id, _port) = reached().await;
    assert_eq!(dialer.forwards.lock().await.len(), 1);
    let forward = dialer
        .forwards
        .lock()
        .await
        .get(&(id.clone(), None))
        .unwrap()
        .clone();
    assert!(forward.connection.lock().await.is_some());

    dialer.paths_changed();
    dialer.refresh().await;

    assert!(dialer.forwards.lock().await.is_empty());
    assert!(forward.connection.lock().await.is_none());
    assert!(!forward.listening.load(Ordering::SeqCst));

    let reopened = dialer.forward(&id, None, 5000).await.unwrap();
    assert_eq!(say(reopened, "ok").await, "echo ok");
    assert_eq!(dialer.forwards.lock().await.len(), 1);
}
