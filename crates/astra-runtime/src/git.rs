//! Git operations via libgit2: worktrees per mission agent, commits, diffs and merges.

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use astra_protocol::{DiffFile, DiffLine, DiffLineKind, DiffStats};
use git2::{
    BranchType, DiffFormat, DiffOptions, IndexAddOption, Oid, Repository, Signature,
    build::CheckoutBuilder,
};

/// Git errors.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("git: {0}")]
    Git(#[from] git2::Error),
    #[error("merge conflict merging {branch} into {into}")]
    Conflict { branch: String, into: String },
    /// The branch is checked out in another worktree (or the repository's own checkout) that is still there,
    /// so git won't check it out a second time.
    #[error("{branch} is already checked out at {}", path.display())]
    CheckedOut { branch: String, path: PathBuf },
    #[error("{0}")]
    Other(String),
}

type Result<T> = std::result::Result<T, GitError>;

fn signature() -> Result<Signature<'static>> {
    Ok(Signature::now("Astra", "astra@localhost")?)
}

/// Expand a leading `~/`.
pub fn expand_home(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/")
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(path)
}

/// How long a clone may take.
const CLONE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Where a clone of a repository whose path is `path` goes: `path` itself, when it is a folder directly inside
/// `root` with a plain name. Anything else is refused, since the path comes from an entity any workspace member
/// can write.
pub fn clone_destination(root: &Path, path: &Path) -> std::result::Result<PathBuf, String> {
    let name = path
        .strip_prefix(root)
        .ok()
        .and_then(|rest| {
            let mut parts = rest.components();
            match (parts.next(), parts.next()) {
                (Some(std::path::Component::Normal(n)), None) => n.to_str(),
                _ => None,
            }
        })
        .filter(|n| {
            !n.starts_with('.')
                && n.len() <= 128
                && n.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        })
        .ok_or_else(|| {
            format!(
                "{} is not a folder this machine clones into ({})",
                path.display(),
                root.display()
            )
        })?;
    Ok(root.join(name))
}

/// True for an address a sandbox may clone: `https://host/path`, with no user, password, query or fragment.
/// The address comes from an entity any workspace member can write, so nothing else is passed to git.
pub fn clone_url_ok(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    !host.is_empty()
        && !path.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b':'))
        && !host.starts_with('-')
        && path.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/' | b'~' | b'+')
        })
}

/// True for a branch name safe to pass to git as a ref name.
pub fn branch_name_ok(branch: &str) -> bool {
    !branch.is_empty()
        && !branch.starts_with('-')
        && !branch.starts_with("refs/")
        && !branch.contains("..")
        && git2::Reference::is_valid_name(&format!("refs/heads/{branch}"))
}

/// Checks whether `refs/heads/<branch>` exists on `url` (credential-free `https://` only).
pub async fn remote_branch_exists(url: &str, branch: &str) -> std::result::Result<bool, String> {
    if !clone_url_ok(url) {
        return Err(format!(
            "{url} is not an address this machine checks: it must be https://, with no sign-in in it"
        ));
    }
    if !branch_name_ok(branch) {
        return Err(format!("invalid branch name: {branch}"));
    }
    let refname = format!("refs/heads/{branch}");
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("ls-remote")
        .arg("--heads")
        .arg("--")
        .arg(url)
        .arg(&refname)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "true")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(std::time::Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return Err(format!("could not run git to check {url}: {e}")),
        Err(_) => return Err(format!("checking {url} took too long")),
    };
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr);
        let last = detail.lines().rev().find(|l| !l.trim().is_empty());
        return Err(format!(
            "could not check branch {branch} on {url}: {}",
            last.unwrap_or("git failed").trim().trim_end_matches('.')
        ));
    }
    Ok(!String::from_utf8_lossy(&out.stdout).trim().is_empty())
}

