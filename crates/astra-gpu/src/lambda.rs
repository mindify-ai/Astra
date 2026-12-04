//! Lambda Cloud (`https://cloud.lambda.com/api/v1`): on-demand GPU machines, signed in to with an API key.
//!
//! A machine boots Lambda's own Ubuntu image and lets the `ubuntu` user in with an SSH key that is registered
//! on the account, so a launch first makes sure your public key is there.

use std::time::Duration;

use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio::time::Instant;

use crate::http;
use crate::{
    GpuError, Instance, InstanceState, Launch, MachineKind, Offer, Provider, Region, Result,
    Runtime, check_launch, destination, key_parts, sort_offers,
};

const BASE_URL: &str = "https://cloud.lambda.com/api/v1";
const WHO: &str = "Lambda";

/// Lambda allows about one request a second, so requests from one client are spaced at least this far apart.
const REQUEST_GAP: Duration = Duration::from_millis(1100);

/// Most pages of instances read (100 machines a page).
const MAX_PAGES: usize = 20;

/// The user Lambda's images let in over SSH.
const SSH_USER: &str = "ubuntu";

/// A Lambda Cloud account.
pub struct Lambda {
    http: reqwest::Client,
    base: String,
    key: String,
    gap: Duration,
    /// When the last request was sent; held while one is in flight, so requests go out one at a time.
    last: Mutex<Option<Instant>>,
}

