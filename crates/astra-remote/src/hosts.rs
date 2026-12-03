//! Which hosts you can connect to: `Host` aliases from `~/.ssh/config` and destinations you added.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Checks a destination typed by hand: `user@host`, `host`, `user@host:port` or `[v6]:port`. Mirrors
/// `validDestination` in `@astra/client`. Rejects anything ssh could read as an option or a shell could expand.
pub fn valid_destination(destination: &str) -> bool {
    parse_destination(destination).is_some()
}

/// A destination split into what `ssh` takes: `[user@]host` and an optional port (`-p`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
    pub target: String,
    pub port: Option<u16>,
}

fn user_or_host_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

/// Parses `[user@](host|[v6])[:port]`; `None` when it is not a valid destination.
pub fn parse_destination(destination: &str) -> Option<Destination> {
    let d = destination.trim();
    if d.is_empty() || d.starts_with('-') {
        return None;
    }
    let (user, rest) = match d.split_once('@') {
        Some((u, r)) => {
            if u.is_empty() || !u.chars().all(user_or_host_char) {
                return None;
            }
            (Some(u), r)
        }
        None => (None, d),
    };
    let (host, port) = if let Some(v6) = rest.strip_prefix('[') {
        let (inner, after) = v6.split_once(']')?;
        if inner.is_empty()
            || !inner
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return None;
        }
        let port = match after {
            "" => None,
            p => Some(p.strip_prefix(':')?),
        };
        (inner, port)
    } else {
        match rest.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (rest, None),
        }
    };
    if host.is_empty() || (!rest.starts_with('[') && !host.chars().all(user_or_host_char)) {
        return None;
    }
    let port = match port {
        None => None,
        Some(p) => {
            if p.is_empty() || p.len() > 5 || !p.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let n: u32 = p.parse().ok()?;
            if n == 0 || n > 65_535 {
                return None;
            }
            Some(n as u16)
        }
    };
    let target = match user {
        Some(u) => format!("{u}@{host}"),
        None => host.to_string(),
    };
    Some(Destination { target, port })
}

/// The runner node id a host gets: stable for the same alias in the same workspace. Mirrors `sshNodeId` in
/// `@astra/client`: FNV-1a (64 bit) over `alias\0workspace`, the first 12 hex digits. Not a security boundary.
pub fn ssh_node_id(alias: &str, workspace_id: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in alias
        .bytes()
        .chain(std::iter::once(0))
        .chain(workspace_id.bytes())
    {
        h ^= u64::from(byte);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("n-ssh-{}", &format!("{h:016x}")[..12])
}

/// `Host` aliases in an ssh config, in order, without patterns (`*`, `?`, `!`) or names ssh could misread.
/// Follows `Include` (relative paths are under `~/.ssh`; a `*` in the file name matches like a glob).
pub fn config_hosts(config: &Path) -> Vec<String> {
    let ssh_dir = config.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    collect(config, &ssh_dir, 0, &mut seen, &mut out);
    out
}

fn collect(
    file: &Path,
    ssh_dir: &Path,
    depth: u8,
    seen: &mut BTreeSet<String>,
    out: &mut Vec<String>,
) {
    if depth > 8 {
        return;
    }
    let Ok(text) = std::fs::read_to_string(file) else {
        return;
    };
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // `Keyword value...` or `Keyword=value...`.
        let (keyword, rest) = match line.find(|c: char| c.is_whitespace() || c == '=') {
            Some(i) => (
                &line[..i],
                line[i..].trim_start_matches(|c: char| c.is_whitespace() || c == '='),
            ),
            None => (line, ""),
        };
        if keyword.eq_ignore_ascii_case("host") {
            for alias in rest.split_whitespace().map(|a| a.trim_matches('"')) {
                let pattern = alias.contains(['*', '?', '!']);
                if !pattern && valid_destination(alias) && seen.insert(alias.to_string()) {
                    out.push(alias.to_string());
                }
            }
        } else if keyword.eq_ignore_ascii_case("include") {
            for path in rest.split_whitespace().map(|a| a.trim_matches('"')) {
                for included in expand_include(path, ssh_dir) {
                    collect(&included, ssh_dir, depth + 1, seen, out);
                }
            }
        }
    }
}