/// Fetches `branch` from `url` into the local branch `refs/heads/<branch>` (never force-updates and never
/// touches a checked-out branch). Returns `Ok(true)` when the branch is present afterwards, or `Ok(false)`
/// when the remote does not have it.
pub async fn fetch_branch(
    repo_path: &Path,
    url: &str,
    branch: &str,
) -> std::result::Result<bool, String> {
    if !clone_url_ok(url) {
        return Err(format!(
            "{url} is not an address this machine fetches from: it must be https://, with no sign-in in it"
        ));
    }
    fetch_branch_from(repo_path, url, branch).await
}

async fn fetch_branch_from(
    repo_path: &Path,
    url: &str,
    branch: &str,
) -> std::result::Result<bool, String> {
    if !branch_name_ok(branch) {
        return Err(format!("invalid branch name: {branch}"));
    }
    if let Ok(repo) = Repository::open(repo_path)
        && checked_out_at(&repo, branch).is_some()
    {
        return Ok(true);
    }
    let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C")
        .arg(repo_path)
        .arg("fetch")
        .arg("--no-tags")
        .arg("--")
        .arg(url)
        .arg(&refspec)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "true")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(CLONE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return Err(format!("could not run git to fetch {branch}: {e}")),
        Err(_) => return Err(format!("fetching {branch} took too long")),
    };
    if out.status.success() {
        return Ok(true);
    }
    let detail = String::from_utf8_lossy(&out.stderr);
    if detail.contains("couldn't find remote ref") {
        return Ok(false);
    }
    let last = detail.lines().rev().find(|l| !l.trim().is_empty());
    Err(format!(
        "could not fetch branch {branch} from {url}: {}",
        last.unwrap_or("git failed").trim().trim_end_matches('.')
    ))
}

/// Pushes a local branch to `remote` without force, failing clearly when there is no remote, no network,
/// or no push rights. Uses `GIT_TERMINAL_PROMPT=0` so it never hangs waiting for input.
pub async fn push_branch(
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> std::result::Result<(), String> {
    if !branch_name_ok(branch) {
        return Err(format!("invalid branch name: {branch}"));
    }
    if remote.is_empty() || remote.starts_with('-') {
        return Err(format!("invalid remote name: {remote}"));
    }
    let has_remote = Repository::open(repo_path)
        .map_err(|e| format!("could not open repository {}: {e}", repo_path.display()))?
        .find_remote(remote)
        .is_ok();
    if !has_remote {
        return Err(format!(
            "repository has no remote named '{remote}'. Add an https:// remote before continuing in the cloud."
        ));
    }
    if !branch_exists(repo_path, branch) {
        return Err(format!("branch '{branch}' does not exist locally"));
    }
    let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C")
        .arg(repo_path)
        .arg("push")
        .arg("--")
        .arg(remote)
        .arg(&refspec)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return Err(format!("could not run git to push {branch}: {e}")),
        Err(_) => return Err(format!("pushing branch '{branch}' to '{remote}' timed out")),
    };
    if out.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&out.stderr);
    let lower = detail.to_lowercase();
    if lower.contains("could not read username")
        || lower.contains("authentication failed")
        || lower.contains("permission denied")
        || lower.contains("403")
        || lower.contains("401")
    {
        return Err(format!(
            "no push permission for '{remote}'. Sign in or check your git credentials, then try again."
        ));
    }
    if lower.contains("could not resolve host")
        || lower.contains("failed to connect")
        || lower.contains("network is unreachable")
    {
        return Err(format!(
            "cannot reach '{remote}'. Check your network connection, then try again."
        ));
    }
    let last = detail.lines().rev().find(|l| !l.trim().is_empty());
    Err(format!(
        "could not push branch '{branch}' to '{remote}': {}",
        last.unwrap_or("git push failed").trim().trim_end_matches('.')
    ))
}

