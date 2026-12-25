//! File access for the in-app code editor: list a folder, read a text file, write a text file, and the
//! explorer's changes (make a folder, move or rename, delete). Paths
//! arrive relative to a repository folder (`root`) and are confined to it: `..`, absolute paths and
//! symlinks that resolve outside the canonical root are refused, and `.git` is off limits (writing there
//! could plant hooks). Listings skip `.git`, `node_modules` and `target`. Text reads stop at 2 MB and refuse
//! anything that isn't UTF-8 text. Files that aren't text (a binary mesh, PDF, Office files, books, mail) are
//! read as bytes, up to 32 MB; documents the editor changes are written back as bytes, under the same limit.

use std::ffi::OsStr;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

/// The largest file the editor opens or saves.
const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// The largest file read or written as bytes: a mesh a preview draws, or a document the editor opens and saves.
const MAX_BINARY_BYTES: u64 = 32 * 1024 * 1024;
/// A listing stops here; a folder this large isn't browsed by hand.
const MAX_ENTRIES: usize = 5_000;
/// Never listed: version control internals and build output.
const HIDDEN: &[&str] = &[".git", "node_modules", "target"];

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    File,
    Dir,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Entry {
    pub name: String,
    /// Relative to the root, `/`-separated.
    pub path: String,
    pub kind: Kind,
}

fn is_git(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|n| n.eq_ignore_ascii_case(".git"))
}

/// The canonical repository folder. It must be an absolute path to an existing folder.
fn root_dir(root: &str) -> Result<PathBuf, String> {
    let r = Path::new(root);
    if !r.is_absolute() {
        return Err("The repository folder must be an absolute path.".into());
    }
    let c = r
        .canonicalize()
        .map_err(|e| format!("Cannot open {root}: {e}"))?;
    if !c.is_dir() {
        return Err(format!("{root} is not a folder."));
    }
    Ok(c)
}

/// Checks a relative path lexically: plain names only (no `..`, root or drive prefix), never `.git`.
fn relative(rel: &str) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(n) if is_git(n) => {
                return Err("Files inside .git are off limits.".into());
            }
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("{rel} leaves the repository."));
            }
        }
    }
    Ok(out)
}

/// Refuses a resolved (canonical) path outside `root`, or inside its `.git`.
fn ensure_inside(root: &Path, resolved: &Path) -> Result<(), String> {
    let rest = resolved
        .strip_prefix(root)
        .map_err(|_| "That path leaves the repository.".to_string())?;
    if rest.components().any(|c| is_git(c.as_os_str())) {
        return Err("Files inside .git are off limits.".into());
    }
    Ok(())
}

/// Resolves an existing `rel` inside `root`, following symlinks, and refuses anything that lands outside.
fn confine(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let resolved = root
        .join(relative(rel)?)
        .canonicalize()
        .map_err(|e| format!("Cannot open {rel}: {e}"))?;
    ensure_inside(root, &resolved)?;
    Ok(resolved)
}

/// Where to write `rel`: its folder must already exist inside `root`, and an existing file (or a symlink to
/// one) must resolve inside `root` too.
fn confine_for_write(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let lexical = relative(rel)?;
    let name = lexical
        .file_name()
        .ok_or_else(|| "A file path is required.".to_string())?
        .to_owned();
    let parent_rel = lexical.parent().unwrap_or(Path::new(""));
    let parent = root
        .join(parent_rel)
        .canonicalize()
        .map_err(|e| format!("Cannot open the folder of {rel}: {e}"))?;
    ensure_inside(root, &parent)?;
    if !parent.is_dir() {
        return Err(format!("The folder of {rel} doesn't exist."));
    }
    let target = parent.join(name);
    if std::fs::symlink_metadata(&target).is_ok() {
        let resolved = target
            .canonicalize()
            .map_err(|e| format!("Cannot open {rel}: {e}"))?;
        ensure_inside(root, &resolved)?;
        if !resolved.is_file() {
            return Err(format!("{rel} is not a file."));
        }
        return Ok(resolved);
    }
    Ok(target)
}

