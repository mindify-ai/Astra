//! Where a build reads and writes. The file to compile arrives relative to a repository folder (`root`) and
//! is confined to it the way the editor's file access is: `..`, absolute paths and symlinks that resolve
//! outside the canonical root are refused, and `.git` is off limits. Everything a build writes goes to a
//! folder of its own outside the repository.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// The largest source file a build starts from (the editor's own limit for text).
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;
/// File extensions a build starts from.
const EXTENSIONS: &[&str] = &["tex", "ltx", "latex"];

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

/// A file to compile, resolved and checked.
#[derive(Debug, Clone)]
pub(crate) struct Source {
    /// The canonical repository folder.
    pub root: PathBuf,
    /// The canonical file.
    pub file: PathBuf,
    /// The file's own folder, which the engine runs in.
    pub dir: PathBuf,
    /// The file's name, with its extension.
    pub name: String,
    /// The name without the extension: what TeX calls the job, and names the PDF after.
    pub stem: String,
}

/// Resolves `path` inside `root`, following symlinks, and refuses anything that lands outside, isn't a
/// LaTeX file, or is too large to be one.
pub(crate) fn source(root: &str, path: &str) -> Result<Source, String> {
    let root = root_dir(root)?;
    let lexical = relative(path)?;
    if lexical.as_os_str().is_empty() {
        return Err("A file path is required.".into());
    }
    let file = root
        .join(lexical)
        .canonicalize()
        .map_err(|e| format!("Cannot open {path}: {e}"))?;
    ensure_inside(&root, &file)?;
    let meta = std::fs::metadata(&file).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file."));
    }
    let extension = file
        .extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !EXTENSIONS.contains(&extension.as_str()) {
        return Err(format!(
            "{path} is not a LaTeX file (.tex, .ltx or .latex)."
        ));
    }
    if meta.len() > MAX_SOURCE_BYTES {
        return Err(format!("{path} is larger than 2 MB."));
    }
    let name = file
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or_else(|| format!("{path} has a name that isn't text."))?
        .to_string();
    let stem = file
        .file_stem()
        .and_then(OsStr::to_str)
        .ok_or_else(|| format!("{path} has a name that isn't text."))?
        .to_string();
    let dir = file
        .parent()
        .ok_or_else(|| format!("{path} has no folder."))?
        .to_path_buf();
    Ok(Source {
        root,
        file,
        dir,
        name,
        stem,
    })
}

/// FNV-1a, 64 bit: the same number for the same path on every run and every build of the app.
fn stable_hash(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// The folder that holds every build's output: one per person, in the system's temporary folder.
fn builds_dir() -> PathBuf {
    let person: String = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    let name = if person.is_empty() {
        "astra-latex".to_string()
    } else {
        format!("astra-latex-{person}")
    };
    std::env::temp_dir().join(name)
}

/// Where the build of `file` (a canonical path) writes: a folder named after the file and a hash of its
/// whole path, outside the repository.
pub(crate) fn out_dir(file: &Path) -> PathBuf {
    let stem: String = file
        .file_stem()
        .and_then(OsStr::to_str)
        .unwrap_or("document")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(40)
        .collect();
    let hash = stable_hash(file.as_os_str().as_encoded_bytes());
    builds_dir().join(format!("{stem}-{hash:016x}"))
}

/// Makes `dir` a folder only this person can use. On a shared machine the temporary folder is everyone's:
/// a folder someone else made there (or a link they planted) is refused rather than written through.
fn private_dir(dir: &Path) -> Result<(), String> {
    let shown = dir.display();
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Cannot create the build folder {shown}: {e}"))?;
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("Cannot open the build folder {shown}: {e}"))?;
    if !meta.is_dir() {
        return Err(format!("The build folder {shown} is not a folder."));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Only the folder's owner may change its mode, so this also proves the folder is ours.
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|_| {
            format!("The build folder {shown} belongs to someone else, so nothing is built there.")
        })?;
    }
    Ok(())
}

