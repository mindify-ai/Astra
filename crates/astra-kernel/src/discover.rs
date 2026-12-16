//! Which kernels a notebook can run on: the project's own environments, the Pythons on this machine that
//! have `ipykernel`, and the kernels installed for Jupyter (any language).
//!
//! Looking never runs anything from the repository. An environment inside it (`.venv`) is read as files:
//! its interpreter is only started when a person starts a kernel on it. Interpreters outside the repository
//! are asked what they have, each with a short time limit.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::run;

/// Where a kernel comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// An environment inside the repository (`.venv`, `venv`, `env`, `.conda`).
    Project,
    /// A Python on this machine.
    Machine,
    /// A kernel installed for Jupyter (`jupyter kernelspec list`), in any language.
    Installed,
}

/// A kernel a notebook can be run on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Kernel {
    /// What `start` takes: `env:<interpreter>` or `spec:<kernel folder>`.
    pub id: String,
    pub label: String,
    /// The language of its code, lower case (`python`, `r`, `julia`).
    pub language: String,
    /// For an installed kernel, the name notebooks record (`python3`, `ir`); `None` for an environment.
    pub name: Option<String>,
    /// Where it is: the interpreter or the kernel's folder, with the home folder as `~`.
    pub detail: String,
    pub source: Source,
    /// It can be started. An environment without `ipykernel` is listed, with `hint` saying what to install.
    pub available: bool,
    pub hint: Option<String>,
}

const PROJECT_ENVS: [&str; 4] = [".venv", "venv", "env", ".conda"];
const PROBE_LIMIT: Duration = Duration::from_secs(10);

/// Asks an interpreter what it is and what it has, without importing anything that isn't Python's own.
const PROBE: &str = "import sys
if sys.path and sys.path[0] == '':
    del sys.path[0]
import json
from importlib.util import find_spec
print(json.dumps({
    'version': '%d.%d.%d' % sys.version_info[:3],
    'prefix': sys.prefix,
    'client': find_spec('jupyter_client') is not None,
    'kernel': find_spec('ipykernel') is not None,
}))
";

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

/// A path as a person reads it: the home folder as `~`.
fn shown(path: &Path) -> String {
    if let Some(home) = home()
        && let Ok(rest) = path.strip_prefix(&home)
    {
        return Path::new("~").join(rest).display().to_string();
    }
    path.display().to_string()
}

fn is_program(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// The interpreter of the environment at `env` (a venv, or a conda environment).
fn env_python(env: &Path) -> Option<PathBuf> {
    let places: &[&str] = if cfg!(windows) {
        &["Scripts/python.exe", "python.exe"]
    } else {
        &["bin/python", "bin/python3"]
    };
    places.iter().map(|p| env.join(p)).find(|p| is_program(p))
}

/// `3.12` from `3.12.1` (or from `3.12.1.final.0`).
fn short_version(version: &str) -> Option<String> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let digits = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    (digits(major) && digits(minor)).then(|| format!("{major}.{minor}"))
}

/// What an environment has, read from its files (nothing in it is run).
#[derive(Debug, Default, PartialEq, Eq)]
struct Inspected {
    version: Option<String>,
    client: bool,
    kernel: bool,
}

fn inspect_env(env: &Path) -> Inspected {
    let mut out = Inspected::default();
    if let Ok(cfg) = std::fs::read_to_string(env.join("pyvenv.cfg")) {
        for line in cfg.lines() {
            if let Some((key, value)) = line.split_once('=')
                && matches!(key.trim(), "version" | "version_info")
            {
                out.version = short_version(value);
            }
        }
    }
    let mut site_packages: Vec<PathBuf> = vec![env.join("Lib").join("site-packages")];
    for lib in ["lib", "lib64"] {
        let Ok(entries) = std::fs::read_dir(env.join(lib)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(version) = name.strip_prefix("python") {
                if out.version.is_none() {
                    out.version = short_version(version);
                }
                site_packages.push(entry.path().join("site-packages"));
            }
        }
    }
    for dir in site_packages {
        out.client |= dir.join("jupyter_client").is_dir();
        out.kernel |= dir.join("ipykernel").is_dir();
    }
    out
}

