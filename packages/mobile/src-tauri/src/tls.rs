//! Quantum-safe key exchange for the native HTTP client.
//!
//! Hub sign-in, session tokens and the Portal sign-in exchange leave the phone through
//! `tauri-plugin-http`. Its rustls comes with the ring provider, which cannot do X25519MLKEM768:
//! traffic recorded now could be read later by someone with a quantum computer.
//!
//! The plugin builds a new client for each request, and each one uses the provider the process has
//! installed, or ring if there is none. Installing aws-lc-rs once at startup therefore covers all of
//! them. X25519MLKEM768 is offered first; a server without it still gets plain X25519.

use std::sync::Once;

/// Make aws-lc-rs the provider for every rustls connection in the app.
pub fn install_provider() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        // Fails only when a provider is already installed, and nothing else in the app does that.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::{TcpListener, TcpStream};
    use std::time::Duration;
    use tauri_plugin_http::reqwest;

    const X25519: u16 = 0x001d;
    const X25519MLKEM768: u16 = 0x11ec;
    const SUPPORTED_GROUPS: u16 = 10;
    const KEY_SHARE: u16 = 51;

    /// The first message of a TLS connection, without its record headers.
    fn client_hello(mut stream: TcpStream) -> Vec<u8> {
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut hello = Vec::new();
        loop {
            let mut header = [0u8; 5];
            stream.read_exact(&mut header).unwrap();
            assert_eq!(header[0], 22, "not a TLS handshake");
            let mut body = vec![0u8; u16::from_be_bytes([header[3], header[4]]) as usize];
            stream.read_exact(&mut body).unwrap();
            hello.extend(body);
            let length = u32::from_be_bytes([0, hello[1], hello[2], hello[3]]) as usize;
            if hello.len() >= 4 + length {
                return hello;
            }
        }
    }

    fn u16_at(bytes: &[u8], at: usize) -> usize {
        u16::from_be_bytes([bytes[at], bytes[at + 1]]) as usize
    }

    /// One extension's contents (RFC 8446, section 4.1.2).
    fn extension(hello: &[u8], wanted: u16) -> &[u8] {
        let mut at = 4 + 2 + 32;
        at += 1 + hello[at] as usize;
        at += 2 + u16_at(hello, at);
        at += 1 + hello[at] as usize;
        let end = at + 2 + u16_at(hello, at);
        at += 2;
        while at < end {
            let length = u16_at(hello, at + 2);
            if u16_at(hello, at) == wanted as usize {
                return &hello[at + 4..at + 4 + length];
            }
            at += 4 + length;
        }
        panic!("the client sent no extension {wanted}");
    }

    /// (key exchanges accepted, in order; key exchanges a key was sent for)
    fn offered(hello: &[u8]) -> (Vec<u16>, Vec<u16>) {
        let accepted = extension(hello, SUPPORTED_GROUPS)[2..]
            .chunks(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        let shares = extension(hello, KEY_SHARE);
        let mut sent = Vec::new();
        let mut at = 2;
        while at < shares.len() {
            sent.push(u16_at(shares, at) as u16);
            at += 4 + u16_at(shares, at + 2);
        }
        (accepted, sent)
    }

    /// Uses the plugin's own reqwest, so a plugin update that stops reading the installed provider
    /// fails here.
    #[test]
    fn the_http_plugin_offers_the_quantum_safe_exchange_first() {
        install_provider();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}/", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || client_hello(listener.accept().unwrap().0));

        let response = tauri::async_runtime::block_on(async move {
            reqwest::Client::builder()
                .build()
                .unwrap()
                .get(url)
                .send()
                .await
        });

        assert!(response.is_err(), "the test server never answers");
        let (accepted, sent) = offered(&server.join().unwrap());
        assert_eq!(accepted[0], X25519MLKEM768, "accepted: {accepted:x?}");
        assert!(accepted.contains(&X25519), "accepted: {accepted:x?}");
        assert_eq!(sent[0], X25519MLKEM768, "sent: {sent:x?}");
    }
}