/// Clones `url` into `dest` with the system `git`, on `branch`. Git never asks for a name or password: a
/// repository that needs one fails with a sentence that says so.
pub async fn clone_remote(url: &str, dest: &Path, branch: &str) -> std::result::Result<(), String> {
    if !clone_url_ok(url) {
        return Err(format!(
            "{url} is not an address this machine clones: it must be https://, with no sign-in in it"
        ));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("clone").arg("--no-tags");
    if !branch.is_empty() && !branch.starts_with('-') {
        cmd.arg("--branch").arg(branch);
    }
    cmd.arg("--")
        .arg(url)
        .arg(dest)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "true")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(CLONE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return Err(format!("could not run git to clone {url}: {e}")),
        Err(_) => {
            let _ = std::fs::remove_dir_all(dest);
            return Err(format!("cloning {url} took too long"));
        }
    };
    if out.status.success() {
        return Ok(());
    }
    let _ = std::fs::remove_dir_all(dest);
    let detail = String::from_utf8_lossy(&out.stderr);
    let last = detail.lines().rev().find(|l| !l.trim().is_empty());
    Err(format!(
        "could not clone {url}: {}. A cloud sandbox clones public repositories only.",
        last.unwrap_or("git failed").trim().trim_end_matches('.')
    ))
}

fn worktree_name(branch: &str) -> String {
    let mut s: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    s.truncate(80);
    s
}

/// Create (or reuse) a worktree at `dir` on branch `branch`, creating the branch from `base` if needed.
pub fn create_worktree(repo_path: &Path, base: &str, branch: &str, dir: &Path) -> Result<PathBuf> {
    let repo = Repository::open(repo_path)?;
    if dir.join(".git").exists() {
        let wt = Repository::open(dir)?;
        if wt
            .head()
            .ok()
            .and_then(|h| h.shorthand().ok().map(str::to_string))
            .as_deref()
            == Some(branch)
        {
            return Ok(dir.to_path_buf());
        }
        return Err(GitError::Other(format!(
            "{} exists and is not on {branch}",
            dir.display()
        )));
    }
    forget_lost_worktrees(&repo, branch, dir)?;
    // An empty directory left behind is not a worktree, and git won't create one over it.
    if dir.is_dir() && std::fs::read_dir(dir).is_ok_and(|mut d| d.next().is_none()) {
        std::fs::remove_dir(dir).map_err(|e| GitError::Other(e.to_string()))?;
    }
    if let Some(path) = checked_out_at(&repo, branch) {
        return Err(GitError::CheckedOut {
            branch: branch.to_string(),
            path,
        });
    }
    let br = match repo.find_branch(branch, BranchType::Local) {
        Ok(b) => b,
        Err(_) => repo.branch(
            branch,
            &repo.revparse_single(base)?.peel_to_commit()?,
            false,
        )?,
    };
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| GitError::Other(e.to_string()))?;
    }
    let mut name = worktree_name(branch);
    let existing: Vec<String> = repo
        .worktrees()?
        .iter()
        .flatten()
        .flatten()
        .map(str::to_string)
        .collect();
    let mut n = 1;
    while existing.contains(&name) {
        n += 1;
        name = format!("{}-{n}", worktree_name(branch));
    }
    let reference = br.into_reference();
    let mut opts = git2::WorktreeAddOptions::new();
    opts.reference(Some(&reference));
    repo.worktree(&name, dir, Some(&opts))?;
    Ok(dir.to_path_buf())
}

/// `path` with symlinks resolved as far as it exists (a lost worktree's directory doesn't).
fn resolved(path: &Path) -> PathBuf {
    if let Ok(p) = path.canonicalize() {
        return p;
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => resolved(parent).join(name),
        _ => path.to_path_buf(),
    }
}

/// Forgets worktrees whose directory is gone from disk (deleted by hand or by a cleanup) and that were at
/// `dir` or on `branch`. The repository still lists them, and a listed worktree keeps its branch checked out,
/// so the branch could not get a new one. What `git worktree prune` does, for the ones in the way.
fn forget_lost_worktrees(repo: &Repository, branch: &str, dir: &Path) -> Result<()> {
    let target = resolved(dir);
    let head = format!("ref: refs/heads/{branch}");
    for name in repo.worktrees()?.iter().flatten().flatten() {
        let Ok(wt) = repo.find_worktree(name) else {
            continue;
        };
        if wt.validate().is_ok() {
            continue;
        }
        let on_branch =
            std::fs::read_to_string(repo.commondir().join("worktrees").join(name).join("HEAD"))
                .is_ok_and(|h| h.trim() == head);
        if on_branch || resolved(wt.path()) == target {
            // The default options only prune a worktree that is not valid and not locked.
            wt.prune(None)?;
        }
    }
    Ok(())
}

