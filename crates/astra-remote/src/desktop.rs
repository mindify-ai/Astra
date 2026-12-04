//! Streamed desktops on SSH hosts: a port forward to a desktop that serves itself on the host's loopback only
//! (the Astra game-dev image's default, `images/unreal-gamedev`), which the app's desktop viewer then shows.
//!
//! The desktop listens on `127.0.0.1:<port>` over there and asks for no login, so the SSH sign-in (your keys,
//! never a password) is the only way in, and the stream is encrypted end to end by the tunnel. Here the forward
//! binds the loopback only, on a port the OS picks.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex;

use crate::transport::{HostRef, SystemSsh, Transport, Tunnel};
use crate::{RemoteError, Result};

/// Where a streamed desktop listens when nothing else is said: the Selkies default.
pub const DEFAULT_DESKTOP_PORT: u16 = 8080;

/// How long the desktop has to answer its health check through a fresh tunnel.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// An open desktop (`DesktopView` in `@astra/client`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopView {
    /// Names the forward, for closing it: the destination and the remote port.
    pub id: String,
    /// `http://127.0.0.1:<local port>/`, the page to show.
    pub url: String,
    pub local_port: u16,
    /// Whether the desktop answered its health check. False while the session on the host is still starting
    /// (or nothing listens on the port): the forward stays open, and showing the page again later works.
    pub ready: bool,
}

/// The open forwards, one per destination and port.
pub struct Desktops<T: Transport = SystemSsh> {
    transport: Arc<T>,
    open: Mutex<HashMap<String, Box<dyn Tunnel>>>,
    probe_timeout: Duration,
}

impl Default for Desktops<SystemSsh> {
    fn default() -> Self {
        Desktops::new(SystemSsh::default())
    }
}

impl<T: Transport> Desktops<T> {
    pub fn new(transport: T) -> Self {
        Desktops {
            transport: Arc::new(transport),
            open: Mutex::new(HashMap::new()),
            probe_timeout: PROBE_TIMEOUT,
        }
    }

    /// Forwards a loopback port here to `127.0.0.1:<remote_port>` on `destination` (`user@host[:port]`, or a
    /// `Host` alias from your SSH config), or reuses the forward already open there. `accept_new_host_key` is
    /// for a machine Astra rented, whose first host key is accepted; a changed key is still refused.
    pub async fn open(
        &self,
        destination: &str,
        remote_port: u16,
        accept_new_host_key: bool,
    ) -> Result<DesktopView> {
        if remote_port == 0 {
            return Err(RemoteError::Invalid("port 0".into()));
        }
        let host = HostRef::saved(destination.trim(), accept_new_host_key)
            .ok_or_else(|| RemoteError::Invalid(destination.into()))?;
        let id = format!("{}|{remote_port}", host.alias);
        let mut open = self.open.lock().await;
        if let Some(tunnel) = open.get(&id) {
            let port = tunnel.local_port();
            if accepts(port).await {
                return Ok(view(id, port, self.probe_timeout).await);
            }
            // The ssh behind it is gone (the machine went away, the network dropped): open a new one.
            open.remove(&id);
        }
        let tunnel = self.transport.forward(&host, remote_port).await?;
        let port = tunnel.local_port();
        open.insert(id.clone(), tunnel);
        Ok(view(id, port, self.probe_timeout).await)
    }

    /// Closes a forward. False when none was open under `id`.
    pub async fn close(&self, id: &str) -> bool {
        self.open.lock().await.remove(id).is_some()
    }

    /// Closes every forward (the app is quitting).
    pub async fn close_all(&self) {
        self.open.lock().await.clear();
    }
}

async fn view(id: String, local_port: u16, probe_timeout: Duration) -> DesktopView {
    DesktopView {
        id,
        url: format!("http://127.0.0.1:{local_port}/"),
        local_port,
        ready: healthy(local_port, probe_timeout).await,
    }
}

async fn accepts(port: u16) -> bool {
    TcpStream::connect(("127.0.0.1", port)).await.is_ok()
}