/// Where something named `rel` is or would be: its folder must exist inside `root`, and the last name is
/// taken as it is, so a link there is moved or deleted itself, never followed.
fn confine_entry(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let lexical = relative(rel)?;
    let name = lexical
        .file_name()
        .ok_or_else(|| "A path is required.".to_string())?
        .to_owned();
    let parent = root
        .join(lexical.parent().unwrap_or(Path::new("")))
        .canonicalize()
        .map_err(|_| format!("The folder of {rel} doesn't exist."))?;
    ensure_inside(root, &parent)?;
    Ok(parent.join(name))
}

/// Makes an empty folder. Its own folder must exist inside the root, and nothing may be there already.
pub fn mkdir(root: &str, path: &str) -> Result<(), String> {
    let root = root_dir(root)?;
    let target = confine_entry(&root, path)?;
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(format!("{path} already exists."));
    }
    std::fs::create_dir(&target).map_err(|e| format!("Cannot make {path}: {e}"))
}

/// Moves a file, or a folder with everything in it, to a new path inside the root. Nothing may be there
/// already, and a folder can't move into itself.
pub fn rename(root: &str, from: &str, to: &str) -> Result<(), String> {
    let root = root_dir(root)?;
    let source = confine_entry(&root, from)?;
    let target = confine_entry(&root, to)?;
    if source == target {
        return Ok(());
    }
    if std::fs::symlink_metadata(&source).is_err() {
        return Err(format!("{from} isn't there any more."));
    }
    if target.starts_with(&source) {
        return Err(format!("{from} can't move into itself."));
    }
    // On a disk that ignores capitals, a new name that differs only in them finds the file itself.
    let recase = source.parent() == target.parent()
        && source
            .file_name()
            .zip(target.file_name())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    if !recase && std::fs::symlink_metadata(&target).is_ok() {
        return Err(format!("{to} already exists."));
    }
    std::fs::rename(&source, &target).map_err(|e| format!("Cannot move {from}: {e}"))
}

/// Deletes a file, or a folder with everything in it. A link is removed, never followed.
pub fn remove(root: &str, path: &str) -> Result<(), String> {
    let root = root_dir(root)?;
    let target = confine_entry(&root, path)?;
    let meta =
        std::fs::symlink_metadata(&target).map_err(|_| format!("{path} isn't there any more."))?;
    let done = if meta.file_type().is_symlink() {
        // A link to a folder is a file on Unix and a folder on Windows.
        std::fs::remove_file(&target).or_else(|_| std::fs::remove_dir(&target))
    } else if meta.is_dir() {
        std::fs::remove_dir_all(&target)
    } else {
        std::fs::remove_file(&target)
    };
    done.map_err(|e| format!("Cannot delete {path}: {e}"))
}

