//! Pairing on the LAN. The state on disk (`<data-dir>/lan/`: node key, one-time codes, paired devices) is
//! [`astra_node::pairing`], shared with remote access through the relay; this adds the QR and the LAN address.

use std::net::IpAddr;

pub use astra_node::pairing::{Device, LanFiles, ServerInfo};

/// `astra://pair?host=..&port=..&code=..&fp=..`
pub fn pair_uri(host: &str, port: u16, code: &str, fp: &str) -> String {
    format!("astra://pair?host={host}&port={port}&code={code}&fp={fp}")
}

/// A QR code of `data` rendered with Unicode half blocks.
pub fn qr_text(data: &str) -> Result<String, qrcode::types::QrError> {
    let code = qrcode::QrCode::new(data.as_bytes())?;
    Ok(code
        .render::<qrcode::render::unicode::Dense1x2>()
        .dark_color(qrcode::render::unicode::Dense1x2::Light)
        .light_color(qrcode::render::unicode::Dense1x2::Dark)
        .quiet_zone(true)
        .build())
}

/// The primary LAN address of this machine (no packets are sent).
pub fn local_ip() -> Option<IpAddr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("192.0.2.1:9").ok()?;
    sock.local_addr()
        .ok()
        .map(|a| a.ip())
        .filter(|ip| !ip.is_unspecified())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_devices_and_qr() {
        let dir = tempfile::tempdir().expect("tmp");
        let f = LanFiles::new(dir.path());
        let code = f.create_code(60).expect("code");
        assert_eq!(code.len(), 8);
        assert!(!f.consume_code("WRONG123"));
        assert!(f.consume_code(&code.to_lowercase()));
        assert!(!f.consume_code(&code), "one-time");
        let expired = f.create_code(-1).expect("code");
        assert!(!f.consume_code(&expired));
        f.add_device(&[1, 2, 3], "n-phone").expect("add");
        f.add_device(&[1, 2, 3], "n-phone").expect("add");
        assert_eq!(f.devices().len(), 1);
        assert!(f.is_paired(&[1, 2, 3]) && !f.is_paired(&[9]));
        let key = f.key().expect("key");
        assert_eq!(f.key().expect("key").public, key.public);
        let uri = pair_uri(
            "192.168.1.5",
            7420,
            &code,
            &astra_node::noise::fingerprint(&key.public),
        );
        assert!(uri.starts_with("astra://pair?host=192.168.1.5&port=7420&code="));
        let qr = qr_text(&uri).expect("qr");
        assert!(qr.contains('█') || qr.contains('▀') || qr.contains('▄'));
    }
}
