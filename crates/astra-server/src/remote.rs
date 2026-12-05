//! Remote access and monitoring (Astra Member): your phone reaches a workspace on your own computer from anywhere, through the
//! relay, without the relay seeing it.
//!
//! - `GET /v1/remote/listen` (WebSocket): a computer offers remote access. It stays registered while the socket
//!   is open; the relay sends it `{"t":"ready"}`, then `{"t":"incoming","session"}` for each phone that dials.
//! - `GET /v1/remote/hosts`: your computers that are online now.
//! - `GET /v1/remote/dial?nodeId=` (WebSocket): a phone asks for one of your computers.
//! - `GET /v1/remote/accept?session=` (WebSocket): the computer answers; the relay splices the two sockets.
//!
//! Every request carries the Astra session in `Authorization: Bearer`. A browser cannot set that header on a
//! WebSocket, so the web app dials with two subprotocols instead: `astra-remote` and `bearer.<session token>`
//! ([`DIAL_PROTOCOL`]); the relay answers `astra-remote`. A person reaches only the computers they registered
//! themselves, and only for Astra Members when this relay sells it (Stripe
//! configured); a relay without Stripe lets every signed-in person use it. Spliced sockets pass binary messages
//! only, which are Noise ciphertext between the phone and the computer: the relay stores nothing and cannot
//! read them. The registry lives in this process (one relay instance; see `relay_max_instances`).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use astra_protocol::PlanTier;
use axum::Json;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, oneshot};

use crate::AppState;

/// How long a phone waits for its computer to answer.
pub const ACCEPT_TIMEOUT: Duration = Duration::from_secs(15);
/// Computers one person may have registered at once.
pub const MAX_HOSTS_PER_PERSON: usize = 16;
/// Phones waiting for an answer, across everyone.
pub const MAX_PENDING: usize = 1024;
/// Largest spliced message: a Noise message is at most 65535 bytes.
pub const MAX_MESSAGE: usize = 128 * 1024;
/// Close code for a computer that is no longer registered or did not answer.
pub const CLOSE_HOST_GONE: u16 = 4404;
/// The subprotocol a browser dials with, next to `bearer.<session token>`.
pub const DIAL_PROTOCOL: &str = "astra-remote";

/// A computer offering remote access, as your phone lists it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub node_id: String,
    pub name: String,
    /// Hex SHA-256 of the computer's Noise key. The phone checks it against its pairing key, never trusting the
    /// relay alone.
    pub fingerprint: String,
    /// The workspace the computer serves, and who you are in it.
    pub workspace_id: String,
    pub person_id: String,
    /// When it came online (RFC 3339).
    pub since: String,
}

struct HostEntry {
    info: HostInfo,
    conn: u64,
    notify: mpsc::UnboundedSender<String>,
}

struct PendingDial {
    person: String,
    node_id: String,
    tx: oneshot::Sender<WebSocket>,
}

#[derive(Default)]
struct Registry {
    /// By (person id, node id).
    hosts: HashMap<(String, String), HostEntry>,
    /// By session id.
    pending: HashMap<String, PendingDial>,
    next_conn: u64,
}

/// Who is offering remote access, and phones waiting for an answer.
#[derive(Default)]
pub struct RemoteRegistry(Mutex<Registry>);

impl RemoteRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The person's computers online now, by name.
    pub fn hosts_of(&self, person: &str) -> Vec<HostInfo> {
        let mut out: Vec<HostInfo> = self
            .lock()
            .hosts
            .iter()
            .filter(|((p, _), _)| p == person)
            .map(|(_, h)| h.info.clone())
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name).then(a.node_id.cmp(&b.node_id)));
        out
    }
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

fn bearer(state: &AppState, headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|t| state.jwt.verify(t).ok())
        .map(|c| c.sub)
}

/// The session token a browser offered as a WebSocket subprotocol (`astra-remote, bearer.<token>`). Only read
/// when [`DIAL_PROTOCOL`] is offered too, which the relay then selects: a browser fails a handshake whose
/// answer names no offered subprotocol.
fn subprotocol_token(headers: &HeaderMap) -> Option<&str> {
    let mut offered = headers
        .get_all(axum::http::header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim);
    let mut token = None;
    let mut named = false;
    for p in offered.by_ref() {
        if p == DIAL_PROTOCOL {
            named = true;
        } else if let Some(t) = p.strip_prefix("bearer.") {
            token = Some(t);
        }
    }
    token.filter(|_| named)
}

/// Whether `person` may use remote access: Astra Member, or anyone when this relay doesn't sell it.
pub async fn allowed(state: &AppState, person: &str) -> Result<bool, String> {
    if !state.config.stripe.checkout_ready() {
        return Ok(true);
    }
    Ok(state
        .billing
        .get(person)
        .await?
        .is_some_and(|s| s.tier == PlanTier::Pro))
}

