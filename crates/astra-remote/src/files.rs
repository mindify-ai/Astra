//! A connected host's files and shells, for the desktop's code editor and terminal: once a host (or a
//! codespace) is connected, the editor browses and saves the files there and the terminal opens its shells
//! there, the way an editor's remote-SSH mode works.
//!
//! - **Files** go through one long-lived `ssh <host> sh` per host (a [`Session`]), so opening a file costs a
//!   round trip, not a new SSH connection (a codespace's `gh codespace ssh` takes seconds to set up). Each
//!   request is a short POSIX `sh` script; what it prints is read up to a marker line that carries its exit
//!   status. File contents travel as base64 both ways. Paths are confined to the folder the editor opened,
//!   like the local editor's: `..`, absolute paths, `.git` and symlinks that resolve outside are refused.
//! - **Shells** are the system `ssh -t` (or `gh codespace ssh -- -t`) run in the desktop's own
//!   pseudo-terminal: [`crate::Remotes::shell`] gives the command line.
//!
//! As everywhere in this crate, nothing asks for a password: `ssh` runs with your keys, agent and config.

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use crate::RemoteError;
use crate::script::sq;
use crate::transport::{CommandLine, HostRef, explain_for};

/// The largest file opened as text (the local editor's limit).
pub const MAX_TEXT_BYTES: u64 = 2 * 1024 * 1024;
/// The largest file read or written as bytes (a document, a mesh).
pub const MAX_BINARY_BYTES: u64 = 32 * 1024 * 1024;
/// A listing stops here, as the local editor's does.
const MAX_ENTRIES: usize = 5_000;
/// Never listed: version control internals and build output (the local editor's list).
const HIDDEN: &[&str] = &[".git", "node_modules", "target"];

/// How long one request may take before the session is given up (and reopened by the next request).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// One row of a remote folder listing (`FileEntry` in `@astra/client`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RemoteEntry {
    pub name: String,
    /// Relative to the root, `/`-separated.
    pub path: String,
    pub kind: RemoteKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteKind {
    File,
    Dir,
}

/// A long-lived `sh` on a host, reading requests on its stdin. One request runs at a time.
pub struct Session {
    _child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    /// The last of what `ssh` printed on stderr, to explain a session that ended.
    stderr: Arc<Mutex<String>>,
    host: HostRef,
    /// Ends every marker, so a file can't end a request early by containing one.
    nonce: String,
    next: u64,
}

/// What a request printed, and the status it exited with.
#[derive(Debug)]
pub struct Reply {
    pub status: i32,
    pub out: Vec<u8>,
}

impl Reply {
    /// The output as text, for a message.
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.out).trim().to_string()
    }
}

fn nonce() -> String {
    let mut b = [0u8; 12];
    if getrandom::fill(&mut b).is_err() {
        // Not a secret: it only has to be unlikely to show up in a file.
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        return format!("{t:x}");
    }
    hex::encode(b)
}

