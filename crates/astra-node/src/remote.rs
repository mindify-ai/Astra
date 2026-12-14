//! Remote access and monitoring through the relay (Astra Member): reach a computer's workspace from your phone, anywhere.
//!
//! - **The computer** ([`RemoteHost`]) keeps a control WebSocket open to the relay's `/v1/remote/listen`,
//!   signed in as you. When a phone dials it, the relay sends `{"t":"incoming","session"}`; the computer opens
//!   `/v1/remote/accept?session=` and serves that socket with the same Noise hub as the LAN
//!   ([`crate::hub::serve`]).
//! - **The phone** syncs through [`RelayDialConnector`]: `/v1/remote/dial?nodeId=`, then the Noise handshake,
//!   pinned to the computer's key fingerprint.
//!
//! The relay only splices the two sockets, and they carry Noise ciphertext from end to end: it never sees the
//! workspace. It lets a person reach only their own computers, and only for Astra Members (docs/PROTOCOL.md
//! "Remote access"). A phone pairs once with a pairing key ([`crate::pairing`]).

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use astra_sync::{Connector, SyncError, Transport};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use crate::Node;
use crate::hub::{self, HubState, TungsteniteWire};
use crate::noise::{self, StaticKey};
use crate::pairing::LanFiles;

/// How long a one-time pairing code for remote access stays valid.
pub const PAIRING_TTL_SECS: i64 = 10 * 60;

/// The relay's WebSocket base for an address given as `https://relay`, `wss://relay/v1/sync`, and so on:
/// `wss://relay` (scheme mapped, path, query and trailing slash dropped).
pub fn ws_base(relay: &str) -> String {
    let relay = relay.trim();
    let (scheme, rest) = relay.split_once("://").unwrap_or(("https", relay));
    let scheme = match scheme {
        "http" | "ws" => "ws",
        _ => "wss",
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    format!("{scheme}://{host}")
}

/// Percent-encodes a query value (RFC 3986 unreserved characters pass).
pub fn encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn request(url: &str, token: &str) -> Result<tungstenite::handshake::client::Request, String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|e| e.to_string())?;
    req.headers_mut().insert("authorization", auth);
    Ok(req)
}

/// Why the relay turned a remote-access socket down, read from its HTTP answer to the upgrade.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The Astra session is missing or expired.
    Unauthorized,
    /// The person is not an Astra Member.
    ProRequired,
    /// The computer is not connected to the relay.
    HostOffline,
    /// Another failure (network, server).
    Other(String),
}

fn refusal(e: &tungstenite::Error) -> Refusal {
    match e {
        tungstenite::Error::Http(resp) => {
            let body = resp
                .body()
                .as_deref()
                .map(String::from_utf8_lossy)
                .unwrap_or_default();
            match resp.status().as_u16() {
                401 => Refusal::Unauthorized,
                403 if body.contains("proRequired") => Refusal::ProRequired,
                404 if body.contains("hostOffline") => Refusal::HostOffline,
                // The relay's own 404s carry a code (`hostOffline`, `noSession`). A bare one came from something
                // else answering at this address: a web host, a proxy, or a relay without remote access.
                404 => Refusal::Other(
                    "the sync server answered 404: that address does not serve remote access (check the sync server address in Settings, or sign in again)"
                        .into(),
                ),
                s => Refusal::Other(format!("the sync server answered {s}")),
            }
        }
        other => Refusal::Other(other.to_string()),
    }
}

/// What a computer offering remote access tells the relay about itself (shown to your phone).
#[derive(Debug, Clone)]
pub struct RemoteHostConfig {
    /// The relay address (`https://…`, or its sync URL).
    pub relay_url: String,
    /// Your Astra session token on that relay.
    pub token: String,
    /// The name your phone lists this computer under.
    pub name: String,
}

/// The state of a computer's link to the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RemoteHostStatus {
    Connecting,
    /// Reachable: `devices` phones are connected right now.
    Online {
        devices: usize,
    },
    /// Not reachable; retrying.
    Offline {
        reason: String,
    },
    /// The account is not an Astra Member; checked again every minute, so subscribing turns it on.
    ProRequired,
    /// The session expired: sign in again. Not retried.
    Unauthorized,
    Stopped,
}

