//! Google Cloud, through your own `gcloud` command and its sign-in: Astra holds no Google credential, and a
//! machine is made in the project `gcloud` is set to. Behind a trait so the flow can be tested without it.
//!
//! Nothing goes through a shell: every value is its own argument, and names, zones and keys are checked
//! before `gcloud` is run.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use tokio::process::Command;

use crate::http::lenient;
use crate::{
    GpuError, Instance, InstanceState, Launch, MachineKind, Offer, Provider, ProviderState,
    ProviderStatus, Region, Result, Runtime, check_launch, destination, key_parts, last_segment,
};

/// Runs the provider's command line tool.
#[async_trait::async_trait]
pub trait Cli: Send + Sync + 'static {
    /// Runs it with `args` and returns what it printed. Fails with [`GpuError::NeedsCli`] when the tool is
    /// not installed, and with its own last words when it exits non-zero.
    async fn run(&self, args: &[String]) -> Result<String>;
}

/// The `gcloud` on this machine.
#[derive(Debug, Clone)]
pub struct SystemGcloud {
    /// The program to run; `None` finds `gcloud` on the `PATH`.
    pub program: Option<PathBuf>,
    /// How long one command may take (making a machine takes the longest).
    pub timeout: Duration,
}

impl Default for SystemGcloud {
    fn default() -> Self {
        SystemGcloud {
            program: None,
            timeout: Duration::from_secs(120),
        }
    }
}

/// Longest `gcloud` message shown to people.
const MESSAGE_CHARS: usize = 400;

/// What `gcloud` said went wrong: its last `ERROR:` and what follows, else its last line.
fn explain(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let text = match lines.iter().rposition(|l| l.starts_with("ERROR:")) {
        Some(at) => lines[at..].join(" "),
        None => lines
            .last()
            .copied()
            .unwrap_or("gcloud failed.")
            .to_string(),
    };
    let text = text.strip_prefix("ERROR:").unwrap_or(&text).trim();
    match text.char_indices().nth(MESSAGE_CHARS) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

#[async_trait::async_trait]
impl Cli for SystemGcloud {
    async fn run(&self, args: &[String]) -> Result<String> {
        let program = match &self.program {
            Some(program) => program.clone(),
            // On Windows this finds `gcloud.cmd`.
            None => which::which("gcloud").map_err(|_| {
                GpuError::NeedsCli("gcloud is not installed on this machine.".into())
            })?,
        };
        let mut cmd = Command::new(program);
        cmd.args(args)
            // There is no terminal to answer a prompt.
            .env("CLOUDSDK_CORE_DISABLE_PROMPTS", "1")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            // No console window flashing up for each gcloud run.
            cmd.creation_flags(0x0800_0000);
        }
        let out = tokio::time::timeout(self.timeout, cmd.output())
            .await
            .map_err(|_| GpuError::Provider("gcloud did not answer in time.".into()))?
            .map_err(|e| GpuError::Provider(format!("Could not run gcloud: {e}")))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(GpuError::Provider(explain(&String::from_utf8_lossy(
                &out.stderr,
            ))))
        }
    }
}

/// A GPU machine shape Astra knows how to make.
struct Shape {
    /// The offer id.
    id: &'static str,
    machine_type: &'static str,
    /// The accelerator type, as `gcloud compute accelerator-types list` names it.
    accelerator: &'static str,
    /// Whether the GPU is attached with `--accelerator` (N1) or comes with the machine type.
    attach: bool,
    gpu: &'static str,
    vcpus: u32,
    memory_gib: u32,
}

/// One GPU each, smallest first. Google's prices are not available through `gcloud`, so offers carry none.
const SHAPES: &[Shape] = &[
    Shape {
        id: "g2-standard-8",
        machine_type: "g2-standard-8",
        accelerator: "nvidia-l4",
        attach: false,
        gpu: "NVIDIA L4",
        vcpus: 8,
        memory_gib: 32,
    },
    Shape {
        id: "n1-standard-8+nvidia-tesla-t4",
        machine_type: "n1-standard-8",
        accelerator: "nvidia-tesla-t4",
        attach: true,
        gpu: "NVIDIA T4",
        vcpus: 8,
        memory_gib: 30,
    },
    Shape {
        id: "a2-highgpu-1g",
        machine_type: "a2-highgpu-1g",
        accelerator: "nvidia-tesla-a100",
        attach: false,
        gpu: "NVIDIA A100 40GB",
        vcpus: 12,
        memory_gib: 85,
    },
    Shape {
        id: "a2-ultragpu-1g",
        machine_type: "a2-ultragpu-1g",
        accelerator: "nvidia-a100-80gb",
        attach: false,
        gpu: "NVIDIA A100 80GB",
        vcpus: 12,
        memory_gib: 170,
    },
    Shape {
        id: "a3-highgpu-1g",
        machine_type: "a3-highgpu-1g",
        accelerator: "nvidia-h100-80gb",
        attach: false,
        gpu: "NVIDIA H100 80GB",
        vcpus: 26,
        memory_gib: 234,
    },
];

