//! Glows.AI (`https://a.glows.ai/sdk/v1`): GPU, NPU and CPU machines, as containers or virtual machines,
//! signed in to with an SDK token.
//!
//! A machine boots an image or a snapshot, so the machines on offer are the ones that can boot the image you
//! chose (by default a CUDA image). An offer is one machine class, and its id is `<kind>|<class tag>|<model>`.
//! You may add your own image by its registry link, rent several units of a class at once, add CPU, memory or
//! disk on top, and give the machine a start command, environment variables and HTTP ports to expose.
//!
//! The machine is reached over SSH as `root` on the address Glows.AI forwards. Astra asks for port 22 with
//! your SSH public key on it; Glows.AI also gives a password, which Astra never reads.
//!
//! This follows the published SDK reference and has not been run against a live account, so every field is
//! optional and one of an unexpected type reads as empty instead of failing the whole answer.

use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::http::{self, lenient};
use crate::{
    Extra, GpuError, Image, Instance, InstanceState, Launch, MAX_ENV_CHARS, MachineKind, Offer,
    OfferQuery, Provider, Region, Result, Runtime, Source, SourceKind, WebAccess, check_launch,
    destination, key_parts, sort_offers, valid_image_link,
};

const BASE_URL: &str = "https://a.glows.ai/sdk/v1";
const WHO: &str = "Glows.AI";

const PER_PAGE: usize = 20;
/// Most pages of a list read.
const MAX_PAGES: u32 = 10;

/// A Glows.AI account.
pub struct Glows {
    http: reqwest::Client,
    base: String,
    token: String,
}

impl std::fmt::Debug for Glows {
    // The token is left out on purpose.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Glows").finish_non_exhaustive()
    }
}

