//! TLS sync connections in a build whose `rustls` has two crypto providers compiled in, as the desktop app's
//! does. This is its own test binary: the crypto provider is chosen once per process.

use std::time::Duration;

use astra_node::WsConnector;
use astra_sync::Connector;

#[tokio::test]
async fn a_secure_relay_is_reached_when_two_crypto_providers_are_built_in() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    // Reads the first byte the client sends, then hangs up.
    let server = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let (mut sock, _) = listener.accept().await.expect("accept");
        sock.read_u8().await.ok()
    });

    let result = tokio::time::timeout(
        Duration::from_secs(10),
        WsConnector::new(format!("wss://127.0.0.1:{port}")).connect(),
    )
    .await
    .expect("no answer");

    assert!(result.is_err(), "the server hung up during the handshake");
    // 0x16: a TLS handshake record. The client got as far as greeting the relay instead of panicking.
    assert_eq!(server.await.expect("server"), Some(0x16));
}