/// Where `branch` is checked out: the repository's own checkout, or a worktree that is still on disk.
pub fn checked_out_at(repo: &Repository, branch: &str) -> Option<PathBuf> {
    let full = format!("refs/heads/{branch}");
    if !repo.is_bare()
        && repo
            .head()
            .ok()
            .is_some_and(|h| h.name().ok() == Some(full.as_str()))
    {
        return repo.workdir().map(Path::to_path_buf);
    }
    let head = format!("ref: {full}");
    let names = repo.worktrees().ok()?;
    names.iter().flatten().flatten().find_map(|name| {
        let wt = repo.find_worktree(name).ok()?;
        // An empty directory left where a worktree was is not one (and git doesn't count it either).
        if wt.validate().is_err() || !wt.path().join(".git").exists() {
            return None;
        }
        let on_branch =
            std::fs::read_to_string(repo.commondir().join("worktrees").join(name).join("HEAD"))
                .is_ok_and(|h| h.trim() == head);
        on_branch.then(|| wt.path().to_path_buf())
    })
}

/// Remove the worktree checked out at `dir` (its branch is kept).
pub fn remove_worktree(repo_path: &Path, dir: &Path) -> Result<()> {
    let repo = Repository::open(repo_path)?;
    let target = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    for name in repo.worktrees()?.iter().flatten().flatten() {
        let wt = repo.find_worktree(name)?;
        let p = wt
            .path()
            .canonicalize()
            .unwrap_or_else(|_| wt.path().to_path_buf());
        if p == target {
            let _ = std::fs::remove_dir_all(&p);
            let mut opts = git2::WorktreePruneOptions::new();
            opts.valid(true).working_tree(true);
            wt.prune(Some(&mut opts))?;
        }
    }
    Ok(())
}

/// Stage everything in a worktree and commit it. Returns `None` when there was nothing to commit.
pub fn commit_all(worktree: &Path, message: &str) -> Result<Option<Oid>> {
    let repo = Repository::open(worktree)?;
    let mut index = repo.index()?;
    index.add_all(["*"].iter(), IndexAddOption::DEFAULT, None)?;
    index.update_all(["*"].iter(), None)?;
    index.write()?;
    let tree_id = index.write_tree()?;
    let head = repo.head()?.peel_to_commit()?;
    if head.tree_id() == tree_id {
        return Ok(None);
    }
    let tree = repo.find_tree(tree_id)?;
    let sig = signature()?;
    Ok(Some(repo.commit(
        Some("HEAD"),
        &sig,
        &sig,
        message,
        &tree,
        &[&head],
    )?))
}

fn branch_commit<'r>(repo: &'r Repository, name: &str) -> Result<git2::Commit<'r>> {
    Ok(repo
        .find_branch(name, BranchType::Local)?
        .get()
        .peel_to_commit()?)
}

