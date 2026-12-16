//! Where a kernel runs. The notebook arrives relative to a repository folder (`root`) and is confined to it
//! the way the editor's file access is: `..`, absolute paths and symlinks that resolve outside the canonical
//! root are refused, and `.git` is off limits. The kernel starts in the notebook's own folder, as Jupyter's
//! does, so relative paths in its code mean what they mean there.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

fn is_git(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|n| n.eq_ignore_ascii_case(".git"))
}

/// The canonical repository folder. It must be an absolute path to an existing folder.
pub(crate) fn root_dir(root: &str) -> Result<PathBuf, String> {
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

/// The folder of the notebook at `path` inside `root`: where its kernel starts.
pub(crate) fn notebook_dir(root: &str, path: &str) -> Result<PathBuf, String> {
    let root = root_dir(root)?;
    let mut lexical = PathBuf::new();
    for c in Path::new(path).components() {
        match c {
            Component::Normal(n) if is_git(n) => {
                return Err("Files inside .git are off limits.".into());
            }
            Component::Normal(n) => lexical.push(n),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("{path} leaves the repository."));
            }
        }
    }
    if lexical.as_os_str().is_empty() {
        return Err("A notebook path is required.".into());
    }
    let file = root
        .join(lexical)
        .canonicalize()
        .map_err(|e| format!("Cannot open {path}: {e}"))?;
    let rest = file
        .strip_prefix(&root)
        .map_err(|_| "That path leaves the repository.".to_string())?;
    if rest.components().any(|c| is_git(c.as_os_str())) {
        return Err("Files inside .git are off limits.".into());
    }
    if !file.is_file() {
        return Err(format!("{path} is not a file."));
    }
    let notebook = file
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|e| e.eq_ignore_ascii_case("ipynb"));
    if !notebook {
        return Err(format!("{path} is not a notebook (.ipynb)."));
    }
    file.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| format!("{path} has no folder."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notebook_runs_in_its_own_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("analysis")).unwrap();
        std::fs::write(root.join("analysis/run.ipynb"), "{}").unwrap();
        let dir = notebook_dir(root.to_str().unwrap(), "analysis/run.ipynb").unwrap();
        assert_eq!(dir, root.join("analysis"));
    }

    #[test]
    fn paths_that_leave_the_repository_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let repo = root.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(root.join("outside.ipynb"), "{}").unwrap();
        std::fs::write(repo.join(".git/x.ipynb"), "{}").unwrap();
        std::fs::write(repo.join("notes.txt"), "").unwrap();
        let repo = repo.to_str().unwrap();
        assert!(notebook_dir(repo, "../outside.ipynb").is_err());
        assert!(notebook_dir(repo, root.join("outside.ipynb").to_str().unwrap()).is_err());
        assert!(notebook_dir(repo, ".git/x.ipynb").is_err());
        assert!(notebook_dir(repo, "notes.txt").is_err());
        assert!(notebook_dir(repo, "missing.ipynb").is_err());
        assert!(notebook_dir(repo, "").is_err());
        assert!(notebook_dir("relative", "a.ipynb").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_repository_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(root.join("outside.ipynb"), "{}").unwrap();
        std::os::unix::fs::symlink(root.join("outside.ipynb"), repo.join("link.ipynb")).unwrap();
        assert!(notebook_dir(repo.to_str().unwrap(), "link.ipynb").is_err());
    }
}