/// The signed-in person when they may use remote access; otherwise the status and error code to answer.
async fn authorize(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, &'static str)> {
    authorize_as(state, bearer(state, headers)).await
}

async fn authorize_as(
    state: &AppState,
    me: Option<String>,
) -> Result<String, (StatusCode, &'static str)> {
    let Some(me) = me else {
        return Err((StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    match allowed(state, &me).await {
        Ok(true) => Ok(me),
        Ok(false) => Err((StatusCode::FORBIDDEN, "proRequired")),
        Err(e) => {
            tracing::error!(error = %e, "billing lookup failed");
            Err((StatusCode::INTERNAL_SERVER_ERROR, "internal"))
        }
    }
}

/// `GET /v1/remote/hosts` → `{hosts: HostInfo[]}`.
pub async fn hosts(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match authorize(&state, &headers).await {
        Ok(me) => Json(json!({"hosts": state.remote.hosts_of(&me)})).into_response(),
        Err((status, code)) => error(status, code),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenQuery {
    pub node_id: String,
    pub name: String,
    pub fingerprint: String,
    pub workspace_id: String,
    pub person_id: String,
}

fn id_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

impl ListenQuery {
    fn valid(&self) -> bool {
        id_ok(&self.node_id)
            && id_ok(&self.workspace_id)
            && id_ok(&self.person_id)
            && !self.name.trim().is_empty()
            && self.name.chars().count() <= 80
            && !self.name.chars().any(char::is_control)
            && self.fingerprint.len() == 64
            && self.fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
    }
}

/// `GET /v1/remote/listen?nodeId&name&fingerprint&workspaceId&personId` (WebSocket): a computer offers remote
/// access. A second registration of the same computer replaces the first.
pub async fn listen(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListenQuery>,
) -> Response {
    let me = match authorize(&state, &headers).await {
        Ok(me) => me,
        Err((status, code)) => return error(status, code),
    };
    if !q.valid() {
        return error(StatusCode::BAD_REQUEST, "badHost");
    }
    {
        let reg = state.remote.lock();
        let mine = reg.hosts.keys().filter(|(p, _)| *p == me).count();
        if mine >= MAX_HOSTS_PER_PERSON && !reg.hosts.contains_key(&(me.clone(), q.node_id.clone()))
        {
            return error(StatusCode::TOO_MANY_REQUESTS, "tooManyHosts");
        }
    }
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| serve_host(socket, state, me, q))
}

async fn serve_host(mut socket: WebSocket, state: AppState, me: String, q: ListenQuery) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let key = (me.clone(), q.node_id.clone());
    let conn = {
        let mut reg = state.remote.lock();
        reg.next_conn += 1;
        let conn = reg.next_conn;
        // Replacing an entry drops the old sender, which ends the old control socket.
        reg.hosts.insert(
            key.clone(),
            HostEntry {
                info: HostInfo {
                    node_id: q.node_id.clone(),
                    name: q.name.trim().to_string(),
                    fingerprint: q.fingerprint.to_ascii_lowercase(),
                    workspace_id: q.workspace_id.clone(),
                    person_id: q.person_id.clone(),
                    since: astra_protocol::now_rfc3339(),
                },
                conn,
                notify: tx,
            },
        );
        conn
    };
    tracing::info!(node = %q.node_id, "remote host online");
    let mut shutdown = state.shutdown.clone();
    let mut ping = tokio::time::interval(state.config.ping_interval);
    ping.tick().await;
    let ready = json!({"t": "ready"}).to_string();
    if socket.send(Message::Text(ready.into())).await.is_ok() {
        loop {
            tokio::select! {
                session = rx.recv() => match session {
                    Some(session) => {
                        let frame = json!({"t": "incoming", "session": session}).to_string();
                        if socket.send(Message::Text(frame.into())).await.is_err() { break; }
                    }
                    // Replaced by a newer registration.
                    None => break,
                },
                msg = socket.recv() => match msg {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                },
                _ = ping.tick() => {
                    if socket.send(Message::Ping(Default::default())).await.is_err() { break; }
                }
                _ = shutdown.changed() => break,
            }
        }
    }
    {
        let mut reg = state.remote.lock();
        if reg.hosts.get(&key).is_some_and(|h| h.conn == conn) {
            reg.hosts.remove(&key);
        }
    }
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 1001,
            reason: "going away".into(),
        })))
        .await;
    tracing::info!(node = %q.node_id, "remote host offline");
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DialQuery {
    pub node_id: String,
}