/// Diff of `branch` against its merge base with `base`: stats and unified diff lines.
pub fn diff_branch(
    repo_path: &Path,
    base: &str,
    branch: &str,
) -> Result<(DiffStats, Vec<DiffFile>)> {
    let repo = Repository::open(repo_path)?;
    let base_c = branch_commit(&repo, base)?;
    let head_c = branch_commit(&repo, branch)?;
    let mb = repo.merge_base(base_c.id(), head_c.id())?;
    let old_tree = repo.find_commit(mb)?.tree()?;
    let new_tree = head_c.tree()?;
    let mut opts = DiffOptions::new();
    opts.context_lines(3);
    let diff = repo.diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut opts))?;
    let st = diff.stats()?;
    let to_u32 = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let stats = DiffStats {
        files: to_u32(st.files_changed()),
        additions: to_u32(st.insertions()),
        deletions: to_u32(st.deletions()),
    };
    let files: RefCell<Vec<DiffFile>> = RefCell::new(Vec::new());
    diff.print(DiffFormat::Patch, |delta, _hunk, line| {
        let path = delta
            .new_file()
            .path()
            .or_else(|| delta.old_file().path())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let kind = match line.origin() {
            '+' => DiffLineKind::Add,
            '-' => DiffLineKind::Del,
            ' ' => DiffLineKind::Ctx,
            _ => return true,
        };
        let text = String::from_utf8_lossy(line.content())
            .trim_end_matches(['\n', '\r'])
            .to_string();
        let mut files = files.borrow_mut();
        if files.last().map(|f| f.path != path).unwrap_or(true) {
            files.push(DiffFile {
                path,
                lines: vec![],
            });
        }
        if let Some(f) = files.last_mut() {
            f.lines.push(DiffLine { kind, text });
        }
        true
    })?;
    Ok((stats, files.into_inner()))
}

/// How a merge went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    UpToDate,
    FastForward(Oid),
    MergeCommit(Oid),
}

/// Merge `branch` into `into` in the main repository (fast-forward when possible, else a merge commit).
/// If `into` is checked out, the working tree is updated safely (fails rather than clobbering local edits).
pub fn merge_branch(
    repo_path: &Path,
    branch: &str,
    into: &str,
    message: &str,
) -> Result<MergeOutcome> {
    let repo = Repository::open(repo_path)?;
    let ours = branch_commit(&repo, into)?;
    let theirs = branch_commit(&repo, branch)?;
    if ours.id() == theirs.id() || repo.graph_descendant_of(ours.id(), theirs.id())? {
        return Ok(MergeOutcome::UpToDate);
    }
    let head_is_into = !repo.is_bare()
        && repo
            .head()
            .ok()
            .and_then(|h| h.shorthand().ok().map(str::to_string))
            .as_deref()
            == Some(into);
    let mut into_ref = repo.find_branch(into, BranchType::Local)?.into_reference();
    if repo.graph_descendant_of(theirs.id(), ours.id())? {
        if head_is_into {
            let mut co = CheckoutBuilder::new();
            co.safe();
            repo.checkout_tree(theirs.as_object(), Some(&mut co))?;
        }
        into_ref.set_target(theirs.id(), message)?;
        return Ok(MergeOutcome::FastForward(theirs.id()));
    }
    let mut idx = repo.merge_commits(&ours, &theirs, None)?;
    if idx.has_conflicts() {
        return Err(GitError::Conflict {
            branch: branch.into(),
            into: into.into(),
        });
    }
    let tree_id = idx.write_tree_to(&repo)?;
    let tree = repo.find_tree(tree_id)?;
    if head_is_into {
        let mut co = CheckoutBuilder::new();
        co.safe();
        repo.checkout_tree(tree.as_object(), Some(&mut co))?;
    }
    let sig = signature()?;
    let refname = into_ref.name()?.to_string();
    let oid = repo.commit(
        Some(&refname),
        &sig,
        &sig,
        message,
        &tree,
        &[&ours, &theirs],
    )?;
    Ok(MergeOutcome::MergeCommit(oid))
}

/// Whether a local branch exists.
pub fn branch_exists(repo_path: &Path, branch: &str) -> bool {
    Repository::open(repo_path)
        .and_then(|r| r.find_branch(branch, BranchType::Local).map(|_| ()))
        .is_ok()
}