/// The environments inside the repository: their folder's name and their interpreter.
fn project_envs(root: &Path) -> Vec<(String, PathBuf)> {
    PROJECT_ENVS
        .iter()
        .filter_map(|name| {
            let env = root.join(name);
            env_python(&env).map(|python| ((*name).to_string(), python))
        })
        .collect()
}

fn project_kernels(root: &Path) -> Vec<Kernel> {
    project_envs(root)
        .into_iter()
        .map(|(name, python)| {
            let seen = inspect_env(&root.join(&name));
            let version = seen.version.map(|v| format!(" {v}")).unwrap_or_default();
            let available = seen.client && seen.kernel;
            Kernel {
                id: format!("env:{}", python.display()),
                label: format!("Python{version} ({name})"),
                language: "python".into(),
                name: None,
                detail: shown(&python),
                source: Source::Project,
                available,
                hint: (!available).then(|| {
                    format!(
                        "{name} has no ipykernel. Install it in that environment (pip install ipykernel, or uv add --dev ipykernel), then refresh."
                    )
                }),
            }
        })
        .collect()
}

/// Where programs are looked for: `PATH`, then the folders Python is usually installed into (an app started
/// from the macOS Dock doesn't always get the shell's `PATH`).
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if cfg!(unix) {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            dirs.push(PathBuf::from(extra));
        }
    }
    if let Some(home) = home() {
        for extra in [".local/bin", ".pyenv/shims"] {
            dirs.push(home.join(extra));
        }
    }
    dirs.retain(|d| d.is_absolute());
    dirs
}

/// Conda installations, each with the environments made in it.
fn conda_envs() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(home) = home() {
        for name in [
            "miniconda3",
            "anaconda3",
            "miniforge3",
            "mambaforge",
            "micromamba",
        ] {
            roots.push(home.join(name));
        }
        roots.push(home.join(".conda"));
    }
    if cfg!(unix) {
        for root in [
            "/opt/miniconda3",
            "/opt/anaconda3",
            "/opt/homebrew/Caskroom/miniconda/base",
            "/opt/homebrew/Caskroom/miniforge/base",
            "/opt/homebrew/Caskroom/mambaforge/base",
        ] {
            roots.push(PathBuf::from(root));
        }
    }
    let mut out = Vec::new();
    for root in roots {
        if let Ok(entries) = std::fs::read_dir(root.join("envs")) {
            let mut envs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            envs.sort();
            out.push(root);
            out.extend(envs);
        } else {
            out.push(root);
        }
    }
    out
}

/// Whether `path` is inside the repository, as written or once links are followed.
fn inside(root: &Path, path: &Path) -> bool {
    path.starts_with(root) || path.canonicalize().is_ok_and(|c| c.starts_with(root))
}

/// The interpreters on this machine, outside the repository, most likely first.
fn machine_pythons(root: Option<&Path>) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    for var in ["VIRTUAL_ENV", "CONDA_PREFIX"] {
        if let Some(env) = std::env::var_os(var).map(PathBuf::from)
            && env.is_absolute()
        {
            found.extend(env_python(&env));
        }
    }
    let names: &[&str] = if cfg!(windows) {
        &["python.exe", "python3.exe"]
    } else {
        &["python3", "python"]
    };
    for dir in search_dirs() {
        found.extend(names.iter().map(|n| dir.join(n)).filter(|p| is_program(p)));
    }
    for env in conda_envs() {
        found.extend(env_python(&env));
    }
    let mut seen = HashSet::new();
    found.retain(|p| root.is_none_or(|r| !inside(r, p)) && seen.insert(p.clone()));
    found
}

#[derive(Debug, Clone, Deserialize)]
struct Probe {
    version: String,
    prefix: String,
    client: bool,
    kernel: bool,
}

/// Asks the interpreter at `python` what it has. It runs in the system's temporary folder, never in the
/// repository, and is stopped after ten seconds.
fn probe(python: &Path) -> Option<Probe> {
    let mut cmd = Command::new(python);
    cmd.args(["-c", PROBE]).current_dir(std::env::temp_dir());
    let out = run::output(&mut cmd, Instant::now() + PROBE_LIMIT)?;
    serde_json::from_str(out.lines().last()?.trim()).ok()
}

/// A conda environment's name, when `prefix` is one.
fn conda_name(prefix: &Path) -> Option<String> {
    if !prefix.join("conda-meta").is_dir() {
        return None;
    }
    let in_envs = prefix
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|n| n == "envs");
    if in_envs {
        prefix
            .file_name()
            .and_then(|n| n.to_str())
            .map(String::from)
    } else {
        Some("base".into())
    }
}