/// Every answer carries a code: 0 is success, anything else an error with a message.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Envelope {
    #[serde(deserialize_with = "lenient::i64")]
    code: i64,
    #[serde(deserialize_with = "lenient::string")]
    msg: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Pagination {
    #[serde(rename = "numPages", deserialize_with = "lenient::u32")]
    num_pages: u32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ImageList {
    #[serde(deserialize_with = "lenient::or_default")]
    pagination: Pagination,
    #[serde(deserialize_with = "lenient::or_default")]
    images: Vec<ImageDto>,
}

/// The reference names `image_id` only; the other spellings are the ones the rest of the API uses.
#[derive(Deserialize, Default)]
#[serde(default)]
struct ImageDto {
    #[serde(deserialize_with = "lenient::string")]
    image_id: String,
    #[serde(rename = "imageID", deserialize_with = "lenient::string")]
    image_id_camel: String,
    #[serde(deserialize_with = "lenient::string")]
    id: String,
    #[serde(deserialize_with = "lenient::string")]
    image_name: String,
    #[serde(rename = "imageName", deserialize_with = "lenient::string")]
    image_name_camel: String,
    #[serde(deserialize_with = "lenient::string")]
    name: String,
    /// 1 is deleted.
    #[serde(deserialize_with = "lenient::i64")]
    status: i64,
    create_time: Option<Value>,
}

/// The answer to adding an image.
#[derive(Deserialize, Default)]
#[serde(default)]
struct CreatedImage {
    #[serde(deserialize_with = "lenient::string")]
    image_id: String,
    #[serde(deserialize_with = "lenient::string")]
    name: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SnapshotList {
    #[serde(deserialize_with = "lenient::or_default")]
    pagination: Pagination,
    #[serde(deserialize_with = "lenient::or_default")]
    snapshots: Vec<SnapshotDto>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SnapshotDto {
    #[serde(deserialize_with = "lenient::string")]
    snapshot_id: String,
    #[serde(deserialize_with = "lenient::string")]
    instance_id: String,
    #[serde(deserialize_with = "lenient::i64")]
    status: i64,
    #[serde(deserialize_with = "lenient::opt_f64")]
    size_bytes: Option<f64>,
    create_time: Option<Value>,
}

/// Snapshot statuses a machine can boot from: `StatusCompleted` and `StatusSucceed`.
const SNAPSHOT_READY: [i64; 2] = [3, 6];

fn first_set(candidates: [String; 3]) -> String {
    candidates
        .into_iter()
        .map(|c| c.trim().to_string())
        .find(|c| !c.is_empty())
        .unwrap_or_default()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SpecList {
    #[serde(deserialize_with = "lenient::or_default")]
    pagination: Pagination,
    #[serde(deserialize_with = "lenient::or_default")]
    specs: Vec<SpecDto>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SpecDto {
    #[serde(deserialize_with = "lenient::string")]
    region_name: String,
    /// `0` container, `1` virtual machine.
    #[serde(deserialize_with = "lenient::or_default")]
    instance_categories: Vec<Value>,
    #[serde(deserialize_with = "lenient::or_default")]
    base_resource: BaseResource,
    #[serde(deserialize_with = "lenient::or_default")]
    extra_resources: Vec<ExtraDto>,
    #[serde(deserialize_with = "lenient::or_default")]
    price: Price,
    #[serde(deserialize_with = "lenient::opt_bool")]
    avail: Option<bool>,
    #[serde(deserialize_with = "lenient::opt_u32")]
    max_available_units: Option<u32>,
}

impl SpecDto {
    /// Whether it can be launched now. With neither field sent, a launch is let through to find out.
    fn available(&self) -> bool {
        self.avail
            .unwrap_or_else(|| self.max_available_units.is_none_or(|units| units > 0))
    }

    /// Narrows the runtimes to the one this spec was listed for (`0` container, `1` virtual machine), and says
    /// whether it still counts. A spec that names its own runtimes must name that one; one that names none
    /// takes the listed one.
    fn only_runtime(&mut self, listed: &str) -> bool {
        let wanted = if listed == "1" {
            Runtime::Vm
        } else {
            Runtime::Container
        };
        let own = self.runtimes();
        if !own.is_empty() && !own.contains(&wanted) {
            return false;
        }
        self.instance_categories = vec![json!(if wanted == Runtime::Vm { 1 } else { 0 })];
        true
    }

    fn runtimes(&self) -> Vec<Runtime> {
        self.instance_categories
            .iter()
            .filter_map(
                |c| match c.as_i64().or_else(|| c.as_str()?.trim().parse().ok()) {
                    Some(0) => Some(Runtime::Container),
                    Some(1) => Some(Runtime::Vm),
                    _ => match c.as_str().map(str::trim) {
                        Some("container") => Some(Runtime::Container),
                        Some("vm") => Some(Runtime::Vm),
                        _ => None,
                    },
                },
            )
            .collect()
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct BaseResource {
    /// The machine class tag a launch names (base64).
    #[serde(deserialize_with = "lenient::string")]
    resource_id: String,
    #[serde(deserialize_with = "lenient::or_default")]
    unit_spec: UnitSpec,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct UnitSpec {
    #[serde(deserialize_with = "lenient::u32")]
    cpus: u32,
    #[serde(deserialize_with = "lenient::u32")]
    gpus: u32,
    #[serde(deserialize_with = "lenient::opt_u32")]
    disk_gb: Option<u32>,
    #[serde(deserialize_with = "lenient::string")]
    gpu_name: String,
    #[serde(deserialize_with = "lenient::string")]
    cpu_name: String,
    #[serde(deserialize_with = "lenient::u32")]
    ram_mb: u32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ExtraDto {
    #[serde(deserialize_with = "lenient::or_default")]
    resource: ExtraResource,
    #[serde(deserialize_with = "lenient::or_default")]
    price: Price,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ExtraResource {
    #[serde(deserialize_with = "lenient::u32")]
    cpus: u32,
    #[serde(deserialize_with = "lenient::u32")]
    ram_mb: u32,
    #[serde(deserialize_with = "lenient::u32")]
    disk_gb: u32,
}

impl ExtraResource {
    /// `<cpus>:<ram MB>:<disk GB>`: what a launch is given back, and read again in [`parse_extra`].
    fn id(&self) -> String {
        format!("{}:{}:{}", self.cpus, self.ram_mb, self.disk_gb)
    }
}

fn parse_extra(id: &str) -> Option<ExtraResource> {
    let mut parts = id.split(':').map(|p| p.parse::<u32>().ok());
    let extra = ExtraResource {
        cpus: parts.next()??,
        ram_mb: parts.next()??,
        disk_gb: parts.next()??,
    };
    let any = extra.cpus + extra.ram_mb + extra.disk_gb > 0;
    (parts.next().is_none() && any).then_some(extra)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Price {
    #[serde(deserialize_with = "lenient::opt_f64")]
    millicent_per_hour: Option<f64>,
}

impl Price {
    /// Cents an hour, from thousandths of a cent.
    fn cents(&self) -> Option<u32> {
        self.millicent_per_hour
            .filter(|m| *m > 0.0)
            .map(|m| (m / 1000.0).round() as u32)
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct InstanceList {
    #[serde(deserialize_with = "lenient::or_default")]
    pagination: Pagination,
    #[serde(deserialize_with = "lenient::or_default")]
    instances: Vec<InstanceDto>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct InstanceAnswer {
    #[serde(deserialize_with = "lenient::or_default")]
    instance: InstanceDto,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct InstanceDto {
    #[serde(rename = "instanceID", deserialize_with = "lenient::string")]
    instance_id: String,
    #[serde(deserialize_with = "lenient::string")]
    status: String,
    #[serde(deserialize_with = "lenient::u32")]
    price_cent: u32,
    #[serde(deserialize_with = "lenient::or_default")]
    hardware: Hardware,
    #[serde(deserialize_with = "lenient::or_default")]
    ssh_cred: SshCred,
    #[serde(deserialize_with = "lenient::or_default")]
    accesses: Vec<Access>,
    create_time: Option<Value>,
    #[serde(deserialize_with = "lenient::string")]
    remark: String,
    #[serde(deserialize_with = "lenient::string")]
    region_name: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Hardware {
    #[serde(deserialize_with = "lenient::string")]
    gpu_name: String,
    #[serde(deserialize_with = "lenient::u32")]
    gpu_num: u32,
}

/// The sign-in Glows.AI sets up. Its `password` is deliberately not a field here: it is never read.
#[derive(Deserialize, Default)]
#[serde(default)]
struct SshCred {
    #[serde(deserialize_with = "lenient::string")]
    user: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Access {
    #[serde(deserialize_with = "lenient::string")]
    protocol: String,
    #[serde(rename = "listenPort", deserialize_with = "lenient::u32")]
    listen_port: u32,
    #[serde(deserialize_with = "lenient::string")]
    url: String,
}

/// An application error in words. The codes Astra can say something better about than the provider's text
/// are spelled out.
fn explain(code: i64, msg: &str) -> GpuError {
    let msg = msg.trim();
    let with_msg = |lead: &str| {
        if msg.is_empty() {
            lead.to_string()
        } else {
            format!("{lead} ({})", http::truncate(msg))
        }
    };
    GpuError::Provider(match code {
        176 => "The Glows.AI SDK token is invalid or expired.".into(),
        215 => "No capacity for that GPU right now.".into(),
        7 => with_msg("Glows.AI refused: this token is not allowed to do that."),
        198 => with_msg("Your Glows.AI quota is used up."),
        208 => with_msg("Your Glows.AI account cannot use that region."),
        _ if msg.is_empty() => format!("Glows.AI refused the request (code {code})."),
        _ => http::truncate(msg),
    })
}

/// An image as Astra lists it, or `None` when it has no usable id or is deleted.
fn to_image(dto: ImageDto, owned: bool) -> Option<Image> {
    let id = first_set([dto.image_id, dto.image_id_camel, dto.id]);
    if id.is_empty() || id.contains('|') || dto.status == 1 {
        return None;
    }
    let name = first_set([dto.image_name, dto.image_name_camel, dto.name]);
    Some(Image {
        kind: SourceKind::Image,
        name: if name.is_empty() { id.clone() } else { name },
        id,
        owned,
        created_at: created_at(dto.create_time.as_ref()),
        detail: None,
    })
}

/// A snapshot a machine can boot from, or `None` while it is being made, or when it failed.
fn to_snapshot(dto: SnapshotDto) -> Option<Image> {
    let id = dto.snapshot_id.trim().to_string();
    if id.is_empty() || !SNAPSHOT_READY.contains(&dto.status) {
        return None;
    }
    let size = dto
        .size_bytes
        .filter(|b| *b > 0.0)
        .map(|b| format!("{:.1} GB", b / 1e9));
    let from = Some(dto.instance_id.trim())
        .filter(|i| !i.is_empty())
        .map(|i| format!("from {i}"));
    let detail = [size, from].into_iter().flatten().collect::<Vec<_>>();
    Some(Image {
        kind: SourceKind::Snapshot,
        name: id.clone(),
        id,
        owned: true,
        created_at: created_at(dto.create_time.as_ref()),
        detail: (!detail.is_empty()).then(|| detail.join(" · ")),
    })
}

/// The image a machine boots by default: one with CUDA on Ubuntu when there is one, so the GPU works out of
/// the box.
fn pick_image(images: Vec<Image>) -> Option<Image> {
    let has = |image: &Image, word: &str| image.name.to_ascii_lowercase().contains(word);
    let best = images
        .iter()
        .position(|i| has(i, "cuda") && has(i, "ubuntu"))
        .or_else(|| images.iter().position(|i| has(i, "cuda")))
        .unwrap_or(0);
    images.into_iter().nth(best)
}

fn category(kind: MachineKind) -> (&'static str, &'static str) {
    match kind {
        MachineKind::Gpu => ("gpu", "0"),
        MachineKind::Cpu => ("cpu", "1"),
        MachineKind::Vgpu => ("vgpu", "2"),
        MachineKind::Npu => ("npu", "3"),
    }
}

fn kind_named(word: &str) -> Option<MachineKind> {
    [
        MachineKind::Gpu,
        MachineKind::Cpu,
        MachineKind::Vgpu,
        MachineKind::Npu,
    ]
    .into_iter()
    .find(|k| category(*k).0 == word)
}

/// One offer per machine class, from the per-region specs. `image` is what the machines boot, as it reads.
fn to_offers(image: &str, kind: MachineKind, specs: Vec<SpecDto>) -> Vec<Offer> {
    struct Group {
        offer: Offer,
        /// Whether the offer's price is one you can get now (a region with capacity).
        price_available: bool,
    }
    let mut groups: Vec<Group> = Vec::new();
    for spec in specs {
        let class = spec.base_resource.resource_id.trim();
        let unit = &spec.base_resource.unit_spec;
        let model = if kind == MachineKind::Cpu {
            unit.cpu_name.trim()
        } else {
            unit.gpu_name.trim()
        };
        // A class tag goes in an id split on `|`, and back into a request.
        if model.is_empty()
            || model.contains('|')
            || class.contains('|')
            || (kind != MachineKind::Cpu && unit.gpus == 0)
        {
            continue;
        }
        let id = format!("{}|{class}|{model}", category(kind).0);
        let available = spec.available();
        let price = spec.price.cents();
        let at = match groups.iter().position(|g| g.offer.id == id) {
            Some(at) => at,
            None => {
                groups.push(Group {
                    offer: Offer {
                        provider: Provider::Glows,
                        id,
                        kind,
                        gpu: model.to_string(),
                        gpu_count: if kind == MachineKind::Cpu {
                            0
                        } else {
                            unit.gpus
                        },
                        vcpus: unit.cpus,
                        memory_gib: (f64::from(unit.ram_mb) / 1024.0).round() as u32,
                        storage_gib: unit.disk_gb,
                        price_cents_per_hour: None,
                        image: Some(image.to_string()),
                        regions: Vec::new(),
                        runtimes: Vec::new(),
                        max_units: 1,
                        extras: Vec::new(),
                    },
                    price_available: false,
                });
                groups.len() - 1
            }
        };
        let group = &mut groups[at];
        // The lowest price among regions with capacity; with none, the lowest anywhere.
        let better = match (price, group.offer.price_cents_per_hour) {
            (None, _) => false,
            (Some(_), None) => true,
            (Some(new), Some(old)) => {
                (available && !group.price_available)
                    || (available == group.price_available && new < old)
            }
        };
        if better {
            group.offer.price_cents_per_hour = price;
            group.price_available = available;
        }
        for runtime in spec.runtimes() {
            if !group.offer.runtimes.contains(&runtime) {
                group.offer.runtimes.push(runtime);
            }
        }
        for extra in &spec.extra_resources {
            let id = extra.resource.id();
            if parse_extra(&id).is_none() {
                continue;
            }
            let price = extra.price.cents();
            match group.offer.extras.iter_mut().find(|e| e.id == id) {
                Some(seen) => {
                    if let (Some(new), Some(old)) = (price, seen.price_cents_per_hour)
                        && new < old
                    {
                        seen.price_cents_per_hour = Some(new);
                    }
                }
                None => group.offer.extras.push(Extra {
                    id,
                    vcpus: extra.resource.cpus,
                    memory_gib: (f64::from(extra.resource.ram_mb) / 1024.0).round() as u32,
                    storage_gib: extra.resource.disk_gb,
                    price_cents_per_hour: price,
                }),
            }
        }
        let region = spec.region_name.trim();
        if !available || region.is_empty() {
            continue;
        }
        if let Some(units) = spec.max_available_units {
            group.offer.max_units = group.offer.max_units.max(units.min(64));
        }
        match group.offer.regions.iter_mut().find(|r| r.id == region) {
            Some(seen) => {
                if let (Some(new), Some(old)) = (price, seen.price_cents_per_hour)
                    && new < old
                {
                    seen.price_cents_per_hour = Some(new);
                }
            }
            None => group.offer.regions.push(Region {
                id: region.to_string(),
                name: region.to_string(),
                price_cents_per_hour: price,
                available_units: spec.max_available_units,
            }),
        }
    }
    let mut offers: Vec<Offer> = groups
        .into_iter()
        .map(|g| {
            let mut offer = g.offer;
            if offer.runtimes.is_empty() {
                offer.runtimes.push(Runtime::Container);
            }
            offer.runtimes.sort_by_key(|r| *r != Runtime::Container);
            offer.extras.sort_by_key(|e| {
                (
                    e.price_cents_per_hour.unwrap_or(u32::MAX),
                    e.vcpus,
                    e.memory_gib,
                    e.storage_gib,
                )
            });
            offer
                .regions
                .sort_by_key(|r| (r.price_cents_per_hour.unwrap_or(u32::MAX), r.id.clone()));
            offer
        })
        .collect();
    sort_offers(&mut offers);
    offers
}

/// `2024-09-20T05:42:24Z` from seconds since 1970.
fn rfc3339(seconds: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(seconds, 0)
        .filter(|_| seconds > 0)
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// When something was made: the reference shows `{"seconds": n}` and bare numbers; both are read.
fn created_at(value: Option<&Value>) -> Option<String> {
    let value = value?;
    let seconds = value.get("seconds").unwrap_or(value);
    match seconds {
        Value::Number(n) => rfc3339(n.as_i64()?),
        Value::String(s) => rfc3339(s.trim().parse().ok()?),
        _ => None,
    }
}

/// The host and port of an `ssh://host:port` address. Anything before an `@` is dropped: it could carry a
/// password.
fn ssh_address(url: &str) -> Option<(&str, Option<u16>)> {
    let rest = url.trim();
    let rest = rest.strip_prefix("ssh://").unwrap_or(rest);
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    match authority.rsplit_once(':') {
        Some((host, port)) => Some((host, Some(port.parse().ok()?))),
        None => Some((authority, None)),
    }
}

/// A published port's address as a page can open it: `http(s)://host[:port][/path]`, with no credentials.
fn web_url(url: &str) -> Option<String> {
    let url = url.trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let ok = !authority.is_empty()
        && !authority.contains('@')
        && url
            .chars()
            .all(|c| c.is_ascii_graphic() && !matches!(c, '"' | '<' | '>' | '\\' | '`'));
    ok.then(|| url.to_string())
}

fn state_of(status: &str) -> InstanceState {
    match status {
        "Running" => InstanceState::Running,
        "SchedInit" | "SchedQueued" | "Pending" | "Resuming" | "Rebooted" | "Migrating" => {
            InstanceState::Starting
        }
        "Canceling" | "Pausing" => InstanceState::Stopping,
        "Exited" | "Finished" | "Paused" | "Snapshotted" | "ExitSnapshotted" | "Checkpointed" => {
            InstanceState::Stopped
        }
        // `Unavail`, `InvalidNodeStatus`, `PriceChanged`, and any status not in the reference.
        _ => InstanceState::Error,
    }
}

/// `None` when the answer does not name a machine.
fn to_instance(dto: InstanceDto) -> Option<Instance> {
    let id = dto.instance_id.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let status = dto.status.trim();
    let state = state_of(status);
    let running = state == InstanceState::Running;
    let user = match dto.ssh_cred.user.trim() {
        "" => "root",
        user => user,
    };
    let destination = dto
        .accesses
        .iter()
        .filter(|a| running && a.protocol.eq_ignore_ascii_case("ssh"))
        .find_map(|a| {
            let (host, port) = ssh_address(&a.url)?;
            destination(user, host, port)
        });
    let web = dto
        .accesses
        .iter()
        .filter(|a| running && a.protocol.eq_ignore_ascii_case("http"))
        .filter_map(|a| {
            Some(WebAccess {
                port: u16::try_from(a.listen_port).ok().filter(|p| *p > 0)?,
                url: web_url(&a.url)?,
            })
        })
        .collect();
    let remark = dto.remark.trim();
    Some(Instance {
        provider: Provider::Glows,
        name: if remark.is_empty() {
            id.clone()
        } else {
            remark.to_string()
        },
        id,
        state,
        gpu: dto.hardware.gpu_name.trim().to_string(),
        gpu_count: dto.hardware.gpu_num,
        region: dto.region_name.trim().to_string(),
        price_cents_per_hour: (dto.price_cent > 0).then_some(dto.price_cent),
        destination,
        detail: (!running && !status.is_empty()).then(|| status.to_string()),
        created_at: created_at(dto.create_time.as_ref()),
        web,
    })
}

/// An id goes into a query string or a body, and is held to what Glows.AI's ids are made of.
fn check_id(id: &str, what: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(())
    } else {
        Err(GpuError::Invalid(format!("Not a Glows.AI {what} id: {id}")))
    }
}

/// The offer an id names: its kind, class tag (may be empty) and model.
fn parse_offer(id: &str) -> Option<(MachineKind, &str, &str)> {
    let mut parts = id.splitn(3, '|');
    let kind = kind_named(parts.next()?)?;
    let class = parts.next()?.trim();
    let model = parts.next()?.trim();
    let class_ok = class
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_'));
    (!model.is_empty() && class_ok).then_some((kind, class, model))
}

/// The `ports` Glows.AI is sent, as the JSON string it takes: SSH with your key on it, and each HTTP port.
fn ports_field(public_key: Option<&str>, http_ports: &[u16]) -> Result<String> {
    let mut ssh = json!({ "port": 22, "protocol": 1 });
    if let Some(key) = public_key {
        let (kind, body) = key_parts(key)?;
        ssh["extraData"] = json!({ "pubKey": { "key": format!("{kind} {body}") } });
    }
    let mut ports = vec![ssh];
    let mut seen = Vec::new();
    for port in http_ports {
        if !seen.contains(port) {
            seen.push(*port);
            ports.push(json!({ "port": port, "protocol": 2 }));
        }
    }
    Ok(Value::Array(ports).to_string())
}

fn unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

impl Glows {
    /// An account signed in to with an SDK `token`, which is only ever sent to Glows.AI.
    pub fn new(token: &str) -> Result<Glows> {
        Glows::build(token, BASE_URL, true)
    }

    /// Against a mock server: plain HTTP.
    #[cfg(test)]
    fn with_base_url(token: &str, base: &str) -> Result<Glows> {
        Glows::build(token, base, false)
    }

    fn build(token: &str, base: &str, https_only: bool) -> Result<Glows> {
        let token = token.trim();
        if token.is_empty() {
            return Err(GpuError::NeedsKey(Provider::Glows));
        }
        Ok(Glows {
            http: http::client(https_only)?,
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
        })
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<T> {
        let url = http::url(&self.base, path, query)?;
        let mut request = self.http.request(method, url).bearer_auth(&self.token);
        if let Some(body) = &body {
            request = request.json(body);
        }
        let answer = request
            .send()
            .await
            .map_err(|e| http::unreachable(WHO, &e))?;
        let status = answer.status();
        let text = answer
            .text()
            .await
            .map_err(|e| http::unreachable(WHO, &e))?;
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(GpuError::Provider(
                "Glows.AI is limiting how often Astra may ask. Try again in a minute.".into(),
            ));
        }
        // An application error is a code in the body, whatever the HTTP status.
        let envelope = serde_json::from_str::<Envelope>(&text);
        if let Ok(envelope) = &envelope
            && envelope.code != 0
        {
            return Err(explain(envelope.code, &envelope.msg));
        }
        if !status.is_success() {
            return Err(GpuError::Http(format!(
                "{WHO} answered HTTP {}.",
                status.as_u16()
            )));
        }
        serde_json::from_str(&text).map_err(|_| http::unreadable(WHO))
    }

    /// Every page of an image list; `owned` asks for your own images only.
    async fn image_pages(&self, owned: bool) -> Result<Vec<Image>> {
        let mut out = Vec::new();
        for page in 1..=MAX_PAGES {
            let mut query = vec![
                ("page", page.to_string()),
                ("per_page", PER_PAGE.to_string()),
            ];
            if owned {
                query.push(("owned", "true".into()));
            }
            let query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let list: ImageList = self.call(Method::GET, "/image/list", &query, None).await?;
            let more = more_pages(page, list.pagination.num_pages, list.images.len());
            out.extend(list.images.into_iter().filter_map(|i| to_image(i, owned)));
            if !more {
                break;
            }
        }
        Ok(out)
    }

    async fn default_image(&self) -> Result<Image> {
        // One page is enough to find a CUDA image; the full list is for the picker.
        let list: ImageList = self
            .call(
                Method::GET,
                "/image/list",
                &[("page", "1"), ("per_page", "20")],
                None,
            )
            .await?;
        let images = list
            .images
            .into_iter()
            .filter_map(|i| to_image(i, false))
            .collect();
        pick_image(images)
            .ok_or_else(|| GpuError::Provider("Glows.AI lists no image to start from.".into()))
    }

    /// What a machine can boot: your own images first, then the ones Glows.AI provides, then the snapshots
    /// of your machines that are ready.
    pub async fn images(&self) -> Result<Vec<Image>> {
        let mut images = self.image_pages(true).await?;
        for image in self.image_pages(false).await? {
            if images.iter().all(|i| i.id != image.id) {
                images.push(image);
            }
        }
        for page in 1..=MAX_PAGES {
            let list: SnapshotList = self
                .call(
                    Method::GET,
                    "/snapshot/list",
                    &[("page", &page.to_string()), ("per_page", "20")],
                    None,
                )
                .await?;
            let more = more_pages(page, list.pagination.num_pages, list.snapshots.len());
            images.extend(list.snapshots.into_iter().filter_map(to_snapshot));
            if !more {
                break;
            }
        }
        Ok(images)
    }

    /// Adds a container image by its registry link, such as `registry.example.com/team/runtime:cuda12.2`.
    pub async fn add_image(&self, link: &str) -> Result<Image> {
        let link = link.trim();
        if !valid_image_link(link) {
            return Err(GpuError::Invalid(format!(
                "Not an image link: {}. Use a registry path such as pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime.",
                if link.is_empty() { "(empty)" } else { link }
            )));
        }
        let created: CreatedImage = self
            .call(
                Method::POST,
                "/image",
                &[],
                Some(json!({ "image_link": link })),
            )
            .await?;
        let id = created.image_id.trim().to_string();
        check_id(&id, "image").map_err(|_| {
            GpuError::Provider(
                "Glows.AI took the image but did not say its id. Refresh the list to find it."
                    .into(),
            )
        })?;
        let name = created.name.trim();
        Ok(Image {
            kind: SourceKind::Image,
            name: if name.is_empty() {
                link.to_string()
            } else {
                name.to_string()
            },
            id,
            owned: true,
            created_at: None,
            detail: Some(link.to_string()),
        })
    }

    /// Deletes an image you added. Machines already running from it are not affected.
    pub async fn remove_image(&self, id: &str) -> Result<()> {
        check_id(id, "image")?;
        let _: Value = self
            .call(
                Method::DELETE,
                "/image",
                &[],
                Some(json!({ "image_id": id })),
            )
            .await?;
        Ok(())
    }

    /// What Glows.AI rents, cheapest first: one offer per machine class that can boot the chosen image. A
    /// class with no region has no capacity right now.
    pub async fn offers(&self, query: &OfferQuery) -> Result<Vec<Offer>> {
        // Specs are listed by the image they boot; a snapshot is listed with the default image.
        let (image_id, label) = match &query.source {
            Some(Source {
                kind: SourceKind::Image,
                id,
            }) => {
                check_id(id, "image")?;
                (id.clone(), id.clone())
            }
            Some(Source {
                kind: SourceKind::Snapshot,
                id,
            }) => {
                check_id(id, "snapshot")?;
                (self.default_image().await?.id, format!("snapshot {id}"))
            }
            None => {
                let image = self.default_image().await?;
                (image.id, image.name)
            }
        };
        // Whether an image boots a machine depends on how it runs (container or VM), so each way is listed on
        // its own: a machine only offers a runtime that Glows.AI lists for this image. Launching one it does
        // not is refused as "machine and image not matched".
        let mut specs = Vec::new();
        for runtime in ["0", "1"] {
            for page in 1..=MAX_PAGES {
                let list: SpecList = self
                    .call(
                        Method::GET,
                        "/spec/list",
                        &[
                            ("machine_category", category(query.kind).1),
                            ("from_image_id", &image_id),
                            ("instance_category", runtime),
                            ("page", &page.to_string()),
                            ("per_page", "20"),
                        ],
                        None,
                    )
                    .await?;
                let more = more_pages(page, list.pagination.num_pages, list.specs.len());
                specs.extend(
                    list.specs
                        .into_iter()
                        .filter_map(|mut spec| spec.only_runtime(runtime).then_some(spec)),
                );
                if !more {
                    break;
                }
            }
        }
        Ok(to_offers(&label, query.kind, specs))
    }

    /// Your machines that are running or on the way up or down.
    pub async fn instances(&self) -> Result<Vec<Instance>> {
        let mut out = Vec::new();
        for page in 1..=MAX_PAGES {
            let list: InstanceList = self
                .call(
                    Method::GET,
                    "/instance/list",
                    &[("page", &page.to_string()), ("per_page", "20")],
                    None,
                )
                .await?;
            let more = more_pages(page, list.pagination.num_pages, list.instances.len());
            out.extend(
                list.instances
                    .into_iter()
                    .filter_map(to_instance)
                    .filter(|i| i.state != InstanceState::Stopped),
            );
            if !more {
                break;
            }
        }
        Ok(out)
    }

    /// Rents a machine. It bills from now, and is usually still `starting` when this returns. With a
    /// `public_key`, the machine's SSH port carries it, so Astra can sign in without a key on your account.
    pub async fn launch(&self, launch: &Launch, public_key: Option<&str>) -> Result<Instance> {
        check_launch(Provider::Glows, launch)?;
        let (kind, class, model) = parse_offer(&launch.offer_id).ok_or_else(|| {
            GpuError::Invalid(format!("Unknown machine type: {}", launch.offer_id))
        })?;
        let units = launch.units.max(1);
        let extra = match launch.extra_id.as_deref() {
            None => None,
            Some(id) => Some(
                parse_extra(id)
                    .ok_or_else(|| GpuError::Invalid(format!("Unknown extra resources: {id}")))?,
            ),
        };
        let envs = launch
            .env
            .iter()
            .map(|v| format!("{}={}", v.name, v.value))
            .collect::<Vec<_>>()
            .join(";");
        if envs.chars().count() > MAX_ENV_CHARS {
            return Err(GpuError::Invalid(format!(
                "The environment variables add up to more than {MAX_ENV_CHARS} characters."
            )));
        }
        let ports = ports_field(public_key, &launch.http_ports)?;
        let source = match &launch.source {
            Some(source) => {
                let what = match source.kind {
                    SourceKind::Image => "image",
                    SourceKind::Snapshot => "snapshot",
                };
                check_id(&source.id, what)?;
                source.clone()
            }
            None => Source {
                kind: SourceKind::Image,
                id: self.default_image().await?.id,
            },
        };

        // Glows.AI refuses a second machine with the same key, so the time makes it unique.
        let mut meta_key = format!("astra.{}.{}", launch.name, unix_millis());
        meta_key.truncate(64);
        let mut body = Map::new();
        let source_field = match source.kind {
            SourceKind::Image => "from_image_id",
            SourceKind::Snapshot => "from_snap_id",
        };
        body.insert(source_field.into(), json!(source.id));
        body.insert(
            if kind == MachineKind::Cpu {
                "cpu_name"
            } else {
                "gpu_name"
            }
            .into(),
            json!(model),
        );
        body.insert("custom_meta_key".into(), json!(meta_key));
        body.insert(
            "instance_category".into(),
            json!(match launch.runtime {
                Some(Runtime::Vm) => "vm",
                _ => "container",
            }),
        );
        body.insert("region_name".into(), json!(launch.region));
        body.insert("remark".into(), json!(launch.name));
        body.insert("unit_qty".into(), json!(units));
        body.insert("ports".into(), json!(ports));
        if !class.is_empty() {
            body.insert(
                "base_resource".into(),
                json!({ "resource_id": class, "unit_qty": units }),
            );
        }
        if let Some(extra) = extra {
            let mut resource = Map::new();
            for (key, value) in [
                ("cpus", extra.cpus),
                ("ram_mb", extra.ram_mb),
                ("disk_gb", extra.disk_gb),
            ] {
                if value > 0 {
                    resource.insert(key.into(), json!(value));
                }
            }
            body.insert("extra_resource".into(), Value::Object(resource));
        }
        if let Some(command) = launch.command.as_deref().map(str::trim)
            && !command.is_empty()
        {
            body.insert("cmd".into(), json!(command));
        }
        if !envs.is_empty() {
            body.insert("envs".into(), json!(envs));
        }

        let answer: InstanceAnswer = self
            .call(Method::POST, "/instance", &[], Some(Value::Object(body)))
            .await?;
        let Some(mut instance) = to_instance(answer.instance) else {
            return Err(GpuError::Provider(
                "Glows.AI did not say which machine it started. Check the list before trying again."
                    .into(),
            ));
        };
        // What the answer leaves out is what was asked for.
        if instance.gpu.is_empty() {
            instance.gpu = model.to_string();
        }
        if instance.gpu_count == 0 && kind != MachineKind::Cpu {
            instance.gpu_count = units;
        }
        if instance.region.is_empty() {
            instance.region = launch.region.clone();
        }
        if instance.state == InstanceState::Error && instance.detail.is_none() {
            // No status yet: it has only just been asked for.
            instance.state = InstanceState::Starting;
        }
        Ok(instance)
    }

    /// Releases a machine for good: billing stops.
    pub async fn terminate(&self, id: &str) -> Result<()> {
        check_id(id, "machine")?;
        let _: Value = self
            .call(Method::DELETE, "/instance", &[("request_id", id)], None)
            .await?;
        Ok(())
    }
}

/// Whether to read the next page: by the page count when the answer has one, else while pages come back full.
fn more_pages(page: u32, num_pages: u32, items: usize) -> bool {
    if num_pages > 0 {
        page < num_pages
    } else {
        items >= PER_PAGE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{
        body_json, body_partial_json, header, method, path, query_param, query_param_is_missing,
    };
    use wiremock::{Mock, MockServer, Request, ResponseTemplate};

    const TOKEN: &str = "secret_test_token";

    fn client(server: &MockServer) -> Glows {
        Glows::with_base_url(TOKEN, &server.uri()).unwrap()
    }

    async fn mount_images(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/image/list"))
            .and(query_param("page", "1"))
            .and(query_param("per_page", "20"))
            .and(header("authorization", "Bearer secret_test_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "images": [
                    { "image_id": "img-plain", "image_name": "Ubuntu 22.04" },
                    { "image_id": "img-win", "image_name": "CUDA 12 Windows" },
                    { "image_id": "img-cuda", "image_name": "Ubuntu 22.04 CUDA 12.8" },
                ],
                "pagination": { "total": 3, "numPages": 1, "page": 1, "perPage": 20 },
            })))
            .mount(server)
            .await;
    }

    fn spec(region: &str, gpu: &str, gpus: u32, millicents: u64, avail: bool) -> Value {
        json!({
            "region_name": region,
            "machine_category": 0,
            "instance_categories": [0, 1],
            "base_resource": {
                "resource_id": if gpu.contains("4090") { "cnR4NDA5MA==" } else { "aDEwMA==" },
                "unit_qty": 1,
                "unit_spec": {
                    "cpus": 10,
                    "gpus": gpus,
                    "disk_gb": 100,
                    "gpu_name": gpu,
                    "cpu_name": "AMD EPYC",
                    "ram_mb": 43008,
                },
            },
            "extra_resources": [],
            "price": { "millicent_per_hour": millicents },
            "avail": avail,
            "max_available_units": if avail { 8 } else { 0 },
        })
    }

    fn machine(id: &str, status: &str) -> Value {
        json!({
            "instanceID": id,
            "category": "container",
            "status": status,
            "priceCent": 65,
            "hardware": { "gpuName": "NVIDIA GeForce RTX 4090", "gpuNum": 1, "cpuNum": 10 },
            "sshCred": { "user": "root", "password": "hunter2-do-not-leak" },
            "accesses": [
                { "protocol": "http", "listenPort": 8888, "url": "https://access.example.com:15693" },
                { "protocol": "ssh", "listenPort": 22, "url": "ssh://access.example.com:15692" },
            ],
            "createTime": { "seconds": 1726810944 },
            "remark": format!("astra-{id}"),
            "metaKey": "astra.x.1",
            "regionName": "Region-01",
        })
    }

    #[test]
    fn a_token_is_needed_and_never_printed() {
        assert!(matches!(
            Glows::new(""),
            Err(GpuError::NeedsKey(Provider::Glows))
        ));
        let glows = Glows::new(TOKEN).unwrap();
        assert!(!format!("{glows:?}").contains(TOKEN));
        assert!(glows.base.starts_with("https://a.glows.ai/"));
    }

    #[test]
    fn images_prefer_cuda_on_ubuntu() {
        let image = |id: &str, name: &str| ImageDto {
            image_id: id.into(),
            image_name: name.into(),
            ..ImageDto::default()
        };
        let picked = |images: Vec<ImageDto>| {
            pick_image(
                images
                    .into_iter()
                    .filter_map(|i| to_image(i, false))
                    .collect(),
            )
            .map(|i| i.id)
        };
        assert_eq!(
            picked(vec![
                image("a", "Debian"),
                image("b", "PyTorch CUDA"),
                image("c", "ubuntu cuda")
            ]),
            Some("c".into())
        );
        assert_eq!(
            picked(vec![image("a", "Debian"), image("b", "PyTorch CUDA")]),
            Some("b".into())
        );
        assert_eq!(
            picked(vec![image("a", "Debian"), image("b", "Arch")]),
            Some("a".into())
        );
        assert_eq!(picked(vec![image("", "CUDA Ubuntu")]), None);
        // The other spellings of the fields, and both at once.
        let odd: ImageList = serde_json::from_value(json!({
            "images": [{ "id": 7, "imageID": "img-7", "name": "CUDA Ubuntu", "imageName": null }]
        }))
        .unwrap();
        let image = pick_image(
            odd.images
                .into_iter()
                .filter_map(|i| to_image(i, false))
                .collect(),
        )
        .unwrap();
        assert_eq!(
            (image.id.as_str(), image.name.as_str()),
            ("img-7", "CUDA Ubuntu")
        );
    }

    #[tokio::test]
    async fn offers_group_specs_by_gpu() {
        let server = MockServer::start().await;
        mount_images(&server).await;
        Mock::given(method("GET"))
            .and(path("/spec/list"))
            .and(query_param("machine_category", "0"))
            .and(query_param("from_image_id", "img-cuda"))
            .and(query_param("page", "1"))
            .and(query_param("per_page", "20"))
            .and(header("authorization", "Bearer secret_test_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "total": 5, "numPages": 2, "page": 1, "perPage": 20 },
                "specs": [
                    spec("Region-01", "NVIDIA H100", 1, 249_000, false),
                    spec("Region-01", "NVIDIA GeForce RTX 4090", 1, 120_000, true),
                    spec("Region-02", "", 1, 10_000, true),
                ],
                "regions": [],
            })))
            .expect(2)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/spec/list"))
            .and(query_param("page", "2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "total": 5, "numPages": 2, "page": 2, "perPage": 20 },
                "specs": [
                    spec("Region-02", "NVIDIA GeForce RTX 4090", 1, 48_600, true),
                    // Cheaper, but sold out: not the price you would pay now.
                    spec("Region-03", "NVIDIA GeForce RTX 4090", 1, 30_000, false),
                    spec("Region-02", "CPU only", 0, 5_000, true),
                ],
                "regions": [],
            })))
            .expect(2)
            .mount(&server)
            .await;

        let offers = client(&server)
            .offers(&OfferQuery::default())
            .await
            .unwrap();
        let region = |id: &str, cents: u32| Region {
            id: id.into(),
            name: id.into(),
            price_cents_per_hour: Some(cents),
            available_units: Some(8),
        };
        assert_eq!(
            offers,
            vec![
                Offer {
                    provider: Provider::Glows,
                    id: "gpu|cnR4NDA5MA==|NVIDIA GeForce RTX 4090".into(),
                    kind: MachineKind::Gpu,
                    gpu: "NVIDIA GeForce RTX 4090".into(),
                    gpu_count: 1,
                    vcpus: 10,
                    memory_gib: 42,
                    storage_gib: Some(100),
                    price_cents_per_hour: Some(49),
                    image: Some("Ubuntu 22.04 CUDA 12.8".into()),
                    // Cheapest first.
                    regions: vec![region("Region-02", 49), region("Region-01", 120)],
                    runtimes: vec![Runtime::Container, Runtime::Vm],
                    max_units: 8,
                    extras: Vec::new(),
                },
                Offer {
                    provider: Provider::Glows,
                    id: "gpu|aDEwMA==|NVIDIA H100".into(),
                    kind: MachineKind::Gpu,
                    gpu: "NVIDIA H100".into(),
                    gpu_count: 1,
                    vcpus: 10,
                    memory_gib: 42,
                    storage_gib: Some(100),
                    price_cents_per_hour: Some(249),
                    image: Some("Ubuntu 22.04 CUDA 12.8".into()),
                    regions: Vec::new(),
                    runtimes: vec![Runtime::Container, Runtime::Vm],
                    max_units: 1,
                    extras: Vec::new(),
                },
            ]
        );
    }

    #[test]
    fn specs_carry_extras_runtimes_and_cpu_machines() {
        let mut a = spec("Region-01", "NVIDIA GeForce RTX 4090", 1, 120_000, true);
        a["instance_categories"] = json!([1]);
        a["extra_resources"] = json!([
            { "resource": { "cpus": 4 }, "price": { "millicent_per_hour": 20_000 } },
            { "resource": { "ram_mb": 8192, "disk_gb": 50 }, "price": { "millicent_per_hour": 15_000 } },
            // Nothing extra: not an option.
            { "resource": {}, "price": { "millicent_per_hour": 1 } },
        ]);
        a["max_available_units"] = json!(3);
        let mut b = spec("Region-02", "NVIDIA GeForce RTX 4090", 1, 110_000, true);
        b["instance_categories"] = json!(["container"]);
        b["extra_resources"] =
            json!([{ "resource": { "cpus": 4 }, "price": { "millicent_per_hour": 18_000 } }]);
        b["max_available_units"] = json!(5);
        let specs: Vec<SpecDto> = serde_json::from_value(json!([a, b])).unwrap();
        let offers = to_offers("CUDA", MachineKind::Gpu, specs);
        assert_eq!(offers.len(), 1);
        let offer = &offers[0];
        assert_eq!(offer.runtimes, [Runtime::Container, Runtime::Vm]);
        assert_eq!(offer.max_units, 5);
        assert_eq!(
            offer.extras,
            vec![
                Extra {
                    id: "0:8192:50".into(),
                    vcpus: 0,
                    memory_gib: 8,
                    storage_gib: 50,
                    price_cents_per_hour: Some(15),
                },
                Extra {
                    id: "4:0:0".into(),
                    vcpus: 4,
                    memory_gib: 0,
                    storage_gib: 0,
                    price_cents_per_hour: Some(18),
                },
            ]
        );
        assert_eq!(
            offer
                .regions
                .iter()
                .map(|r| (r.id.as_str(), r.available_units))
                .collect::<Vec<_>>(),
            [("Region-02", Some(5)), ("Region-01", Some(3))]
        );

        // A CPU machine is named by its processor and has no GPUs.
        let mut cpu = spec("Region-01", "", 0, 9_000, true);
        cpu["base_resource"]["unit_spec"]["cpu_name"] = json!("Intel Xeon 8352V");
        cpu["base_resource"]["resource_id"] = json!("");
        let specs: Vec<SpecDto> = serde_json::from_value(json!([cpu])).unwrap();
        let offers = to_offers("CUDA", MachineKind::Cpu, specs);
        assert_eq!(offers[0].id, "cpu||Intel Xeon 8352V");
        assert_eq!(offers[0].gpu, "Intel Xeon 8352V");
        assert_eq!(offers[0].gpu_count, 0);
        assert_eq!(offers[0].kind, MachineKind::Cpu);
        assert_eq!(offers[0].runtimes, [Runtime::Container, Runtime::Vm]);
    }

    #[test]
    fn offer_and_extra_ids_read_back() {
        assert_eq!(
            parse_offer("gpu|cnR4NDA5MA==|NVIDIA GeForce RTX 4090"),
            Some((MachineKind::Gpu, "cnR4NDA5MA==", "NVIDIA GeForce RTX 4090"))
        );
        assert_eq!(
            parse_offer("cpu||Intel Xeon"),
            Some((MachineKind::Cpu, "", "Intel Xeon"))
        );
        for bad in [
            "",
            "gpu",
            "gpu|x",
            "tpu|x|y",
            "gpu|x|",
            "gpu|a b|y",
            "img-cuda|RTX",
        ] {
            assert_eq!(parse_offer(bad), None, "{bad:?}");
        }
        assert_eq!(
            parse_extra("4:8192:0").map(|e| e.id()),
            Some("4:8192:0".into())
        );
        for bad in ["", "0:0:0", "4:8192", "4:8192:0:1", "a:b:c", "-1:0:0"] {
            assert!(parse_extra(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn ports_carry_ssh_with_the_key_and_each_http_port_once() {
        let ports: Value = serde_json::from_str(
            &ports_field(Some("ssh-ed25519 AAAAC3 me@laptop"), &[8888, 6006, 8888]).unwrap(),
        )
        .unwrap();
        assert_eq!(
            ports,
            json!([
                { "port": 22, "protocol": 1, "extraData": { "pubKey": { "key": "ssh-ed25519 AAAAC3" } } },
                { "port": 8888, "protocol": 2 },
                { "port": 6006, "protocol": 2 },
            ])
        );
        assert_eq!(
            ports_field(None, &[]).unwrap(),
            r#"[{"port":22,"protocol":1}]"#
        );
        assert!(ports_field(Some("-----BEGIN OPENSSH PRIVATE KEY-----"), &[]).is_err());
    }

    #[tokio::test]
    async fn images_list_yours_then_the_rest_then_ready_snapshots() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/image/list"))
            .and(query_param("owned", "true"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "numPages": 1 },
                "images": [
                    { "image_id": "img-mine", "name": "team/runtime:cuda12.2", "status": 0, "create_time": 1726810944 },
                    { "image_id": "img-gone", "name": "old", "status": 1, "create_time": 1 },
                ],
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/image/list"))
            .and(query_param_is_missing("owned"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "numPages": 1 },
                "images": [
                    { "image_id": "img-mine", "name": "team/runtime:cuda12.2", "status": 0 },
                    { "image_id": "img-cuda", "name": "Ubuntu 22.04 CUDA 12.8", "status": 0 },
                ],
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/snapshot/list"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "numPages": 1 },
                "snapshots": [
                    { "snapshot_id": "snap-ok", "instance_id": "ins-1", "status": 3, "type": 2, "domain": 0,
                      "create_time": 1726810944, "modify_time": 1726810944, "size_bytes": 12_500_000_000_u64 },
                    { "snapshot_id": "snap-busy", "instance_id": "ins-2", "status": 1, "type": 2, "domain": 0,
                      "create_time": 1, "modify_time": 1 },
                ],
            })))
            .expect(1)
            .mount(&server)
            .await;

        let images = client(&server).images().await.unwrap();
        assert_eq!(
            images,
            vec![
                Image {
                    kind: SourceKind::Image,
                    id: "img-mine".into(),
                    name: "team/runtime:cuda12.2".into(),
                    owned: true,
                    created_at: Some("2024-09-20T05:42:24Z".into()),
                    detail: None,
                },
                Image {
                    kind: SourceKind::Image,
                    id: "img-cuda".into(),
                    name: "Ubuntu 22.04 CUDA 12.8".into(),
                    owned: false,
                    created_at: None,
                    detail: None,
                },
                Image {
                    kind: SourceKind::Snapshot,
                    id: "snap-ok".into(),
                    name: "snap-ok".into(),
                    owned: true,
                    created_at: Some("2024-09-20T05:42:24Z".into()),
                    detail: Some("12.5 GB · from ins-1".into()),
                },
            ]
        );
    }

    #[tokio::test]
    async fn an_image_is_added_by_its_link_and_removed_by_its_id() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/image"))
            .and(header("authorization", "Bearer secret_test_token"))
            .and(body_json(
                json!({ "image_link": "registry.example.com/team/runtime:cuda12.2" }),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0, "msg": "", "image_id": "img-87p9kq26", "name": "runtime-cuda12-2",
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/image"))
            .and(body_json(json!({ "image_id": "img-87p9kq26" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "code": 0, "msg": "" })))
            .expect(1)
            .mount(&server)
            .await;

        let glows = client(&server);
        let image = glows
            .add_image(" registry.example.com/team/runtime:cuda12.2 ")
            .await
            .unwrap();
        assert_eq!(
            image,
            Image {
                kind: SourceKind::Image,
                id: "img-87p9kq26".into(),
                name: "runtime-cuda12-2".into(),
                owned: true,
                created_at: None,
                detail: Some("registry.example.com/team/runtime:cuda12.2".into()),
            }
        );
        glows.remove_image("img-87p9kq26").await.unwrap();

        // Refused before anything is sent.
        for bad in ["", "has space:1", "https://registry.example.com/x"] {
            assert!(matches!(
                glows.add_image(bad).await,
                Err(GpuError::Invalid(_))
            ));
        }
        assert!(matches!(
            glows.remove_image("img-1&x=2").await,
            Err(GpuError::Invalid(_))
        ));
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_machine_only_offers_the_runtimes_listed_for_the_image() {
        let server = MockServer::start().await;
        mount_images(&server).await;
        // The 4090 boots the image as a container only; the H100 only as a VM.
        for (runtime, gpu) in [("0", "NVIDIA GeForce RTX 4090"), ("1", "NVIDIA H100")] {
            Mock::given(method("GET"))
                .and(path("/spec/list"))
                .and(query_param("instance_category", runtime))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "code": 0,
                    "pagination": { "numPages": 1 },
                    "specs": [spec("Region-01", gpu, 1, 100_000, true)],
                })))
                .expect(1)
                .mount(&server)
                .await;
        }
        let offers = client(&server)
            .offers(&OfferQuery::default())
            .await
            .unwrap();
        let runtimes = |gpu: &str| {
            offers
                .iter()
                .find(|o| o.gpu == gpu)
                .map(|o| o.runtimes.clone())
        };
        assert_eq!(
            runtimes("NVIDIA GeForce RTX 4090"),
            Some(vec![Runtime::Container])
        );
        assert_eq!(runtimes("NVIDIA H100"), Some(vec![Runtime::Vm]));
    }

    #[tokio::test]
    async fn offers_are_listed_for_the_chosen_image_and_kind() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/spec/list"))
            .and(query_param("machine_category", "3"))
            .and(query_param("from_image_id", "img-mine"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "numPages": 1 },
                "specs": [spec("Region-01", "Ascend 910B", 1, 90_000, true)],
            })))
            .expect(2)
            .mount(&server)
            .await;
        let offers = client(&server)
            .offers(&OfferQuery {
                kind: MachineKind::Npu,
                source: Some(Source {
                    kind: SourceKind::Image,
                    id: "img-mine".into(),
                }),
            })
            .await
            .unwrap();
        assert_eq!(offers[0].kind, MachineKind::Npu);
        assert_eq!(offers[0].id, "npu|aDEwMA==|Ascend 910B");
        assert_eq!(offers[0].image.as_deref(), Some("img-mine"));
    }

    #[tokio::test]
    async fn no_image_is_an_error_people_can_read() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/image/list"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "code": 0, "images": null })),
            )
            .mount(&server)
            .await;
        let err = client(&server)
            .offers(&OfferQuery::default())
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "Glows.AI lists no image to start from.");
    }

    #[tokio::test]
    async fn instances_are_paged_and_mapped() {
        let server = MockServer::start().await;
        let mut paused = machine("ins-paused", "Paused");
        paused["accesses"] = json!(null);
        let mut odd = machine("ins-odd", "PriceChanged");
        // Fields of the wrong type read as empty instead of failing the list.
        odd["priceCent"] = json!("n/a");
        odd["hardware"] = json!(null);
        odd["createTime"] = json!("soon");
        odd["remark"] = json!(null);
        Mock::given(method("GET"))
            .and(path("/instance/list"))
            .and(query_param("page", "1"))
            .and(query_param("per_page", "20"))
            .and(header("authorization", "Bearer secret_test_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "total": 6, "numPages": 2, "page": 1, "perPage": 20 },
                "instances": [machine("ins-run", "Running"), machine("ins-queued", "SchedQueued"), paused],
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instance/list"))
            .and(query_param("page", "2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "pagination": { "total": 6, "numPages": 2, "page": 2, "perPage": 20 },
                "instances": [machine("ins-cancel", "Canceling"), machine("ins-done", "Finished"), odd],
            })))
            .expect(1)
            .mount(&server)
            .await;

        let instances = client(&server).instances().await.unwrap();
        assert_eq!(
            instances[0],
            Instance {
                provider: Provider::Glows,
                id: "ins-run".into(),
                name: "astra-ins-run".into(),
                state: InstanceState::Running,
                gpu: "NVIDIA GeForce RTX 4090".into(),
                gpu_count: 1,
                region: "Region-01".into(),
                price_cents_per_hour: Some(65),
                destination: Some("root@access.example.com:15692".into()),
                detail: None,
                created_at: Some("2024-09-20T05:42:24Z".into()),
                web: vec![WebAccess {
                    port: 8888,
                    url: "https://access.example.com:15693".into(),
                }],
            }
        );
        let seen: Vec<(&str, InstanceState, Option<&str>, Option<&str>)> = instances
            .iter()
            .map(|i| {
                (
                    i.id.as_str(),
                    i.state,
                    i.destination.as_deref(),
                    i.detail.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            vec![
                (
                    "ins-run",
                    InstanceState::Running,
                    Some("root@access.example.com:15692"),
                    None
                ),
                (
                    "ins-queued",
                    InstanceState::Starting,
                    None,
                    Some("SchedQueued")
                ),
                (
                    "ins-cancel",
                    InstanceState::Stopping,
                    None,
                    Some("Canceling")
                ),
                ("ins-odd", InstanceState::Error, None, Some("PriceChanged")),
            ]
        );
        let odd = &instances[3];
        assert_eq!(odd.name, "ins-odd");
        assert_eq!(odd.price_cents_per_hour, None);
        assert_eq!(odd.created_at, None);
        // The password Glows.AI sends is not kept anywhere.
        assert!(!format!("{instances:?}").contains("hunter2"));
    }

    #[test]
    fn every_documented_status_has_a_state() {
        for (status, state) in [
            ("Running", InstanceState::Running),
            ("SchedInit", InstanceState::Starting),
            ("SchedQueued", InstanceState::Starting),
            ("Pending", InstanceState::Starting),
            ("Resuming", InstanceState::Starting),
            ("Rebooted", InstanceState::Starting),
            ("Migrating", InstanceState::Starting),
            ("Canceling", InstanceState::Stopping),
            ("Pausing", InstanceState::Stopping),
            ("Exited", InstanceState::Stopped),
            ("Finished", InstanceState::Stopped),
            ("Paused", InstanceState::Stopped),
            ("Snapshotted", InstanceState::Stopped),
            ("ExitSnapshotted", InstanceState::Stopped),
            ("Checkpointed", InstanceState::Stopped),
            ("Unavail", InstanceState::Error),
            ("InvalidNodeStatus", InstanceState::Error),
            ("PriceChanged", InstanceState::Error),
            ("SomethingNew", InstanceState::Error),
        ] {
            assert_eq!(state_of(status), state, "{status}");
        }
    }

    #[test]
    fn ssh_addresses_are_read_without_their_user_info() {
        assert_eq!(
            ssh_address("ssh://access.example.com:15692"),
            Some(("access.example.com", Some(15692)))
        );
        assert_eq!(
            ssh_address("ssh://root:pw@access.example.com:22/"),
            Some(("access.example.com", Some(22)))
        );
        assert_eq!(
            ssh_address("access.example.com"),
            Some(("access.example.com", None))
        );
        assert_eq!(ssh_address("ssh://access.example.com:port"), None);
        // An empty address gives no destination.
        let mut running = machine("ins-1", "Running");
        running["accesses"] = json!([{ "protocol": "ssh", "listenPort": 22, "url": "" }]);
        let instance = to_instance(serde_json::from_value(running).unwrap()).unwrap();
        assert_eq!(instance.destination, None);
    }

    #[tokio::test]
    async fn launch_sends_what_was_asked_for() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/instance"))
            .and(header("authorization", "Bearer secret_test_token"))
            .and(body_partial_json(json!({
                "from_image_id": "img-cuda",
                "gpu_name": "NVIDIA GeForce RTX 4090",
                "instance_category": "container",
                "region_name": "Region-01",
                "remark": "astra-gpu",
                "unit_qty": 1,
                "base_resource": { "resource_id": "cnR4NDA5MA==", "unit_qty": 1 },
                "ports": r#"[{"port":22,"protocol":1}]"#,
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                // As little as an answer could hold.
                "instance": { "instanceID": "ins-new", "status": "SchedQueued", "remark": "astra-gpu" },
            })))
            .expect(1)
            .mount(&server)
            .await;

        mount_images(&server).await;
        let launched = client(&server)
            .launch(
                &Launch::basic(
                    Provider::Glows,
                    "gpu|cnR4NDA5MA==|NVIDIA GeForce RTX 4090",
                    "Region-01",
                    "astra-gpu",
                ),
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            launched,
            Instance {
                provider: Provider::Glows,
                id: "ins-new".into(),
                name: "astra-gpu".into(),
                state: InstanceState::Starting,
                gpu: "NVIDIA GeForce RTX 4090".into(),
                gpu_count: 1,
                region: "Region-01".into(),
                price_cents_per_hour: None,
                destination: None,
                detail: Some("SchedQueued".into()),
                created_at: None,
                web: Vec::new(),
            }
        );

        let requests: Vec<Request> = server.received_requests().await.unwrap();
        let body: Value = serde_json::from_slice(&requests.last().unwrap().body).unwrap();
        let meta_key = body["custom_meta_key"].as_str().unwrap();
        assert!(meta_key.starts_with("astra.astra-gpu."), "{meta_key}");
        assert!(meta_key.len() <= 64);
        assert_eq!(body.as_object().unwrap().len(), 9);
    }

    #[tokio::test]
    async fn launch_sends_every_developer_option() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/instance"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                "instance": { "instanceID": "ins-new", "status": "SchedQueued" },
            })))
            .expect(1)
            .mount(&server)
            .await;
        let launch = Launch {
            source: Some(Source {
                kind: SourceKind::Snapshot,
                id: "snap-1".into(),
            }),
            units: 2,
            extra_id: Some("4:8192:0".into()),
            runtime: Some(Runtime::Vm),
            command: Some("  python train.py --epochs 3  ".into()),
            env: vec![
                crate::EnvVar {
                    name: "WANDB_MODE".into(),
                    value: "offline".into(),
                },
                crate::EnvVar {
                    name: "HF_HOME".into(),
                    value: "/data/hf".into(),
                },
            ],
            http_ports: vec![8888],
            ..Launch::basic(
                Provider::Glows,
                "gpu|cnR4NDA5MA==|NVIDIA GeForce RTX 4090",
                "Region-01",
                "astra-train",
            )
        };
        let launched = client(&server)
            .launch(&launch, Some("ssh-ed25519 AAAAC3 me@laptop"))
            .await
            .unwrap();
        // The answer leaves the hardware out: it is what was asked for.
        assert_eq!(launched.gpu_count, 2);
        assert_eq!(launched.name, "ins-new");

        let requests: Vec<Request> = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 1, "a snapshot needs no image lookup");
        let mut body: Value = serde_json::from_slice(&requests[0].body).unwrap();
        body.as_object_mut().unwrap().remove("custom_meta_key");
        assert_eq!(
            body,
            json!({
                "from_snap_id": "snap-1",
                "gpu_name": "NVIDIA GeForce RTX 4090",
                "instance_category": "vm",
                "region_name": "Region-01",
                "remark": "astra-train",
                "unit_qty": 2,
                "base_resource": { "resource_id": "cnR4NDA5MA==", "unit_qty": 2 },
                "extra_resource": { "cpus": 4, "ram_mb": 8192 },
                "cmd": "python train.py --epochs 3",
                "envs": "WANDB_MODE=offline;HF_HOME=/data/hf",
                "ports": r#"[{"extraData":{"pubKey":{"key":"ssh-ed25519 AAAAC3"}},"port":22,"protocol":1},{"port":8888,"protocol":2}]"#,
            })
        );
    }

    #[tokio::test]
    async fn a_bad_launch_is_refused_before_any_request() {
        let server = MockServer::start().await;
        let glows = client(&server);
        let good = Launch::basic(
            Provider::Glows,
            "gpu|cnR4NDA5MA==|NVIDIA GeForce RTX 4090",
            "Region-01",
            "astra-gpu",
        );
        let bad = [
            Launch {
                offer_id: "no-separator".into(),
                ..good.clone()
            },
            Launch {
                offer_id: "img-cuda|NVIDIA GeForce RTX 4090".into(),
                ..good.clone()
            },
            Launch {
                extra_id: Some("lots".into()),
                ..good.clone()
            },
            Launch {
                source: Some(Source {
                    kind: SourceKind::Image,
                    id: "img-1&x=2".into(),
                }),
                ..good.clone()
            },
            Launch {
                env: vec![crate::EnvVar {
                    name: "BIG".into(),
                    value: "x".repeat(600),
                }],
                ..good.clone()
            },
            Launch {
                name: "A".into(),
                ..good.clone()
            },
            Launch {
                region: " ".into(),
                ..good.clone()
            },
            Launch {
                provider: Provider::Lambda,
                ..good.clone()
            },
        ];
        for request in bad {
            assert!(
                matches!(
                    glows.launch(&request, None).await,
                    Err(GpuError::Invalid(_))
                ),
                "{request:?}"
            );
        }
        assert!(matches!(
            glows.terminate("ins-1&page=2").await,
            Err(GpuError::Invalid(_))
        ));
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn terminate_deletes_by_request_id() {
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/instance"))
            .and(query_param("request_id", "ins-1"))
            .and(header("authorization", "Bearer secret_test_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "code": 0, "msg": "" })))
            .expect(1)
            .mount(&server)
            .await;
        client(&server).terminate("ins-1").await.unwrap();
    }

    #[tokio::test]
    async fn application_errors_are_shown() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/image/list"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "code": 176, "msg": "TokenInvalid" })),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/instance"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "code": 215, "msg": "NoResourceAvailable" })),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instance/list"))
            .respond_with(
                ResponseTemplate::new(429).set_body_string("Too many requests, slow down"),
            )
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/instance"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "code": 6, "msg": "ParamIllegal: request_id" })),
            )
            .mount(&server)
            .await;

        let glows = client(&server);
        let err = glows.offers(&OfferQuery::default()).await.unwrap_err();
        assert!(matches!(err, GpuError::Provider(_)), "{err:?}");
        assert_eq!(
            err.to_string(),
            "The Glows.AI SDK token is invalid or expired."
        );

        let err = glows
            .launch(
                &Launch {
                    source: Some(Source {
                        kind: SourceKind::Image,
                        id: "img-cuda".into(),
                    }),
                    ..Launch::basic(
                        Provider::Glows,
                        "gpu|aDEwMA==|NVIDIA H100",
                        "Region-01",
                        "astra-gpu",
                    )
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "No capacity for that GPU right now.");

        let err = glows.instances().await.unwrap_err();
        assert!(matches!(err, GpuError::Provider(_)), "{err:?}");
        assert_eq!(
            err.to_string(),
            "Glows.AI is limiting how often Astra may ask. Try again in a minute."
        );

        let err = glows.terminate("ins-1").await.unwrap_err();
        assert_eq!(err.to_string(), "ParamIllegal: request_id");
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instance/list"))
            .respond_with(
                ResponseTemplate::new(307)
                    .insert_header("location", format!("{}/elsewhere", server.uri())),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/elsewhere"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "code": 0, "instances": [] })),
            )
            .expect(0)
            .mount(&server)
            .await;

        let err = client(&server).instances().await.unwrap_err();
        assert_eq!(err.to_string(), "Glows.AI answered HTTP 307.");
    }

    #[test]
    fn a_published_port_is_a_plain_web_address_or_nothing() {
        assert_eq!(
            web_url(" https://access.example.com:15693/ ").as_deref(),
            Some("https://access.example.com:15693/")
        );
        assert_eq!(
            web_url("http://10.0.0.2:8080").as_deref(),
            Some("http://10.0.0.2:8080")
        );
        // No credentials in the address, no other schemes, nothing a page would read as markup.
        assert_eq!(web_url("https://user:pw@access.example.com"), None);
        assert_eq!(web_url("javascript:alert(1)"), None);
        assert_eq!(web_url("ssh://access.example.com:22"), None);
        assert_eq!(web_url("https://"), None);
        assert_eq!(web_url("https://a.example.com/\"x"), None);
        assert_eq!(web_url(""), None);
    }
}