/// Write the files of `rev` (a branch or commit) into `dir`, creating it: a plain directory with no `.git`, to
/// be thrown away. Nothing in the repository changes (no worktree is registered, no index or `HEAD` is
/// written), so there is nothing to clean up in it afterwards, even if `dir` is left behind. Submodules are
/// left out.
pub fn export_tree(repo_path: &Path, rev: &str, dir: &Path) -> Result<()> {
    let repo = Repository::open(repo_path)?;
    let tree = repo.revparse_single(rev)?.peel_to_tree()?;
    let io = |e: std::io::Error| GitError::Other(e.to_string());
    std::fs::create_dir_all(dir).map_err(io)?;
    let mut failure = None;
    let walked = tree.walk(git2::TreeWalkMode::PreOrder, |root, entry| {
        // Git never checks these out; one could only lead outside `dir`.
        let Some(name) = entry
            .name()
            .ok()
            .filter(|n| !matches!(*n, "" | "." | ".." | ".git") && !n.contains(['/', '\\']))
        else {
            return git2::TreeWalkResult::Skip;
        };
        let path = dir.join(root).join(name);
        let written = match entry.kind() {
            Some(git2::ObjectType::Tree) => std::fs::create_dir_all(&path).map_err(io),
            Some(git2::ObjectType::Blob) => write_blob(&repo, entry, &path),
            _ => Ok(()),
        };
        match written {
            Ok(()) => git2::TreeWalkResult::Ok,
            Err(e) => {
                failure = Some(e);
                git2::TreeWalkResult::Abort
            }
        }
    });
    if let Some(e) = failure {
        return Err(e);
    }
    walked?;
    Ok(())
}

fn write_blob(repo: &Repository, entry: &git2::TreeEntry<'_>, path: &Path) -> Result<()> {
    let io = |e: std::io::Error| GitError::Other(format!("{}: {e}", path.display()));
    let blob = entry.to_object(repo)?.peel_to_blob()?;
    #[cfg(unix)]
    if entry.filemode() == 0o120000 {
        let target = std::str::from_utf8(blob.content())
            .map_err(|e| GitError::Other(format!("{}: {e}", path.display())))?;
        return std::os::unix::fs::symlink(target, path).map_err(io);
    }
    std::fs::write(path, blob.content()).map_err(io)?;
    #[cfg(unix)]
    if entry.filemode() == 0o100755 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).map_err(io)?;
    }
    Ok(())
}

/// Read a file at the tip of a branch.
pub fn read_file_at(repo_path: &Path, branch: &str, path: &str) -> Result<Option<String>> {
    let repo = Repository::open(repo_path)?;
    let tree = branch_commit(&repo, branch)?.tree()?;
    match tree.get_path(Path::new(path)) {
        Ok(entry) => {
            let blob = repo.find_blob(entry.id())?;
            Ok(Some(String::from_utf8_lossy(blob.content()).into_owned()))
        }
        Err(_) => Ok(None),
    }
}