impl Session {
    /// Starts `sh` on the host through `line` (a command line that runs `sh` there) and checks it answers.
    pub async fn open(line: &CommandLine, host: &HostRef) -> Result<Session, RemoteError> {
        let mut cmd = Command::new(&line.program);
        cmd.args(&line.args)
            .envs(line.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| RemoteError::Ssh(format!("could not run ssh: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| RemoteError::Ssh("ssh: no stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| RemoteError::Ssh("ssh: no stdout".into()))?;
        let stderr = Arc::new(Mutex::new(String::new()));
        if let Some(mut err) = child.stderr.take() {
            let keep = stderr.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = err.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut s = keep.lock().unwrap_or_else(|p| p.into_inner());
                    s.push_str(&String::from_utf8_lossy(&buf[..n]));
                    // Only the end explains why it stopped.
                    if s.len() > 8192 {
                        let cut = s.len() - 4096;
                        let cut = (cut..s.len()).find(|&i| s.is_char_boundary(i)).unwrap_or(0);
                        s.drain(..cut);
                    }
                }
            });
        }
        let mut session = Session {
            _child: child,
            stdin,
            stdout,
            stderr,
            host: host.clone(),
            nonce: nonce(),
            next: 0,
        };
        // Whatever a login script printed before the first request is read and dropped here.
        let hello = session.exec("echo ASTRA_OK").await?;
        if hello.status != 0 || !hello.text().lines().any(|l| l.trim() == "ASTRA_OK") {
            return Err(RemoteError::Ssh(format!(
                "{} did not answer as expected (is its shell sh-compatible?)",
                host.alias
            )));
        }
        Ok(session)
    }

    /// Runs `script` in a subshell (stdin from `/dev/null`, stderr into stdout) and returns what it printed and
    /// its exit status. An error means the session is gone (the link dropped, or it took too long).
    pub async fn exec(&mut self, script: &str) -> Result<Reply, RemoteError> {
        self.next += 1;
        let marker = format!("__ASTRA_END_{}_{}__", self.nonce, self.next);
        let request =
            format!("(\n{script}\n) </dev/null 2>&1\nprintf '\\n%s %s\\n' '{marker}' \"$?\"\n");
        let work = async {
            self.stdin.write_all(request.as_bytes()).await?;
            self.stdin.flush().await?;
            let needle = format!("\n{marker} ").into_bytes();
            let mut buf: Vec<u8> = Vec::new();
            let mut chunk = vec![0u8; 64 * 1024];
            let mut from: usize = 0;
            loop {
                let n = self.stdout.read(&mut chunk).await?;
                if n == 0 {
                    return Ok::<_, std::io::Error>(None);
                }
                buf.extend_from_slice(&chunk[..n]);
                let start = from.saturating_sub(needle.len());
                if let Some(at) = find(&buf[start..], &needle).map(|i| i + start) {
                    let rest = &buf[at + needle.len()..];
                    if let Some(end) = rest.iter().position(|&b| b == b'\n') {
                        let status = std::str::from_utf8(&rest[..end])
                            .ok()
                            .and_then(|s| s.trim().parse::<i32>().ok())
                            .unwrap_or(-1);
                        buf.truncate(at);
                        return Ok(Some(Reply { status, out: buf }));
                    }
                }
                from = buf.len();
            }
        };
        match tokio::time::timeout(REQUEST_TIMEOUT, work).await {
            Err(_) => Err(RemoteError::Ssh(format!(
                "{} did not answer in time",
                self.host.alias
            ))),
            Ok(Ok(Some(reply))) => Ok(reply),
            Ok(Ok(None)) | Ok(Err(_)) => {
                // Give the stderr reader a moment to catch ssh's last words.
                tokio::time::sleep(Duration::from_millis(50)).await;
                let err = self
                    .stderr
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone();
                Err(RemoteError::Ssh(explain_for(&self.host, &err)))
            }
        }
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Checks the folder the editor opened on the host: an absolute path.
pub(crate) fn check_root(root: &str) -> Result<(), RemoteError> {
    if !root.starts_with('/') || root.contains('\0') || root.contains('\n') {
        return Err(RemoteError::Invalid(
            "The folder on the host must be an absolute path.".into(),
        ));
    }
    Ok(())
}

/// Checks a path relative to the root: plain names only (no `..` or leading `/`), never `.git`. Returns it
/// `/`-joined, `.` for the root itself.
pub(crate) fn relative(rel: &str) -> Result<String, RemoteError> {
    if rel.starts_with('/') || rel.starts_with('\\') || rel.contains('\0') || rel.contains('\n') {
        return Err(RemoteError::Invalid(format!("{rel} leaves the folder.")));
    }
    let mut parts = Vec::new();
    for p in rel.split('/') {
        match p {
            "" | "." => {}
            ".." => return Err(RemoteError::Invalid(format!("{rel} leaves the folder."))),
            p if p.eq_ignore_ascii_case(".git") => {
                return Err(RemoteError::Invalid(
                    "Files inside .git are off limits.".into(),
                ));
            }
            p => parts.push(p),
        }
    }
    Ok(if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    })
}

/// A path that names something inside the root (checked by [`relative`]): never the root itself.
pub(crate) fn named(rel: &str) -> Result<String, RemoteError> {
    let path = relative(rel)?;
    if path == "." {
        return Err(RemoteError::Invalid("A path is required.".into()));
    }
    Ok(path)
}

