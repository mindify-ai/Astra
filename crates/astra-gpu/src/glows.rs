//! Glows.AI (`https://a.glows.ai/sdk/v1`): GPU containers, signed in to with an SDK token.
//!
//! A machine is started from an image, so an offer is a GPU model together with the image it boots, and its
//! id is `<image id>|<gpu name>`. The machine is reached over SSH as `root` on the address Glows.AI forwards.
//! Glows.AI also gives a password for it; Astra signs in with keys only, so the password is never read.
//!
//! This follows the published SDK reference and has not been run against a live account, so every field is
//! optional and one of an unexpected type reads as empty instead of failing the whole answer.

use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::http::{self, lenient};
use crate::{
    GpuError, Instance, InstanceState, Launch, Offer, Provider, Region, Result, check_launch,
    destination, sort_offers,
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
}

struct Image {
    id: String,
    name: String,
}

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
    #[serde(deserialize_with = "lenient::or_default")]
    base_resource: BaseResource,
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

    /// Cents an hour, from thousandths of a cent.
    fn price_cents(&self) -> Option<u32> {
        self.price
            .millicent_per_hour
            .filter(|m| *m > 0.0)
            .map(|m| (m / 1000.0).round() as u32)
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct BaseResource {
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
    #[serde(deserialize_with = "lenient::u32")]
    ram_mb: u32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Price {
    #[serde(deserialize_with = "lenient::opt_f64")]
    millicent_per_hour: Option<f64>,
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

/// The image a machine boots: one with CUDA on Ubuntu when there is one, so the GPU works out of the box.
fn pick_image(images: Vec<ImageDto>) -> Option<Image> {
    let images: Vec<Image> = images
        .into_iter()
        .map(|i| Image {
            id: first_set([i.image_id, i.image_id_camel, i.id]),
            name: first_set([i.image_name, i.image_name_camel, i.name]),
        })
        .filter(|i| !i.id.is_empty() && !i.id.contains('|'))
        .collect();
    let has = |image: &Image, word: &str| image.name.to_ascii_lowercase().contains(word);
    let best = images
        .iter()
        .position(|i| has(i, "cuda") && has(i, "ubuntu"))
        .or_else(|| images.iter().position(|i| has(i, "cuda")))
        .unwrap_or(0);
    images.into_iter().nth(best)
}

/// One offer per GPU model, from the per-region specs.
fn to_offers(image: &Image, specs: Vec<SpecDto>) -> Vec<Offer> {
    struct Group {
        offer: Offer,
        /// Whether the offer's price is one you can get now (a region with capacity).
        price_available: bool,
    }
    let mut groups: Vec<Group> = Vec::new();
    for spec in specs {
        let unit = &spec.base_resource.unit_spec;
        let gpu = unit.gpu_name.trim();
        if unit.gpus == 0 || gpu.is_empty() {
            continue;
        }
        let available = spec.available();
        let price = spec.price_cents();
        let at = match groups.iter().position(|g| g.offer.gpu == gpu) {
            Some(at) => at,
            None => {
                groups.push(Group {
                    offer: Offer {
                        provider: Provider::Glows,
                        id: format!("{}|{gpu}", image.id),
                        gpu: gpu.to_string(),
                        gpu_count: unit.gpus,
                        vcpus: unit.cpus,
                        memory_gib: (f64::from(unit.ram_mb) / 1024.0).round() as u32,
                        storage_gib: unit.disk_gb,
                        price_cents_per_hour: None,
                        image: Some(if image.name.is_empty() {
                            image.id.clone()
                        } else {
                            image.name.clone()
                        }),
                        regions: Vec::new(),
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
        let region = spec.region_name.trim();
        if available && !region.is_empty() && group.offer.regions.iter().all(|r| r.id != region) {
            group.offer.regions.push(Region {
                id: region.to_string(),
                name: region.to_string(),
            });
        }
    }
    let mut offers: Vec<Offer> = groups.into_iter().map(|g| g.offer).collect();
    sort_offers(&mut offers);
    offers
}

/// `2024-09-20T05:42:24Z` from seconds since 1970.
fn rfc3339(seconds: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(seconds, 0)
        .filter(|_| seconds > 0)
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// When a machine was made: the reference shows `{"seconds": n}`; a bare number is read the same way.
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
    })
}

/// An id goes into a query string (encoded), and is held to what Glows.AI's ids are made of.
fn check_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(())
    } else {
        Err(GpuError::Invalid(format!(
            "Not a Glows.AI machine id: {id}"
        )))
    }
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

    async fn image(&self) -> Result<Image> {
        let list: ImageList = self
            .call(
                Method::GET,
                "/image/list",
                &[("page", "1"), ("per_page", "20")],
                None,
            )
            .await?;
        pick_image(list.images)
            .ok_or_else(|| GpuError::Provider("Glows.AI lists no image to start from.".into()))
    }

    /// What Glows.AI rents, cheapest first: one offer per GPU model, booting a CUDA image. A model with no
    /// region has no capacity right now.
    pub async fn offers(&self) -> Result<Vec<Offer>> {
        let image = self.image().await?;
        let mut specs = Vec::new();
        for page in 1..=MAX_PAGES {
            let list: SpecList = self
                .call(
                    Method::GET,
                    "/spec/list",
                    &[
                        ("machine_category", "0"),
                        ("from_image_id", &image.id),
                        ("page", &page.to_string()),
                        ("per_page", "20"),
                    ],
                    None,
                )
                .await?;
            let more = more_pages(page, list.pagination.num_pages, list.specs.len());
            specs.extend(list.specs);
            if !more {
                break;
            }
        }
        Ok(to_offers(&image, specs))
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

    /// Rents a machine. It bills from now, and is usually still `starting` when this returns.
    pub async fn launch(&self, launch: &Launch) -> Result<Instance> {
        check_launch(Provider::Glows, launch)?;
        let (image_id, gpu_name) = launch
            .offer_id
            .split_once('|')
            .filter(|(image, gpu)| !image.trim().is_empty() && !gpu.trim().is_empty())
            .ok_or_else(|| {
                GpuError::Invalid(format!("Unknown machine type: {}", launch.offer_id))
            })?;
        // Glows.AI refuses a second machine with the same key, so the time makes it unique.
        let mut meta_key = format!("astra.{}.{}", launch.name, unix_millis());
        meta_key.truncate(64);
        let answer: InstanceAnswer = self
            .call(
                Method::POST,
                "/instance",
                &[],
                Some(json!({
                    "from_image_id": image_id,
                    "gpu_name": gpu_name,
                    "custom_meta_key": meta_key,
                    "instance_category": "container",
                    "region_name": launch.region,
                    "remark": launch.name,
                    "unit_qty": 1,
                })),
            )
            .await?;
        let Some(mut instance) = to_instance(answer.instance) else {
            return Err(GpuError::Provider(
                "Glows.AI did not say which machine it started. Check the list before trying again."
                    .into(),
            ));
        };
        // What the answer leaves out is what was asked for.
        if instance.gpu.is_empty() {
            instance.gpu = gpu_name.to_string();
        }
        if instance.gpu_count == 0 {
            instance.gpu_count = 1;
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
        check_id(id)?;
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
    use wiremock::matchers::{body_partial_json, header, method, path, query_param};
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
                "resource_id": "res-1",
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
        let picked = |images: Vec<ImageDto>| pick_image(images).map(|i| i.id);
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
        let image = pick_image(odd.images).unwrap();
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
            .expect(1)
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
            .expect(1)
            .mount(&server)
            .await;

        let offers = client(&server).offers().await.unwrap();
        assert_eq!(
            offers,
            vec![
                Offer {
                    provider: Provider::Glows,
                    id: "img-cuda|NVIDIA GeForce RTX 4090".into(),
                    gpu: "NVIDIA GeForce RTX 4090".into(),
                    gpu_count: 1,
                    vcpus: 10,
                    memory_gib: 42,
                    storage_gib: Some(100),
                    price_cents_per_hour: Some(49),
                    image: Some("Ubuntu 22.04 CUDA 12.8".into()),
                    regions: vec![
                        Region {
                            id: "Region-01".into(),
                            name: "Region-01".into()
                        },
                        Region {
                            id: "Region-02".into(),
                            name: "Region-02".into()
                        },
                    ],
                },
                Offer {
                    provider: Provider::Glows,
                    id: "img-cuda|NVIDIA H100".into(),
                    gpu: "NVIDIA H100".into(),
                    gpu_count: 1,
                    vcpus: 10,
                    memory_gib: 42,
                    storage_gib: Some(100),
                    price_cents_per_hour: Some(249),
                    image: Some("Ubuntu 22.04 CUDA 12.8".into()),
                    regions: Vec::new(),
                },
            ]
        );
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
        let err = client(&server).offers().await.unwrap_err();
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
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "code": 0,
                // As little as an answer could hold.
                "instance": { "instanceID": "ins-new", "status": "SchedQueued", "remark": "astra-gpu" },
            })))
            .expect(1)
            .mount(&server)
            .await;

        let launched = client(&server)
            .launch(&Launch {
                provider: Provider::Glows,
                offer_id: "img-cuda|NVIDIA GeForce RTX 4090".into(),
                region: "Region-01".into(),
                name: "astra-gpu".into(),
            })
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
            }
        );

        let requests: Vec<Request> = server.received_requests().await.unwrap();
        let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
        let meta_key = body["custom_meta_key"].as_str().unwrap();
        assert!(meta_key.starts_with("astra.astra-gpu."), "{meta_key}");
        assert!(meta_key.len() <= 64);
        assert_eq!(body.as_object().unwrap().len(), 7);
    }

    #[tokio::test]
    async fn a_bad_launch_is_refused_before_any_request() {
        let server = MockServer::start().await;
        let glows = client(&server);
        let good = Launch {
            provider: Provider::Glows,
            offer_id: "img-cuda|NVIDIA GeForce RTX 4090".into(),
            region: "Region-01".into(),
            name: "astra-gpu".into(),
        };
        let bad = [
            Launch {
                offer_id: "no-separator".into(),
                ..good.clone()
            },
            Launch {
                offer_id: "img-cuda|".into(),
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
            assert!(matches!(
                glows.launch(&request).await,
                Err(GpuError::Invalid(_))
            ));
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
        let err = glows.offers().await.unwrap_err();
        assert!(matches!(err, GpuError::Provider(_)), "{err:?}");
        assert_eq!(
            err.to_string(),
            "The Glows.AI SDK token is invalid or expired."
        );

        let err = glows
            .launch(&Launch {
                provider: Provider::Glows,
                offer_id: "img-cuda|NVIDIA H100".into(),
                region: "Region-01".into(),
                name: "astra-gpu".into(),
            })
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
}