impl std::fmt::Debug for Lambda {
    // The key is left out on purpose.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lambda").finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct Data<T> {
    data: T,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TypeEntry {
    instance_type: InstanceType,
    regions_with_capacity_available: Vec<RegionDto>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct InstanceType {
    name: String,
    gpu_description: String,
    price_cents_per_hour: Option<u32>,
    specs: Specs,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Specs {
    vcpus: u32,
    memory_gib: u32,
    storage_gib: Option<u32>,
    gpus: u32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RegionDto {
    name: String,
    description: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct InstanceDto {
    id: String,
    name: Option<String>,
    ip: Option<String>,
    status: String,
    region: RegionDto,
    instance_type: InstanceType,
}

#[derive(Deserialize)]
struct InstancePage {
    data: Vec<InstanceDto>,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SshKey {
    name: String,
    public_key: String,
}

#[derive(Deserialize)]
struct Launched {
    instance_ids: Vec<String>,
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    message: String,
    #[serde(default)]
    suggestion: Option<String>,
}

/// A failed request as Lambda explains it, or the status when it does not.
fn explain(status: reqwest::StatusCode, body: &str) -> GpuError {
    if let Ok(ErrorBody { error }) = serde_json::from_str::<ErrorBody>(body) {
        let message = error.message.trim();
        let suggestion = error.suggestion.as_deref().map(str::trim).unwrap_or("");
        if !message.is_empty() {
            return GpuError::Provider(http::truncate(&if suggestion.is_empty() {
                message.to_string()
            } else {
                format!("{message} {suggestion}")
            }));
        }
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return GpuError::Provider(
            "Lambda is limiting how often Astra may ask. Try again in a moment.".into(),
        );
    }
    GpuError::Http(format!("{WHO} answered HTTP {}.", status.as_u16()))
}

/// An instance id is put in a URL path, so it is held to what Lambda's ids are made of.
fn check_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if ok {
        Ok(())
    } else {
        Err(GpuError::Invalid(format!("Not a Lambda machine id: {id}")))
    }
}

/// The name a key is registered under: `astra-` and eight hex digits of a hash of the key (FNV-1a, so the
/// same key gets the same name on every machine and in every release).
fn key_name(body: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in body.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("astra-{:08x}", hash >> 32)
}

fn to_offer(entry: TypeEntry) -> Offer {
    let t = entry.instance_type;
    Offer {
        provider: Provider::Lambda,
        id: t.name,
        kind: MachineKind::Gpu,
        gpu: t.gpu_description,
        gpu_count: t.specs.gpus,
        vcpus: t.specs.vcpus,
        memory_gib: t.specs.memory_gib,
        storage_gib: t.specs.storage_gib,
        price_cents_per_hour: t.price_cents_per_hour,
        image: None,
        regions: entry
            .regions_with_capacity_available
            .into_iter()
            .filter(|r| !r.name.is_empty())
            .map(|r| {
                let name = if r.description.is_empty() {
                    r.name.clone()
                } else {
                    r.description
                };
                Region::named(r.name, name)
            })
            .collect(),
        runtimes: vec![Runtime::Vm],
        max_units: 1,
        extras: Vec::new(),
    }
}

fn to_instance(dto: InstanceDto) -> Instance {
    let state = match dto.status.as_str() {
        "booting" => InstanceState::Starting,
        "active" => InstanceState::Running,
        "terminating" => InstanceState::Stopping,
        "terminated" | "preempted" => InstanceState::Stopped,
        // `unhealthy`, and any status added later.
        _ => InstanceState::Error,
    };
    let running = state == InstanceState::Running;
    let destination = dto
        .ip
        .as_deref()
        .filter(|_| running)
        .and_then(|ip| destination(SSH_USER, ip.trim(), None));
    Instance {
        provider: Provider::Lambda,
        name: dto
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| dto.id.clone()),
        id: dto.id,
        state,
        gpu: dto.instance_type.gpu_description,
        gpu_count: dto.instance_type.specs.gpus,
        region: dto.region.name,
        price_cents_per_hour: dto.instance_type.price_cents_per_hour,
        destination,
        detail: (!running && !dto.status.is_empty()).then_some(dto.status),
        created_at: None,
        web: Vec::new(),
    }
}

impl Lambda {
    /// An account signed in to with `api_key`, which is only ever sent to Lambda.
    pub fn new(api_key: &str) -> Result<Lambda> {
        Lambda::build(api_key, BASE_URL, REQUEST_GAP, true)
    }

    /// Against a mock server: plain HTTP, and no wait between requests.
    #[cfg(test)]
    fn with_base_url(api_key: &str, base: &str) -> Result<Lambda> {
        Lambda::build(api_key, base, Duration::ZERO, false)
    }

    fn build(api_key: &str, base: &str, gap: Duration, https_only: bool) -> Result<Lambda> {
        let key = api_key.trim();
        if key.is_empty() {
            return Err(GpuError::NeedsKey(Provider::Lambda));
        }
        Ok(Lambda {
            http: http::client(https_only)?,
            base: base.trim_end_matches('/').to_string(),
            key: key.to_string(),
            gap,
            last: Mutex::new(None),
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
        let mut request = self.http.request(method, url).bearer_auth(&self.key);
        if let Some(body) = &body {
            request = request.json(body);
        }
        let answer = {
            let mut last = self.last.lock().await;
            if let Some(at) = *last {
                tokio::time::sleep_until(at + self.gap).await;
            }
            let answer = request.send().await;
            *last = Some(Instant::now());
            answer
        };
        let answer = answer.map_err(|e| http::unreachable(WHO, &e))?;
        let status = answer.status();
        let text = answer
            .text()
            .await
            .map_err(|e| http::unreachable(WHO, &e))?;
        if !status.is_success() {
            return Err(explain(status, &text));
        }
        serde_json::from_str(&text).map_err(|_| http::unreadable(WHO))
    }

    /// What Lambda rents, cheapest first. A type with no region has no capacity right now.
    pub async fn offers(&self) -> Result<Vec<Offer>> {
        let types: Data<std::collections::BTreeMap<String, TypeEntry>> =
            self.call(Method::GET, "/instance-types", &[], None).await?;
        let mut offers: Vec<Offer> = types
            .data
            .into_iter()
            .map(|(name, mut entry)| {
                // The map key is the name a launch takes; the entry repeats it.
                if entry.instance_type.name.is_empty() {
                    entry.instance_type.name = name;
                }
                to_offer(entry)
            })
            .filter(|o| o.gpu_count > 0)
            .collect();
        sort_offers(&mut offers);
        Ok(offers)
    }

    /// Your machines that are running or on the way up or down.
    pub async fn instances(&self) -> Result<Vec<Instance>> {
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut query = vec![("page_size", "100")];
            if let Some(token) = &token {
                query.push(("page_token", token));
            }
            let page: InstancePage = self.call(Method::GET, "/instances", &query, None).await?;
            out.extend(
                page.data
                    .into_iter()
                    .map(to_instance)
                    .filter(|i| i.state != InstanceState::Stopped),
            );
            token = page.page_token.filter(|t| !t.is_empty());
            if token.is_none() {
                break;
            }
        }
        Ok(out)
    }

    async fn instance(&self, id: &str) -> Result<Instance> {
        check_id(id)?;
        let found: Data<InstanceDto> = self
            .call(Method::GET, &format!("/instances/{id}"), &[], None)
            .await?;
        Ok(to_instance(found.data))
    }

    /// The name of the account's SSH key that is this public key, registering it first when there is none.
    async fn ensure_key(&self, kind: &str, body: &str) -> Result<String> {
        let keys: Data<Vec<SshKey>> = self.call(Method::GET, "/ssh-keys", &[], None).await?;
        let same = |k: &SshKey| key_parts(&k.public_key).is_ok_and(|parts| parts == (kind, body));
        if let Some(key) = keys.data.iter().find(|k| same(k) && !k.name.is_empty()) {
            return Ok(key.name.clone());
        }
        let name = key_name(body);
        // The comment is replaced: yours usually names this computer, which Lambda has no use for.
        let added: Data<SshKey> = self
            .call(
                Method::POST,
                "/ssh-keys",
                &[],
                Some(json!({ "name": name, "public_key": format!("{kind} {body} astra") })),
            )
            .await?;
        Ok(if added.data.name.is_empty() {
            name
        } else {
            added.data.name
        })
    }

    /// Rents a machine that lets `public_key` (one line, as in `~/.ssh/id_ed25519.pub`) in over SSH. It bills
    /// from now, and is usually still `starting` when this returns.
    pub async fn launch(&self, launch: &Launch, public_key: &str) -> Result<Instance> {
        check_launch(Provider::Lambda, launch)?;
        let (kind, body) = key_parts(public_key)?;
        let key = self.ensure_key(kind, body).await?;
        let launched: Data<Launched> = self
            .call(
                Method::POST,
                "/instance-operations/launch",
                &[],
                Some(json!({
                    "region_name": launch.region,
                    "instance_type_name": launch.offer_id,
                    "ssh_key_names": [key],
                    "name": launch.name,
                })),
            )
            .await?;
        let Some(id) = launched.data.instance_ids.into_iter().next() else {
            return Err(GpuError::Provider(
                "Lambda did not say which machine it started. Check the list before trying again."
                    .into(),
            ));
        };
        // The machine is rented by now, so failing to read it back must not look like a failed launch.
        match self.instance(&id).await {
            Ok(instance) => Ok(instance),
            Err(_) => Ok(self.just_launched(id, launch).await),
        }
    }

    /// A launched machine that could not be read back, described from what was asked for.
    async fn just_launched(&self, id: String, launch: &Launch) -> Instance {
        let offer = self
            .offers()
            .await
            .ok()
            .and_then(|offers| offers.into_iter().find(|o| o.id == launch.offer_id));
        Instance {
            provider: Provider::Lambda,
            id,
            name: launch.name.clone(),
            state: InstanceState::Starting,
            gpu: offer
                .as_ref()
                .map_or_else(|| launch.offer_id.clone(), |o| o.gpu.clone()),
            gpu_count: offer.as_ref().map_or(1, |o| o.gpu_count),
            region: launch.region.clone(),
            price_cents_per_hour: offer.and_then(|o| o.price_cents_per_hour),
            destination: None,
            detail: Some("booting".into()),
            created_at: None,
            web: Vec::new(),
        }
    }

    /// Terminates a machine for good: its disk is deleted and billing stops.
    pub async fn terminate(&self, id: &str) -> Result<()> {
        check_id(id)?;
        let _: Value = self
            .call(
                Method::POST,
                "/instance-operations/terminate",
                &[],
                Some(json!({ "instance_ids": [id] })),
            )
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{
        body_json, header, method, path, query_param, query_param_is_missing,
    };
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const KEY: &str = "secret_test_key";
    const PUBLIC_KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H me@laptop";

    fn client(server: &MockServer) -> Lambda {
        Lambda::with_base_url(KEY, &server.uri()).unwrap()
    }

    fn instance_type(name: &str, gpu: &str, price: u32, gpus: u32) -> Value {
        json!({
            "name": name,
            "description": format!("{gpus}x {gpu}"),
            "gpu_description": gpu,
            "price_cents_per_hour": price,
            "specs": { "vcpus": 30, "memory_gib": 200, "storage_gib": 1400, "gpus": gpus },
            "architecture": "x86_64",
        })
    }

    fn instance(id: &str, status: &str, ip: Option<&str>) -> Value {
        json!({
            "id": id,
            "name": format!("astra-{id}"),
            "ip": ip,
            "status": status,
            "region": { "name": "us-west-1", "description": "California, USA" },
            "instance_type": instance_type("gpu_1x_a10", "A10 (24 GB PCIe)", 75, 1),
            "ssh_key_names": ["laptop"],
            "hostname": "10-0-8-196.cloud.lambdalabs.com",
        })
    }

    fn launch() -> Launch {
        Launch::basic(Provider::Lambda, "gpu_1x_a10", "us-west-1", "astra-gpu")
    }

    #[test]
    fn a_key_is_needed_and_never_printed() {
        assert!(matches!(
            Lambda::new("  "),
            Err(GpuError::NeedsKey(Provider::Lambda))
        ));
        let lambda = Lambda::new(KEY).unwrap();
        assert!(!format!("{lambda:?}").contains(KEY));
        assert!(lambda.base.starts_with("https://cloud.lambda.com/"));
    }

    #[test]
    fn key_names_are_stable() {
        assert_eq!(
            key_name("AAAAC3NzaC1lZDI1NTE5AAAAIK5H"),
            key_name("AAAAC3NzaC1lZDI1NTE5AAAAIK5H")
        );
        assert_ne!(key_name("AAAA"), key_name("AAAB"));
        // FNV-1a of the empty string is the offset basis.
        assert_eq!(key_name(""), "astra-cbf29ce4");
    }

    #[tokio::test]
    async fn offers_are_sorted_and_sold_out_ones_kept() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instance-types"))
            .and(header("authorization", "Bearer secret_test_key"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "gpu_8x_h100_sxm5": {
                        "instance_type": instance_type("gpu_8x_h100_sxm5", "H100 (80 GB SXM5)", 2392, 8),
                        "regions_with_capacity_available": [],
                    },
                    "cpu_4x_general": {
                        "instance_type": instance_type("cpu_4x_general", "N/A", 20, 0),
                        "regions_with_capacity_available": [
                            { "name": "us-west-1", "description": "California, USA" },
                        ],
                    },
                    "gpu_1x_a10": {
                        "instance_type": instance_type("gpu_1x_a10", "A10 (24 GB PCIe)", 75, 1),
                        "regions_with_capacity_available": [
                            { "name": "us-west-1", "description": "California, USA" },
                            { "name": "us-east-1", "description": "Virginia, USA" },
                        ],
                    },
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        let offers = client(&server).offers().await.unwrap();
        assert_eq!(
            offers,
            vec![
                Offer {
                    provider: Provider::Lambda,
                    id: "gpu_1x_a10".into(),
                    kind: MachineKind::Gpu,
                    gpu: "A10 (24 GB PCIe)".into(),
                    gpu_count: 1,
                    vcpus: 30,
                    memory_gib: 200,
                    storage_gib: Some(1400),
                    price_cents_per_hour: Some(75),
                    image: None,
                    regions: vec![
                        Region::named("us-west-1", "California, USA"),
                        Region::named("us-east-1", "Virginia, USA"),
                    ],
                    runtimes: vec![Runtime::Vm],
                    max_units: 1,
                    extras: Vec::new(),
                },
                Offer {
                    provider: Provider::Lambda,
                    id: "gpu_8x_h100_sxm5".into(),
                    kind: MachineKind::Gpu,
                    gpu: "H100 (80 GB SXM5)".into(),
                    gpu_count: 8,
                    vcpus: 30,
                    memory_gib: 200,
                    storage_gib: Some(1400),
                    price_cents_per_hour: Some(2392),
                    image: None,
                    regions: Vec::new(),
                    runtimes: vec![Runtime::Vm],
                    max_units: 1,
                    extras: Vec::new(),
                },
            ]
        );
    }

    #[tokio::test]
    async fn instances_are_paged_and_mapped() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instances"))
            .and(query_param("page_size", "100"))
            .and(query_param_is_missing("page_token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [
                    instance("a", "active", Some("198.51.100.2")),
                    instance("b", "booting", None),
                    instance("c", "terminated", Some("198.51.100.3")),
                ],
                "page_token": "next page",
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instances"))
            .and(query_param("page_token", "next page"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [
                    instance("d", "unhealthy", Some("198.51.100.4")),
                    instance("e", "terminating", Some("198.51.100.5")),
                    instance("f", "preempted", None),
                    // An address that is not one is never handed to ssh.
                    instance("g", "active", Some("-oProxyCommand=x")),
                ],
                "page_token": null,
            })))
            .expect(1)
            .mount(&server)
            .await;

        let instances = client(&server).instances().await.unwrap();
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
                    "a",
                    InstanceState::Running,
                    Some("ubuntu@198.51.100.2"),
                    None
                ),
                ("b", InstanceState::Starting, None, Some("booting")),
                ("d", InstanceState::Error, None, Some("unhealthy")),
                ("e", InstanceState::Stopping, None, Some("terminating")),
                ("g", InstanceState::Running, None, None),
            ]
        );
        let a = &instances[0];
        assert_eq!(a.name, "astra-a");
        assert_eq!(a.gpu, "A10 (24 GB PCIe)");
        assert_eq!(a.gpu_count, 1);
        assert_eq!(a.region, "us-west-1");
        assert_eq!(a.price_cents_per_hour, Some(75));
        assert_eq!(a.created_at, None);
    }

    #[tokio::test]
    async fn launch_uses_the_key_already_on_the_account() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ssh-keys"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [
                    { "id": "k1", "name": "other", "public_key": "ssh-rsa AAAAB3 someone@else" },
                    // The same key under another comment.
                    { "id": "k2", "name": "laptop", "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H work" },
                ]
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/ssh-keys"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/instance-operations/launch"))
            .and(header("authorization", "Bearer secret_test_key"))
            .and(body_json(json!({
                "region_name": "us-west-1",
                "instance_type_name": "gpu_1x_a10",
                "ssh_key_names": ["laptop"],
                "name": "astra-gpu",
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({ "data": { "instance_ids": ["0920582c7ff041399e34823a0be62549"] } }),
            ))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instances/0920582c7ff041399e34823a0be62549"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": instance("0920582c7ff041399e34823a0be62549", "booting", None)
            })))
            .expect(1)
            .mount(&server)
            .await;

        let launched = client(&server).launch(&launch(), PUBLIC_KEY).await.unwrap();
        assert_eq!(launched.id, "0920582c7ff041399e34823a0be62549");
        assert_eq!(launched.state, InstanceState::Starting);
        assert_eq!(launched.detail.as_deref(), Some("booting"));
        assert_eq!(launched.destination, None);
    }

    #[tokio::test]
    async fn launch_registers_the_key_when_the_account_lacks_it() {
        let server = MockServer::start().await;
        let name = key_name("AAAAC3NzaC1lZDI1NTE5AAAAIK5H");
        Mock::given(method("GET"))
            .and(path("/ssh-keys"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": [{ "id": "k1", "name": "other", "public_key": "ssh-rsa AAAAB3 someone@else" }]
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/ssh-keys"))
            .and(body_json(json!({
                "name": name,
                "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H astra",
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "id": "k9",
                    "name": name,
                    "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK5H astra",
                }
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/instance-operations/launch"))
            .and(body_json(json!({
                "region_name": "us-west-1",
                "instance_type_name": "gpu_1x_a10",
                "ssh_key_names": [name],
                "name": "astra-gpu",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "data": { "instance_ids": ["i-new"] } })),
            )
            .expect(1)
            .mount(&server)
            .await;
        // Reading the machine back fails: the launch still succeeded, so it is described from the offer.
        Mock::given(method("GET"))
            .and(path("/instances/i-new"))
            .respond_with(ResponseTemplate::new(500))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instance-types"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "gpu_1x_a10": {
                        "instance_type": instance_type("gpu_1x_a10", "A10 (24 GB PCIe)", 75, 1),
                        "regions_with_capacity_available": [],
                    },
                }
            })))
            .mount(&server)
            .await;

        let launched = client(&server).launch(&launch(), PUBLIC_KEY).await.unwrap();
        assert_eq!(
            launched,
            Instance {
                provider: Provider::Lambda,
                id: "i-new".into(),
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
            }
        );
    }

    #[tokio::test]
    async fn a_bad_launch_is_refused_before_any_request() {
        let server = MockServer::start().await;
        let lambda = client(&server);
        let mut bad_name = launch();
        bad_name.name = "Not A Name".into();
        let mut other_provider = launch();
        other_provider.provider = Provider::Glows;
        for request in [bad_name, other_provider] {
            assert!(matches!(
                lambda.launch(&request, PUBLIC_KEY).await,
                Err(GpuError::Invalid(_))
            ));
        }
        assert!(matches!(
            lambda.launch(&launch(), "not a key").await,
            Err(GpuError::Invalid(_))
        ));
        assert!(matches!(
            lambda.terminate("../ssh-keys").await,
            Err(GpuError::Invalid(_))
        ));
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn terminate_names_the_machine() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/instance-operations/terminate"))
            .and(header("authorization", "Bearer secret_test_key"))
            .and(body_json(json!({ "instance_ids": ["i-1"] })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "terminated_instances": [instance("i-1", "terminating", None)] }
            })))
            .expect(1)
            .mount(&server)
            .await;
        client(&server).terminate("i-1").await.unwrap();
    }

    #[tokio::test]
    async fn lambdas_own_error_is_shown() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instance-types"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "error": {
                    "code": "global/invalid-api-key",
                    "message": "API key was invalid, expired, or deleted.",
                    "suggestion": "Check your API key or create a new one, then try again.",
                }
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/instances"))
            .respond_with(ResponseTemplate::new(502).set_body_string("<html>Bad gateway</html>"))
            .mount(&server)
            .await;

        let lambda = client(&server);
        let err = lambda.offers().await.unwrap_err();
        assert!(matches!(err, GpuError::Provider(_)), "{err:?}");
        assert_eq!(
            err.to_string(),
            "API key was invalid, expired, or deleted. Check your API key or create a new one, then try again."
        );
        let err = lambda.instances().await.unwrap_err();
        assert!(matches!(err, GpuError::Http(_)), "{err:?}");
        assert_eq!(err.to_string(), "Lambda answered HTTP 502.");
        assert!(!err.to_string().contains(KEY));
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instance-types"))
            .respond_with(
                ResponseTemplate::new(302)
                    .insert_header("location", format!("{}/elsewhere", server.uri())),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/elsewhere"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": {} })))
            .expect(0)
            .mount(&server)
            .await;

        let err = client(&server).offers().await.unwrap_err();
        assert_eq!(err.to_string(), "Lambda answered HTTP 302.");
    }

    #[tokio::test]
    async fn requests_are_spaced() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/instance-types"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": {} })))
            .mount(&server)
            .await;
        let gap = Duration::from_millis(120);
        let lambda = Lambda::build(KEY, &server.uri(), gap, false).unwrap();
        let started = std::time::Instant::now();
        lambda.offers().await.unwrap();
        lambda.offers().await.unwrap();
        assert!(started.elapsed() >= gap);
    }
}