/// Creates the build folder for `file`, private to this person.
pub(crate) fn prepare_out_dir(file: &Path) -> Result<PathBuf, String> {
    let dir = out_dir(file);
    if let Some(parent) = dir.parent() {
        private_dir(parent)?;
    }
    private_dir(&dir)?;
    Ok(dir)
}

/// Folders a build never needs a copy of.
const SKIPPED: &[&str] = &["node_modules", "target"];
const MAX_MIRRORED: usize = 300;
const MAX_DEPTH: usize = 4;

/// Recreates the source folder's subfolders (the folders only, never a file) inside the build folder, so
/// `\include{chapters/one}` can write `chapters/one.aux` there. Links are not followed; hidden folders and
/// build output are skipped; a very large tree is mirrored only in part.
pub(crate) fn mirror_folders(source: &Path, out: &Path) {
    let mut left = MAX_MIRRORED;
    mirror(source, out, 0, &mut left);
}

fn mirror(source: &Path, out: &Path, depth: usize, left: &mut usize) {
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(source) else {
        return;
    };
    for entry in entries.flatten() {
        if *left == 0 {
            return;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') || SKIPPED.iter().any(|s| name.eq_ignore_ascii_case(s)) {
            continue;
        }
        // `file_type` reports a link as a link, so a link to a folder is not walked.
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let target = out.join(&name);
        if std::fs::create_dir(&target).is_ok() || target.is_dir() {
            *left -= 1;
            mirror(&entry.path(), &target, depth + 1, left);
        }
    }
}