/// The interpreter that drives installed kernels: the first one found with `jupyter_client`.
static DRIVER: Mutex<Option<PathBuf>> = Mutex::new(None);

fn machine_kernels(root: Option<&Path>) -> Vec<Kernel> {
    let pythons = machine_pythons(root);
    let probes: Vec<Option<Probe>> = std::thread::scope(|scope| {
        let handles: Vec<_> = pythons
            .iter()
            .map(|python| scope.spawn(move || probe(python)))
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().ok().flatten())
            .collect()
    });
    let mut prefixes = HashSet::new();
    let mut driver = None;
    let mut out = Vec::new();
    for (python, probe) in pythons.iter().zip(probes) {
        let Some(probe) = probe else { continue };
        // Two names for one installation (python and python3) are one environment.
        if !prefixes.insert(probe.prefix.clone()) {
            continue;
        }
        if probe.client && driver.is_none() {
            driver = Some(python.clone());
        }
        if !(probe.client && probe.kernel) {
            continue;
        }
        let version = short_version(&probe.version).unwrap_or(probe.version);
        let place = conda_name(Path::new(&probe.prefix))
            .map(|name| format!("conda: {name}"))
            .unwrap_or_else(|| shown(python));
        out.push(Kernel {
            id: format!("env:{}", python.display()),
            label: format!("Python {version} ({place})"),
            language: "python".into(),
            name: None,
            detail: shown(python),
            source: Source::Machine,
            available: true,
            hint: None,
        });
    }
    if let Ok(mut slot) = DRIVER.lock() {
        *slot = driver;
    }
    out
}

/// The interpreter to drive an installed kernel with: the one found when kernels were last listed, or the
/// first on this machine that has `jupyter_client`.
pub(crate) fn driver_python() -> Option<PathBuf> {
    let known = DRIVER.lock().ok().and_then(|slot| slot.clone());
    if let Some(python) = known.filter(|p| is_program(p)) {
        return Some(python);
    }
    let found = machine_pythons(None)
        .into_iter()
        .find(|python| probe(python).is_some_and(|p| p.client));
    if let Ok(mut slot) = DRIVER.lock() {
        slot.clone_from(&found);
    }
    found
}

/// The folders Jupyter keeps installed kernels in: `JUPYTER_PATH`, the person's own, then the system's.
fn kernel_dirs() -> Vec<PathBuf> {
    let mut data: Vec<PathBuf> = std::env::var_os("JUPYTER_PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(dir) = std::env::var_os("JUPYTER_DATA_DIR") {
        data.push(PathBuf::from(dir));
    } else if cfg!(target_os = "macos") {
        data.extend(home().map(|h| h.join("Library/Jupyter")));
    } else if cfg!(windows) {
        data.extend(std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("jupyter")));
    } else {
        let xdg = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| home().map(|h| h.join(".local/share")));
        data.extend(xdg.map(|d| d.join("jupyter")));
    }
    if cfg!(windows) {
        data.extend(std::env::var_os("PROGRAMDATA").map(|d| PathBuf::from(d).join("jupyter")));
    } else {
        for dir in [
            "/usr/local/share/jupyter",
            "/usr/share/jupyter",
            "/opt/homebrew/share/jupyter",
        ] {
            data.push(PathBuf::from(dir));
        }
    }
    data.retain(|d| d.is_absolute());
    data.into_iter().map(|d| d.join("kernels")).collect()
}

/// An installed kernel: a folder with a `kernel.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Spec {
    dir: PathBuf,
    name: String,
    display_name: String,
    language: String,
}

/// The largest `kernel.json` that is read: they are a few lines.
const MAX_SPEC_BYTES: u64 = 256 * 1024;

fn read_spec(dir: &Path) -> Option<Spec> {
    let file = dir.join("kernel.json");
    if std::fs::metadata(&file).ok()?.len() > MAX_SPEC_BYTES {
        return None;
    }
    let json: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).ok()?).ok()?;
    // A kernel is something to start: without a command there is nothing to offer.
    if json.get("argv")?.as_array()?.is_empty() {
        return None;
    }
    let name = dir.file_name()?.to_str()?.to_lowercase();
    let text = |key: &str| json.get(key).and_then(|v| v.as_str()).map(str::trim);
    Some(Spec {
        display_name: text("display_name")
            .filter(|s| !s.is_empty())
            .unwrap_or(&name)
            .to_string(),
        language: text("language").unwrap_or_default().to_lowercase(),
        dir: dir.to_path_buf(),
        name,
    })
}

