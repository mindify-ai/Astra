//! The node side of LAN sync: the sync protocol (MessagePack frames) inside a Noise_XX session, served from
//! this node's store. It runs over any [`Wire`] that carries binary messages: a WebSocket a phone opened to
//! `astrad --serve-lan` (`/v1/lan`), or one the relay spliced to a phone for remote access
//! ([`crate::remote`]). The relay then sees only Noise ciphertext.
//!
//! A device is let in when its Noise static key is paired ([`LanFiles::is_paired`]) or its `hello.token` is
//! `pair:<code>` with a valid one-time code, which pairs it. The `hello.workspaceId` must be this node's.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use astra_protocol::{ClientFrame, ServerFrame};
use astra_sync::codec::{self, Format};
use futures::{SinkExt, StreamExt};
use tokio::sync::broadcast::error::RecvError;
use tokio_tungstenite::tungstenite::Message as TMessage;
use tokio_tungstenite::tungstenite::protocol::CloseFrame as TCloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::noise::{self, Cipher, StaticKey};
use crate::pairing::LanFiles;
use crate::{Node, NodeEvent};

/// Close code for a refused device (not paired, bad code, wrong workspace).
pub const CLOSE_UNAUTHORIZED: u16 = 4401;

/// One incoming binary message, or the end of the connection.
pub enum WireIn {
    Binary(Vec<u8>),
    /// Anything else that is not the end (text, ping, pong): skipped.
    Other,
    Closed,
}

/// A message transport the hub session runs over.
#[async_trait::async_trait]
pub trait Wire: Send {
    async fn recv(&mut self) -> WireIn;
    async fn send(&mut self, bytes: Vec<u8>) -> Result<(), String>;
    /// Keeps the connection (and any proxy in between) alive.
    async fn ping(&mut self) -> Result<(), String>;
    async fn close(&mut self, code: u16, reason: &str);
}

/// A tokio-tungstenite WebSocket (the remote-access tunnel through the relay).
pub struct TungsteniteWire<S>(pub tokio_tungstenite::WebSocketStream<S>);

#[async_trait::async_trait]
impl<S> Wire for TungsteniteWire<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
{
    async fn recv(&mut self) -> WireIn {
        match self.0.next().await {
            Some(Ok(TMessage::Binary(b))) => WireIn::Binary(b.to_vec()),
            Some(Ok(TMessage::Close(_))) | Some(Err(_)) | None => WireIn::Closed,
            Some(Ok(_)) => WireIn::Other,
        }
    }
    async fn send(&mut self, bytes: Vec<u8>) -> Result<(), String> {
        self.0
            .send(TMessage::Binary(bytes.into()))
            .await
            .map_err(|e| e.to_string())
    }
    async fn ping(&mut self) -> Result<(), String> {
        self.0
            .send(TMessage::Ping(Default::default()))
            .await
            .map_err(|e| e.to_string())
    }
    async fn close(&mut self, code: u16, reason: &str) {
        let _ = self
            .0
            .send(TMessage::Close(Some(TCloseFrame {
                code: CloseCode::from(code),
                reason: reason.to_string().into(),
            })))
            .await;
    }
}

/// What a hub session serves from.
#[derive(Clone)]
pub struct HubState {
    pub node: Node,
    pub files: LanFiles,
    pub key: StaticKey,
    next: Arc<AtomicU64>,
}

impl HubState {
    /// State for `node`.
    pub fn new(node: Node, files: LanFiles, key: StaticKey) -> Self {
        HubState {
            node,
            files,
            key,
            next: Arc::new(AtomicU64::new(1)),
        }
    }
}

async fn recv_binary(wire: &mut dyn Wire) -> Result<Vec<u8>, String> {
    loop {
        match wire.recv().await {
            WireIn::Binary(b) => return Ok(b),
            WireIn::Other => continue,
            WireIn::Closed => return Err("closed".into()),
        }
    }
}

async fn send_frame(
    wire: &mut dyn Wire,
    cipher: &mut Cipher,
    frame: &ServerFrame,
) -> Result<(), String> {
    let bytes = codec::encode(Format::MsgPack, frame).map_err(|e| e.to_string())?;
    for m in cipher.seal(&bytes).map_err(|e| e.to_string())? {
        wire.send(m).await?;
    }
    Ok(())
}

async fn catch_up(
    wire: &mut dyn Wire,
    cipher: &mut Cipher,
    node: &Node,
    sent: &mut u64,
) -> Result<(), String> {
    loop {
        let page = node.ops_since(*sent, 500).map_err(|e| e.to_string())?;
        let Some((last, _)) = page.last() else {
            return Ok(());
        };
        *sent = *last;
        let n = page.len();
        send_frame(
            wire,
            cipher,
            &ServerFrame::Ops {
                ops: page.into_iter().map(|(_, o)| o).collect(),
                cursor: *sent,
            },
        )
        .await?;
        if n < 500 {
            return Ok(());
        }
    }
}