/// The image a machine boots: Google's Deep Learning VM base image with CUDA and the NVIDIA driver already
/// installed. The family name carries the CUDA and driver versions, so it goes stale: check
/// `gcloud compute images list --project=deeplearning-platform-release` when a launch says it is not found.
const IMAGE_FAMILY: &str = "common-cu129-ubuntu-2204-nvidia-580";
const IMAGE_PROJECT: &str = "deeplearning-platform-release";

/// Room for the image, a checkout and a few model weights.
const BOOT_DISK: &str = "200GB";

/// The label that marks a machine as one Astra made; the list shows only these.
const LABEL: &str = "astra=gpu";
const LABEL_KEY: &str = "astra";
const LABEL_VALUE: &str = "gpu";

const STOPPED_DETAIL: &str = "Stopped; the disk is still billed until you terminate it.";

#[derive(Deserialize, Default)]
#[serde(default)]
struct Config {
    core: Core,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Core {
    account: Option<String>,
    project: Option<String>,
}

/// The labels of a machine, as `describe --format=json(labels)` prints them.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Labelled {
    #[serde(deserialize_with = "lenient::or_default")]
    labels: std::collections::BTreeMap<String, String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AcceleratorType {
    name: String,
    zone: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Vm {
    name: String,
    zone: String,
    status: String,
    creation_timestamp: Option<String>,
    machine_type: String,
    #[serde(deserialize_with = "lenient::or_default")]
    guest_accelerators: Vec<GuestAccelerator>,
    #[serde(deserialize_with = "lenient::or_default")]
    network_interfaces: Vec<NetworkInterface>,
    #[serde(deserialize_with = "lenient::or_default")]
    metadata: Metadata,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct GuestAccelerator {
    accelerator_type: String,
    accelerator_count: u32,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct NetworkInterface {
    #[serde(deserialize_with = "lenient::or_default")]
    access_configs: Vec<AccessConfig>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AccessConfig {
    #[serde(rename = "natIP")]
    nat_ip: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Metadata {
    #[serde(deserialize_with = "lenient::or_default")]
    items: Vec<MetadataItem>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MetadataItem {
    key: String,
    value: String,
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| (*p).to_string()).collect()
}

/// A zone as it is put after `--zone=`.
fn valid_zone(zone: &str) -> bool {
    !zone.is_empty()
        && zone
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A Compute Engine instance name: a lowercase letter, then up to 62 letters, digits and hyphens, not ending
/// with a hyphen. Wider than [`crate::valid_name`], for a machine you labelled yourself.
fn valid_instance_name(name: &str) -> bool {
    let b = name.as_bytes();
    (1..=63).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b[b.len() - 1] != b'-'
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// A Linux user name made from the local one, for the `ssh-keys` entry: `[a-z_][a-z0-9_-]*`, or `astra`
/// when nothing of the name is left.
fn ssh_user(local: &str) -> String {
    let user: String = local
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-'))
        .skip_while(|c| !(c.is_ascii_lowercase() || *c == '_'))
        .take(32)
        .collect();
    if user.is_empty() {
        "astra".into()
    } else {
        user
    }
}

/// The user the machine lets in: the first one in its `ssh-keys` metadata (`user:ssh-ed25519 …`).
fn metadata_user(vm: &Vm) -> Option<&str> {
    let keys = vm.metadata.items.iter().find(|i| i.key == "ssh-keys")?;
    let (user, _) = keys.value.lines().next()?.split_once(':')?;
    let user = user.trim();
    (!user.is_empty()).then_some(user)
}

/// The GPU model and count of a machine, from the table when it is one of Astra's shapes.
fn gpu_of(machine_type: &str, accelerators: &[GuestAccelerator]) -> (String, u32) {
    let accelerator = accelerators.first();
    let accelerator_name = accelerator.map(|a| last_segment(&a.accelerator_type));
    let count = accelerator.map_or(0, |a| a.accelerator_count);
    let shape = SHAPES
        .iter()
        .find(|s| {
            s.machine_type == machine_type && (!s.attach || accelerator_name == Some(s.accelerator))
        })
        .or_else(|| {
            SHAPES
                .iter()
                .find(|s| accelerator_name == Some(s.accelerator))
        });
    match (shape, accelerator_name) {
        (Some(shape), _) => (shape.gpu.to_string(), count.max(1)),
        (None, Some(name)) if !name.is_empty() => (name.to_string(), count.max(1)),
        _ => (machine_type.to_string(), 0),
    }
}

fn to_instance(vm: Vm, fallback_user: &str) -> Instance {
    let zone = last_segment(&vm.zone).to_string();
    let (state, detail) = match vm.status.as_str() {
        "PROVISIONING" | "STAGING" => (InstanceState::Starting, Some(vm.status.clone())),
        "RUNNING" => (InstanceState::Running, None),
        "STOPPING" | "SUSPENDING" => (InstanceState::Stopping, Some(vm.status.clone())),
        // A stopped machine still exists on Google Cloud, so it stays in the list.
        "TERMINATED" | "SUSPENDED" => (InstanceState::Stopped, Some(STOPPED_DETAIL.to_string())),
        // `REPAIRING`, and any status added later.
        other => (
            InstanceState::Error,
            (!other.is_empty()).then(|| other.to_string()),
        ),
    };
    let address = vm
        .network_interfaces
        .iter()
        .flat_map(|n| &n.access_configs)
        .find_map(|a| a.nat_ip.as_deref().filter(|ip| !ip.is_empty()));
    let destination = address
        .filter(|_| state == InstanceState::Running)
        .and_then(|ip| destination(metadata_user(&vm).unwrap_or(fallback_user), ip, None));
    let (gpu, gpu_count) = gpu_of(last_segment(&vm.machine_type), &vm.guest_accelerators);
    Instance {
        provider: Provider::Gcp,
        id: format!("{zone}/{}", vm.name),
        name: vm.name,
        state,
        gpu,
        gpu_count,
        region: zone,
        price_cents_per_hour: None,
        destination,
        detail,
        created_at: vm.creation_timestamp.filter(|t| !t.is_empty()),
        web: Vec::new(),
    }
}

/// Google Cloud, through `gcloud`.
#[derive(Debug, Clone, Default)]
pub struct Gcloud<C: Cli = SystemGcloud> {
    cli: C,
}

impl Gcloud<SystemGcloud> {
    /// The `gcloud` on this machine, with its own sign-in and project.
    pub fn new() -> Gcloud<SystemGcloud> {
        Gcloud::default()
    }
}

impl<C: Cli> Gcloud<C> {
    pub fn with_cli(cli: C) -> Gcloud<C> {
        Gcloud { cli }
    }

    /// Whether `gcloud` is installed, signed in and set to a project. Ready names the project.
    pub async fn status(&self) -> ProviderStatus {
        let status = |state, detail: String| ProviderStatus {
            provider: Provider::Gcp,
            state,
            detail: Some(detail),
        };
        let out = match self
            .cli
            .run(&args(&["config", "list", "--format=json"]))
            .await
        {
            Ok(out) => out,
            Err(e) => return status(ProviderState::NeedsCli, e.to_string()),
        };
        let core = serde_json::from_str::<Config>(&out)
            .unwrap_or_default()
            .core;
        let set = |v: Option<String>| v.map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        if set(core.account).is_none() {
            return status(
                ProviderState::NeedsCli,
                "Run `gcloud auth login` in a terminal.".into(),
            );
        }
        match set(core.project) {
            Some(project) => status(ProviderState::Ready, project),
            None => status(
                ProviderState::NeedsCli,
                "Run `gcloud config set project <id>` in a terminal.".into(),
            ),
        }
    }

    /// The GPU machine shapes Astra can make, smallest first, each with the zones that have its GPU type.
    ///
    /// A zone listed here is one where the GPU type exists, not one with a free machine right now: `gcloud`
    /// cannot say that, so a launch can still fail for lack of capacity or quota.
    pub async fn offers(&self) -> Result<Vec<Offer>> {
        let out = self
            .cli
            .run(&args(&[
                "compute",
                "accelerator-types",
                "list",
                "--format=json(name,zone)",
            ]))
            .await?;
        let types: Vec<AcceleratorType> = serde_json::from_str(&out).map_err(|_| {
            GpuError::Provider("gcloud sent an answer Astra could not read.".into())
        })?;
        Ok(SHAPES
            .iter()
            .map(|shape| {
                let mut zones: Vec<&str> = types
                    .iter()
                    .filter(|t| t.name == shape.accelerator)
                    .map(|t| last_segment(&t.zone))
                    .filter(|zone| valid_zone(zone))
                    .collect();
                zones.sort_unstable();
                zones.dedup();
                Offer {
                    provider: Provider::Gcp,
                    id: shape.id.into(),
                    kind: MachineKind::Gpu,
                    gpu: shape.gpu.into(),
                    gpu_count: 1,
                    vcpus: shape.vcpus,
                    memory_gib: shape.memory_gib,
                    storage_gib: None,
                    price_cents_per_hour: None,
                    image: None,
                    regions: zones
                        .into_iter()
                        .map(|zone| Region::named(zone, zone))
                        .collect(),
                    runtimes: vec![Runtime::Vm],
                    max_units: 1,
                    extras: Vec::new(),
                }
            })
            .collect())
    }

    /// The machines Astra made in the current project (the ones labelled `astra=gpu`). `user` is the local
    /// user name, used for a machine whose metadata does not say who it lets in.
    pub async fn instances(&self, user: &str) -> Result<Vec<Instance>> {
        let out = self
            .cli
            .run(&args(&[
                "compute",
                "instances",
                "list",
                &format!("--filter=labels.{LABEL}"),
                "--format=json",
            ]))
            .await?;
        let vms: Vec<Vm> = serde_json::from_str(&out).map_err(|_| {
            GpuError::Provider("gcloud sent an answer Astra could not read.".into())
        })?;
        let user = ssh_user(user);
        Ok(vms
            .into_iter()
            .filter(|vm| !vm.name.is_empty())
            .map(|vm| to_instance(vm, &user))
            .collect())
    }

    /// Makes a machine in the zone `launch.region` that lets `public_key` (one line, as in
    /// `~/.ssh/id_ed25519.pub`) in as the local `user`. It bills from now.
    pub async fn launch(&self, launch: &Launch, user: &str, public_key: &str) -> Result<Instance> {
        check_launch(Provider::Gcp, launch)?;
        if !valid_zone(&launch.region) {
            return Err(GpuError::Invalid(format!(
                "Not a Google Cloud zone: {}",
                launch.region
            )));
        }
        let shape = SHAPES
            .iter()
            .find(|s| s.id == launch.offer_id)
            .ok_or_else(|| {
                GpuError::Invalid(format!("Unknown machine type: {}", launch.offer_id))
            })?;
        // Without its comment the key is two words with no comma, so `--metadata` (which splits on commas)
        // reads it as one value.
        let (kind, body) = key_parts(public_key)?;
        let user = ssh_user(user);

        let mut argv = args(&["compute", "instances", "create", &launch.name]);
        argv.push(format!("--zone={}", launch.region));
        argv.push(format!("--machine-type={}", shape.machine_type));
        if shape.attach {
            argv.push(format!("--accelerator=type={},count=1", shape.accelerator));
        }
        // A machine with a GPU cannot be moved while it runs, so Google requires this.
        argv.push("--maintenance-policy=TERMINATE".into());
        argv.push(format!("--image-family={IMAGE_FAMILY}"));
        argv.push(format!("--image-project={IMAGE_PROJECT}"));
        argv.push(format!("--boot-disk-size={BOOT_DISK}"));
        argv.push(format!("--labels={LABEL}"));
        // Deep Learning VM images install the NVIDIA driver on first boot when this is set; otherwise the
        // first sign-in asks whether to.
        argv.push(format!(
            "--metadata=install-nvidia-driver=True,ssh-keys={user}:{kind} {body}"
        ));
        argv.push("--format=json".into());

        let out = self.cli.run(&argv).await?;
        // The machine exists by now, so an answer that cannot be read must not look like a failed launch.
        let made = serde_json::from_str::<Vec<Vm>>(&out)
            .ok()
            .and_then(|vms| vms.into_iter().find(|vm| !vm.name.is_empty()));
        Ok(match made {
            Some(vm) => to_instance(vm, &user),
            None => Instance {
                provider: Provider::Gcp,
                id: format!("{}/{}", launch.region, launch.name),
                name: launch.name.clone(),
                state: InstanceState::Starting,
                gpu: shape.gpu.into(),
                gpu_count: 1,
                region: launch.region.clone(),
                price_cents_per_hour: None,
                destination: None,
                detail: Some("PROVISIONING".into()),
                created_at: None,
                web: Vec::new(),
            },
        })
    }

    /// Deletes a machine and its disk for good. `id` is `<zone>/<name>`, as [`Instance::id`] gives it.
    pub async fn terminate(&self, id: &str) -> Result<()> {
        let (zone, name) = id
            .split_once('/')
            .filter(|(zone, name)| valid_zone(zone) && valid_instance_name(name))
            .ok_or_else(|| GpuError::Invalid(format!("Not a Google Cloud machine id: {id}")))?;
        // Deleting is for good, so it is only done to a machine that carries Astra's label: the ones the list
        // shows. Any other machine in the project is left alone, whatever asked.
        let described = self
            .cli
            .run(&[
                "compute".to_string(),
                "instances".into(),
                "describe".into(),
                name.into(),
                format!("--zone={zone}"),
                "--format=json(labels)".into(),
            ])
            .await?;
        let labelled = serde_json::from_str::<Labelled>(&described)
            .is_ok_and(|vm| vm.labels.get(LABEL_KEY).map(String::as_str) == Some(LABEL_VALUE));
        if !labelled {
            return Err(GpuError::Invalid(format!(
                "{name} is not a machine Astra made (it has no {LABEL} label), so Astra will not delete it."
            )));
        }
        let argv = vec![
            "compute".to_string(),
            "instances".into(),
            "delete".into(),
            name.into(),
            format!("--zone={zone}"),
            "--quiet".into(),
        ];
        self.cli.run(&argv).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use serde_json::json;

    const PUBLIC_KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H me@laptop, home";

    /// A machine as the list tests compare it: name, state, GPU, destination, detail.
    type Row<'a> = (
        &'a str,
        InstanceState,
        &'a str,
        Option<&'a str>,
        Option<&'a str>,
    );

    /// A `gcloud` that records what it was asked and answers from a script.
    #[derive(Clone, Default)]
    struct FakeCli {
        calls: Arc<Mutex<Vec<Vec<String>>>>,
        answers: Arc<Mutex<VecDeque<Result<String>>>>,
    }

    impl FakeCli {
        fn answering(answers: Vec<Result<String>>) -> FakeCli {
            FakeCli {
                calls: Arc::default(),
                answers: Arc::new(Mutex::new(answers.into())),
            }
        }

        fn calls(&self) -> Vec<Vec<String>> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl Cli for FakeCli {
        async fn run(&self, args: &[String]) -> Result<String> {
            self.calls.lock().unwrap().push(args.to_vec());
            self.answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(GpuError::Provider("no answer scripted".into())))
        }
    }

    fn gcloud(answers: Vec<Result<String>>) -> (Gcloud<FakeCli>, FakeCli) {
        let cli = FakeCli::answering(answers);
        (Gcloud::with_cli(cli.clone()), cli)
    }

    fn launch(offer: &str) -> Launch {
        Launch::basic(Provider::Gcp, offer, "us-central1-a", "astra-gpu")
    }

    fn vm(name: &str, status: &str, ip: Option<&str>) -> serde_json::Value {
        json!({
            "name": name,
            "id": "1234567890123456789",
            "zone": "https://www.googleapis.com/compute/v1/projects/p/zones/us-central1-a",
            "status": status,
            "creationTimestamp": "2026-01-02T03:04:05.678-08:00",
            "machineType": "https://www.googleapis.com/compute/v1/projects/p/zones/us-central1-a/machineTypes/g2-standard-8",
            "guestAccelerators": [{
                "acceleratorType": "https://www.googleapis.com/compute/v1/projects/p/zones/us-central1-a/acceleratorTypes/nvidia-l4",
                "acceleratorCount": 1,
            }],
            "networkInterfaces": [{
                "name": "nic0",
                "networkIP": "10.128.0.2",
                "accessConfigs": [{ "name": "external-nat", "natIP": ip, "type": "ONE_TO_ONE_NAT" }],
            }],
            "labels": { "astra": "gpu" },
            "metadata": { "items": [{ "key": "ssh-keys", "value": "me:ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H" }] },
        })
    }

    #[tokio::test]
    async fn status_says_what_is_missing() {
        let state = async |answer: Result<String>| {
            let (gcloud, cli) = gcloud(vec![answer]);
            let status = gcloud.status().await;
            assert_eq!(
                cli.calls(),
                vec![args(&["config", "list", "--format=json"])]
            );
            assert_eq!(status.provider, Provider::Gcp);
            (status.state, status.detail.unwrap())
        };
        assert_eq!(
            state(Err(GpuError::NeedsCli(
                "gcloud is not installed on this machine.".into()
            )))
            .await,
            (
                ProviderState::NeedsCli,
                "gcloud is not installed on this machine.".into()
            )
        );
        assert_eq!(
            state(Ok(
                json!({ "core": { "project": "my-project" } }).to_string()
            ))
            .await,
            (
                ProviderState::NeedsCli,
                "Run `gcloud auth login` in a terminal.".into()
            )
        );
        assert_eq!(
            state(Ok(
                json!({ "core": { "account": "me@example.com" } }).to_string()
            ))
            .await,
            (
                ProviderState::NeedsCli,
                "Run `gcloud config set project <id>` in a terminal.".into()
            )
        );
        assert_eq!(
            state(Ok("{}".into())).await,
            (
                ProviderState::NeedsCli,
                "Run `gcloud auth login` in a terminal.".into()
            )
        );
        assert_eq!(
            state(Ok(json!({
                "compute": { "zone": "us-central1-a" },
                "core": { "account": "me@example.com", "project": "my-project" },
            })
            .to_string()))
            .await,
            (ProviderState::Ready, "my-project".into())
        );
    }

    #[tokio::test]
    async fn offers_list_the_zones_with_each_gpu_type() {
        let zone = |z: &str| format!("https://www.googleapis.com/compute/v1/projects/p/zones/{z}");
        let (gcloud, cli) = gcloud(vec![Ok(json!([
            { "name": "nvidia-l4", "zone": zone("us-central1-b") },
            { "name": "nvidia-l4", "zone": "asia-east1-a" },
            { "name": "nvidia-l4", "zone": zone("us-central1-b") },
            { "name": "nvidia-l4-vws", "zone": zone("europe-west4-a") },
            { "name": "nvidia-tesla-t4", "zone": zone("us-west1-b") },
            { "name": "nvidia-h100-80gb", "zone": zone("us-central1-a") },
        ])
        .to_string())]);

        let offers = gcloud.offers().await.unwrap();
        assert_eq!(
            cli.calls(),
            vec![args(&[
                "compute",
                "accelerator-types",
                "list",
                "--format=json(name,zone)"
            ])]
        );
        let seen: Vec<(&str, &str, u32, u32, Vec<&str>)> = offers
            .iter()
            .map(|o| {
                (
                    o.id.as_str(),
                    o.gpu.as_str(),
                    o.vcpus,
                    o.memory_gib,
                    o.regions.iter().map(|r| r.id.as_str()).collect(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            vec![
                (
                    "g2-standard-8",
                    "NVIDIA L4",
                    8,
                    32,
                    vec!["asia-east1-a", "us-central1-b"]
                ),
                (
                    "n1-standard-8+nvidia-tesla-t4",
                    "NVIDIA T4",
                    8,
                    30,
                    vec!["us-west1-b"]
                ),
                ("a2-highgpu-1g", "NVIDIA A100 40GB", 12, 85, vec![]),
                ("a2-ultragpu-1g", "NVIDIA A100 80GB", 12, 170, vec![]),
                (
                    "a3-highgpu-1g",
                    "NVIDIA H100 80GB",
                    26,
                    234,
                    vec!["us-central1-a"]
                ),
            ]
        );
        for offer in &offers {
            assert_eq!(offer.provider, Provider::Gcp);
            assert_eq!(offer.gpu_count, 1);
            assert_eq!(offer.price_cents_per_hour, None);
            assert_eq!(offer.storage_gib, None);
            assert_eq!(offer.image, None);
            assert!(offer.regions.iter().all(|r| r.id == r.name));
        }
    }

    #[tokio::test]
    async fn launch_runs_one_create_with_each_value_its_own_argument() {
        let (gcloud, cli) = gcloud(vec![Ok(
            json!([vm("astra-gpu", "PROVISIONING", None)]).to_string()
        )]);
        let launched = gcloud
            .launch(&launch("g2-standard-8"), "Me", PUBLIC_KEY)
            .await
            .unwrap();
        assert_eq!(
            cli.calls(),
            vec![args(&[
                "compute",
                "instances",
                "create",
                "astra-gpu",
                "--zone=us-central1-a",
                "--machine-type=g2-standard-8",
                "--maintenance-policy=TERMINATE",
                "--image-family=common-cu129-ubuntu-2204-nvidia-580",
                "--image-project=deeplearning-platform-release",
                "--boot-disk-size=200GB",
                "--labels=astra=gpu",
                "--metadata=install-nvidia-driver=True,ssh-keys=me:ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H",
                "--format=json",
            ])]
        );
        assert_eq!(
            launched,
            Instance {
                provider: Provider::Gcp,
                id: "us-central1-a/astra-gpu".into(),
                name: "astra-gpu".into(),
                state: InstanceState::Starting,
                gpu: "NVIDIA L4".into(),
                gpu_count: 1,
                region: "us-central1-a".into(),
                price_cents_per_hour: None,
                destination: None,
                detail: Some("PROVISIONING".into()),
                created_at: Some("2026-01-02T03:04:05.678-08:00".into()),
                web: Vec::new(),
            }
        );
    }

    #[tokio::test]
    async fn launch_attaches_the_gpu_to_an_n1_machine() {
        // An answer that is not JSON: the machine was still made.
        let (gcloud, cli) = gcloud(vec![Ok("Created.".into())]);
        let launched = gcloud
            .launch(&launch("n1-standard-8+nvidia-tesla-t4"), "", PUBLIC_KEY)
            .await
            .unwrap();
        assert_eq!(
            cli.calls(),
            vec![args(&[
                "compute",
                "instances",
                "create",
                "astra-gpu",
                "--zone=us-central1-a",
                "--machine-type=n1-standard-8",
                "--accelerator=type=nvidia-tesla-t4,count=1",
                "--maintenance-policy=TERMINATE",
                "--image-family=common-cu129-ubuntu-2204-nvidia-580",
                "--image-project=deeplearning-platform-release",
                "--boot-disk-size=200GB",
                "--labels=astra=gpu",
                "--metadata=install-nvidia-driver=True,ssh-keys=astra:ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H",
                "--format=json",
            ])]
        );
        assert_eq!(launched.id, "us-central1-a/astra-gpu");
        assert_eq!(launched.state, InstanceState::Starting);
        assert_eq!(launched.gpu, "NVIDIA T4");
        assert_eq!(launched.destination, None);
    }

    #[tokio::test]
    async fn bad_requests_never_reach_gcloud() {
        let (gcloud, cli) = gcloud(Vec::new());
        let with = |change: fn(&mut Launch)| {
            let mut request = launch("g2-standard-8");
            change(&mut request);
            request
        };
        for request in [
            with(|l| l.name = "--project=other".into()),
            with(|l| l.name = "Astra".into()),
            with(|l| l.name = String::new()),
            with(|l| l.region = "us-central1-a --project=other".into()),
            with(|l| l.region = "us-central1-a,x".into()),
            with(|l| l.region = "US-CENTRAL1-A".into()),
            with(|l| l.offer_id = "n2-standard-8".into()),
            with(|l| l.provider = Provider::Lambda),
        ] {
            let err = gcloud.launch(&request, "me", PUBLIC_KEY).await.unwrap_err();
            assert!(matches!(err, GpuError::Invalid(_)), "{request:?}: {err:?}");
        }
        for key in [
            "",
            "ssh-ed25519",
            "ssh-ed25519 AAAA,ssh-keys=evil",
            "ssh-ed25519 AAAA\nroot:ssh-ed25519 BBBB",
        ] {
            let err = gcloud
                .launch(&launch("g2-standard-8"), "me", key)
                .await
                .unwrap_err();
            assert!(matches!(err, GpuError::Invalid(_)), "{key:?}: {err:?}");
        }
        for id in [
            "",
            "astra-gpu",
            "us-central1-a/",
            "/astra-gpu",
            "us-central1-a/--all",
            "us-central1-a/Astra",
            "us central1/astra-gpu",
            "us-central1-a/astra-gpu/extra",
            "us-central1-a/astra-",
        ] {
            let err = gcloud.terminate(id).await.unwrap_err();
            assert!(matches!(err, GpuError::Invalid(_)), "{id:?}: {err:?}");
        }
        assert!(cli.calls().is_empty());
    }

    #[tokio::test]
    async fn instances_are_read_from_the_list() {
        let mut t4 = vm("astra-t4", "STAGING", None);
        t4["machineType"] = json!("n1-standard-8");
        t4["guestAccelerators"] =
            json!([{ "acceleratorType": "nvidia-tesla-t4", "acceleratorCount": 1 }]);
        let mut unknown = vm("astra-odd", "REPAIRING", Some("203.0.113.9"));
        unknown["machineType"] = json!("zones/us-central1-a/machineTypes/n2-standard-4");
        unknown["guestAccelerators"] = json!(null);
        unknown["metadata"] = json!({});
        let mut no_user = vm("astra-nouser", "RUNNING", Some("203.0.113.8"));
        no_user["metadata"] = json!({ "items": [{ "key": "startup-script", "value": "true" }] });
        let (gcloud, cli) = gcloud(vec![Ok(json!([
            vm("astra-gpu", "RUNNING", Some("203.0.113.7")),
            t4,
            vm("astra-stopping", "STOPPING", Some("203.0.113.6")),
            vm("astra-stopped", "TERMINATED", None),
            unknown,
            no_user,
        ])
        .to_string())]);

        let instances = gcloud.instances("Local User").await.unwrap();
        assert_eq!(
            cli.calls(),
            vec![args(&[
                "compute",
                "instances",
                "list",
                "--filter=labels.astra=gpu",
                "--format=json"
            ])]
        );
        assert_eq!(
            instances[0],
            Instance {
                provider: Provider::Gcp,
                id: "us-central1-a/astra-gpu".into(),
                name: "astra-gpu".into(),
                state: InstanceState::Running,
                gpu: "NVIDIA L4".into(),
                gpu_count: 1,
                region: "us-central1-a".into(),
                price_cents_per_hour: None,
                destination: Some("me@203.0.113.7".into()),
                detail: None,
                created_at: Some("2026-01-02T03:04:05.678-08:00".into()),
                web: Vec::new(),
            }
        );
        let seen: Vec<Row> = instances
            .iter()
            .map(|i| {
                (
                    i.name.as_str(),
                    i.state,
                    i.gpu.as_str(),
                    i.destination.as_deref(),
                    i.detail.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            vec![
                (
                    "astra-gpu",
                    InstanceState::Running,
                    "NVIDIA L4",
                    Some("me@203.0.113.7"),
                    None
                ),
                (
                    "astra-t4",
                    InstanceState::Starting,
                    "NVIDIA T4",
                    None,
                    Some("STAGING")
                ),
                (
                    "astra-stopping",
                    InstanceState::Stopping,
                    "NVIDIA L4",
                    None,
                    Some("STOPPING")
                ),
                (
                    "astra-stopped",
                    InstanceState::Stopped,
                    "NVIDIA L4",
                    None,
                    Some("Stopped; the disk is still billed until you terminate it.")
                ),
                (
                    "astra-odd",
                    InstanceState::Error,
                    "n2-standard-4",
                    None,
                    Some("REPAIRING")
                ),
                (
                    "astra-nouser",
                    InstanceState::Running,
                    "NVIDIA L4",
                    Some("localuser@203.0.113.8"),
                    None
                ),
            ]
        );
        assert_eq!(instances[4].gpu_count, 0);
    }

    #[tokio::test]
    async fn terminate_deletes_by_zone_and_name() {
        let (gcloud, cli) = gcloud(vec![
            Ok(json!({ "labels": { "astra": "gpu", "team": "ml" } }).to_string()),
            Ok(String::new()),
        ]);
        gcloud.terminate("us-central1-a/astra-gpu").await.unwrap();
        assert_eq!(
            cli.calls(),
            vec![
                args(&[
                    "compute",
                    "instances",
                    "describe",
                    "astra-gpu",
                    "--zone=us-central1-a",
                    "--format=json(labels)"
                ]),
                args(&[
                    "compute",
                    "instances",
                    "delete",
                    "astra-gpu",
                    "--zone=us-central1-a",
                    "--quiet"
                ])
            ]
        );
    }

    #[tokio::test]
    async fn terminate_leaves_a_machine_astra_did_not_make() {
        for labels in [
            json!({ "labels": { "astra": "cpu" } }),
            json!({ "labels": { "team": "ml" } }),
            json!({ "labels": null }),
            json!({}),
            json!("not an object"),
        ] {
            let (gcloud, cli) = gcloud(vec![Ok(labels.to_string()), Ok(String::new())]);
            let err = gcloud.terminate("us-central1-a/prod-db").await.unwrap_err();
            assert!(matches!(err, GpuError::Invalid(_)), "{err}");
            assert!(
                err.to_string()
                    .contains("prod-db is not a machine Astra made"),
                "{err}"
            );
            // Only the describe ran: nothing was deleted.
            assert_eq!(cli.calls().len(), 1, "{labels}");
            assert_eq!(cli.calls()[0][2], "describe");
        }

        // A machine that cannot be described is not deleted either.
        let (gcloud, cli) = gcloud(vec![Err(GpuError::Provider("was not found".into()))]);
        let err = gcloud
            .terminate("us-central1-a/astra-gpu")
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "was not found");
        assert_eq!(cli.calls().len(), 1);
    }

    #[tokio::test]
    async fn gclouds_own_error_is_shown() {
        let (gcloud, _) = gcloud(vec![
            Err(GpuError::Provider(
                "Quota 'GPUS_ALL_REGIONS' exceeded.".into(),
            )),
            Ok("not json".into()),
        ]);
        let err = gcloud
            .launch(&launch("g2-standard-8"), "me", PUBLIC_KEY)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "Quota 'GPUS_ALL_REGIONS' exceeded.");
        let err = gcloud.offers().await.unwrap_err();
        assert_eq!(
            err.to_string(),
            "gcloud sent an answer Astra could not read."
        );
    }

    #[test]
    fn user_names_are_made_safe() {
        assert_eq!(ssh_user("me"), "me");
        assert_eq!(ssh_user("John.Doe"), "johndoe");
        assert_eq!(ssh_user("1st_user"), "st_user");
        assert_eq!(ssh_user("_svc-1"), "_svc-1");
        assert_eq!(ssh_user("DOMAIN\\Jane Roe"), "domainjaneroe");
        assert_eq!(ssh_user("-x"), "x");
        assert_eq!(ssh_user("李"), "astra");
        assert_eq!(ssh_user(""), "astra");
        assert_eq!(ssh_user(&"a".repeat(80)).len(), 32);
    }

    #[test]
    fn stderr_is_cut_to_what_went_wrong() {
        assert_eq!(
            explain(
                "Your active configuration is: [default]\n\
                 ERROR: (gcloud.compute.instances.create) Could not fetch resource:\n \
                 - Quota 'GPUS_ALL_REGIONS' exceeded.  Limit: 0.0 globally.\n\n"
            ),
            "(gcloud.compute.instances.create) Could not fetch resource: - Quota 'GPUS_ALL_REGIONS' exceeded.  Limit: 0.0 globally."
        );
        assert_eq!(
            explain("WARNING: one\nsomething broke\n"),
            "something broke"
        );
        assert_eq!(explain(""), "gcloud failed.");
        assert_eq!(
            explain(&"x".repeat(2000)).chars().count(),
            MESSAGE_CHARS + 1
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_system_cli_returns_stdout_or_the_last_error() {
        // `sh` stands in for gcloud: the arguments are passed as they are, with no shell of our own.
        let sh = SystemGcloud {
            program: Some(PathBuf::from("/bin/sh")),
            timeout: Duration::from_secs(20),
        };
        let out = sh
            .run(&args(&[
                "-c",
                "printf '%s|' \"$@\"",
                "sh",
                "a b",
                "$(c)",
                "d;e",
            ]))
            .await
            .unwrap();
        assert_eq!(out, "a b|$(c)|d;e|");

        let err = sh
            .run(&args(&[
                "-c",
                "echo noise >&2; echo 'ERROR: (gcloud.x) nope' >&2; exit 1",
            ]))
            .await
            .unwrap_err();
        assert!(matches!(err, GpuError::Provider(_)), "{err:?}");
        assert_eq!(err.to_string(), "(gcloud.x) nope");

        let slow = SystemGcloud {
            program: Some(PathBuf::from("/bin/sh")),
            timeout: Duration::from_millis(50),
        };
        let err = slow.run(&args(&["-c", "sleep 5"])).await.unwrap_err();
        assert_eq!(err.to_string(), "gcloud did not answer in time.");

        let missing = SystemGcloud {
            program: Some(PathBuf::from("/nonexistent/gcloud")),
            timeout: Duration::from_secs(1),
        };
        assert!(matches!(missing.run(&[]).await, Err(GpuError::Provider(_))));
    }
}