/// The kernels installed in `dirs`, by name; a name found in an earlier folder wins, as it does in Jupyter.
fn specs_in(dirs: &[PathBuf]) -> Vec<Spec> {
    let mut names = HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut found: Vec<Spec> = entries
            .flatten()
            .filter_map(|e| read_spec(&e.path()))
            .collect();
        found.sort_by(|a, b| a.name.cmp(&b.name));
        out.extend(found.into_iter().filter(|s| names.insert(s.name.clone())));
    }
    out
}

fn installed_kernels(root: Option<&Path>, driver: bool) -> Vec<Kernel> {
    specs_in(&kernel_dirs())
        .into_iter()
        .filter(|spec| root.is_none_or(|r| !inside(r, &spec.dir)))
        .map(|spec| Kernel {
            id: format!("spec:{}", spec.dir.display()),
            label: spec.display_name,
            language: spec.language,
            name: Some(spec.name),
            detail: shown(&spec.dir),
            source: Source::Installed,
            available: driver,
            hint: (!driver).then(|| {
                "No Python on this machine has jupyter_client to start this kernel with. Install it (pip install jupyter_client), then refresh.".to_string()
            }),
        })
        .collect()
}

/// Every kernel a notebook of the repository at `root` (canonical) can run on: the project's environments,
/// this machine's Pythons, then the kernels installed for Jupyter. Those that can't be started yet come last.
pub(crate) fn kernels(root: &Path) -> Vec<Kernel> {
    let mut out = project_kernels(root);
    out.extend(machine_kernels(Some(root)));
    let driver = DRIVER.lock().is_ok_and(|slot| slot.is_some());
    out.extend(installed_kernels(Some(root), driver));
    out.sort_by_key(|k| !k.available);
    out
}

/// What to run for the kernel `id`, checked against what is really there: an interpreter this crate would
/// itself list (never a path the caller made up), or an installed kernel's folder.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Target {
    /// An environment's own Python: its interpreter runs the driver and the kernel.
    Env(PathBuf),
    /// An installed kernel, by its folder; `driver_python` runs the driver.
    Spec(PathBuf),
}