fn expand_include(path: &str, ssh_dir: &Path) -> Vec<PathBuf> {
    let path = match path.strip_prefix("~/") {
        Some(rest) => match home_dir() {
            Some(home) => home.join(rest),
            None => return Vec::new(),
        },
        None => {
            let p = PathBuf::from(path);
            if p.is_absolute() { p } else { ssh_dir.join(p) }
        }
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !name.contains('*') {
        return vec![path];
    }
    let Some(dir) = path.parent() else {
        return Vec::new();
    };
    let (prefix, suffix) = name.split_once('*').unwrap_or((&name, ""));
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.len() >= prefix.len() + suffix.len() && n.starts_with(prefix) && n.ends_with(suffix)
        })
        .map(|e| e.path())
        .collect();
    found.sort();
    found
}

/// The user's home folder.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// Destinations added in Astra (`<dir>/ssh-hosts.json`). Local only: never synced.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct SavedHosts {
    pub hosts: Vec<String>,
    /// The saved hosts whose first host key is accepted without asking: machines Astra rented, whose address
    /// came from the provider's API.
    pub accept_new: Vec<String>,
}

impl SavedHosts {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join("ssh-hosts.json")
    }

    pub fn load(dir: &Path) -> SavedHosts {
        std::fs::read_to_string(Self::path(dir))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join("ssh-hosts.json.tmp");
        std::fs::write(
            &tmp,
            serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?,
        )?;
        std::fs::rename(tmp, Self::path(dir))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destinations_match_the_client() {
        for ok in [
            "host",
            "me@host",
            "me@host:2222",
            "me@[::1]:22",
            " me@build.example.com ",
            "[fe80::1]",
        ] {
            assert!(valid_destination(ok), "{ok}");
        }
        for bad in [
            "-oProxyCommand=x",
            "a b",
            "host:0",
            "host:70000",
            "$(x)",
            "",
            "   ",
            "me@",
            "@host",
            "host:",
            "a;b",
            "[::1]x",
        ] {
            assert!(!valid_destination(bad), "{bad:?}");
        }
        assert_eq!(
            parse_destination("me@host:2222"),
            Some(Destination {
                target: "me@host".into(),
                port: Some(2222)
            })
        );
        assert_eq!(
            parse_destination("me@[::1]:22"),
            Some(Destination {
                target: "me@::1".into(),
                port: Some(22)
            })
        );
    }

    #[test]
    fn saved_hosts_keep_which_ones_accept_a_new_key() {
        let dir = tempfile::tempdir().expect("tmp");
        // A file written before the list existed still loads, trusting nothing.
        std::fs::write(SavedHosts::path(dir.path()), r#"{"hosts":["me@old"]}"#).expect("write");
        let mut saved = SavedHosts::load(dir.path());
        assert_eq!(saved.hosts, ["me@old"]);
        assert!(saved.accept_new.is_empty());

        saved.hosts.push("ubuntu@198.51.100.2".into());
        saved.accept_new.push("ubuntu@198.51.100.2".into());
        saved.save(dir.path()).expect("save");
        let again = SavedHosts::load(dir.path());
        assert_eq!(again.hosts, ["me@old", "ubuntu@198.51.100.2"]);
        assert_eq!(again.accept_new, ["ubuntu@198.51.100.2"]);
    }

    #[test]
    fn node_ids_match_the_client() {
        // The same vectors as `sshNodeId` in packages/client.
        assert_eq!(ssh_node_id("build-box", "ws-local"), "n-ssh-9d3eaa8d1a5a");
        assert_eq!(ssh_node_id("me@host:2222", "ws-a"), "n-ssh-aabaab33d96f");
    }

    #[test]
    fn reads_aliases_from_ssh_config_and_includes() {
        let dir = tempfile::tempdir().expect("tmp");
        std::fs::create_dir_all(dir.path().join("conf.d")).expect("mkdir");
        std::fs::write(
            dir.path().join("config"),
            "# hosts\nHost build-box gpu-01\n  HostName 10.0.0.2\nHost *.internal !bastion\nhost=lower\nHost \"-oProxyCommand=x\"\nInclude conf.d/*.conf\nHost build-box\n",
        )
        .expect("write");
        std::fs::write(dir.path().join("conf.d/a.conf"), "Host from-include\n").expect("write");
        std::fs::write(dir.path().join("conf.d/skip.txt"), "Host not-me\n").expect("write");
        assert_eq!(
            config_hosts(&dir.path().join("config")),
            ["build-box", "gpu-01", "lower", "from-include"]
        );
        assert!(config_hosts(&dir.path().join("missing")).is_empty());
    }
}
