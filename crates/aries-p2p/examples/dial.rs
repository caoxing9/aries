//! A device's side, by hand: reaches the computer whose endpoint is `<id>`
//! through `[relay]` (Aries's own when not given) and prints the loopback
//! port whose connections are sessions with it; stays until interrupted.
//!
//!   cargo run -p aries-p2p --example dial -- <id> [relay]

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(id) = args.first() else {
        eprintln!("usage: dial <id> [relay]");
        std::process::exit(2);
    };
    let relay = args
        .get(1)
        .map(String::as_str)
        .unwrap_or(aries_p2p::DEFAULT_RELAY);
    let dialer = aries_p2p::Dialer::default();
    let started = std::time::Instant::now();
    match dialer.forward(id, Some(relay), 15_000).await {
        Ok(port) => println!(
            "{{\"port\":{port},\"ms\":{}}}",
            started.elapsed().as_millis()
        ),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
    std::future::pending::<()>().await;
}
