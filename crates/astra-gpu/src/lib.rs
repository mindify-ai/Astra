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
    /// The price of one unit here, when it differs by region (Glows.AI); `None` means the offer's price.
    #[serde(default)]
    pub price_cents_per_hour: Option<u32>,
    /// How many units are free here now, when the provider says (Glows.AI).
    #[serde(default)]
    pub available_units: Option<u32>,
}

impl Region {
    /// A region the provider says nothing more about than its name.
    pub fn named(id: impl Into<String>, name: impl Into<String>) -> Region {
        Region {
            id: id.into(),
            name: name.into(),
            price_cents_per_hour: None,
            available_units: None,
        }
    }
}

/// What a machine is built around (`GpuMachineKind`). Only Glows.AI rents anything but GPUs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MachineKind {
    #[default]
    Gpu,
    /// A share of a GPU.
    Vgpu,
    Npu,
    /// No accelerator: `gpu` names the CPU and `gpu_count` is 0.
    Cpu,
}

/// How a machine runs (`GpuRuntime`): Lambda and Google Cloud rent virtual machines, Glows.AI both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Runtime {
    Container,
    Vm,
}

/// More CPU, memory or disk on top of a machine, for a price (`GpuExtra`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Extra {
    /// Opaque: pass it back as [`Launch::extra_id`].
    pub id: String,
    pub vcpus: u32,
    pub memory_gib: u32,
    pub storage_gib: u32,
    pub price_cents_per_hour: Option<u32>,
}

/// A machine you can rent (`GpuOffer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub provider: Provider,
    /// Opaque: pass it back in a [`Launch`].
    pub id: String,
    pub kind: MachineKind,
    /// The accelerator (or, for a CPU machine, the processor), as the provider names it.
    pub gpu: String,
    pub gpu_count: u32,
    pub vcpus: u32,
    pub memory_gib: u32,
    pub storage_gib: Option<u32>,
    /// The cheapest price for one unit where it can be launched now.
    pub price_cents_per_hour: Option<u32>,
    /// The image the machine boots, when the offer is tied to one (Glows.AI).
    pub image: Option<String>,
    /// Empty: nowhere to launch it at the moment.
    pub regions: Vec<Region>,
    /// Never empty.
    pub runtimes: Vec<Runtime>,
    /// The most units one launch may ask for: 1 where a machine is a fixed size.
    pub max_units: u32,
    pub extras: Vec<Extra>,
}

/// What a machine boots: an image, or a snapshot of an earlier machine (`GpuSourceKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    Image,
    Snapshot,
}

/// The image or snapshot a machine boots (`GpuSource`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub kind: SourceKind,
    pub id: String,
}

/// An image or snapshot you can boot (`GpuImage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub kind: SourceKind,
    pub id: String,
    pub name: String,
    /// Yours: you added it (and may remove it), or it is a snapshot of your machine.
    pub owned: bool,
    /// RFC 3339.
    pub created_at: Option<String>,
    /// More about it: a snapshot's size and the machine it came from.
    pub detail: Option<String>,
}

/// What to list offers for (`GpuOfferQuery`). Glows.AI lists the machines that can boot the image.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OfferQuery {
    pub kind: MachineKind,
    /// `None`: the provider's default (a CUDA image on Glows.AI).
    pub source: Option<Source>,
}

/// A request to rent a machine (`GpuLaunch`). Everything after `name` is optional, and only Glows.AI takes
/// anything but the defaults.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub provider: Provider,
    pub offer_id: String,
    pub region: String,
    /// See [`valid_name`].
    pub name: String,
    /// `None`: the image the offers were listed for by default.
    #[serde(default)]
    pub source: Option<Source>,
    /// How many of the offer's units; 0 reads as 1.
    #[serde(default = "one")]
    pub units: u32,
    #[serde(default)]
    pub extra_id: Option<String>,
    /// `None`: the provider's default (a container on Glows.AI).
    #[serde(default)]
    pub runtime: Option<Runtime>,
    /// What the machine runs when it starts, instead of the image's own command.
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub env: Vec<EnvVar>,
    /// Ports served over HTTP that the provider should make reachable (a notebook, TensorBoard).
    #[serde(default)]
    pub http_ports: Vec<u16>,
}

fn one() -> u32 {
    1
}

