//! Cloud GPU machines as runner nodes: rent one from Lambda, Glows.AI or Google Cloud, and once it is running
//! the desktop app connects to it over SSH like any other remote host (`astra-remote`).
//!
//! - [`Lambda`] and [`Glows`] talk to the provider's REST API with a key the caller passes in. This crate
//!   never reads a keychain, and a key only ever goes into the `Authorization` header: never into a log line
//!   or an error. Requests go to the provider's own address, and a redirect is never followed.
//! - [`Gcloud`] runs your own `gcloud` command with its sign-in, so Astra holds no Google credential.
//!
//! The types here serialize to the JSON the webview reads (`packages/client/src/gpu.ts`): camelCase keys,
//! and a value the provider does not give is `null`, never left out.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

mod gcloud;
mod glows;
mod http;
mod lambda;

pub use gcloud::{Cli, Gcloud, SystemGcloud};
pub use glows::Glows;
pub use lambda::Lambda;

#[derive(Debug, thiserror::Error)]
pub enum GpuError {
    #[error("{} needs a key before Astra can use it.", .0.name())]
    NeedsKey(Provider),
    /// The provider's command line tool is missing or not signed in; the text says what to run.
    #[error("{0}")]
    NeedsCli(String),
    #[error("{0}")]
    Invalid(String),
    /// The provider's own message, for people.
    #[error("{0}")]
    Provider(String),
    /// The provider could not be reached, or answered with something that is not its API.
    #[error("{0}")]
    Http(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T, E = GpuError> = std::result::Result<T, E>;

/// Where a machine is rented (`GpuProvider` in `@astra/client`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    Lambda,
    Gcp,
    Glows,
}

impl Provider {
    /// How the provider reads to people.
    pub fn name(self) -> &'static str {
        match self {
            Provider::Lambda => "Lambda",
            Provider::Gcp => "Google Cloud",
            Provider::Glows => "Glows.AI",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderState {
    Ready,
    /// No key is saved.
    NeedsKey,
    /// The command line tool is missing or not signed in (Google Cloud).
    NeedsCli,
}

/// Whether Astra can use a provider now (`GpuProviderStatus`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub provider: Provider,
    pub state: ProviderState,
    /// The account or project in use, or what is missing.
    pub detail: Option<String>,
}

impl ProviderStatus {
    /// The status of a provider that signs in with a key: ready once one is saved.
    pub fn keyed(provider: Provider, has_key: bool) -> ProviderStatus {
        ProviderStatus {
            provider,
            state: if has_key {
                ProviderState::Ready
            } else {
                ProviderState::NeedsKey
            },
            detail: None,
        }
    }
}

/// Where a machine can be launched (`GpuRegion`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Region {
    /// What a launch is given: a region code, or a zone on Google Cloud.
    pub id: String,
    /// How it reads; the id when the provider gives no description.
    pub name: String,
}

/// A machine you can rent (`GpuOffer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub provider: Provider,
    /// Opaque: pass it back in a [`Launch`].
    pub id: String,
    pub gpu: String,
    pub gpu_count: u32,
    pub vcpus: u32,
    pub memory_gib: u32,
    pub storage_gib: Option<u32>,
    pub price_cents_per_hour: Option<u32>,
    /// The image the machine boots, when the offer is tied to one (Glows.AI).
    pub image: Option<String>,
    /// Empty: nowhere to launch it at the moment.
    pub regions: Vec<Region>,
}

/// A request to rent a machine (`GpuLaunch`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub provider: Provider,
    pub offer_id: String,
    pub region: String,
    /// See [`valid_name`].
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstanceState {
    Starting,
    Running,
    Stopping,
    Stopped,
    Error,
}

/// A rented machine (`GpuInstance`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub provider: Provider,
    pub id: String,
    pub name: String,
    pub state: InstanceState,
    pub gpu: String,
    pub gpu_count: u32,
    pub region: String,
    pub price_cents_per_hour: Option<u32>,
    /// `user@host[:port]`, once the machine is running and has an address.
    pub destination: Option<String>,
    /// The provider's own status word, or why it failed.
    pub detail: Option<String>,
    /// RFC 3339.
    pub created_at: Option<String>,
}