pub fn list(root: &str, dir: &str) -> Result<Vec<Entry>, String> {
    let root = root_dir(root)?;
    let folder = confine(&root, dir)?;
    if !folder.is_dir() {
        return Err(format!("{dir} is not a folder."));
    }
    // Entries keep the path as asked for (through any in-repo symlink), so a later call resolves it again.
    let base = relative(dir)?
        .components()
        .filter_map(|c| c.as_os_str().to_str().map(str::to_string))
        .collect::<Vec<_>>()
        .join("/");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&folder).map_err(|e| format!("Cannot list {dir}: {e}"))? {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if HIDDEN.iter().any(|h| name.eq_ignore_ascii_case(h)) {
            continue;
        }
        // Broken links and links that point out of the repository are left out.
        let Ok(real) = entry.path().canonicalize() else {
            continue;
        };
        if ensure_inside(&root, &real).is_err() {
            continue;
        }
        let kind = if real.is_dir() {
            Kind::Dir
        } else if real.is_file() {
            Kind::File
        } else {
            continue;
        };
        let path = if base.is_empty() {
            name.clone()
        } else {
            format!("{base}/{name}")
        };
        out.push(Entry { name, path, kind });
        if out.len() >= MAX_ENTRIES {
            break;
        }
    }
    out.sort_by(|a, b| {
        (a.kind != Kind::Dir)
            .cmp(&(b.kind != Kind::Dir))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// A file's bytes, refusing anything over `limit` (`size` names the limit in the error).
fn read_limited(root: &str, path: &str, limit: u64, size: &str) -> Result<Vec<u8>, String> {
    let root = root_dir(root)?;
    let file = confine(&root, path)?;
    let meta = std::fs::metadata(&file).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file."));
    }
    if meta.len() > limit {
        return Err(format!("{path} is larger than {size}."));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(&file)
        .and_then(|f| f.take(limit + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Cannot read {path}: {e}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{path} is larger than {size}."));
    }
    Ok(bytes)
}

pub fn read(root: &str, path: &str) -> Result<String, String> {
    let bytes = read_limited(root, path, MAX_BYTES, "2 MB")?;
    String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8 text."))
}

/// A file's raw bytes, for previews of binary formats (a binary STL) and for documents. Confined like `read`.
pub fn read_bytes(root: &str, path: &str) -> Result<Vec<u8>, String> {
    read_limited(root, path, MAX_BINARY_BYTES, "32 MB")
}

pub fn write(root: &str, path: &str, text: &str) -> Result<(), String> {
    if text.len() as u64 > MAX_BYTES {
        return Err(format!("{path} would be larger than 2 MB."));
    }
    let root = root_dir(root)?;
    let target = confine_for_write(&root, path)?;
    std::fs::write(&target, text).map_err(|e| format!("Cannot save {path}: {e}"))
}

/// Replaces a document with these bytes. Confined like `write`, with the document size limit.
pub fn write_bytes(root: &str, path: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 > MAX_BINARY_BYTES {
        return Err(format!("{path} would be larger than 32 MB."));
    }
    let root = root_dir(root)?;
    let target = confine_for_write(&root, path)?;
    std::fs::write(&target, bytes).map_err(|e| format!("Cannot save {path}: {e}"))
}

/// Decodes standard base64 (padding required): how a document's bytes arrive over the IPC to be saved.
/// Anything else is refused, never guessed at.
pub fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let invalid = || "The document's data is not valid base64.".to_string();
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let groups = bytes.len() / 4;
    for (i, group) in bytes.chunks(4).enumerate() {
        let pad = group.iter().rev().take_while(|&&b| b == b'=').count();
        if pad > 2 || (pad > 0 && i + 1 != groups) {
            return Err(invalid());
        }
        let mut n = 0u32;
        for &b in &group[..4 - pad] {
            let v = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return Err(invalid()),
            };
            n = (n << 6) | u32::from(v);
        }
        n <<= 6 * pad as u32;
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

/// The file as last committed (the repository's `HEAD`), for the editor's diff. `None` when the folder isn't
/// in a git repository, the file is new (untracked), or the committed copy isn't UTF-8 text under 2 MB.
pub fn base(root: &str, path: &str) -> Result<Option<String>, String> {
    let root = root_dir(root)?;
    let file = confine(&root, path)?;
    Ok(committed_text(&file))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn committed_text(file: &Path) -> Option<String> {
    let repo = git2::Repository::discover(file.parent()?).ok()?;
    let workdir = repo.workdir()?.canonicalize().ok()?;
    let rel = file.strip_prefix(&workdir).ok()?;
    // Tree paths are `/`-separated on every platform.
    let rel: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_str().map(str::to_string))
        .collect::<Option<_>>()?;
    let tree = repo.head().ok()?.peel_to_tree().ok()?;
    let entry = tree.get_path(Path::new(&rel.join("/"))).ok()?;
    let object = entry.to_object(&repo).ok()?;
    let blob = object.as_blob()?;
    if blob.size() as u64 > MAX_BYTES {
        return None;
    }
    std::str::from_utf8(blob.content()).ok().map(str::to_string)
}

/// Phones have no working copy to compare.
#[cfg(any(target_os = "ios", target_os = "android"))]
fn committed_text(_file: &Path) -> Option<String> {
    None
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn files_list(root: String, dir: String) -> Result<Vec<Entry>, String> {
    blocking(move || list(&root, &dir)).await
}

#[tauri::command]
pub async fn files_read(root: String, path: String) -> Result<String, String> {
    blocking(move || read(&root, &path)).await
}

/// The bytes go back as a raw IPC payload (an `ArrayBuffer` in the webview), not as a JSON array of numbers.
#[tauri::command]
pub async fn files_read_bytes(root: String, path: String) -> Result<tauri::ipc::Response, String> {
    blocking(move || read_bytes(&root, &path))
        .await
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn files_write(root: String, path: String, text: String) -> Result<(), String> {
    blocking(move || write(&root, &path, &text)).await
}

/// A document's bytes arrive as base64 text in the command's JSON arguments.
#[tauri::command]
pub async fn files_write_bytes(root: String, path: String, data: String) -> Result<(), String> {
    blocking(move || write_bytes(&root, &path, &base64_decode(&data)?)).await
}

#[tauri::command]
pub async fn files_mkdir(root: String, path: String) -> Result<(), String> {
    blocking(move || mkdir(&root, &path)).await
}

#[tauri::command]
pub async fn files_rename(root: String, from: String, to: String) -> Result<(), String> {
    blocking(move || rename(&root, &from, &to)).await
}

#[tauri::command]
pub async fn files_remove(root: String, path: String) -> Result<(), String> {
    blocking(move || remove(&root, &path)).await
}

#[tauri::command]
pub async fn files_base(root: String, path: String) -> Result<Option<String>, String> {
    blocking(move || base(&root, &path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A scratch folder holding `repo/` and an `outside/` sibling; removed on drop.
    struct Tmp(PathBuf);

    impl Tmp {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir()
                .join(format!("astra-files-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(dir.join("repo/src")).unwrap();
            fs::create_dir_all(dir.join("outside")).unwrap();
            fs::write(dir.join("repo/src/main.ts"), "export {}\n").unwrap();
            fs::write(dir.join("outside/secret.txt"), "secret").unwrap();
            Tmp(dir.canonicalize().unwrap())
        }
        fn root(&self) -> String {
            self.0.join("repo").to_string_lossy().into_owned()
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn base_is_the_committed_copy() {
        let tmp = Tmp::new("base");
        let root = tmp.root();
        // Not a repository yet: nothing to compare with.
        assert_eq!(base(&root, "src/main.ts").unwrap(), None);
        let repo = git2::Repository::init(tmp.0.join("repo")).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("src/main.ts")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("t", "t@example.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        fs::write(tmp.0.join("repo/src/main.ts"), "export const a = 1\n").unwrap();
        fs::write(tmp.0.join("repo/src/new.ts"), "new\n").unwrap();
        assert_eq!(
            base(&root, "src/main.ts").unwrap().as_deref(),
            Some("export {}\n")
        );
        assert_eq!(base(&root, "src/new.ts").unwrap(), None);
        assert!(base(&root, "../outside/secret.txt").is_err());
    }

    #[test]
    fn relative_paths_stay_lexically_inside() {
        assert_eq!(
            relative("src/./main.ts").unwrap(),
            PathBuf::from("src/main.ts")
        );
        assert_eq!(relative("").unwrap(), PathBuf::new());
        assert!(relative("../x").is_err());
        assert!(relative("src/../../x").is_err());
        assert!(relative("src/..").is_err());
        assert!(relative("/etc/passwd").is_err());
        assert!(relative(".git/config").is_err());
        assert!(relative("sub/.GIT/hooks/pre-commit").is_err());
    }

    #[test]
    fn root_must_be_an_absolute_folder() {
        let t = Tmp::new("root");
        assert!(list("relative/path", "").is_err());
        let file = t.0.join("repo/src/main.ts");
        assert!(list(&file.to_string_lossy(), "").is_err());
        assert!(list(&t.root(), "").is_ok());
    }

    #[test]
    fn refuses_parent_escapes() {
        let t = Tmp::new("parent");
        let root = t.root();
        assert!(read(&root, "../outside/secret.txt").is_err());
        assert!(read(&root, "src/../../outside/secret.txt").is_err());
        let abs = t.0.join("outside/secret.txt");
        assert!(read(&root, &abs.to_string_lossy()).is_err());
        assert!(list(&root, "..").is_err());
        assert!(write(&root, "../outside/secret.txt", "x").is_err());
        assert!(write(&root, "../planted.txt", "x").is_err());
        assert_eq!(fs::read_to_string(&abs).unwrap(), "secret");
        assert!(!t.0.join("planted.txt").exists());
    }

    #[test]
    fn git_is_off_limits() {
        let t = Tmp::new("git");
        let root = t.root();
        fs::create_dir_all(t.0.join("repo/.git/hooks")).unwrap();
        fs::write(t.0.join("repo/.git/config"), "[core]").unwrap();
        assert!(read(&root, ".git/config").is_err());
        assert!(write(&root, ".git/hooks/pre-commit", "#!/bin/sh").is_err());
        assert!(list(&root, ".git").is_err());
        assert!(!t.0.join("repo/.git/hooks/pre-commit").exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_that_leave_the_root() {
        use std::os::unix::fs::symlink;
        let t = Tmp::new("symlink");
        let root = t.root();
        symlink(t.0.join("outside"), t.0.join("repo/out-dir")).unwrap();
        symlink(t.0.join("outside/secret.txt"), t.0.join("repo/out-file")).unwrap();
        symlink(t.0.join("repo/src"), t.0.join("repo/in-dir")).unwrap();
        fs::create_dir_all(t.0.join("repo/.git")).unwrap();
        symlink(t.0.join("repo/.git"), t.0.join("repo/git-link")).unwrap();

        assert!(read(&root, "out-file").is_err());
        assert!(read(&root, "out-dir/secret.txt").is_err());
        assert!(list(&root, "out-dir").is_err());
        assert!(write(&root, "out-file", "x").is_err());
        assert!(write(&root, "out-dir/new.txt", "x").is_err());
        assert!(list(&root, "git-link").is_err());
        assert!(write(&root, "git-link/config", "x").is_err());
        assert_eq!(
            fs::read_to_string(t.0.join("outside/secret.txt")).unwrap(),
            "secret"
        );
        assert!(!t.0.join("outside/new.txt").exists());

        // Links that stay inside work; links out (and into .git) are not listed.
        assert_eq!(read(&root, "in-dir/main.ts").unwrap(), "export {}\n");
        let names: Vec<String> = list(&root, "")
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["in-dir", "src"]);
        assert_eq!(
            list(&root, "in-dir").unwrap(),
            vec![Entry {
                name: "main.ts".into(),
                path: "in-dir/main.ts".into(),
                kind: Kind::File
            }]
        );
    }

    #[test]
    fn listing_hides_build_and_vcs_folders() {
        let t = Tmp::new("list");
        let root = t.root();
        for d in [".git", "node_modules/x", "target/debug", "docs"] {
            fs::create_dir_all(t.0.join("repo").join(d)).unwrap();
        }
        fs::write(t.0.join("repo/README.md"), "# Hi").unwrap();
        fs::write(t.0.join("repo/b.txt"), "").unwrap();
        let got = list(&root, "").unwrap();
        let rows: Vec<(&str, &str, &Kind)> = got
            .iter()
            .map(|e| (e.name.as_str(), e.path.as_str(), &e.kind))
            .collect();
        assert_eq!(
            rows,
            vec![
                ("docs", "docs", &Kind::Dir),
                ("src", "src", &Kind::Dir),
                ("b.txt", "b.txt", &Kind::File),
                ("README.md", "README.md", &Kind::File),
            ]
        );
        assert_eq!(list(&root, "./src").unwrap()[0].path, "src/main.ts");
    }

    #[test]
    fn reads_only_small_utf8_files() {
        let t = Tmp::new("read");
        let root = t.root();
        assert_eq!(read(&root, "src/main.ts").unwrap(), "export {}\n");
        fs::write(t.0.join("repo/big.txt"), vec![b'a'; MAX_BYTES as usize + 1]).unwrap();
        assert!(read(&root, "big.txt").unwrap_err().contains("2 MB"));
        fs::write(t.0.join("repo/bin.dat"), [0xff, 0xfe, 0x00, 0x80]).unwrap();
        assert!(read(&root, "bin.dat").unwrap_err().contains("UTF-8"));
        assert!(read(&root, "src").is_err());
        assert!(read(&root, "missing.ts").is_err());
    }

    #[test]
    fn base64_decodes_and_refuses_junk() {
        for (raw, text) in [
            (&b""[..], ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (&[0xff, 0xfe, 0x00, 0x80][..], "//4AgA=="),
        ] {
            assert_eq!(base64_decode(text).unwrap(), raw);
        }
        for bad in [
            "Zg", "Zg=", "Z===", "Zm9v!A==", "Zg==Zm9v", "=m9v", "Zm9v\n",
        ] {
            assert!(base64_decode(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn documents_are_written_as_bytes() {
        let t = Tmp::new("bytes");
        let root = t.root();
        let data = [0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80];
        write_bytes(&root, "src/book.epub", &data).unwrap();
        assert_eq!(read_bytes(&root, "src/book.epub").unwrap(), data);
        // The text reader still refuses it.
        assert!(read(&root, "src/book.epub").is_err());
        // Confined exactly like text files.
        assert!(write_bytes(&root, "../outside/planted.pdf", &data).is_err());
        assert!(write_bytes(&root, "nope/new.pdf", &data).is_err());
        fs::create_dir_all(t.0.join("repo/.git")).unwrap();
        assert!(write_bytes(&root, ".git/index", &data).is_err());
        assert!(!t.0.join("outside/planted.pdf").exists());
        let big = vec![0u8; MAX_BINARY_BYTES as usize + 1];
        assert!(
            write_bytes(&root, "src/big.pdf", &big)
                .unwrap_err()
                .contains("32 MB")
        );
    }

    #[test]
    fn reads_binary_files_as_bytes_within_the_same_confinement() {
        let t = Tmp::new("read-bytes");
        let root = t.root();
        let binary = [0xff, 0xfe, 0x00, 0x80];
        fs::write(t.0.join("repo/part.stl"), binary).unwrap();
        assert_eq!(read_bytes(&root, "part.stl").unwrap(), binary);
        // Text reads as its bytes, and a file past the text limit still reads.
        assert_eq!(read_bytes(&root, "src/main.ts").unwrap(), b"export {}\n");
        fs::write(t.0.join("repo/big.stl"), vec![0u8; MAX_BYTES as usize + 1]).unwrap();
        assert_eq!(
            read_bytes(&root, "big.stl").unwrap().len(),
            MAX_BYTES as usize + 1
        );
        let huge = fs::File::create(t.0.join("repo/huge.stl")).unwrap();
        huge.set_len(MAX_BINARY_BYTES + 1).unwrap();
        assert!(read_bytes(&root, "huge.stl").unwrap_err().contains("32 MB"));
        // Confined exactly like `read`.
        assert!(read_bytes(&root, "../outside/secret.txt").is_err());
        fs::create_dir_all(t.0.join("repo/.git")).unwrap();
        fs::write(t.0.join("repo/.git/config"), "x").unwrap();
        assert!(read_bytes(&root, ".git/config").is_err());
        assert!(read_bytes(&root, "src").is_err());
        assert!(read_bytes(&root, "missing.stl").is_err());
    }

    #[test]
    fn makes_moves_and_deletes_inside_the_root() {
        let t = Tmp::new("manage");
        let root = t.root();
        let repo = t.0.join("repo");
        mkdir(&root, "docs").unwrap();
        assert!(repo.join("docs").is_dir());
        assert!(mkdir(&root, "docs").unwrap_err().contains("already exists"));
        assert!(mkdir(&root, "nope/deep").is_err());
        assert!(mkdir(&root, "").is_err());
        assert!(mkdir(&root, "../outside/planted").is_err());
        assert!(mkdir(&root, ".git").is_err());

        rename(&root, "src/main.ts", "docs/main.ts").unwrap();
        assert_eq!(read(&root, "docs/main.ts").unwrap(), "export {}\n");
        assert!(!repo.join("src/main.ts").exists());
        rename(&root, "docs", "src/docs").unwrap();
        assert!(repo.join("src/docs/main.ts").is_file());
        assert!(
            rename(&root, "src", "src/docs/src")
                .unwrap_err()
                .contains("into itself")
        );
        write(&root, "a.txt", "a").unwrap();
        write(&root, "b.txt", "b").unwrap();
        assert!(
            rename(&root, "a.txt", "b.txt")
                .unwrap_err()
                .contains("already exists")
        );
        assert_eq!(read(&root, "b.txt").unwrap(), "b");
        rename(&root, "a.txt", "A.txt").unwrap();
        assert_eq!(read(&root, "A.txt").unwrap(), "a");
        assert!(rename(&root, "gone.txt", "here.txt").is_err());
        assert!(rename(&root, "b.txt", "../outside/b.txt").is_err());
        assert!(rename(&root, "../outside/secret.txt", "stolen.txt").is_err());
        assert!(rename(&root, "b.txt", ".git/b.txt").is_err());
        assert!(t.0.join("outside/secret.txt").exists());

        remove(&root, "b.txt").unwrap();
        assert!(!repo.join("b.txt").exists());
        remove(&root, "src").unwrap();
        assert!(!repo.join("src").exists());
        assert!(remove(&root, "src").unwrap_err().contains("isn't there"));
        assert!(remove(&root, "").is_err());
        assert!(remove(&root, "../outside/secret.txt").is_err());
        assert!(remove(&root, ".git").is_err());
        assert!(t.0.join("outside/secret.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn changes_never_follow_links_out_of_the_root() {
        use std::os::unix::fs::symlink;
        let t = Tmp::new("manage-links");
        let root = t.root();
        symlink(t.0.join("outside"), t.0.join("repo/out-dir")).unwrap();
        assert!(mkdir(&root, "out-dir/planted").is_err());
        assert!(rename(&root, "src/main.ts", "out-dir/main.ts").is_err());
        assert!(rename(&root, "out-dir/secret.txt", "stolen.txt").is_err());
        assert!(remove(&root, "out-dir/secret.txt").is_err());
        // Deleting the link removes the link, not the folder it points at.
        remove(&root, "out-dir").unwrap();
        assert!(fs::symlink_metadata(t.0.join("repo/out-dir")).is_err());
        assert_eq!(
            fs::read_to_string(t.0.join("outside/secret.txt")).unwrap(),
            "secret"
        );
    }

    #[test]
    fn writes_inside_existing_folders() {
        let t = Tmp::new("write");
        let root = t.root();
        write(&root, "src/main.ts", "export const a = 1\n").unwrap();
        assert_eq!(read(&root, "src/main.ts").unwrap(), "export const a = 1\n");
        write(&root, "src/new.ts", "new").unwrap();
        assert_eq!(read(&root, "src/new.ts").unwrap(), "new");
        assert!(write(&root, "nope/new.ts", "x").is_err());
        assert!(write(&root, "src", "x").is_err());
        assert!(write(&root, "", "x").is_err());
        let big = "a".repeat(MAX_BYTES as usize + 1);
        assert!(write(&root, "src/big.ts", &big).is_err());
    }
}
