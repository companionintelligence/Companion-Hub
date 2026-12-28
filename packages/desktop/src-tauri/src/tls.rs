//! Quantum-safe key exchange for the native HTTP client.
//!
//! reqwest's rustls uses aws-lc-rs, which can do X25519MLKEM768. Without rustls's
//! `prefer-post-quantum` feature it lists that exchange last and sends a key only for X25519: a server
//! that prefers the quantum-safe one has to ask again, and any other gets the classical one. Neither
//! reqwest nor Sentry turns the feature on, so Cargo.toml does. A server without X25519MLKEM768 still
//! gets plain X25519.

#[cfg(test)]
mod tests {
    use rustls::server::Acceptor;
    use rustls::NamedGroup;
    use std::net::TcpListener;
    use std::time::Duration;

    /// Uses the app's own reqwest, so an update of it that stops using this rustls fails here.
    #[test]
    fn the_http_client_offers_the_quantum_safe_exchange_first() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}/", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut acceptor = Acceptor::default();
            loop {
                assert_ne!(acceptor.read_tls(&mut stream).unwrap(), 0, "closed early");
                if let Ok(Some(accepted)) = acceptor.accept() {
                    return accepted.client_hello().named_groups().unwrap().to_vec();
                }
            }
        });

        let response = reqwest::blocking::Client::builder()
            .build()
            .unwrap()
            .get(url)
            .send();

        assert!(response.is_err(), "the test server never answers");
        let offered = server.join().unwrap();
        assert_eq!(offered[0], NamedGroup::X25519MLKEM768, "{offered:?}");
        assert!(offered.contains(&NamedGroup::X25519), "{offered:?}");
    }
}