impl Launch {
    /// A plain request: one unit, and the provider's defaults for everything else.
    pub fn basic(
        provider: Provider,
        offer_id: impl Into<String>,
        region: impl Into<String>,
        name: impl Into<String>,
    ) -> Launch {
        Launch {
            provider,
            offer_id: offer_id.into(),
            region: region.into(),
            name: name.into(),
            source: None,
            units: 1,
            extra_id: None,
            runtime: None,
            command: None,
            env: Vec::new(),
            http_ports: Vec::new(),
        }
    }

    /// Whether it asks for anything a fixed-size virtual machine cannot do (Lambda, Google Cloud).
    fn has_options(&self) -> bool {
        self.source.is_some()
            || self.units > 1
            || self.extra_id.is_some()
            || self.runtime == Some(Runtime::Container)
            || self
                .command
                .as_deref()
                .is_some_and(|c| !c.trim().is_empty())
            || !self.env.is_empty()
            || !self.http_ports.is_empty()
    }
}

/// An environment variable for a machine (`GpuEnvVar`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

/// The longest start command and environment Glows.AI accepts, and the most HTTP ports Astra asks for.
pub const MAX_COMMAND_CHARS: usize = 512;
pub const MAX_ENV_CHARS: usize = 512;
pub const MAX_HTTP_PORTS: usize = 8;

/// A variable name a shell accepts (`validEnvName` in `@astra/client`).
pub fn valid_env_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// A container image reference as a registry takes it: `registry/team/name:tag` or `name@sha256:…`, with no
/// spaces (`validImageLink` in `@astra/client`).
pub fn valid_image_link(link: &str) -> bool {
    let first = link.chars().next();
    (3..=512).contains(&link.len())
        && first.is_some_and(|c| c.is_ascii_alphanumeric())
        && link
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@'))
        && !link.contains("//")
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
    /// The machine's ports the provider publishes over the web, such as a streamed desktop's. Empty where the
    /// provider publishes none (reach those over SSH instead).
    #[serde(default)]
    pub web: Vec<WebAccess>,
}

/// A port on a machine that its provider publishes at a web address (`GpuWebAccess`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAccess {
    /// The port on the machine.
    pub port: u16,
    /// `https://…` (or `http://…`) where the provider serves it.
    pub url: String,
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
        "No SSH public key in ~/.ssh. Create one on the GPU compute screen, or run `ssh-keygen -t ed25519` in a terminal, then try again."
            .into(),
    ))
}