/// Whether the desktop answers `GET /api/health` (Selkies' unauthenticated health route) with a 2xx.
async fn healthy(port: u16, timeout: Duration) -> bool {
    let probe = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        stream
            .write_all(
                format!(
                    "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .ok()?;
        let mut head = [0u8; 16];
        let mut read = 0;
        while read < head.len() {
            match stream.read(&mut head[read..]).await.ok()? {
                0 => break,
                n => read += n,
            }
        }
        let line = std::str::from_utf8(&head[..read]).ok()?;
        let status = line.split_whitespace().nth(1)?;
        Some(line.starts_with("HTTP/") && status.starts_with('2'))
    };
    tokio::time::timeout(timeout, probe)
        .await
        .ok()
        .flatten()
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    /// Forwards straight to a local listener: no ssh.
    type Held = Arc<std::sync::Mutex<Option<std::net::TcpListener>>>;

    struct Direct {
        target: u16,
        forwards: AtomicUsize,
        hosts: std::sync::Mutex<Vec<(String, bool, u16)>>,
        /// The listeners standing in for each forward's ssh; taking one out "kills" that ssh.
        held: std::sync::Mutex<Vec<Held>>,
    }

    struct Open {
        _listener: Held,
        port: u16,
    }

    #[async_trait::async_trait]
    impl Tunnel for Open {
        fn local_port(&self) -> u16 {
            self.port
        }
        async fn closed(&mut self) -> String {
            String::new()
        }
    }

    #[async_trait::async_trait]
    impl Transport for Direct {
        async fn run(&self, _: &HostRef, _: &str) -> Result<String> {
            unreachable!("desktops only forward")
        }
        async fn forward(&self, host: &HostRef, remote_port: u16) -> Result<Box<dyn Tunnel>> {
            self.forwards.fetch_add(1, Ordering::SeqCst);
            self.hosts.lock().unwrap().push((
                host.destination.target.clone(),
                host.accept_new_host_key,
                remote_port,
            ));
            if self.target == 0 {
                // A port nothing answers on, held open so the forward "accepts" but the desktop never replies.
                let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
                let port = listener.local_addr().unwrap().port();
                let held: Held = Arc::new(std::sync::Mutex::new(Some(listener)));
                self.held.lock().unwrap().push(held.clone());
                return Ok(Box::new(Open {
                    _listener: held,
                    port,
                }));
            }
            Ok(Box::new(Open {
                _listener: Arc::default(),
                port: self.target,
            }))
        }
    }

    fn direct(target: u16) -> Desktops<Direct> {
        let mut desktops = Desktops::new(Direct {
            target,
            forwards: AtomicUsize::new(0),
            hosts: std::sync::Mutex::new(Vec::new()),
            held: std::sync::Mutex::new(Vec::new()),
        });
        desktops.probe_timeout = Duration::from_millis(300);
        desktops
    }

    /// A desktop that answers its health check with `status`.
    async fn desktop(status: &'static str) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let asked = String::from_utf8_lossy(&buf[..n]).into_owned();
                let reply = if asked.starts_with("GET /api/health ") {
                    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n")
                } else {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_string()
                };
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        port
    }

    #[tokio::test]
    async fn opens_a_forward_to_the_desktop_and_reuses_it() {
        let port = desktop("200 OK").await;
        let desktops = direct(port);
        let view = desktops
            .open("ubuntu@198.51.100.2:2222", 8080, true)
            .await
            .unwrap();
        assert_eq!(
            view,
            DesktopView {
                id: "ubuntu@198.51.100.2:2222|8080".into(),
                url: format!("http://127.0.0.1:{port}/"),
                local_port: port,
                ready: true,
            }
        );
        let again = desktops
            .open(" ubuntu@198.51.100.2:2222 ", 8080, true)
            .await
            .unwrap();
        assert_eq!(again, view);
        assert_eq!(desktops.transport.forwards.load(Ordering::SeqCst), 1);
        assert_eq!(
            desktops.transport.hosts.lock().unwrap()[0],
            ("ubuntu@198.51.100.2".into(), true, 8080)
        );

        assert!(desktops.close(&view.id).await);
        assert!(!desktops.close(&view.id).await);
        desktops
            .open("ubuntu@198.51.100.2:2222", 8080, true)
            .await
            .unwrap();
        assert_eq!(desktops.transport.forwards.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_desktop_that_does_not_answer_yet_is_open_but_not_ready() {
        let desktops = direct(0);
        let view = desktops.open("box", 8080, false).await.unwrap();
        assert!(!view.ready);
        assert!(view.url.starts_with("http://127.0.0.1:"));

        let port = desktop("503 Service Unavailable").await;
        let view = direct(port).open("box", 8080, false).await.unwrap();
        assert!(!view.ready, "a 503 is not ready");
    }

    #[tokio::test]
    async fn a_dead_forward_is_replaced() {
        let desktops = direct(0);
        let first = desktops.open("box", 9000, false).await.unwrap();
        // The ssh behind it exits: its port stops accepting.
        desktops.transport.held.lock().unwrap()[0]
            .lock()
            .unwrap()
            .take();
        let second = desktops.open("box", 9000, false).await.unwrap();
        assert_eq!(second.id, first.id);
        assert_ne!(second.local_port, first.local_port);
        assert_eq!(desktops.transport.forwards.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn refuses_what_is_not_a_destination_or_a_port() {
        let desktops = direct(1);
        assert!(matches!(
            desktops.open("-oProxyCommand=x", 8080, false).await,
            Err(RemoteError::Invalid(_))
        ));
        assert!(matches!(
            desktops.open("box", 0, false).await,
            Err(RemoteError::Invalid(_))
        ));
        assert_eq!(desktops.transport.forwards.load(Ordering::SeqCst), 0);
    }
}
