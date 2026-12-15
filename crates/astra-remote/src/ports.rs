//! Forwarded ports: a connected host's (or codespace's) `localhost`, opened in this machine's browser, the way
//! an editor's remote mode forwards a dev server.
//!
//! - **Finding them**: the host's file session lists the TCP ports listening there (`ss`, else
//!   `/proc/net/tcp*`, else `lsof`), keeping only the ones a forward can reach: bound to the loopback or to
//!   every address. Astra's own (`astrad`) and the SSH server are left out.
//! - **Forwarding one**: an `ssh -L` (through `gh codespace ssh` for a codespace) from this machine's loopback to
//!   `localhost:<port>` over there. It takes the same port number here when that is free on both loopbacks, so
//!   `http://localhost:3000` here is the dev server's `localhost:3000` there (and its sign-in callbacks and
//!   cookies keep working); otherwise the OS picks a free one.
//!
//! The forward binds this machine's loopback only, so nobody else on the network can open it, and the traffic is
//! encrypted by the SSH connection. It closes when you stop it, when the host disconnects, or when the app quits.

use serde::{Deserialize, Serialize};

/// A port forwarded from a connected host (`ForwardedPort` in `@astra/client`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedPort {
    /// The host's alias (`codespace:<name>` for a codespace).
    pub alias: String,
    /// The port on the host.
    pub remote_port: u16,
    /// The port on this machine's loopback.
    pub local_port: u16,
    /// `http://localhost:<local port>/`, the page to open.
    pub url: String,
}

impl ForwardedPort {
    pub(crate) fn new(alias: &str, remote_port: u16, local_port: u16) -> ForwardedPort {
        ForwardedPort {
            alias: alias.into(),
            remote_port,
            local_port,
            url: format!("http://localhost:{local_port}/"),
        }
    }
}

/// A TCP port listening on a host that a forward can reach (`ListeningPort` in `@astra/client`; optional
/// values are explicit `null`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub port: u16,
    /// The program listening, when the host says (`ss -p` and `lsof` name your own processes only).
    pub process: Option<String>,
}

/// Never listed: SSH servers (a codespace's is on 2222).
const SSH_PORTS: &[u16] = &[22, 2222];
/// Programs whose ports are never listed: Astra's own and SSH's.
const HIDDEN_PROCESSES: &[&str] = &["astrad", "sshd"];
/// A listing stops here.
const MAX_PORTS: usize = 200;

/// The script that prints what listens on the host, in sections the parser tells apart. Every tool is
/// optional: a host without `ss` still has `/proc` (Linux), and a Mac has `lsof`.
pub(crate) const LISTENING_SCRIPT: &str = "\
if command -v ss >/dev/null 2>&1; then echo ASTRA_SS; ss -ltnpH 2>/dev/null || ss -ltnp 2>/dev/null; fi
if [ -r /proc/net/tcp ]; then echo ASTRA_PROC; cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; fi
if command -v lsof >/dev/null 2>&1; then echo ASTRA_LSOF; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null; fi
exit 0";

/// Whether a textual listen address (from `ss` or `lsof`) is one a forward to `localhost` reaches.
fn reachable_text(addr: &str) -> bool {
    // `127.0.0.53%lo` names an interface; `[::1]` is bracketed.
    let addr = addr.split('%').next().unwrap_or(addr);
    let addr = addr.trim_start_matches('[').trim_end_matches(']');
    matches!(
        addr,
        "*" | "0.0.0.0" | "127.0.0.1" | "::" | "::1" | "::ffff:127.0.0.1" | "localhost"
    )
}

/// `addr:port` → (addr, port).
fn split_addr(s: &str) -> Option<(&str, u16)> {
    let (addr, port) = s.rsplit_once(':')?;
    Some((addr, port.parse().ok()?))
}

/// One `ss -ltnp` line: `LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=1234,fd=23))`.
fn parse_ss_line(line: &str) -> Option<(u16, Option<String>)> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.first() != Some(&"LISTEN") {
        return None;
    }
    let (addr, port) = split_addr(fields.get(3)?)?;
    if !reachable_text(addr) {
        return None;
    }
    let process = line
        .split_once("users:((\"")
        .and_then(|(_, rest)| rest.split_once('"'))
        .map(|(name, _)| name.to_string())
        .filter(|n| !n.is_empty());
    Some((port, process))
}

/// One `/proc/net/tcp` or `tcp6` line: `0: 0100007F:1435 00000000:0000 0A ...` (the address is hex in the
/// kernel's byte order, the port hex, state `0A` is LISTEN).
fn parse_proc_line(line: &str) -> Option<u16> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.get(3) != Some(&"0A") {
        return None;
    }
    let (addr, port) = fields.get(1)?.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let reachable = match addr.len() {
        // 0.0.0.0, 127.0.0.1
        8 => matches!(addr, "00000000" | "0100007F"),
        // ::, ::1, ::ffff:127.0.0.1 (four 32-bit words, each in the kernel's byte order)
        32 => matches!(
            addr.to_ascii_uppercase().as_str(),
            "00000000000000000000000000000000"
                | "00000000000000000000000001000000"
                | "0000000000000000FFFF00000100007F"
        ),
        _ => false,
    };
    reachable.then_some(port)
}

/// One `lsof -nP -iTCP -sTCP:LISTEN` line: `node 1234 me 23u IPv4 0x… 0t0 TCP 127.0.0.1:5173 (LISTEN)`.
fn parse_lsof_line(line: &str) -> Option<(u16, Option<String>)> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.last() != Some(&"(LISTEN)") || fields.len() < 3 {
        return None;
    }
    let (addr, port) = split_addr(fields[fields.len() - 2])?;
    if !reachable_text(addr) {
        return None;
    }
    Some((port, fields.first().map(|s| s.to_string())))
}