pub(crate) fn resolve(root: &Path, id: &str) -> Result<Target, String> {
    if let Some(python) = id.strip_prefix("env:") {
        let python = PathBuf::from(python);
        let known = project_envs(root).into_iter().any(|(_, p)| p == python)
            || machine_pythons(Some(root)).contains(&python);
        return if known {
            Ok(Target::Env(python))
        } else {
            Err("That Python environment is no longer there. Refresh the list of kernels.".into())
        };
    }
    if let Some(dir) = id.strip_prefix("spec:") {
        let dir = PathBuf::from(dir);
        let known = specs_in(&kernel_dirs())
            .into_iter()
            .any(|s| s.dir == dir && !inside(root, &s.dir));
        return if known {
            Ok(Target::Spec(dir))
        } else {
            Err("That kernel is no longer installed. Refresh the list of kernels.".into())
        };
    }
    Err("That is not a kernel Astra listed.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder laid out like a virtual environment, whose "interpreter" leaves a mark if it is ever run.
    #[cfg(unix)]
    fn fake_env(root: &Path, name: &str, packages: &[&str]) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let env = root.join(name);
        std::fs::create_dir_all(env.join("bin")).unwrap();
        let python = env.join("bin/python");
        let mark = root.join("ran");
        std::fs::write(&python, format!("#!/bin/sh\ntouch '{}'\n", mark.display())).unwrap();
        std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(
            env.join("pyvenv.cfg"),
            "home = /usr/bin\nversion_info = 3.12.4.final.0\n",
        )
        .unwrap();
        for package in packages {
            std::fs::create_dir_all(env.join("lib/python3.12/site-packages").join(package))
                .unwrap();
        }
        python
    }

    #[cfg(unix)]
    #[test]
    fn a_project_environment_is_read_and_never_run() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let python = fake_env(&root, ".venv", &["ipykernel", "jupyter_client"]);
        fake_env(&root, "venv", &["jupyter_client"]);
        let found = project_kernels(&root);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].id, format!("env:{}", python.display()));
        assert_eq!(found[0].label, "Python 3.12 (.venv)");
        assert_eq!(found[0].source, Source::Project);
        assert!(found[0].available);
        assert_eq!(found[0].hint, None);
        assert_eq!(found[1].label, "Python 3.12 (venv)");
        assert!(!found[1].available);
        assert!(found[1].hint.as_deref().unwrap().contains("ipykernel"));
        assert!(!root.join("ran").exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_version_comes_from_the_library_folder_when_the_environment_does_not_say() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fake_env(&root, "env", &["ipykernel", "jupyter_client"]);
        std::fs::remove_file(root.join("env/pyvenv.cfg")).unwrap();
        assert_eq!(project_kernels(&root)[0].label, "Python 3.12 (env)");
    }

    #[cfg(unix)]
    #[test]
    fn interpreters_inside_the_repository_are_not_this_machines() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let python = fake_env(&root, ".venv", &[]);
        assert!(inside(&root, &python));
        assert!(!inside(&root, Path::new("/usr/bin/python3")));
        assert!(
            machine_pythons(Some(&root))
                .iter()
                .all(|p| !inside(&root, p))
        );
    }

    #[test]
    fn versions_shorten_to_major_and_minor() {
        assert_eq!(short_version("3.12.1").as_deref(), Some("3.12"));
        assert_eq!(short_version(" 3.13.0.final.0").as_deref(), Some("3.13"));
        assert_eq!(short_version("3.9").as_deref(), Some("3.9"));
        assert_eq!(short_version("three"), None);
        assert_eq!(short_version("3"), None);
    }

    fn spec(dir: &Path, name: &str, json: &str) {
        let dir = dir.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("kernel.json"), json).unwrap();
    }

    #[test]
    fn installed_kernels_are_read_from_their_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let user = tmp.path().join("user/kernels");
        let system = tmp.path().join("system/kernels");
        spec(
            &user,
            "IR",
            r#"{"argv": ["R", "--slave", "-e", "IRkernel::main()", "--args", "{connection_file}"], "display_name": "R", "language": "R"}"#,
        );
        spec(
            &user,
            "python3",
            r#"{"argv": ["python", "-m", "ipykernel_launcher", "-f", "{connection_file}"], "display_name": "Mine", "language": "python"}"#,
        );
        spec(
            &system,
            "python3",
            r#"{"argv": ["python3"], "display_name": "System", "language": "python"}"#,
        );
        spec(&system, "broken", "{ not json");
        spec(
            &system,
            "empty",
            r#"{"argv": [], "display_name": "Nothing"}"#,
        );
        spec(&system, "bare", r#"{"argv": ["x"]}"#);
        std::fs::create_dir_all(system.join("no-json")).unwrap();
        let found = specs_in(&[user.clone(), system.clone(), tmp.path().join("missing")]);
        let names: Vec<_> = found
            .iter()
            .map(|s| {
                (
                    s.name.as_str(),
                    s.display_name.as_str(),
                    s.language.as_str(),
                )
            })
            .collect();
        assert_eq!(
            names,
            [
                ("ir", "R", "r"),
                ("python3", "Mine", "python"),
                ("bare", "bare", ""),
            ]
        );
        assert_eq!(found[1].dir, user.join("python3"));
    }

    #[test]
    fn only_kernels_that_were_listed_can_be_started() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        assert!(resolve(&root, "env:/no/such/python").is_err());
        assert!(resolve(&root, "spec:/no/such/kernel").is_err());
        assert!(resolve(&root, "/bin/sh").is_err());
        assert!(resolve(&root, "").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_project_environment_resolves_to_its_interpreter() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let python = fake_env(&root, ".venv", &["ipykernel", "jupyter_client"]);
        let id = format!("env:{}", python.display());
        assert_eq!(resolve(&root, &id), Ok(Target::Env(python)));
        // Another file of the repository is not an environment, whatever the caller says.
        let other = root.join("tool");
        std::fs::copy(root.join(".venv/bin/python"), &other).unwrap();
        assert!(resolve(&root, &format!("env:{}", other.display())).is_err());
        assert!(!root.join("ran").exists());
    }
}