/// A path with `.` and `..` worked out, without touching the disk.
pub(crate) fn normalise(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// A file a log names, as a path relative to the repository with `/` separators. `name` is absolute or
/// relative to `cwd` (the folder the engine ran in). `None` when the file is outside the repository.
pub(crate) fn repo_relative(name: &str, root: &Path, cwd: &Path) -> Option<String> {
    let path = Path::new(name);
    let full = if path.is_absolute() {
        normalise(path)
    } else {
        normalise(&cwd.join(path))
    };
    let rest = full.strip_prefix(root).ok()?;
    let parts: Vec<&str> = rest
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<_>>()?;
    if parts.is_empty() || parts.contains(&"..") {
        return None;
    }
    Some(parts.join("/"))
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
            let dir = std::env::temp_dir().join(format!(
                "astra-latex-paths-{tag}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(dir.join("repo/paper/sections")).unwrap();
            fs::create_dir_all(dir.join("repo/.git")).unwrap();
            fs::create_dir_all(dir.join("outside")).unwrap();
            fs::write(
                dir.join("repo/paper/main.tex"),
                "\\documentclass{article}\n",
            )
            .unwrap();
            fs::write(dir.join("repo/paper/notes.md"), "# notes\n").unwrap();
            fs::write(dir.join("repo/.git/evil.tex"), "x").unwrap();
            fs::write(dir.join("outside/secret.tex"), "secret").unwrap();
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
    fn a_latex_file_inside_the_repository_resolves() {
        let tmp = Tmp::new("ok");
        let s = source(&tmp.root(), "paper/./main.tex").unwrap();
        assert_eq!(s.name, "main.tex");
        assert_eq!(s.stem, "main");
        assert_eq!(s.dir, tmp.0.join("repo/paper"));
        assert_eq!(s.root, tmp.0.join("repo"));
        assert_eq!(s.file, tmp.0.join("repo/paper/main.tex"));
    }

    #[test]
    fn paths_that_leave_the_repository_are_refused() {
        let tmp = Tmp::new("leave");
        let root = tmp.root();
        assert!(source(&root, "../outside/secret.tex").is_err());
        assert!(source(&root, "paper/../../outside/secret.tex").is_err());
        let absolute = tmp.0.join("outside/secret.tex");
        assert!(source(&root, &absolute.to_string_lossy()).is_err());
        assert!(source(&root, ".git/evil.tex").is_err());
        assert!(source(&root, "").is_err());
        assert!(source("relative/root", "paper/main.tex").is_err());
        assert!(source(&tmp.0.join("missing").to_string_lossy(), "main.tex").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_repository_is_refused() {
        let tmp = Tmp::new("link");
        std::os::unix::fs::symlink(
            tmp.0.join("outside/secret.tex"),
            tmp.0.join("repo/paper/linked.tex"),
        )
        .unwrap();
        std::os::unix::fs::symlink(tmp.0.join("outside"), tmp.0.join("repo/elsewhere")).unwrap();
        let root = tmp.root();
        assert_eq!(
            source(&root, "paper/linked.tex").unwrap_err(),
            "That path leaves the repository."
        );
        assert!(source(&root, "elsewhere/secret.tex").is_err());
    }

    #[test]
    fn only_latex_files_that_exist_are_compiled() {
        let tmp = Tmp::new("kind");
        let root = tmp.root();
        assert!(
            source(&root, "paper/notes.md")
                .unwrap_err()
                .contains("is not a LaTeX file")
        );
        assert!(source(&root, "paper/missing.tex").is_err());
        assert!(
            source(&root, "paper/sections")
                .unwrap_err()
                .contains("is not a file")
        );
        fs::write(tmp.0.join("repo/paper/UPPER.TEX"), "x").unwrap();
        assert!(source(&root, "paper/UPPER.TEX").is_ok());
        fs::write(
            tmp.0.join("repo/paper/huge.tex"),
            vec![b'a'; (MAX_SOURCE_BYTES + 1) as usize],
        )
        .unwrap();
        assert!(
            source(&root, "paper/huge.tex")
                .unwrap_err()
                .contains("larger than 2 MB")
        );
    }

    #[test]
    fn the_build_folder_is_stable_and_outside_the_repository() {
        let a = out_dir(Path::new("/work/repo/paper/my paper.tex"));
        let b = out_dir(Path::new("/work/repo/paper/my paper.tex"));
        let c = out_dir(Path::new("/work/repo/other/my paper.tex"));
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert!(a.starts_with(std::env::temp_dir()));
        let name = a.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("my_paper-"), "{name}");
        assert_eq!(name.len(), "my_paper-".len() + 16);
        assert_eq!(stable_hash(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(stable_hash(b"a"), 0xaf63_dc4c_8601_ec8c);
    }

    #[test]
    fn subfolders_are_mirrored_without_their_files() {
        let tmp = Tmp::new("mirror");
        let src = tmp.0.join("repo/paper");
        fs::create_dir_all(src.join("chapters/deep")).unwrap();
        fs::create_dir_all(src.join(".hidden")).unwrap();
        fs::create_dir_all(src.join("node_modules/x")).unwrap();
        fs::write(src.join("chapters/one.tex"), "x").unwrap();
        let out = tmp.0.join("out");
        fs::create_dir_all(&out).unwrap();
        mirror_folders(&src, &out);
        assert!(out.join("sections").is_dir());
        assert!(out.join("chapters/deep").is_dir());
        assert!(!out.join("chapters/one.tex").exists());
        assert!(!out.join(".hidden").exists());
        assert!(!out.join("node_modules").exists());
        // Again, over what is already there.
        mirror_folders(&src, &out);
        assert!(out.join("chapters/deep").is_dir());
    }

    #[test]
    fn log_file_names_map_to_repository_paths() {
        let root = Path::new("/work/repo");
        let cwd = Path::new("/work/repo/paper");
        let rel = |name: &str| repo_relative(name, root, cwd);
        assert_eq!(rel("./main.tex").as_deref(), Some("paper/main.tex"));
        assert_eq!(
            rel("./sections/intro.tex").as_deref(),
            Some("paper/sections/intro.tex")
        );
        assert_eq!(
            rel("../shared/macros.tex").as_deref(),
            Some("shared/macros.tex")
        );
        assert_eq!(
            rel("/work/repo/paper/main.tex").as_deref(),
            Some("paper/main.tex")
        );
        assert_eq!(
            rel("/usr/share/texlive/texmf-dist/tex/latex/base/article.cls"),
            None
        );
        assert_eq!(rel("../../outside/x.tex"), None);
        assert_eq!(rel("/work/repo"), None);
    }
}