/// Shell functions every file script starts with: `$R` is the canonical root; `real` resolves a path the way
/// the kernel would; `inside` says whether a resolved path is in the root and not in a `.git`.
fn prelude(root: &str) -> String {
    format!(
        r#"set -u
cd -- {root} 2>/dev/null || {{ echo "Cannot open {shown} on this host."; exit 3; }}
R=$(pwd -P)
real() {{
  if [ -L "$1" ]; then readlink -f -- "$1" 2>/dev/null
  else _d=$(cd -P -- "$(dirname -- "$1")" 2>/dev/null && pwd -P) && printf '%s/%s\n' "${{_d%/}}" "$(basename -- "$1")"
  fi
}}
inside() {{
  case "$1/" in "$R"/*) ;; *) return 1 ;; esac
  case "${{1#"$R"}}/" in */.git/*|*/.GIT/*|*/.Git/*) return 1 ;; esac
  return 0
}}
"#,
        root = sq(root),
        shown = root.replace(['"', '`', '$', '\\'], "")
    )
}

/// The folder the editor opens on a host when none was picked: the codespace's repository, else the home
/// folder. Prints `ASTRA_DIR <path>`.
pub(crate) fn home_script() -> &'static str {
    r#"d="${CODESPACE_VSCODE_FOLDER:-}"
if [ -z "$d" ] && [ -d /workspaces ]; then
  for x in /workspaces/*; do
    case "$x" in */.codespaces|*/.oryx) continue ;; esac
    if [ -d "$x" ]; then d="$x"; break; fi
  done
fi
if [ -z "$d" ] || [ ! -d "$d" ]; then d="$HOME"; fi
cd -- "$d" && printf 'ASTRA_DIR %s\n' "$(pwd -P)""#
}

pub(crate) fn parse_home(out: &[u8]) -> Option<String> {
    String::from_utf8_lossy(out)
        .lines()
        .rev()
        .find_map(|l| l.strip_prefix("ASTRA_DIR ").map(str::to_string))
        .filter(|d| d.starts_with('/'))
}

/// Lists `dir` (checked by [`relative`]): `d <name>` or `f <name>`, each ending in a NUL.
pub(crate) fn list_script(root: &str, dir: &str) -> String {
    let hidden = HIDDEN.join("|");
    format!(
        r#"{prelude}cd -- {dir} 2>/dev/null || {{ echo "Cannot open {shown}."; exit 4; }}
H=$(pwd -P)
inside "$H" || [ "$H" = "$R" ] || {{ echo "That folder leaves the repository."; exit 4; }}
for f in * .[!.]* ..?*; do
  [ -e "$f" ] || continue
  case "$f" in {hidden}) continue ;; esac
  if [ -L "$f" ]; then t=$(real "$f"); [ -n "$t" ] && inside "$t" || continue; fi
  if [ -d "$f" ]; then printf 'd %s\0' "$f"; elif [ -f "$f" ]; then printf 'f %s\0' "$f"; fi
done
"#,
        prelude = prelude(root),
        dir = sq(dir),
        shown = dir.replace(['"', '`', '$', '\\'], ""),
    )
}

pub(crate) fn parse_list(out: &[u8], dir: &str) -> Vec<RemoteEntry> {
    let base = if dir == "." { "" } else { dir };
    let mut entries: Vec<RemoteEntry> = out
        .split(|&b| b == 0)
        .filter_map(|row| {
            let row = std::str::from_utf8(row).ok()?;
            let (kind, name) = row.split_once(' ')?;
            let kind = match kind {
                "d" => RemoteKind::Dir,
                "f" => RemoteKind::File,
                _ => return None,
            };
            if name.is_empty() || name.contains('/') {
                return None;
            }
            let path = if base.is_empty() {
                name.to_string()
            } else {
                format!("{base}/{name}")
            };
            Some(RemoteEntry {
                name: name.to_string(),
                path,
                kind,
            })
        })
        .take(MAX_ENTRIES)
        .collect();
    entries.sort_by(|a, b| {
        (a.kind != RemoteKind::Dir)
            .cmp(&(b.kind != RemoteKind::Dir))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    entries
}

/// Prints a file (checked by [`relative`]) as base64, refusing one over `limit` bytes.
pub(crate) fn read_script(root: &str, path: &str, limit: u64, size: &str) -> String {
    format!(
        r#"{prelude}p={path}
[ -f "$p" ] || {{ echo "{shown} is not a file."; exit 4; }}
t=$(real "$p"); [ -n "$t" ] && inside "$t" || {{ echo "That path leaves the repository."; exit 4; }}
n=$(wc -c < "$t" | tr -d ' ')
[ "$n" -le {limit} ] || {{ echo "{shown} is larger than {size}."; exit 4; }}
base64 < "$t" || {{ echo "Cannot read {shown}."; exit 4; }}
"#,
        prelude = prelude(root),
        path = sq(path),
        shown = path.replace(['"', '`', '$', '\\'], ""),
    )
}

/// Replaces a file (checked by [`relative`]) with `bytes`. Its folder must exist inside the root; an existing
/// file, or a link to one, must resolve inside it too. Written in place, as the local editor does.
pub(crate) fn write_script(root: &str, path: &str, bytes: &[u8], nonce: &str) -> String {
    let encoded = STANDARD.encode(bytes);
    let mut body = String::with_capacity(encoded.len() + encoded.len() / 76 + 1);
    for line in encoded.as_bytes().chunks(76) {
        body.push_str(std::str::from_utf8(line).unwrap_or_default());
        body.push('\n');
    }
    let eof = format!("ASTRA_EOF_{nonce}");
    format!(
        r#"{prelude}p={path}
d=$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd -P) || {{ echo "The folder of {shown} doesn't exist."; exit 4; }}
[ "$d" = "$R" ] || inside "$d" || {{ echo "That path leaves the repository."; exit 4; }}
if [ -e "$p" ] || [ -L "$p" ]; then
  t=$(real "$p"); [ -n "$t" ] && inside "$t" || {{ echo "That path leaves the repository."; exit 4; }}
  [ -f "$t" ] || {{ echo "{shown} is not a file."; exit 4; }}
  p="$t"
fi
tmp=$(mktemp "${{TMPDIR:-/tmp}}/astra-save.XXXXXX") || {{ echo "Cannot save {shown}: no temporary file."; exit 5; }}
cat > "$tmp" <<'{eof}'
{body}{eof}
if base64 -d < "$tmp" > "$tmp.bin" 2>/dev/null || base64 -D < "$tmp" > "$tmp.bin" 2>/dev/null; then
  if cat "$tmp.bin" > "$p"; then s=0; else echo "Cannot save {shown}."; s=5; fi
else
  echo "Cannot save {shown}: the host has no base64."; s=5
fi
rm -f "$tmp" "$tmp.bin"
exit $s
"#,
        prelude = prelude(root),
        path = sq(path),
        shown = path.replace(['"', '`', '$', '\\'], ""),
    )
}

/// Sets `${var}` to where `path` (checked by [`relative`]) is or would be: its folder must exist inside the
/// root, and the last name is taken as it is (a link there is never followed).
fn entry(var: &str, path: &str) -> String {
    format!(
        r#"p={path}
d=$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd -P) || {{ echo "The folder of {shown} doesn't exist."; exit 4; }}
[ "$d" = "$R" ] || inside "$d" || {{ echo "That path leaves the repository."; exit 4; }}
{var}="${{d%/}}/$(basename -- "$p")"
"#,
        path = sq(path),
        shown = shown(path),
    )
}

/// A path as it goes into a message a script prints: without what `sh` would expand inside double quotes.
fn shown(path: &str) -> String {
    path.replace(['"', '`', '$', '\\'], "")
}

/// Makes an empty folder (checked by [`relative`]). Its own folder must exist inside the root, and nothing
/// may be there already.
pub(crate) fn mkdir_script(root: &str, path: &str) -> String {
    format!(
        r#"{prelude}{entry}if [ -e "$t" ] || [ -L "$t" ]; then echo "{shown} already exists."; exit 4; fi
mkdir -- "$t" 2>/dev/null || {{ echo "Cannot make {shown}."; exit 5; }}
"#,
        prelude = prelude(root),
        entry = entry("t", path),
        shown = shown(path),
    )
}

/// Moves a file, or a folder with everything in it (both checked by [`relative`]). Nothing may be at the new
/// path, whose folder must exist inside the root; a folder can't move into itself.
pub(crate) fn rename_script(root: &str, from: &str, to: &str) -> String {
    format!(
        r#"{prelude}{a}{b}[ -e "$a" ] || [ -L "$a" ] || {{ echo "{from} isn't there any more."; exit 4; }}
case "$b/" in "$a"/*) echo "{from} can't move into itself."; exit 4 ;; esac
if [ -e "$b" ] || [ -L "$b" ]; then echo "{to} already exists."; exit 4; fi
mv -- "$a" "$b" 2>/dev/null || {{ echo "Cannot move {from}."; exit 5; }}
"#,
        prelude = prelude(root),
        a = entry("a", from),
        b = entry("b", to),
        from = shown(from),
        to = shown(to),
    )
}

/// Deletes a file, or a folder with everything in it (checked by [`relative`]). A link is removed, never
/// followed.
pub(crate) fn remove_script(root: &str, path: &str) -> String {
    format!(
        r#"{prelude}{entry}[ -e "$t" ] || [ -L "$t" ] || {{ echo "{shown} isn't there any more."; exit 4; }}
rm -rf -- "$t" 2>/dev/null || {{ echo "Cannot delete {shown}."; exit 5; }}
"#,
        prelude = prelude(root),
        entry = entry("t", path),
        shown = shown(path),
    )
}

/// Prints `SOME` and the committed copy (git `HEAD`) as base64, or `NONE` when there is no committed copy
/// under 2 MB (not a repository, a new file, or no git on the host).
pub(crate) fn base_script(root: &str, path: &str) -> String {
    format!(
        r#"{prelude}o={object}
command -v git >/dev/null 2>&1 || {{ echo NONE; exit 0; }}
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {{ echo NONE; exit 0; }}
git cat-file -e "$o" 2>/dev/null || {{ echo NONE; exit 0; }}
n=$(git cat-file -s "$o" 2>/dev/null) || {{ echo NONE; exit 0; }}
[ "$n" -le {limit} ] || {{ echo NONE; exit 0; }}
echo SOME
git cat-file blob "$o" | base64
"#,
        prelude = prelude(root),
        object = sq(&format!("HEAD:./{path}")),
        limit = MAX_TEXT_BYTES,
    )
}

/// Decodes base64 that may be wrapped across lines.
pub(crate) fn decode(out: &[u8]) -> Result<Vec<u8>, RemoteError> {
    let clean: Vec<u8> = out
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&clean)
        .map_err(|_| RemoteError::Ssh("the host sent a file Astra could not read".into()))
}

pub(crate) fn parse_base(out: &[u8]) -> Result<Option<Vec<u8>>, RemoteError> {
    let text_start = out.iter().position(|&b| b == b'\n').unwrap_or(out.len());
    match std::str::from_utf8(&out[..text_start]).map(str::trim) {
        Ok("SOME") => decode(out.get(text_start + 1..).unwrap_or_default()).map(Some),
        _ => Ok(None),
    }
}

/// A request's reply, or its message as an error when it failed.
pub(crate) fn ok(reply: Reply) -> Result<Vec<u8>, RemoteError> {
    if reply.status == 0 {
        Ok(reply.out)
    } else {
        let text = reply.text();
        Err(RemoteError::Ssh(if text.is_empty() {
            format!("the host could not do that (exit {})", reply.status)
        } else {
            text.lines().last().unwrap_or_default().to_string()
        }))
    }
}

/// The remote command for a terminal: a login shell, in `cwd` when it exists there.
pub(crate) fn shell_command(cwd: Option<&str>) -> String {
    let inner = match cwd {
        Some(dir) => format!(
            "cd -- {} 2>/dev/null; exec \"${{SHELL:-/bin/sh}}\" -l",
            sq(dir)
        ),
        None => "exec \"${SHELL:-/bin/sh}\" -l".into(),
    };
    // Through `sh -c`, so a login shell that isn't sh-compatible (fish) still runs it.
    format!("sh -c {}", sq(&inner))
}

pub(crate) fn new_nonce() -> String {
    nonce()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_paths_stay_inside() {
        assert_eq!(relative("").expect("root"), ".");
        assert_eq!(relative("src/./main.rs").expect("ok"), "src/main.rs");
        assert!(relative("../etc/passwd").is_err());
        assert!(relative("a/../../b").is_err());
        assert!(relative("/etc/passwd").is_err());
        assert!(relative(".git/config").is_err());
        assert!(relative("sub/.GIT/hooks/pre-commit").is_err());
        assert!(check_root("relative/dir").is_err());
        assert!(check_root("/workspaces/astra").is_ok());
    }

    #[test]
    fn listings_parse_and_sort_folders_first() {
        let out = b"f zeta.txt\0d src\0f Alpha.md\0d .github\0x junk\0f bad/name\0";
        let entries = parse_list(out, ".");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, [".github", "src", "Alpha.md", "zeta.txt"]);
        assert_eq!(parse_list(b"f a.rs\0", "src")[0].path, "src/a.rs");
    }

    #[test]
    fn base_and_home_parse() {
        assert_eq!(parse_base(b"NONE\n").expect("ok"), None);
        assert_eq!(
            parse_base(b"SOME\naGk=\n").expect("ok"),
            Some(b"hi".to_vec())
        );
        assert_eq!(
            parse_home(b"motd\nASTRA_DIR /workspaces/astra\n").as_deref(),
            Some("/workspaces/astra")
        );
        assert_eq!(parse_home(b"nothing"), None);
    }

    #[test]
    fn the_terminal_command_goes_through_sh() {
        assert_eq!(
            shell_command(Some("/home/me/it's")),
            r#"sh -c 'cd -- '\''/home/me/it'\''\'\'''\''s'\'' 2>/dev/null; exec "${SHELL:-/bin/sh}" -l'"#
        );
        assert_eq!(
            shell_command(None),
            r#"sh -c 'exec "${SHELL:-/bin/sh}" -l'"#
        );
    }

    /// The scripts against a real `sh` on this machine, in a temporary folder: what a host runs.
    #[cfg(unix)]
    mod on_sh {
        use super::super::*;
        use std::path::PathBuf;

        async fn session() -> Session {
            let line = CommandLine {
                program: PathBuf::from("sh"),
                args: Vec::new(),
                env: Vec::new(),
            };
            Session::open(&line, &HostRef::config("local"))
                .await
                .expect("session")
        }

        async fn run(s: &mut Session, script: &str) -> Result<Vec<u8>, RemoteError> {
            ok(s.exec(script).await.expect("exec"))
        }

        fn root() -> (tempfile::TempDir, String) {
            let dir = tempfile::tempdir().expect("tmp");
            let root = dir.path().canonicalize().expect("canon");
            std::fs::create_dir_all(root.join("src")).expect("src");
            std::fs::create_dir_all(root.join("node_modules/x")).expect("nm");
            std::fs::write(root.join("src/main.rs"), "fn main() {}\n").expect("write");
            std::fs::write(root.join("README.md"), "# hi\n").expect("write");
            std::fs::write(root.join(".env.example"), "A=1\n").expect("write");
            std::fs::write(root.join("odd name 'q'.txt"), "q").expect("write");
            let s = root.to_str().expect("utf8").to_string();
            (dir, s)
        }

        #[tokio::test]
        async fn lists_reads_and_writes_a_folder() {
            let (_dir, root) = root();
            let mut s = session().await;
            let entries = parse_list(
                &run(&mut s, &list_script(&root, ".")).await.expect("list"),
                ".",
            );
            let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
            assert_eq!(
                names,
                ["src", ".env.example", "odd name 'q'.txt", "README.md"]
            );
            let inner = parse_list(
                &run(&mut s, &list_script(&root, "src")).await.expect("list"),
                "src",
            );
            assert_eq!(inner[0].path, "src/main.rs");

            let read = run(
                &mut s,
                &read_script(&root, "src/main.rs", MAX_TEXT_BYTES, "2 MB"),
            )
            .await
            .expect("read");
            assert_eq!(decode(&read).expect("b64"), b"fn main() {}\n");
            let odd = run(
                &mut s,
                &read_script(&root, "odd name 'q'.txt", MAX_TEXT_BYTES, "2 MB"),
            )
            .await
            .expect("read odd");
            assert_eq!(decode(&odd).expect("b64"), b"q");

            // Bytes of every value survive the trip, and a file ending in a marker-like line doesn't confuse it.
            let bytes: Vec<u8> = (0..=255u8).cycle().take(5000).collect();
            run(&mut s, &write_script(&root, "src/blob.bin", &bytes, "n1"))
                .await
                .expect("write");
            assert_eq!(
                std::fs::read(format!("{root}/src/blob.bin")).expect("on disk"),
                bytes
            );
            let tricky = format!("line\n__ASTRA_END_{}_99__ 0\n", s.nonce);
            run(
                &mut s,
                &write_script(&root, "new.txt", tricky.as_bytes(), "n2"),
            )
            .await
            .expect("write");
            let back = run(
                &mut s,
                &read_script(&root, "new.txt", MAX_TEXT_BYTES, "2 MB"),
            )
            .await
            .expect("read");
            assert_eq!(decode(&back).expect("b64"), tricky.as_bytes());
            run(&mut s, &write_script(&root, "empty.txt", b"", "n3"))
                .await
                .expect("empty");
            assert_eq!(
                std::fs::read(format!("{root}/empty.txt")).expect("empty"),
                b""
            );
        }

        #[tokio::test]
        async fn makes_moves_and_deletes() {
            let (dir, root) = root();
            let mut s = session().await;
            let on_disk = |p: &str| std::path::Path::new(&root).join(p);

            run(&mut s, &mkdir_script(&root, "docs"))
                .await
                .expect("mkdir");
            assert!(on_disk("docs").is_dir());
            let err = run(&mut s, &mkdir_script(&root, "docs"))
                .await
                .expect_err("twice");
            assert!(err.to_string().contains("already exists"), "{err}");
            let err = run(&mut s, &mkdir_script(&root, "nope/deep"))
                .await
                .expect_err("no folder");
            assert!(err.to_string().contains("doesn't exist"), "{err}");

            // A rename, a move into another folder, and a folder with what is in it.
            run(
                &mut s,
                &rename_script(&root, "README.md", "docs/read me.md"),
            )
            .await
            .expect("move");
            assert!(!on_disk("README.md").exists());
            assert_eq!(
                std::fs::read_to_string(on_disk("docs/read me.md")).expect("moved"),
                "# hi\n"
            );
            run(&mut s, &rename_script(&root, "src", "docs/code"))
                .await
                .expect("move folder");
            assert!(on_disk("docs/code/main.rs").is_file());
            let err = run(&mut s, &rename_script(&root, "docs", "docs/code/docs"))
                .await
                .expect_err("into itself");
            assert!(err.to_string().contains("into itself"), "{err}");
            let err = run(
                &mut s,
                &rename_script(&root, ".env.example", "docs/read me.md"),
            )
            .await
            .expect_err("taken");
            assert!(err.to_string().contains("already exists"), "{err}");
            assert_eq!(
                std::fs::read_to_string(on_disk("docs/read me.md")).expect("kept"),
                "# hi\n"
            );
            let err = run(&mut s, &rename_script(&root, "gone.txt", "here.txt"))
                .await
                .expect_err("missing");
            assert!(err.to_string().contains("isn't there"), "{err}");

            // Deleting a link removes the link, not what it points at, and nothing outside is reachable.
            let outside = dir
                .path()
                .parent()
                .expect("parent")
                .join(format!("astra-out-{}", new_nonce()));
            std::fs::create_dir_all(&outside).expect("outside");
            std::fs::write(outside.join("keep.txt"), "keep").expect("outside file");
            std::os::unix::fs::symlink(&outside, on_disk("leak")).expect("link");
            let err = run(&mut s, &remove_script(&root, "leak/keep.txt"))
                .await
                .expect_err("through a link");
            assert!(err.to_string().contains("leaves"), "{err}");
            let err = run(&mut s, &mkdir_script(&root, "leak/planted"))
                .await
                .expect_err("mkdir through a link");
            assert!(err.to_string().contains("leaves"), "{err}");
            let err = run(&mut s, &rename_script(&root, ".env.example", "leak/env"))
                .await
                .expect_err("move through a link");
            assert!(err.to_string().contains("leaves"), "{err}");
            run(&mut s, &remove_script(&root, "leak"))
                .await
                .expect("unlink");
            assert!(std::fs::symlink_metadata(on_disk("leak")).is_err());
            assert_eq!(
                std::fs::read_to_string(outside.join("keep.txt")).expect("kept"),
                "keep"
            );
            let _ = std::fs::remove_dir_all(&outside);

            run(&mut s, &remove_script(&root, "docs"))
                .await
                .expect("delete folder");
            assert!(!on_disk("docs").exists());
            let err = run(&mut s, &remove_script(&root, "docs"))
                .await
                .expect_err("gone");
            assert!(err.to_string().contains("isn't there"), "{err}");
        }

        #[tokio::test]
        async fn refuses_what_leaves_the_folder() {
            let (dir, root) = root();
            let mut s = session().await;
            let outside = dir
                .path()
                .parent()
                .expect("parent")
                .join(format!("astra-out-{}", new_nonce()));
            std::fs::write(&outside, "secret").expect("outside");
            std::os::unix::fs::symlink(&outside, format!("{root}/leak")).expect("link");
            let names: Vec<String> = parse_list(
                &run(&mut s, &list_script(&root, ".")).await.expect("list"),
                ".",
            )
            .into_iter()
            .map(|e| e.name)
            .collect();
            assert!(!names.contains(&"leak".to_string()));
            let err = run(&mut s, &read_script(&root, "leak", MAX_TEXT_BYTES, "2 MB"))
                .await
                .expect_err("leak");
            assert!(err.to_string().contains("leaves"), "{err}");
            let err = run(&mut s, &write_script(&root, "leak", b"x", "n"))
                .await
                .expect_err("write leak");
            assert!(err.to_string().contains("leaves"), "{err}");
            assert_eq!(std::fs::read_to_string(&outside).expect("kept"), "secret");
            let err = run(&mut s, &write_script(&root, "nope/new.txt", b"x", "n"))
                .await
                .expect_err("no folder");
            assert!(err.to_string().contains("doesn't exist"), "{err}");
            let err = run(&mut s, &read_script(&root, "README.md", 2, "2 bytes"))
                .await
                .expect_err("too big");
            assert!(err.to_string().contains("larger than 2 bytes"), "{err}");
            let err = run(&mut s, &list_script("/no/such/astra/folder", "."))
                .await
                .expect_err("no root");
            assert!(err.to_string().contains("Cannot open"), "{err}");
            let _ = std::fs::remove_file(outside);
        }

        #[tokio::test]
        async fn finds_a_home_folder_and_committed_copies() {
            let (_dir, root) = root();
            let mut s = session().await;
            let home = parse_home(&run(&mut s, home_script()).await.expect("home")).expect("dir");
            assert!(home.starts_with('/'));
            // Not a repository: no committed copy.
            let none = run(&mut s, &base_script(&root, "README.md"))
                .await
                .expect("base");
            assert_eq!(parse_base(&none).expect("parse"), None);
            let git = |args: &[&str]| {
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(&root)
                    .env("GIT_AUTHOR_NAME", "t")
                    .env("GIT_AUTHOR_EMAIL", "t@example.com")
                    .env("GIT_COMMITTER_NAME", "t")
                    .env("GIT_COMMITTER_EMAIL", "t@example.com")
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false)
            };
            if !(git(&["init", "-q"]) && git(&["add", "README.md"]) && git(&["commit", "-qm", "x"]))
            {
                return; // no git here
            }
            std::fs::write(format!("{root}/README.md"), "# changed\n").expect("edit");
            let some = run(&mut s, &base_script(&root, "README.md"))
                .await
                .expect("base");
            assert_eq!(parse_base(&some).expect("parse"), Some(b"# hi\n".to_vec()));
            let new = run(&mut s, &base_script(&root, "src/main.rs"))
                .await
                .expect("base");
            assert_eq!(parse_base(&new).expect("parse"), None);
        }
    }
}
