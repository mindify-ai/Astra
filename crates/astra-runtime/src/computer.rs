//! The computer this runner node is linked to, for computer use (`astra_llm::computer`): a machine running an
//! NVIDIA NOCA computer controller, which Astra Agent may see and operate with its `computer` tool.
//!
//! The link is this node's own setting, made by whoever runs it. Nothing in a workspace (an agent entity, a
//! mission, a prompt) can name another computer or turn approvals off:
//!
//! | Setting                                         | Meaning                                                    |
//! | ----------------------------------------------- | ---------------------------------------------------------- |
//! | `ASTRA_COMPUTER_URL`                            | The controller's address, `https://<target>:8000`. Unset: no computer use. |
//! | `computer_token` (`ASTRA_SECRET_COMPUTER_TOKEN`) | Its bearer token (`noca vm credentials <vm-id>`).          |
//! | `ASTRA_COMPUTER_CA`                             | Path of the CA that signed its certificate, as PEM. Unset: the system's CAs. |
//! | `ASTRA_COMPUTER_AUTO=1`                         | An agent whose command policy is `auto` looks and acts without asking. Unset: a person approves the first look and every action. |

use astra_llm::ComputerConfig;

use crate::secrets::{SecretStore, names};

/// The controller's address.
pub const URL_ENV: &str = "ASTRA_COMPUTER_URL";
/// Path of the controller's CA certificate (PEM).
pub const CA_ENV: &str = "ASTRA_COMPUTER_CA";
/// `1`: agents on `auto` use the computer without asking.
pub const AUTO_ENV: &str = "ASTRA_COMPUTER_AUTO";

/// This node's link to a computer.
#[derive(Clone)]
pub struct ComputerLink {
    pub config: ComputerConfig,
    /// Whether an agent whose command policy is `auto` may use the computer without asking.
    pub auto: bool,
}

/// The link from this node's environment and secrets. `Ok(None)`: none is set up. Err: a sentence saying what
/// is missing.
pub fn link(secrets: &dyn SecretStore) -> Result<Option<ComputerLink>, String> {
    link_from(secrets, |name| std::env::var(name).ok())
}

fn link_from(
    secrets: &dyn SecretStore,
    env: impl Fn(&str) -> Option<String>,
) -> Result<Option<ComputerLink>, String> {
    let set = |name: &str| {
        env(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let Some(url) = set(URL_ENV) else {
        return Ok(None);
    };
    let token = secrets
        .get(names::COMPUTER_TOKEN)
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .ok_or(
            "no token for the linked computer on this runner node (ASTRA_SECRET_COMPUTER_TOKEN)",
        )?;
    let ca_pem = match set(CA_ENV) {
        None => None,
        Some(path) => Some(
            std::fs::read(&path)
                .map_err(|e| format!("the computer's CA file {path} could not be read: {e}"))?,
        ),
    };
    Ok(Some(ComputerLink {
        config: ComputerConfig { url, token, ca_pem },
        auto: set(AUTO_ENV).is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true")),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemorySecrets;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn no_address_is_no_computer() {
        let secrets = MemorySecrets::new();
        secrets.set(names::COMPUTER_TOKEN, "t").expect("set");
        assert!(link_from(&secrets, env(&[])).expect("ok").is_none());
        assert!(
            link_from(&secrets, env(&[(URL_ENV, "  ")]))
                .expect("ok")
                .is_none()
        );
    }

    #[test]
    fn an_address_needs_a_token_and_a_readable_ca() {
        let secrets = MemorySecrets::new();
        let url = (URL_ENV, "https://desktop-1:8000");
        assert!(link_from(&secrets, env(&[url])).is_err());
        secrets.set(names::COMPUTER_TOKEN, " t \n").expect("set");
        let link = link_from(&secrets, env(&[url])).expect("ok").expect("link");
        assert_eq!(link.config.token, "t");
        assert!(link.config.ca_pem.is_none());
        // Asking is the default; only this node's own setting turns it off.
        assert!(!link.auto);
        assert!(
            link_from(&secrets, env(&[url, (AUTO_ENV, "1")]))
                .expect("ok")
                .expect("link")
                .auto
        );
        assert!(link_from(&secrets, env(&[url, (CA_ENV, "/nonexistent/ca.pem")])).is_err());
        let dir = tempfile::tempdir().expect("tmp");
        let ca = dir.path().join("ca.pem");
        std::fs::write(&ca, "pem").expect("write");
        let ca = ca.to_string_lossy().into_owned();
        let link = link_from(&secrets, env(&[url, (CA_ENV, &ca)]))
            .expect("ok")
            .expect("link");
        assert_eq!(link.config.ca_pem.as_deref(), Some(&b"pem"[..]));
    }
}