/// Serves one device over `wire` until it disconnects: the Noise handshake (responder), pairing check, then
/// catch-up and live sync. `kind` names the presence source (`lan`, `remote`).
pub async fn serve(wire: &mut dyn Wire, state: &HubState, kind: &str) -> Result<(), String> {
    let mut hs = noise::responder(&state.key).map_err(|e| e.to_string())?;
    noise::hs_read(&mut hs, &recv_binary(wire).await?).map_err(|e| e.to_string())?;
    let m2 = noise::hs_write(&mut hs).map_err(|e| e.to_string())?;
    wire.send(m2).await?;
    noise::hs_read(&mut hs, &recv_binary(wire).await?).map_err(|e| e.to_string())?;
    let peer = hs
        .get_remote_static()
        .map(<[u8]>::to_vec)
        .ok_or("no peer key")?;
    let mut cipher = Cipher::new(hs).map_err(|e| e.to_string())?;
    let conn = state.next.fetch_add(1, Ordering::Relaxed);
    let source = format!("{kind}:{conn}");

    let mut events = state.node.subscribe();
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    ping.tick().await;
    let result: Result<(), String> = async {
        loop {
            tokio::select! {
                msg = wire.recv() => {
                    let bytes = match msg {
                        WireIn::Binary(b) => b,
                        WireIn::Closed => return Ok(()),
                        WireIn::Other => continue,
                    };
                    let Some(plain) = cipher.open(&bytes).map_err(|e| e.to_string())? else { continue };
                    let frame: ClientFrame = codec::decode(Format::MsgPack, &plain).map_err(|e| e.to_string())?;
                    let ClientFrame::Hello { workspace_id, node_id, cursor, token } = frame else {
                        send_frame(wire, &mut cipher, &ServerFrame::Error { message: "hello first".into() }).await?;
                        return Ok(());
                    };
                    let paired = state.files.is_paired(&peer);
                    let by_code = !paired
                        && token.as_deref().and_then(|t| t.strip_prefix("pair:")).is_some_and(|c| state.files.consume_code(c));
                    let workspace_ok = workspace_id == state.node.config().workspace_id;
                    if !workspace_ok || !(paired || by_code) {
                        send_frame(wire, &mut cipher, &ServerFrame::Error { message: "unauthorized".into() }).await?;
                        wire.close(CLOSE_UNAUTHORIZED, "unauthorized").await;
                        return Ok(());
                    }
                    if by_code {
                        state.files.add_device(&peer, &node_id).map_err(|e| e.to_string())?;
                        tracing::info!(%node_id, kind, "paired a new device");
                    }
                    let head = state.node.cursor().map_err(|e| e.to_string())?;
                    send_frame(wire, &mut cipher, &ServerFrame::Welcome { cursor: head }).await?;
                    let mut sent = cursor;
                    catch_up(wire, &mut cipher, &state.node, &mut sent).await?;
                    let presence = state.node.presence();
                    if !presence.is_empty() {
                        send_frame(wire, &mut cipher, &ServerFrame::Presence { presence }).await?;
                    }
                    return live(wire, &mut cipher, state, &mut events, &mut sent, &source, &mut ping, &peer).await;
                }
                _ = ping.tick() => wire.ping().await?,
            }
        }
    }
    .await;
    state.node.set_presence_for(&source, vec![]);
    result
}

#[allow(clippy::too_many_arguments)]
async fn live(
    wire: &mut dyn Wire,
    cipher: &mut Cipher,
    state: &HubState,
    events: &mut tokio::sync::broadcast::Receiver<NodeEvent>,
    sent: &mut u64,
    source: &str,
    ping: &mut tokio::time::Interval,
    peer: &[u8],
) -> Result<(), String> {
    loop {
        tokio::select! {
            msg = wire.recv() => {
                let bytes = match msg {
                    WireIn::Binary(b) => b,
                    WireIn::Closed => return Ok(()),
                    WireIn::Other => continue,
                };
                let Some(plain) = cipher.open(&bytes).map_err(|e| e.to_string())? else { continue };
                match codec::decode::<ClientFrame>(Format::MsgPack, &plain).map_err(|e| e.to_string())? {
                    ClientFrame::Push { ops } => {
                        let ids = ops.iter().map(|o| o.id.clone()).collect();
                        state.node.apply_ops(ops).map_err(|e| e.to_string())?;
                        catch_up(wire, cipher, &state.node, sent).await?;
                        send_frame(wire, cipher, &ServerFrame::Ack { ids }).await?;
                    }
                    ClientFrame::Presence { presence } => state.node.set_presence_for(source, presence),
                    ClientFrame::Hello { .. } => {
                        send_frame(wire, cipher, &ServerFrame::Error { message: "duplicate hello".into() }).await?;
                        return Ok(());
                    }
                }
            }
            ev = events.recv() => match ev {
                Ok(NodeEvent::Ops { .. }) | Err(RecvError::Lagged(_)) => catch_up(wire, cipher, &state.node, sent).await?,
                Ok(NodeEvent::Presence(presence)) => send_frame(wire, cipher, &ServerFrame::Presence { presence }).await?,
                Ok(NodeEvent::Connectivity(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            },
            _ = ping.tick() => {
                // A device forgotten while connected is cut off at the next tick.
                if !state.files.is_paired(peer) {
                    send_frame(wire, cipher, &ServerFrame::Error { message: "unauthorized".into() }).await?;
                    wire.close(CLOSE_UNAUTHORIZED, "unauthorized").await;
                    return Ok(());
                }
                wire.ping().await?;
            }
        }
    }
}