/// Creates an SSH key for someone who has none: `<home>/.ssh/id_ed25519` with no passphrase, made by the
/// system `ssh-keygen`, and returns it as [`public_key`] does. An existing key is never replaced: with any of
/// the keys [`public_key`] looks for already there, this is that key.
pub fn create_key(home: &Path) -> Result<(PathBuf, String)> {
    if let Ok(found) = public_key(home) {
        return Ok(found);
    }
    let dir = home.join(".ssh");
    let private = dir.join("id_ed25519");
    if private.exists() {
        // A private key without its `.pub`: leave it alone rather than write over it.
        return Err(GpuError::Invalid(
            "~/.ssh/id_ed25519 exists without its .pub file. Run `ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub` in a terminal, then try again.".into(),
        ));
    }
    let failed =
        |why: String| GpuError::Invalid(format!("The SSH key could not be created: {why}"));
    std::fs::create_dir_all(&dir).map_err(|e| failed(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let mut cmd = std::process::Command::new("ssh-keygen");
    cmd.args(["-q", "-t", "ed25519", "-N", "", "-C", "astra", "-f"])
        .arg(&private)
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window flashing up.
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| {
        failed(format!(
            "ssh-keygen did not run ({e}). Install OpenSSH, then try again."
        ))
    })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(failed(
            stderr
                .lines()
                .last()
                .unwrap_or("ssh-keygen failed")
                .trim()
                .to_string(),
        ));
    }
    public_key(home)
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
    if let Some(command) = &launch.command {
        if command.chars().count() > MAX_COMMAND_CHARS {
            return Err(GpuError::Invalid(format!(
                "The start command is longer than {MAX_COMMAND_CHARS} characters."
            )));
        }
        if command.contains(['\n', '\r', '\0']) {
            return Err(GpuError::Invalid(
                "The start command must be one line.".into(),
            ));
        }
    }
    for var in &launch.env {
        if !valid_env_name(&var.name) {
            return Err(GpuError::Invalid(format!(
                "Not a variable name: {}",
                if var.name.is_empty() {
                    "(empty)"
                } else {
                    &var.name
                }
            )));
        }
        // `;` separates variables in what Glows.AI is sent, so a value cannot hold one.
        if var.value.contains([';', '\n', '\r', '\0']) {
            return Err(GpuError::Invalid(format!(
                "{} has a semicolon or a line break, which a value cannot hold.",
                var.name
            )));
        }
    }
    if launch.http_ports.len() > MAX_HTTP_PORTS {
        return Err(GpuError::Invalid(format!(
            "Expose at most {MAX_HTTP_PORTS} ports."
        )));
    }
    if let Some(port) = launch.http_ports.iter().find(|p| **p == 0 || **p == 22) {
        return Err(GpuError::Invalid(format!(
            "Port {port} cannot be exposed over HTTP: SSH uses 22, and 0 is not a port."
        )));
    }
    if launch.units > 64 {
        return Err(GpuError::Invalid(
            "Ask for at most 64 units at once.".into(),
        ));
    }
    if provider != Provider::Glows && launch.has_options() {
        return Err(GpuError::Invalid(format!(
            "{} rents fixed machines: it takes no image, units, extras, start command, variables or ports.",
            provider.name()
        )));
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
            kind: MachineKind::Gpu,
            gpu: "NVIDIA L4".into(),
            gpu_count: 1,
            vcpus: 8,
            memory_gib: 32,
            storage_gib: None,
            price_cents_per_hour: None,
            image: None,
            regions: vec![Region::named("us-central1-a", "us-central1-a")],
            runtimes: vec![Runtime::Vm],
            max_units: 1,
            extras: Vec::new(),
        };
        assert_eq!(
            serde_json::to_value(&offer).unwrap(),
            json!({
                "provider": "gcp",
                "id": "g2-standard-8",
                "kind": "gpu",
                "gpu": "NVIDIA L4",
                "gpuCount": 1,
                "vcpus": 8,
                "memoryGib": 32,
                "storageGib": null,
                "priceCentsPerHour": null,
                "image": null,
                "regions": [{
                    "id": "us-central1-a",
                    "name": "us-central1-a",
                    "priceCentsPerHour": null,
                    "availableUnits": null,
                }],
                "runtimes": ["vm"],
                "maxUnits": 1,
                "extras": [],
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
            web: Vec::new(),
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
                "web": [],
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
        // An older client sends only the first four fields: the rest are the defaults.
        assert_eq!(
            launch,
            Launch::basic(
                Provider::Glows,
                "img-1|NVIDIA GeForce RTX 4090",
                "TW-03",
                "astra-gpu"
            )
        );

        let launch: Launch = serde_json::from_value(json!({
            "provider": "glows",
            "offerId": "gpu|cnR4|NVIDIA GeForce RTX 4090",
            "region": "TW-03",
            "name": "astra-gpu",
            "source": { "kind": "snapshot", "id": "snap-1" },
            "units": 2,
            "extraId": "4:8192:0",
            "runtime": "vm",
            "command": "python train.py",
            "env": [{ "name": "WANDB_MODE", "value": "offline" }],
            "httpPorts": [8888, 6006],
        }))
        .unwrap();
        assert_eq!(
            launch.source,
            Some(Source {
                kind: SourceKind::Snapshot,
                id: "snap-1".into()
            })
        );
        assert_eq!(launch.units, 2);
        assert_eq!(launch.runtime, Some(Runtime::Vm));
        assert_eq!(launch.http_ports, [8888, 6006]);
        assert_eq!(launch.env[0].name, "WANDB_MODE");
    }

    #[test]
    fn launch_options_are_checked_before_anything_is_rented() {
        let base = Launch::basic(Provider::Glows, "gpu||RTX", "TW-03", "astra-gpu");
        assert!(check_launch(Provider::Glows, &base).is_ok());
        let with = |f: &dyn Fn(&mut Launch)| {
            let mut l = base.clone();
            f(&mut l);
            check_launch(Provider::Glows, &l).map_err(|e| e.to_string())
        };
        assert!(with(&|l| l.command = Some("a\nb".into())).is_err());
        assert!(with(&|l| l.command = Some("x".repeat(513))).is_err());
        assert!(with(&|l| l.command = Some("python train.py --epochs 3".into())).is_ok());
        let var = |n: &str, v: &str| EnvVar {
            name: n.into(),
            value: v.into(),
        };
        assert!(with(&|l| l.env = vec![var("1A", "x")]).is_err());
        assert!(with(&|l| l.env = vec![var("A", "x;rm")]).is_err());
        assert!(with(&|l| l.env = vec![var("HF_HOME", "/data/hf")]).is_ok());
        assert_eq!(
            with(&|l| l.http_ports = vec![22]).unwrap_err(),
            "Port 22 cannot be exposed over HTTP: SSH uses 22, and 0 is not a port."
        );
        assert!(with(&|l| l.http_ports = (8000..8009).collect()).is_err());
        assert!(with(&|l| l.units = 65).is_err());

        // Fixed machines take none of it.
        let mut lambda = Launch::basic(Provider::Lambda, "gpu_1x_a10", "us-west-1", "astra-gpu");
        assert!(check_launch(Provider::Lambda, &lambda).is_ok());
        lambda.units = 2;
        assert_eq!(
            check_launch(Provider::Lambda, &lambda)
                .unwrap_err()
                .to_string(),
            "Lambda rents fixed machines: it takes no image, units, extras, start command, variables or ports."
        );
        lambda.units = 1;
        lambda.runtime = Some(Runtime::Vm);
        assert!(check_launch(Provider::Lambda, &lambda).is_ok());
    }

    #[test]
    fn env_names_and_image_links_match_the_client() {
        // The same vectors as packages/client/test/gpu.test.ts.
        for ok in ["A", "_X", "HF_HOME", "cuda_visible_devices1"] {
            assert!(valid_env_name(ok), "{ok}");
        }
        for bad in ["", "1A", "A-B", "A B", "A=B"] {
            assert!(!valid_env_name(bad), "{bad:?}");
        }
        for ok in [
            "registry.example.com/team/runtime:cuda12.2",
            "pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
            "ghcr.io/org/img@sha256:abc123",
            "ubuntu",
        ] {
            assert!(valid_image_link(ok), "{ok}");
        }
        for bad in [
            "",
            "ab",
            "has space:1",
            "-flag",
            "https://registry/x",
            "a;b",
            "a\nb",
        ] {
            assert!(!valid_image_link(bad), "{bad:?}");
        }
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
    fn a_key_is_created_once_and_never_replaced() {
        if std::process::Command::new("ssh-keygen")
            .arg("-?")
            .output()
            .is_err()
        {
            return; // No OpenSSH here.
        }
        let home = tempfile::tempdir().unwrap();
        let (path, key) = create_key(home.path()).unwrap();
        assert_eq!(path, home.path().join(".ssh/id_ed25519.pub"));
        assert!(key.starts_with("ssh-ed25519 "), "{key}");
        key_parts(&key).unwrap();
        let private = std::fs::read(home.path().join(".ssh/id_ed25519")).unwrap();
        // Asking again changes nothing.
        assert_eq!(create_key(home.path()).unwrap(), (path, key));
        assert_eq!(
            std::fs::read(home.path().join(".ssh/id_ed25519")).unwrap(),
            private
        );

        // Another kind of key already there is the one used; none is made beside it.
        let other = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(other.path().join(".ssh")).unwrap();
        std::fs::write(
            other.path().join(".ssh/id_rsa.pub"),
            "ssh-rsa AAAAB3 me@laptop\n",
        )
        .unwrap();
        assert_eq!(
            create_key(other.path()).unwrap().1,
            "ssh-rsa AAAAB3 me@laptop"
        );
        assert!(!other.path().join(".ssh/id_ed25519").exists());

        // A private key that lost its `.pub` is not written over.
        let lone = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(lone.path().join(".ssh")).unwrap();
        std::fs::write(lone.path().join(".ssh/id_ed25519"), "private").unwrap();
        assert!(create_key(lone.path()).is_err());
        assert_eq!(
            std::fs::read(lone.path().join(".ssh/id_ed25519")).unwrap(),
            b"private"
        );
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
            kind: MachineKind::Gpu,
            gpu: String::new(),
            gpu_count: 1,
            vcpus: 1,
            memory_gib: 1,
            storage_gib: None,
            price_cents_per_hour: price,
            image: None,
            regions: Vec::new(),
            runtimes: vec![Runtime::Vm],
            max_units: 1,
            extras: Vec::new(),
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
