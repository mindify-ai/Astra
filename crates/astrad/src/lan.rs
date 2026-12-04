//! LAN host: the sync protocol over a Noise-encrypted WebSocket, backed by the local node. The session itself is
//! [`astra_node::hub`], shared with remote access through the relay; this serves it at `/v1/lan`.

use astra_node::hub::{self, Wire, WireIn};
use axum::Router;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;

pub use astra_node::hub::HubState as LanState;

/// `GET /v1/lan` (Noise WebSocket) and `GET /healthz`.
pub fn router(state: LanState) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/lan", get(upgrade))
        .with_state(state)
}

async fn upgrade(ws: WebSocketUpgrade, State(state): State<LanState>) -> Response {
    ws.on_upgrade(move |socket| async move {
        if let Err(e) = hub::serve(&mut AxumWire(socket), &state, "lan").await {
            tracing::debug!(error = %e, "lan session ended");
        }
    })
}

/// An axum WebSocket as a hub [`Wire`].
struct AxumWire(WebSocket);

#[async_trait::async_trait]
impl Wire for AxumWire {
    async fn recv(&mut self) -> WireIn {
        match self.0.recv().await {
            Some(Ok(Message::Binary(b))) => WireIn::Binary(b.to_vec()),
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => WireIn::Closed,
            Some(Ok(_)) => WireIn::Other,
        }
    }
    async fn send(&mut self, bytes: Vec<u8>) -> Result<(), String> {
        self.0
            .send(Message::Binary(bytes.into()))
            .await
            .map_err(|e| e.to_string())
    }
    async fn ping(&mut self) -> Result<(), String> {
        self.0
            .send(Message::Ping(Default::default()))
            .await
            .map_err(|e| e.to_string())
    }
    async fn close(&mut self, code: u16, reason: &str) {
        let _ = self
            .0
            .send(Message::Close(Some(CloseFrame {
                code,
                reason: reason.to_string().into(),
            })))
            .await;
    }
}

/// Advertise `_astra._tcp` over mDNS. Keep the returned daemon alive while serving.
pub fn advertise(
    node_id: &str,
    workspace: &str,
    ip: std::net::IpAddr,
    port: u16,
    fp: &str,
) -> Result<mdns_sd::ServiceDaemon, String> {
    let daemon = mdns_sd::ServiceDaemon::new().map_err(|e| e.to_string())?;
    let host = format!(
        "{}.local.",
        node_id.replace(|c: char| !c.is_ascii_alphanumeric() && c != '-', "-")
    );
    let props = [("node", node_id), ("ws", workspace), ("fp", fp)];
    let info =
        mdns_sd::ServiceInfo::new("_astra._tcp.local.", node_id, &host, ip, port, &props[..])
            .map_err(|e| e.to_string())?;
    daemon.register(info).map_err(|e| e.to_string())?;
    Ok(daemon)
}
