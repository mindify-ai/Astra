//! Pairing state on disk (`<data-dir>/lan/`): this node's Noise key, one-time codes and paired devices. It is
//! shared by the LAN host (`astrad --serve-lan`) and remote access through the relay ([`crate::remote`]): a
//! device paired either way is one Noise static key, which authenticates every later connection.
//!
//! **Pairing keys** (remote access). A phone that reaches this node through the relay first types the key the
//! node shows: an eight-character one-time code followed by the first 20 hex digits (80 bits) of this node's
//! key fingerprint, e.g. `K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3`. The phone checks the fingerprint the relay
//! lists against that prefix before it connects, then pins the whole fingerprint in the Noise handshake, so a
//! relay that swapped in its own key would have to find one whose SHA-256 starts with those 80 bits.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::noise::{self, StaticKey};

/// Files under `<data-dir>/lan`.
#[derive(Debug, Clone)]
pub struct LanFiles {
    pub dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Code {
    code: String,
    expires_at: i64,
}

/// A paired device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// Hex Noise static public key.
    pub public_key: String,
    pub node_id: String,
    pub paired_at: String,
}

/// Where a running LAN server listens (written by `astrad --serve-lan`, read by `astrad pair`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServerInfo {
    pub host: String,
    pub port: u16,
}

fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Pairing files hold live one-time codes and the keys of paired devices: only this user may read them.
fn write_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    noise::write_private(
        path,
        &serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?,
    )
}

/// Characters of a one-time code: no 0/O, 1/I/L or U.
pub const ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Length of a one-time code.
pub const CODE_LEN: usize = 8;
/// Hex digits of the fingerprint carried in a pairing key (80 bits).
pub const KEY_FP_LEN: usize = 20;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

impl LanFiles {
    /// Files for a node data dir.
    pub fn new(data_dir: &Path) -> Self {
        LanFiles {
            dir: data_dir.join("lan"),
        }
    }

    /// The node's Noise static key (created on first use).
    pub fn key(&self) -> Result<StaticKey, noise::NoiseError> {
        noise::load_or_create_key(&self.dir.join("identity.key"))
    }

    /// A new one-time pairing code valid for `ttl_secs`.
    pub fn create_code(&self, ttl_secs: i64) -> std::io::Result<String> {
        let mut rnd = [0u8; CODE_LEN];
        getrandom::fill(&mut rnd).map_err(|e| std::io::Error::other(e.to_string()))?;
        // 256 is not a multiple of 30: reject the top values so every character is equally likely.
        let limit = 256 - 256 % ALPHABET.len();
        let mut code = String::with_capacity(CODE_LEN);
        let mut pool = rnd.to_vec();
        while code.len() < CODE_LEN {
            let Some(b) = pool.pop() else {
                let mut more = [0u8; CODE_LEN];
                getrandom::fill(&mut more).map_err(|e| std::io::Error::other(e.to_string()))?;
                pool.extend_from_slice(&more);
                continue;
            };
            if usize::from(b) < limit {
                code.push(ALPHABET[usize::from(b) % ALPHABET.len()] as char);
            }
        }
        let now = now_secs();
        let path = self.dir.join("pairing.json");
        let mut codes: Vec<Code> = read_json(&path);
        codes.retain(|c| c.expires_at > now);
        codes.push(Code {
            code: code.clone(),
            expires_at: now + ttl_secs,
        });
        write_json(&path, &codes)?;
        Ok(code)
    }

    /// Consume a code; true when it was valid.
    pub fn consume_code(&self, code: &str) -> bool {
        let now = now_secs();
        let path = self.dir.join("pairing.json");
        let mut codes: Vec<Code> = read_json(&path);
        let before = codes.len();
        let valid = codes
            .iter()
            .any(|c| c.code.eq_ignore_ascii_case(code.trim()) && c.expires_at > now);
        codes.retain(|c| c.expires_at > now && !c.code.eq_ignore_ascii_case(code.trim()));
        if valid || codes.len() != before {
            let _ = write_json(&path, &codes);
        }
        valid
    }

    /// Paired devices.
    pub fn devices(&self) -> Vec<Device> {
        read_json(&self.dir.join("devices.json"))
    }

    /// Whether a static key belongs to a paired device.
    pub fn is_paired(&self, public_key: &[u8]) -> bool {
        let k = hex::encode(public_key);
        self.devices().iter().any(|d| d.public_key == k)
    }

    /// Remember a paired device.
    pub fn add_device(&self, public_key: &[u8], node_id: &str) -> std::io::Result<()> {
        let mut devices = self.devices();
        let k = hex::encode(public_key);
        if !devices.iter().any(|d| d.public_key == k) {
            devices.push(Device {
                public_key: k,
                node_id: node_id.into(),
                paired_at: astra_protocol::now_rfc3339(),
            });
            write_json(&self.dir.join("devices.json"), &devices)?;
        }
        Ok(())
    }

    /// Forget a paired device (by its hex public key); it must pair again with a new code. True when it was
    /// paired.
    pub fn remove_device(&self, public_key_hex: &str) -> std::io::Result<bool> {
        let mut devices = self.devices();
        let before = devices.len();
        devices.retain(|d| !d.public_key.eq_ignore_ascii_case(public_key_hex));
        if devices.len() == before {
            return Ok(false);
        }
        write_json(&self.dir.join("devices.json"), &devices)?;
        Ok(true)
    }