/// `GET /v1/remote/dial?nodeId=` (WebSocket): a phone or a browser asks for one of the person's own computers.
pub async fn dial(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DialQuery>,
) -> Response {
    // A native app sends the header; a browser can only offer subprotocols.
    let from_browser = subprotocol_token(&headers).and_then(|t| state.jwt.verify(t).ok());
    let (who, ws) = match bearer(&state, &headers) {
        Some(me) => (Some(me), ws),
        None => (from_browser.map(|c| c.sub), ws.protocols([DIAL_PROTOCOL])),
    };
    let me = match authorize_as(&state, who).await {
        Ok(me) => me,
        Err((status, code)) => return error(status, code),
    };
    {
        let reg = state.remote.lock();
        if !reg.hosts.contains_key(&(me.clone(), q.node_id.clone())) {
            return error(StatusCode::NOT_FOUND, "hostOffline");
        }
        if reg.pending.len() >= MAX_PENDING {
            return error(StatusCode::SERVICE_UNAVAILABLE, "busy");
        }
    }
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| serve_dial(socket, state, me, q.node_id))
}

async fn serve_dial(mut phone: WebSocket, state: AppState, me: String, node_id: String) {
    let session = crate::auth::random_token(18);
    let (tx, rx) = oneshot::channel();
    let notified = {
        let mut reg = state.remote.lock();
        let notified = reg
            .hosts
            .get(&(me.clone(), node_id.clone()))
            .is_some_and(|h| h.notify.send(session.clone()).is_ok());
        if notified {
            reg.pending.insert(
                session.clone(),
                PendingDial {
                    person: me,
                    node_id,
                    tx,
                },
            );
        }
        notified
    };
    let host = if notified {
        tokio::time::timeout(ACCEPT_TIMEOUT, rx)
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };
    state.remote.lock().pending.remove(&session);
    match host {
        Some(host) => splice(phone, host, &state).await,
        None => {
            let _ = phone
                .send(Message::Close(Some(CloseFrame {
                    code: CLOSE_HOST_GONE,
                    reason: "hostOffline".into(),
                })))
                .await;
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct AcceptQuery {
    pub session: String,
}

/// `GET /v1/remote/accept?session=` (WebSocket): the computer answers a phone. Only the person who registered
/// the computer, for a session addressed to it.
pub async fn accept(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AcceptQuery>,
) -> Response {
    let Some(me) = bearer(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let ok = {
        let reg = state.remote.lock();
        reg.pending.get(&q.session).is_some_and(|p| {
            p.person == me
                && reg
                    .hosts
                    .contains_key(&(p.person.clone(), p.node_id.clone()))
        })
    };
    if !ok {
        return error(StatusCode::NOT_FOUND, "noSession");
    }
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let pending = state.remote.lock().pending.remove(&q.session);
            match pending {
                Some(p) if p.person == me => {
                    // The phone's task splices from here; if it gave up, the socket is dropped.
                    let _ = p.tx.send(socket);
                }
                _ => {}
            }
        })
}

/// Passes binary messages both ways until either side closes. Pings keep both legs alive.
async fn splice(mut a: WebSocket, mut b: WebSocket, state: &AppState) {
    let mut shutdown = state.shutdown.clone();
    let mut ping = tokio::time::interval(state.config.ping_interval);
    ping.tick().await;
    loop {
        tokio::select! {
            m = a.recv() => match m {
                Some(Ok(Message::Binary(x))) => if b.send(Message::Binary(x)).await.is_err() { break },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
            m = b.recv() => match m {
                Some(Ok(Message::Binary(x))) => if a.send(Message::Binary(x)).await.is_err() { break },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
            _ = ping.tick() => {
                if a.send(Message::Ping(Default::default())).await.is_err()
                    || b.send(Message::Ping(Default::default())).await.is_err()
                {
                    break;
                }
            }
            _ = shutdown.changed() => break,
        }
    }
    for s in [&mut a, &mut b] {
        let _ = s
            .send(Message::Close(Some(CloseFrame {
                code: 1000,
                reason: "".into(),
            })))
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(name: &str, fp: &str) -> ListenQuery {
        ListenQuery {
            node_id: "n-desk".into(),
            name: name.into(),
            fingerprint: fp.into(),
            workspace_id: "ws-local".into(),
            person_id: "p-mark".into(),
        }
    }

    #[test]
    fn host_registrations_are_checked() {
        let fp = "a".repeat(64);
        assert!(q("Mark's MacBook", &fp).valid());
        assert!(!q("", &fp).valid());
        assert!(!q("bad\nname", &fp).valid());
        assert!(!q("Mac", "abc").valid());
        assert!(!q("Mac", &"z".repeat(64)).valid());
        let mut bad = q("Mac", &fp);
        bad.node_id = "../etc".into();
        assert!(!bad.valid());
    }
}