/// A name every provider accepts: 2 to 32 lowercase letters, digits and hyphens, starting with a letter and
/// not ending with a hyphen (`validGpuName` in `@astra/client`).
pub fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    (2..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && (b[b.len() - 1].is_ascii_lowercase() || b[b.len() - 1].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Your SSH public key: the first of `id_ed25519.pub`, `id_ecdsa.pub` and `id_rsa.pub` in `<home>/.ssh`, as
/// its path and its one line. The provider puts it on the machine so that `ssh` can sign in.
pub fn public_key(home: &Path) -> Result<(PathBuf, String)> {
    let dir = home.join(".ssh");
    for file in ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"] {
        let path = dir.join(file);
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        if let Some(line) = text.lines().map(str::trim).find(|l| !l.is_empty()) {
            return Ok((path, line.to_string()));
        }
    }
    Err(GpuError::Invalid(
        "No SSH public key in ~/.ssh. Run `ssh-keygen -t ed25519` in a terminal, then try again."
            .into(),
    ))
}

/// The key type and base64 body of an OpenSSH public key line, without its trailing comment. Neither part can
/// hold a space, a comma or a line break, so they are safe to put in a request or a `gcloud` argument.
pub(crate) fn key_parts(public_key: &str) -> Result<(&str, &str)> {
    let bad = || GpuError::Invalid("That is not an SSH public key.".into());
    let key = public_key.trim();
    if key.contains(['\n', '\r']) {
        return Err(bad());
    }
    let mut parts = key.split_ascii_whitespace();
    let (Some(kind), Some(body)) = (parts.next(), parts.next()) else {
        return Err(bad());
    };
    let kind_ok =
        (kind.starts_with("ssh-") || kind.starts_with("ecdsa-") || kind.starts_with("sk-"))
            && kind
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '@' | '.'));
    let body_ok = body
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='));
    if kind_ok && body_ok {
        Ok((kind, body))
    } else {
        Err(bad())
    }
}

/// What every provider checks before renting: the request is for it, and its name, offer and region are set.
pub(crate) fn check_launch(provider: Provider, launch: &Launch) -> Result<()> {
    if launch.provider != provider {
        return Err(GpuError::Invalid(format!(
            "That machine is not rented from {}.",
            provider.name()
        )));
    }
    if !valid_name(&launch.name) {
        return Err(GpuError::Invalid(format!(
            "Not a machine name: {}",
            if launch.name.is_empty() {
                "(empty)"
            } else {
                &launch.name
            }
        )));
    }
    if launch.offer_id.trim().is_empty() {
        return Err(GpuError::Invalid("Choose a machine type.".into()));
    }
    if launch.region.trim().is_empty() {
        return Err(GpuError::Invalid("Choose where to launch it.".into()));
    }
    Ok(())
}

/// Cheapest first; an offer with no price goes last.
pub(crate) fn sort_offers(offers: &mut [Offer]) {
    offers.sort_by(|a, b| {
        let key = |o: &Offer| (o.price_cents_per_hour.is_none(), o.price_cents_per_hour);
        key(a).cmp(&key(b)).then_with(|| a.id.cmp(&b.id))
    });
}

/// `user@host[:port]` as `astra-remote` accepts it, or `None` when the provider's values would not make one
/// (so an odd address is never handed to `ssh`).
pub(crate) fn destination(user: &str, host: &str, port: Option<u16>) -> Option<String> {
    let plain = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if !plain(user) || user.starts_with('-') || port == Some(0) {
        return None;
    }
    let host = if host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else if plain(host) {
        host.to_string()
    } else {
        return None;
    };
    Some(match port {
        Some(port) => format!("{user}@{host}:{port}"),
        None => format!("{user}@{host}"),
    })
}