/// What [`LISTENING_SCRIPT`] printed → the ports a forward can reach, by number, each once, named where any
/// tool named it.
pub(crate) fn parse_listening(out: &str) -> Vec<ListeningPort> {
    let mut found: std::collections::BTreeMap<u16, Option<String>> = Default::default();
    let mut add = |port: u16, process: Option<String>| {
        if port == 0 {
            return;
        }
        let slot = found.entry(port).or_default();
        if slot.is_none() {
            *slot = process;
        }
    };
    let mut section = "";
    for line in out.lines() {
        let line = line.trim();
        match line {
            "ASTRA_SS" | "ASTRA_PROC" | "ASTRA_LSOF" => {
                section = line;
                continue;
            }
            _ => {}
        }
        match section {
            "ASTRA_SS" => {
                if let Some((port, process)) = parse_ss_line(line) {
                    add(port, process);
                }
            }
            "ASTRA_PROC" => {
                if let Some(port) = parse_proc_line(line) {
                    add(port, None);
                }
            }
            "ASTRA_LSOF" => {
                if let Some((port, process)) = parse_lsof_line(line) {
                    add(port, process);
                }
            }
            _ => {}
        }
    }
    found
        .into_iter()
        .filter(|(port, process)| {
            !SSH_PORTS.contains(port)
                && !process
                    .as_deref()
                    .is_some_and(|p| HIDDEN_PROCESSES.contains(&p))
        })
        .take(MAX_PORTS)
        .map(|(port, process)| ListeningPort { port, process })
        .collect()
}

/// Whether `port` is free on this machine's loopback, IPv4 and IPv6 both, so `localhost:<port>` can only reach
/// the forward. A machine without IPv6 counts as free there.
pub(crate) fn local_port_free(port: u16) -> bool {
    if port == 0 || std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
        return false;
    }
    match std::net::TcpListener::bind(("::1", port)) {
        Ok(_) => true,
        Err(e) => e.kind() == std::io::ErrorKind::AddrNotAvailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ports(list: &[ListeningPort]) -> Vec<(u16, Option<&str>)> {
        list.iter()
            .map(|p| (p.port, p.process.as_deref()))
            .collect()
    }

    #[test]
    fn reads_ss_and_keeps_what_a_forward_reaches() {
        let out = "ASTRA_SS
LISTEN 0      511        127.0.0.1:5173      0.0.0.0:*    users:((\"node\",pid=1234,fd=23))
LISTEN 0      4096         0.0.0.0:22        0.0.0.0:*
LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*
LISTEN 0      128          [::1]:8000           [::]:*    users:((\"python3\",pid=99,fd=3))
LISTEN 0      511               *:3000             *:*
LISTEN 0      128       172.17.0.1:9000      0.0.0.0:*
LISTEN 0      128        127.0.0.1:40001     0.0.0.0:*    users:((\"astrad\",pid=7,fd=9))
";
        assert_eq!(
            ports(&parse_listening(out)),
            [(3000, None), (5173, Some("node")), (8000, Some("python3"))]
        );
    }

    #[test]
    fn reads_proc_when_there_is_no_ss() {
        // 127.0.0.1:5173 and 0.0.0.0:22 listening, an established connection, ::1:8000, :::3000, and a
        // listener on 10.0.0.2 that a forward to localhost does not reach.
        let out = "ASTRA_PROC
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1
   2: 0100007F:1435 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 3 1
   3: 0200000A:2328 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4 1
  sl  local_address                         remote_address                        st
   0: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A 0
   1: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 0
";
        assert_eq!(
            ports(&parse_listening(out)),
            [(3000, None), (5173, None), (8000, None)]
        );
    }

    #[test]
    fn names_come_from_whichever_tool_had_them() {
        let out = "ASTRA_SS
LISTEN 0 511 127.0.0.1:5173 0.0.0.0:*
ASTRA_PROC
   0: 0100007F:1435 00000000:0000 0A 0
ASTRA_LSOF
COMMAND  PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME
node    1234 me     23u  IPv4 0xabc      0t0  TCP 127.0.0.1:5173 (LISTEN)
ruby    4321 me     9u   IPv6 0xdef      0t0  TCP [::1]:4000 (LISTEN)
nginx   1    root   6u   IPv4 0x123      0t0  TCP 192.168.1.4:80 (LISTEN)
";
        assert_eq!(
            ports(&parse_listening(out)),
            [(4000, Some("ruby")), (5173, Some("node"))]
        );
        assert!(parse_listening("").is_empty());
        assert!(parse_listening("motd\nASTRA_SS\nState Recv-Q Send-Q\n").is_empty());
    }

    #[test]
    fn forwards_serialize_like_the_client() {
        assert_eq!(
            serde_json::to_value(ForwardedPort::new("codespace:fuzzy", 3000, 3000)).expect("json"),
            serde_json::json!({
                "alias": "codespace:fuzzy", "remotePort": 3000, "localPort": 3000,
                "url": "http://localhost:3000/"
            })
        );
        assert_eq!(
            serde_json::to_value(ListeningPort {
                port: 5173,
                process: None
            })
            .expect("json"),
            serde_json::json!({ "port": 5173, "process": null })
        );
    }

    #[test]
    fn a_taken_port_is_not_free() {
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = held.local_addr().expect("addr").port();
        assert!(!local_port_free(port));
        assert!(!local_port_free(0));
        drop(held);
    }
}