    /// Record where the LAN server listens.
    pub fn write_server_info(&self, info: &ServerInfo) -> std::io::Result<()> {
        write_json(&self.dir.join("server.json"), info)
    }

    /// Where the LAN server listens, if running.
    pub fn server_info(&self) -> Option<ServerInfo> {
        std::fs::read_to_string(self.dir.join("server.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
    }
}

/// The pairing key a person types on their phone: `CODE` plus the fingerprint's first [`KEY_FP_LEN`] hex
/// digits, grouped for reading: `K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3`.
pub fn pairing_key(code: &str, fingerprint: &str) -> String {
    let code = code.to_ascii_uppercase();
    let fp: String = fingerprint
        .chars()
        .take(KEY_FP_LEN)
        .collect::<String>()
        .to_ascii_uppercase();
    let groups: Vec<&str> = (0..fp.len())
        .step_by(4)
        .map(|i| &fp[i..(i + 4).min(fp.len())])
        .collect();
    let split = code.len().min(4);
    format!(
        "{}-{} · {}",
        &code[..split],
        &code[split..],
        groups.join(" ")
    )
}

/// Reads a typed pairing key back into its one-time code and fingerprint prefix (lower-case hex). Spaces,
/// dashes and dots are ignored, and so is case. `None` when it is not a code followed by 20 hex digits.
pub fn parse_pairing_key(key: &str) -> Option<(String, String)> {
    let clean: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase();
    if clean.len() != CODE_LEN + KEY_FP_LEN {
        return None;
    }
    let (code, fp) = clean.split_at(CODE_LEN);
    let code_ok = code.bytes().all(|b| ALPHABET.contains(&b));
    let fp_ok = fp.bytes().all(|b| b.is_ascii_hexdigit());
    (code_ok && fp_ok).then(|| (code.to_string(), fp.to_ascii_lowercase()))
}

/// Whether `fingerprint` (full hex) starts with the prefix from a pairing key.
pub fn fingerprint_matches(fingerprint: &str, prefix: &str) -> bool {
    prefix.len() == KEY_FP_LEN
        && fingerprint.len() >= KEY_FP_LEN
        && fingerprint[..KEY_FP_LEN].eq_ignore_ascii_case(prefix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_and_devices() {
        let dir = tempfile::tempdir().expect("tmp");
        let f = LanFiles::new(dir.path());
        let code = f.create_code(60).expect("code");
        assert_eq!(code.len(), CODE_LEN);
        assert!(code.bytes().all(|b| ALPHABET.contains(&b)));
        assert!(!f.consume_code("WRONG123"));
        assert!(f.consume_code(&code.to_lowercase()));
        assert!(!f.consume_code(&code), "one-time");
        let expired = f.create_code(-1).expect("code");
        assert!(!f.consume_code(&expired));
        f.add_device(&[1, 2, 3], "n-phone").expect("add");
        f.add_device(&[1, 2, 3], "n-phone").expect("add");
        assert_eq!(f.devices().len(), 1);
        assert!(f.is_paired(&[1, 2, 3]) && !f.is_paired(&[9]));
        assert!(!f.remove_device("ff").expect("rm"));
        assert!(f.remove_device("010203").expect("rm"));
        assert!(!f.is_paired(&[1, 2, 3]));
        let key = f.key().expect("key");
        assert_eq!(f.key().expect("key").public, key.public);
    }

    #[cfg(unix)]
    #[test]
    fn key_and_codes_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tmp");
        let f = LanFiles::new(dir.path());
        f.key().expect("key");
        f.create_code(60).expect("code");
        for name in ["identity.key", "pairing.json"] {
            let mode = std::fs::metadata(f.dir.join(name))
                .expect("meta")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
        // A key written readable by an older version is made private when it is next loaded.
        let path = f.dir.join("identity.key");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        let before = f.key().expect("key").public;
        assert_eq!(f.key().expect("key").public, before, "the same key");
        let mode = std::fs::metadata(&path).expect("meta").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn pairing_keys_round_trip() {
        let fp = "9f3a81c277e04b1da9c3ffeeddccbbaa99887766554433221100aabbccddeeff";
        let key = pairing_key("K7QM2XRD", fp);
        assert_eq!(key, "K7QM-2XRD · 9F3A 81C2 77E0 4B1D A9C3");
        let (code, prefix) = parse_pairing_key(&key).expect("parse");
        assert_eq!(code, "K7QM2XRD");
        assert_eq!(prefix, "9f3a81c277e04b1da9c3");
        assert!(fingerprint_matches(fp, &prefix));
        assert!(!fingerprint_matches(
            "0f3a81c277e04b1da9c3ffeeddccbbaa99887766554433221100aabbccddeeff",
            &prefix
        ));
        // Typed loosely: lower case, no separators.
        assert_eq!(
            parse_pairing_key("k7qm2xrd9f3a81c277e04b1da9c3"),
            Some(("K7QM2XRD".into(), prefix.clone()))
        );
        // Wrong length, a letter outside the code alphabet, a non-hex fingerprint.
        assert_eq!(parse_pairing_key("K7QM2XRD9F3A"), None);
        assert_eq!(parse_pairing_key("K7QM2XR09f3a81c277e04b1da9c3"), None);
        assert_eq!(parse_pairing_key("K7QM2XRD9f3a81c277e04b1da9cZ"), None);
    }
}