/// The last `/` segment: Google Cloud names zones and machine types by URL.
pub(crate) fn last_segment(s: &str) -> &str {
    s.trim_end_matches('/').rsplit('/').next().unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_match_the_client() {
        // The same vectors as `validGpuName` in packages/client/test/gpu.test.ts.
        let longest = format!("a{}", "b".repeat(31));
        let too_long = format!("a{}", "b".repeat(32));
        for ok in ["ab", "astra-gpu", "a1", "train-01", longest.as_str()] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in [
            "",
            "a",
            "A1",
            "1a",
            "-a",
            "a-",
            "a_b",
            "a b",
            "a.b",
            too_long.as_str(),
            "a;b",
        ] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn an_offer_is_the_json_the_client_reads() {
        let offer = Offer {
            provider: Provider::Gcp,
            id: "g2-standard-8".into(),
            gpu: "NVIDIA L4".into(),
            gpu_count: 1,
            vcpus: 8,
            memory_gib: 32,
            storage_gib: None,
            price_cents_per_hour: None,
            image: None,
            regions: vec![Region {
                id: "us-central1-a".into(),
                name: "us-central1-a".into(),
            }],
        };
        assert_eq!(
            serde_json::to_value(&offer).unwrap(),
            json!({
                "provider": "gcp",
                "id": "g2-standard-8",
                "gpu": "NVIDIA L4",
                "gpuCount": 1,
                "vcpus": 8,
                "memoryGib": 32,
                "storageGib": null,
                "priceCentsPerHour": null,
                "image": null,
                "regions": [{ "id": "us-central1-a", "name": "us-central1-a" }],
            })
        );
    }

    #[test]
    fn an_instance_is_the_json_the_client_reads() {
        let mut instance = Instance {
            provider: Provider::Lambda,
            id: "i-1".into(),
            name: "astra-gpu".into(),
            state: InstanceState::Starting,
            gpu: "A10 (24 GB PCIe)".into(),
            gpu_count: 1,
            region: "us-west-1".into(),
            price_cents_per_hour: Some(75),
            destination: None,
            detail: Some("booting".into()),
            created_at: None,
        };
        assert_eq!(
            serde_json::to_value(&instance).unwrap(),
            json!({
                "provider": "lambda",
                "id": "i-1",
                "name": "astra-gpu",
                "state": "starting",
                "gpu": "A10 (24 GB PCIe)",
                "gpuCount": 1,
                "region": "us-west-1",
                "priceCentsPerHour": 75,
                "destination": null,
                "detail": "booting",
                "createdAt": null,
            })
        );
        instance.provider = Provider::Glows;
        instance.state = InstanceState::Running;
        instance.destination = Some("root@access.example.com:15692".into());
        instance.detail = None;
        instance.created_at = Some("2024-09-20T05:42:24Z".into());
        let v = serde_json::to_value(&instance).unwrap();
        assert_eq!(v["provider"], "glows");
        assert_eq!(v["state"], "running");
        assert_eq!(v["destination"], "root@access.example.com:15692");
        assert_eq!(v["detail"], json!(null));
        assert_eq!(v["createdAt"], "2024-09-20T05:42:24Z");
    }

    #[test]
    fn states_and_statuses_are_camel_case_strings() {
        assert_eq!(
            serde_json::to_value([
                InstanceState::Starting,
                InstanceState::Running,
                InstanceState::Stopping,
                InstanceState::Stopped,
                InstanceState::Error,
            ])
            .unwrap(),
            json!(["starting", "running", "stopping", "stopped", "error"])
        );
        assert_eq!(
            serde_json::to_value([
                ProviderStatus::keyed(Provider::Lambda, true),
                ProviderStatus::keyed(Provider::Glows, false),
                ProviderStatus {
                    provider: Provider::Gcp,
                    state: ProviderState::NeedsCli,
                    detail: Some("gcloud is not installed on this machine.".into()),
                },
            ])
            .unwrap(),
            json!([
                { "provider": "lambda", "state": "ready", "detail": null },
                { "provider": "glows", "state": "needsKey", "detail": null },
                { "provider": "gcp", "state": "needsCli", "detail": "gcloud is not installed on this machine." },
            ])
        );
    }

    #[test]
    fn a_launch_is_read_from_the_client() {
        let launch: Launch = serde_json::from_value(json!({
            "provider": "glows",
            "offerId": "img-1|NVIDIA GeForce RTX 4090",
            "region": "TW-03",
            "name": "astra-gpu",
        }))
        .unwrap();
        assert_eq!(
            launch,
            Launch {
                provider: Provider::Glows,
                offer_id: "img-1|NVIDIA GeForce RTX 4090".into(),
                region: "TW-03".into(),
                name: "astra-gpu".into(),
            }
        );
    }

    #[test]
    fn the_public_key_is_the_first_one_found() {
        let home = tempfile::tempdir().unwrap();
        let err = public_key(home.path()).unwrap_err();
        assert!(err.to_string().contains("ssh-keygen -t ed25519"), "{err}");

        let ssh = home.path().join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::write(ssh.join("id_rsa.pub"), "ssh-rsa AAAAB3 me@laptop\n").unwrap();
        // An empty file is skipped rather than handed to a provider.
        std::fs::write(ssh.join("id_ecdsa.pub"), "\n").unwrap();
        let (path, key) = public_key(home.path()).unwrap();
        assert_eq!(path, ssh.join("id_rsa.pub"));
        assert_eq!(key, "ssh-rsa AAAAB3 me@laptop");

        std::fs::write(
            ssh.join("id_ed25519.pub"),
            "  ssh-ed25519 AAAAC3 me@laptop  \n\n",
        )
        .unwrap();
        let (path, key) = public_key(home.path()).unwrap();
        assert_eq!(path, ssh.join("id_ed25519.pub"));
        assert_eq!(key, "ssh-ed25519 AAAAC3 me@laptop");
    }

    #[test]
    fn key_parts_drop_the_comment_and_refuse_odd_keys() {
        assert_eq!(
            key_parts("ssh-ed25519 AAAAC3+/= me@laptop, home\n").unwrap(),
            ("ssh-ed25519", "AAAAC3+/=")
        );
        assert_eq!(
            key_parts("sk-ssh-ed25519@openssh.com AAAA").unwrap(),
            ("sk-ssh-ed25519@openssh.com", "AAAA")
        );
        for bad in [
            "",
            "ssh-ed25519",
            "ssh-ed25519 AAAA,BBBB",
            "ssh-ed25519 AAAA\nssh-rsa BBBB",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "rsa AAAA",
        ] {
            assert!(key_parts(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn destinations_are_ones_ssh_is_given() {
        assert_eq!(
            destination("ubuntu", "1.2.3.4", None).as_deref(),
            Some("ubuntu@1.2.3.4")
        );
        assert_eq!(
            destination("root", "access.example.com", Some(15692)).as_deref(),
            Some("root@access.example.com:15692")
        );
        assert_eq!(
            destination("me", "fe80::1", Some(22)).as_deref(),
            Some("me@[fe80::1]:22")
        );
        assert_eq!(destination("", "host", None), None);
        assert_eq!(destination("-oProxyCommand=x", "host", None), None);
        assert_eq!(destination("me", "host;rm", None), None);
        assert_eq!(destination("me", "", None), None);
        assert_eq!(destination("me", "host", Some(0)), None);
    }

    #[test]
    fn offers_sort_cheapest_first_with_no_price_last() {
        let offer = |id: &str, price: Option<u32>| Offer {
            provider: Provider::Lambda,
            id: id.into(),
            gpu: String::new(),
            gpu_count: 1,
            vcpus: 1,
            memory_gib: 1,
            storage_gib: None,
            price_cents_per_hour: price,
            image: None,
            regions: Vec::new(),
        };
        let mut offers = vec![
            offer("none", None),
            offer("b", Some(50)),
            offer("dear", Some(900)),
            offer("a", Some(50)),
        ];
        sort_offers(&mut offers);
        let ids: Vec<&str> = offers.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "dear", "none"]);
    }
}