/// A computer's standing offer of its workspace to your phone through the relay. Dropping it (or
/// [`RemoteHost::stop`]) disconnects.
pub struct RemoteHost {
    status: watch::Receiver<RemoteHostStatus>,
    task: tokio::task::JoinHandle<()>,
}

impl RemoteHost {
    /// Starts offering `node` through the relay. Must be called inside a tokio runtime.
    pub fn start(node: Node, files: LanFiles, key: StaticKey, config: RemoteHostConfig) -> Self {
        let (tx, rx) = watch::channel(RemoteHostStatus::Connecting);
        let state = HubState::new(node, files, key);
        let task = tokio::spawn(run_host(state, config, tx));
        RemoteHost { status: rx, task }
    }

    /// The current status.
    pub fn status(&self) -> RemoteHostStatus {
        self.status.borrow().clone()
    }

    /// Changes in status.
    pub fn watch(&self) -> watch::Receiver<RemoteHostStatus> {
        self.status.clone()
    }

    /// Disconnects from the relay and every phone.
    pub fn stop(&self) {
        self.task.abort();
    }
}

impl Drop for RemoteHost {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The control socket's frames from the relay.
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum Control {
    Ready,
    Incoming { session: String },
}

async fn run_host(state: HubState, config: RemoteHostConfig, tx: watch::Sender<RemoteHostStatus>) {
    let base = ws_base(&config.relay_url);
    let fp = noise::fingerprint(&state.key.public);
    let node_config = state.node.config();
    let listen = format!(
        "{base}/v1/remote/listen?nodeId={}&name={}&fingerprint={}&workspaceId={}&personId={}",
        encode_query(&node_config.node_id),
        encode_query(&config.name),
        encode_query(&fp),
        encode_query(&node_config.workspace_id),
        encode_query(&node_config.me),
    );
    let devices = Arc::new(AtomicUsize::new(0));
    let mut backoff = Duration::from_secs(1);
    loop {
        let _ = tx.send(RemoteHostStatus::Connecting);
        let req = match request(&listen, &config.token) {
            Ok(r) => r,
            Err(e) => {
                let _ = tx.send(RemoteHostStatus::Offline { reason: e });
                return;
            }
        };
        match tokio_tungstenite::connect_async(req).await {
            Ok((mut ws, _)) => {
                backoff = Duration::from_secs(1);
                let online = || RemoteHostStatus::Online {
                    devices: devices.load(Ordering::Relaxed),
                };
                let _ = tx.send(online());
                let mut ping = tokio::time::interval(Duration::from_secs(25));
                ping.tick().await;
                loop {
                    tokio::select! {
                        msg = ws.next() => match msg {
                            Some(Ok(Message::Text(t))) => match serde_json::from_str::<Control>(&t) {
                                Ok(Control::Incoming { session }) => {
                                    let (state, token, base, devices, tx) =
                                        (state.clone(), config.token.clone(), base.clone(), devices.clone(), tx.clone());
                                    tokio::spawn(async move {
                                        accept(&state, &base, &token, &session, &devices, &tx).await;
                                    });
                                }
                                Ok(Control::Ready) => {}
                                Err(e) => tracing::debug!(error = %e, "unknown remote control frame"),
                            },
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        },
                        _ = ping.tick() => {
                            if ws.send(Message::Ping(Default::default())).await.is_err() { break; }
                        }
                    }
                }
                let _ = tx.send(RemoteHostStatus::Offline {
                    reason: "disconnected from the sync server".into(),
                });
            }
            Err(e) => match refusal(&e) {
                Refusal::Unauthorized => {
                    let _ = tx.send(RemoteHostStatus::Unauthorized);
                    return;
                }
                Refusal::ProRequired => {
                    let _ = tx.send(RemoteHostStatus::ProRequired);
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    continue;
                }
                Refusal::Other(reason) => {
                    let _ = tx.send(RemoteHostStatus::Offline { reason });
                }
                Refusal::HostOffline => {
                    let _ = tx.send(RemoteHostStatus::Offline {
                        reason: "unexpected answer from the sync server".into(),
                    });
                }
            },
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

async fn accept(
    state: &HubState,
    base: &str,
    token: &str,
    session: &str,
    devices: &AtomicUsize,
    tx: &watch::Sender<RemoteHostStatus>,
) {
    let url = format!("{base}/v1/remote/accept?session={}", encode_query(session));
    let req = match request(&url, token) {
        Ok(r) => r,
        Err(e) => return tracing::warn!(error = %e, "remote accept"),
    };
    let ws = match tokio_tungstenite::connect_async(req).await {
        Ok((ws, _)) => ws,
        Err(e) => return tracing::debug!(error = %e, "remote accept refused"),
    };
    devices.fetch_add(1, Ordering::Relaxed);
    report_devices(tx, devices);
    let mut wire = TungsteniteWire(ws);
    if let Err(e) = hub::serve(&mut wire, state, "remote").await {
        tracing::debug!(error = %e, "remote session ended");
    }
    devices.fetch_sub(1, Ordering::Relaxed);
    report_devices(tx, devices);
}

/// Updates the phone count while online.
fn report_devices(tx: &watch::Sender<RemoteHostStatus>, devices: &AtomicUsize) {
    tx.send_if_modified(|s| match s {
        RemoteHostStatus::Online { devices: n } => {
            let next = devices.load(Ordering::Relaxed);
            let changed = *n != next;
            *n = next;
            changed
        }
        _ => false,
    });
}

/// A phone's sync connector to one of your computers through the relay.
#[derive(Debug, Clone)]
pub struct RelayDialConnector {
    /// The relay address.
    pub relay_url: String,
    /// Your Astra session token.
    pub token: String,
    /// The computer's node id.
    pub node_id: String,
    /// The computer's full key fingerprint, checked in the handshake.
    pub fingerprint: String,
    /// This phone's Noise key.
    pub key: StaticKey,
}

#[async_trait::async_trait]
impl Connector for RelayDialConnector {
    async fn connect(&self) -> astra_sync::Result<Transport> {
        let url = format!(
            "{}/v1/remote/dial?nodeId={}",
            ws_base(&self.relay_url),
            encode_query(&self.node_id)
        );
        let req = request(&url, &self.token).map_err(SyncError::Transport)?;
        let ws = match tokio_tungstenite::connect_async(req).await {
            Ok((ws, _)) => ws,
            Err(e) => {
                return Err(match refusal(&e) {
                    Refusal::Unauthorized => SyncError::Unauthorized("session".into()),
                    Refusal::ProRequired => SyncError::Server("proRequired".into()),
                    Refusal::HostOffline => SyncError::Transport("hostOffline".into()),
                    Refusal::Other(r) => SyncError::Transport(r),
                });
            }
        };
        noise::noise_transport(ws, &self.fingerprint, &self.key).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_addresses_become_websocket_bases() {
        assert_eq!(ws_base("https://sync.astra.dev"), "wss://sync.astra.dev");
        assert_eq!(
            ws_base("wss://sync.astra.dev/v1/sync"),
            "wss://sync.astra.dev"
        );
        assert_eq!(ws_base("http://127.0.0.1:8080/"), "ws://127.0.0.1:8080");
        assert_eq!(
            ws_base("ws://10.0.0.2:8080/v1/sync?format=json"),
            "ws://10.0.0.2:8080"
        );
        assert_eq!(ws_base("sync.astra.dev"), "wss://sync.astra.dev");
    }

    fn http_error(status: u16, body: &str) -> tungstenite::Error {
        let resp = tungstenite::http::Response::builder()
            .status(status)
            .body(Some(body.as_bytes().to_vec()))
            .expect("response");
        tungstenite::Error::Http(Box::new(resp))
    }

    #[test]
    fn refusals_are_read_from_the_relays_answer() {
        assert_eq!(refusal(&http_error(401, "")), Refusal::Unauthorized);
        assert_eq!(
            refusal(&http_error(403, r#"{"error":"proRequired"}"#)),
            Refusal::ProRequired
        );
        assert_eq!(
            refusal(&http_error(404, r#"{"error":"hostOffline"}"#)),
            Refusal::HostOffline
        );
        // A 404 with no relay code is not the relay: say where to look.
        match refusal(&http_error(404, "<html>Not found</html>")) {
            Refusal::Other(why) => assert!(why.contains("sync server address"), "{why}"),
            other => panic!("{other:?}"),
        }
        assert_eq!(
            refusal(&http_error(502, "")),
            Refusal::Other("the sync server answered 502".into())
        );
    }

    #[test]
    fn query_values_are_encoded() {
        assert_eq!(encode_query("Mark's MacBook"), "Mark%27s%20MacBook");
        assert_eq!(encode_query("n-desk_1.a~"), "n-desk_1.a~");
    }
}