/// Initialize a repository with one commit on `branch` (tests, demos).
pub fn init_repo(path: &Path, branch: &str, files: &[(&str, &str)]) -> Result<()> {
    let repo = Repository::init(path)?;
    for (p, content) in files {
        let full = path.join(p);
        if let Some(dir) = full.parent() {
            std::fs::create_dir_all(dir).map_err(|e| GitError::Other(e.to_string()))?;
        }
        std::fs::write(full, content).map_err(|e| GitError::Other(e.to_string()))?;
    }
    let mut index = repo.index()?;
    index.add_all(["*"].iter(), IndexAddOption::DEFAULT, None)?;
    index.write()?;
    let tree = repo.find_tree(index.write_tree()?)?;
    let sig = signature()?;
    let refname = format!("refs/heads/{branch}");
    repo.commit(Some(&refname), &sig, &sig, "initial", &tree, &[])?;
    repo.set_head(&refname)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sandbox_clones_only_into_its_own_folder() {
        let root = Path::new("/workspace");
        assert_eq!(
            clone_destination(root, Path::new("/workspace/astra-1a2b")).ok(),
            Some(PathBuf::from("/workspace/astra-1a2b"))
        );
        for bad in [
            "/workspace",
            "/workspace/a/b",
            "/workspace/../etc",
            "/workspace/.git",
            "/etc/passwd",
            "/workspace/a b",
        ] {
            assert!(clone_destination(root, Path::new(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_sandbox_clones_only_plain_https_addresses() {
        assert!(clone_url_ok("https://github.com/mindify-ai/astra.git"));
        assert!(clone_url_ok("https://gitlab.com/group/sub/repo"));
        for bad in [
            "http://github.com/a/b",
            "git@github.com:a/b.git",
            "ssh://git@github.com/a/b",
            "file:///etc",
            "https://user:pass@github.com/a/b",
            "https://github.com",
            "https://github.com/a/b?x=1",
            "https://-oProxyCommand=x/a",
            "--upload-pack=x",
            "https://github.com/a/b --upload-pack=x",
        ] {
            assert!(!clone_url_ok(bad), "{bad}");
        }
    }

    #[test]
    fn worktree_commit_diff_merge() {
        let tmp = tempfile::tempdir().expect("tmp");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir");
        init_repo(&repo, "main", &[("README.md", "hello\nworld\n")]).expect("init");

        let a =
            create_worktree(&repo, "main", "astra/x-a", &tmp.path().join("wt/a")).expect("wt a");
        let b =
            create_worktree(&repo, "main", "astra/x-b", &tmp.path().join("wt/b")).expect("wt b");
        // Idempotent.
        create_worktree(&repo, "main", "astra/x-a", &tmp.path().join("wt/a")).expect("wt a again");
        std::fs::write(a.join("a.txt"), "A\n").expect("write");
        std::fs::write(a.join("README.md"), "hello\nastra\n").expect("write");
        std::fs::write(b.join("b.txt"), "B\n").expect("write");
        assert!(commit_all(&a, "a").expect("commit").is_some());
        assert!(commit_all(&a, "noop").expect("commit").is_none());
        commit_all(&b, "b").expect("commit");

        let (stats, files) = diff_branch(&repo, "main", "astra/x-a").expect("diff");
        assert_eq!(
            stats,
            DiffStats {
                files: 2,
                additions: 2,
                deletions: 1
            }
        );
        let readme = files
            .iter()
            .find(|f| f.path == "README.md")
            .expect("readme");
        assert!(readme.lines.contains(&DiffLine {
            kind: DiffLineKind::Del,
            text: "world".into()
        }));
        assert!(readme.lines.contains(&DiffLine {
            kind: DiffLineKind::Add,
            text: "astra".into()
        }));
        assert!(readme.lines.contains(&DiffLine {
            kind: DiffLineKind::Ctx,
            text: "hello".into()
        }));

        assert!(matches!(
            merge_branch(&repo, "astra/x-a", "main", "merge a").expect("ff"),
            MergeOutcome::FastForward(_)
        ));
        assert_eq!(
            std::fs::read_to_string(repo.join("a.txt")).expect("checked out"),
            "A\n"
        );
        assert!(matches!(
            merge_branch(&repo, "astra/x-b", "main", "merge b").expect("merge"),
            MergeOutcome::MergeCommit(_)
        ));
        assert_eq!(
            read_file_at(&repo, "main", "b.txt")
                .expect("read")
                .as_deref(),
            Some("B\n")
        );
        assert_eq!(
            merge_branch(&repo, "astra/x-b", "main", "again").expect("noop"),
            MergeOutcome::UpToDate
        );

        remove_worktree(&repo, &a).expect("remove");
        assert!(!a.exists());
        assert!(branch_exists(&repo, "astra/x-a"));
    }

    #[test]
    fn a_lost_worktree_is_created_again_on_its_branch() {
        let tmp = tempfile::tempdir().expect("tmp");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir");
        init_repo(&repo, "main", &[("README.md", "hello\n")]).expect("init");
        let dir = tmp.path().join("wt/a");
        let a = create_worktree(&repo, "main", "astra/x", &dir).expect("wt");
        std::fs::write(a.join("a.txt"), "A\n").expect("write");
        commit_all(&a, "a").expect("commit");

        // Deleted behind git's back: the repository still lists it, holding the branch.
        std::fs::remove_dir_all(&a).expect("delete");
        let again = create_worktree(&repo, "main", "astra/x", &dir).expect("wt again");
        assert_eq!(
            std::fs::read_to_string(again.join("a.txt")).expect("the branch's work"),
            "A\n"
        );

        // Lost again, with an empty directory left where it was, and wanted somewhere else this time.
        std::fs::remove_dir_all(&again).expect("delete");
        std::fs::create_dir_all(&again).expect("empty dir");
        let moved = tmp.path().join("elsewhere/a");
        create_worktree(&repo, "main", "astra/x", &moved).expect("wt elsewhere");
        assert!(moved.join("a.txt").exists());
        // A worktree that is still there keeps its branch, and the error says where.
        match create_worktree(&repo, "main", "astra/x", &dir) {
            Err(GitError::CheckedOut { branch, path }) => {
                assert_eq!(branch, "astra/x");
                assert_eq!(resolved(&path), resolved(&moved));
            }
            other => panic!("expected CheckedOut, got {other:?}"),
        }
        // So does the repository's own checkout.
        let main = Repository::open(&repo).expect("open");
        assert_eq!(
            checked_out_at(&main, "main").map(|p| resolved(&p)),
            Some(resolved(&repo))
        );
    }

    #[test]
    fn branch_names_are_checked_before_passing_to_git() {
        assert!(branch_name_ok("main"));
        assert!(branch_name_ok("astra/fix-cache-123"));
        for bad in ["", "-main", "a..b", "a b", "refs/heads/main", "a\nb"] {
            assert!(!branch_name_ok(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn push_and_fetch_branch_against_bare_remote() {
        let tmp = tempfile::tempdir().expect("tmp");
        let bare = tmp.path().join("origin.git");
        Repository::init_bare(&bare).expect("bare");
        let work = tmp.path().join("work");
        init_repo(&work, "main", &[("README.md", "hi\n")]).expect("init");
        {
            let repo = Repository::open(&work).expect("open");
            repo.remote("origin", bare.to_str().expect("path"))
                .expect("remote");
        }
        // Missing remote fails clearly.
        assert!(
            push_branch(&work, "missing", "main")
                .await
                .unwrap_err()
                .contains("no remote named 'missing'")
        );
        // Push main and a mission branch to the bare remote.
        push_branch(&work, "origin", "main").await.expect("push main");
        let wt_dir = tmp.path().join("wt");
        let wt = create_worktree(&work, "main", "astra/cloud-1", &wt_dir).expect("wt");
        std::fs::write(wt.join("note.txt"), "from laptop\n").expect("write");
        commit_all(&wt, "laptop progress").expect("commit");
        push_branch(&work, "origin", "astra/cloud-1")
            .await
            .expect("push branch");

        // Fresh clone of main fetches the published mission branch cleanly (keeping local main intact).
        let clone_dir = tmp.path().join("clone");
        let bare_url = format!("file://{}", bare.display());
        let out = tokio::process::Command::new("git")
            .arg("clone")
            .arg("--no-tags")
            .arg("--branch")
            .arg("main")
            .arg("--")
            .arg(&bare_url)
            .arg(&clone_dir)
            .output()
            .await
            .expect("clone");
        assert!(out.status.success(), "clone failed");
        assert!(!branch_exists(&clone_dir, "astra/cloud-1"));
        assert!(
            fetch_branch_from(&clone_dir, &bare_url, "astra/cloud-1")
                .await
                .expect("fetch existing")
        );
        assert!(branch_exists(&clone_dir, "main"));
        assert!(branch_exists(&clone_dir, "astra/cloud-1"));
        assert_eq!(
            read_file_at(&clone_dir, "astra/cloud-1", "note.txt")
                .expect("read")
                .as_deref(),
            Some("from laptop\n")
        );
        // Fetching a branch the remote does not have returns Ok(false).
        assert!(
            !fetch_branch_from(&clone_dir, &bare_url, "astra/not-pushed")
                .await
                .expect("fetch missing")
        );
        // Public helper enforces https:// with no credentials.
        assert!(
            fetch_branch(&clone_dir, &bare_url, "astra/cloud-1")
                .await
                .is_err()
        );
        assert!(
            remote_branch_exists(&bare_url, "astra/cloud-1")
                .await
                .is_err()
        );
    }
}
