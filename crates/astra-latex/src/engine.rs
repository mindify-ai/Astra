//! The TeX engines on this machine, and which one a document is built with.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::run;

/// A way to build a document that this machine has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Engine {
    /// `latexmk`, `tectonic`, `pdflatex`, `xelatex` or `lualatex`.
    pub id: String,
    /// The name as its makers write it.
    pub label: String,
    /// The first line the engine prints for `--version`; `None` when it printed nothing.
    pub version: Option<String>,
}

/// The engines looked for, best first: latexmk runs the others as often as a document needs.
pub const ENGINE_IDS: [&str; 5] = ["latexmk", "tectonic", "pdflatex", "xelatex", "lualatex"];

fn label(id: &str) -> &'static str {
    match id {
        "latexmk" => "Latexmk",
        "tectonic" => "Tectonic",
        "pdflatex" => "pdfLaTeX",
        "xelatex" => "XeLaTeX",
        "lualatex" => "LuaLaTeX",
        _ => "TeX",
    }
}

/// The TeX program that typesets the pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Program {
    Pdflatex,
    Xelatex,
    Lualatex,
}

impl Program {
    pub fn id(self) -> &'static str {
        match self {
            Program::Pdflatex => "pdflatex",
            Program::Xelatex => "xelatex",
            Program::Lualatex => "lualatex",
        }
    }

    fn from_id(id: &str) -> Option<Self> {
        match id {
            "pdflatex" => Some(Program::Pdflatex),
            "xelatex" => Some(Program::Xelatex),
            "lualatex" => Some(Program::Lualatex),
            _ => None,
        }
    }
}

/// Where engines are looked for: `PATH`, then the folders TeX distributions and package managers install
/// into. An app started from the macOS Dock doesn't get the shell's `PATH`, so those are named outright.
pub fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for extra in [
        "/Library/TeX/texbin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
    ] {
        dirs.push(PathBuf::from(extra));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if let Some(home) = home.map(PathBuf::from) {
        for extra in [".cargo/bin", "bin", ".local/bin"] {
            dirs.push(home.join(extra));
        }
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| !d.as_os_str().is_empty() && seen.insert(d.clone()));
    dirs
}

/// The value of `PATH` an engine runs with: the same folders it was found in, so latexmk finds pdflatex.
pub(crate) fn path_value(dirs: &[PathBuf]) -> Option<OsString> {
    std::env::join_paths(dirs.iter().filter(|d| d.is_absolute())).ok()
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

/// The program called `name` in the first of `dirs` that has it.
pub fn find_in(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    dirs.iter()
        .filter(|d| d.is_absolute())
        .map(|d| d.join(&file))
        .find(|p| is_program(p))
}

/// What a build can use on this machine.
#[derive(Debug, Clone, Default)]
pub(crate) struct Installed {
    /// Engines by id, in the order of `ENGINE_IDS`.
    pub engines: Vec<(&'static str, PathBuf)>,
    pub bibtex: Option<PathBuf>,
}

impl Installed {
    pub fn path(&self, id: &str) -> Option<&Path> {
        self.engines
            .iter()
            .find(|(e, _)| *e == id)
            .map(|(_, p)| p.as_path())
    }

    pub fn has(&self, id: &str) -> bool {
        self.path(id).is_some()
    }
}

/// Finds the engines in `dirs`. Latexmk only counts when it has a TeX program to run.
pub(crate) fn installed_in(dirs: &[PathBuf]) -> Installed {
    let mut engines: Vec<(&'static str, PathBuf)> = ENGINE_IDS
        .iter()
        .filter_map(|id| find_in(id, dirs).map(|p| (*id, p)))
        .collect();
    let has_program = engines.iter().any(|(id, _)| Program::from_id(id).is_some());
    if !has_program {
        engines.retain(|(id, _)| *id != "latexmk");
    }
    Installed {
        engines,
        bibtex: find_in("bibtex", dirs),
    }
}

/// The first line of `--version`, at most 120 characters.
fn version(program: &Path, dirs: &[PathBuf]) -> Option<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.arg("--version");
    if let Some(path) = path_value(dirs) {
        cmd.env("PATH", path);
    }
    let out = run::run(&mut cmd, Instant::now() + Duration::from_secs(10)).ok()?;
    if out.timed_out {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(120).collect())
}

/// The engines found in `dirs`, best first, each with its version.
pub fn engines_in(dirs: &[PathBuf]) -> Vec<Engine> {
    installed_in(dirs)
        .engines
        .iter()
        .map(|(id, path)| Engine {
            id: (*id).to_string(),
            label: label(id).to_string(),
            version: version(path, dirs),
        })
        .collect()
}

/// The TeX engines installed on this machine, best first; empty when there are none.
pub fn engines() -> Vec<Engine> {
    engines_in(&search_dirs())
}

fn program_named(value: &str) -> Option<Program> {
    match value.trim().to_ascii_lowercase().as_str() {
        "pdflatex" | "pdftex" | "latex" => Some(Program::Pdflatex),
        "xelatex" | "xetex" => Some(Program::Xelatex),
        "lualatex" | "luatex" | "luahbtex" => Some(Program::Lualatex),
        _ => None,
    }
}

/// `% !TEX program = xelatex` (or `TS-program`), which editors agree on for naming a document's program.
fn magic_program(line: &str) -> Option<Program> {
    let rest = line.trim_start().strip_prefix('%')?;
    let rest = rest.trim_start_matches('%').trim_start();
    let lower = rest.to_ascii_lowercase();
    let rest = lower.strip_prefix("!tex")?.trim_start();
    let rest = rest
        .strip_prefix("ts-program")
        .or_else(|| rest.strip_prefix("program"))?;
    let value = rest.trim_start().strip_prefix('=')?;
    program_named(value)
}

/// The packages a line loads with `\usepackage` or `\RequirePackage`.
fn packages(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let code = match line.find('%') {
        // `\%` is a per cent sign, not a comment.
        Some(at) if at == 0 || line.as_bytes()[at - 1] != b'\\' => &line[..at],
        _ => line,
    };
    for command in ["\\usepackage", "\\RequirePackage"] {
        let mut rest = code;
        while let Some(at) = rest.find(command) {
            rest = &rest[at + command.len()..];
            let mut after = rest.trim_start();
            if after.starts_with('[') {
                match after.find(']') {
                    Some(end) => after = after[end + 1..].trim_start(),
                    None => continue,
                }
            }
            if let Some(body) = after.strip_prefix('{')
                && let Some(end) = body.find('}')
            {
                out.extend(
                    body[..end]
                        .split(',')
                        .map(|p| p.trim().to_ascii_lowercase()),
                );
            }
        }
    }
    out
}

/// The program a document asks for: a magic comment in its first 20 lines, else the packages it loads.
pub fn wanted_program(source: &str) -> Program {
    if let Some(p) = source.lines().take(20).find_map(magic_program) {
        return p;
    }
    let mut wanted = Program::Pdflatex;
    for line in source.lines() {
        for package in packages(line) {
            match package.as_str() {
                "luacode" | "luatexja" | "luatexja-fontspec" | "luatexja-preset" => {
                    return Program::Lualatex;
                }
                "fontspec" | "unicode-math" | "xecjk" | "polyglossia" => wanted = Program::Xelatex,
                _ => {}
            }
        }
        if line.contains("\\begin{document}") {
            break;
        }
    }
    wanted
}

/// What a build runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    /// The engine's id.
    pub engine: &'static str,
    pub engine_path: PathBuf,
    /// `pdflatex`, `xelatex`, `lualatex` or `tectonic`.
    pub program: &'static str,
}

/// Why nothing is run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NoPlan {
    /// No engine is installed.
    NoEngine,
    /// The document needs LuaLaTeX, which is only run when a person picks it: Lua in a document can write
    /// any file this person can, whatever the engine's own limits say.
    NeedsLua { engine: &'static str },
}

/// Chooses the engine (the one asked for when it is installed, else the best one) and the TeX program
/// (the one the document asks for when it is installed). LuaLaTeX is never chosen for a document: only
/// asking for the `lualatex` engine by name runs it.
pub(crate) fn plan(
    requested: Option<&str>,
    installed: &Installed,
    source: &str,
) -> Result<Plan, NoPlan> {
    let chosen = requested
        .and_then(|r| installed.engines.iter().find(|(id, _)| *id == r))
        .or_else(|| installed.engines.iter().find(|(id, _)| *id != "lualatex"))
        .or_else(|| installed.engines.first());
    let Some((engine, engine_path)) = chosen else {
        return Err(NoPlan::NoEngine);
    };
    let asked_for_lua = requested == Some("lualatex");
    let program = match *engine {
        "tectonic" => "tectonic",
        "latexmk" => {
            let wanted = wanted_program(source);
            let safe = [Program::Pdflatex, Program::Xelatex];
            if wanted != Program::Lualatex && installed.has(wanted.id()) {
                wanted.id()
            } else if wanted == Program::Lualatex {
                // Never swapped for another program: the document would only fail in a confusing way.
                return Err(NoPlan::NeedsLua { engine });
            } else if let Some(p) = safe.iter().find(|p| installed.has(p.id())) {
                p.id()
            } else {
                return Err(NoPlan::NeedsLua { engine });
            }
        }
        "lualatex" if !asked_for_lua => return Err(NoPlan::NeedsLua { engine }),
        "pdflatex" => "pdflatex",
        "xelatex" => "xelatex",
        _ => "lualatex",
    };
    Ok(Plan {
        engine,
        engine_path: engine_path.clone(),
        program,
    })
}

fn os(s: &str) -> OsString {
    OsString::from(s)
}

/// A file name as an argument: `./name`, so a file called `-shell-escape.tex` is never read as an option.
fn file_arg(name: &str) -> OsString {
    os(&format!("./{name}"))
}

fn dir_arg(flag: &str, dir: &Path) -> OsString {
    let mut arg = os(flag);
    arg.push(dir.as_os_str());
    arg
}

/// Latexmk's arguments. `-norc` keeps it from running a `latexmkrc` (Perl code) found in the repository or
/// anywhere else; `-g` builds even when it believes nothing changed, so every build has a log and a PDF of
/// its own.
pub(crate) fn latexmk_args(program: &str, out: &Path, name: &str) -> Vec<OsString> {
    let mode = match program {
        "xelatex" => "-xelatex",
        _ => "-pdf",
    };
    vec![
        os("-norc"),
        os("-g"),
        os(mode),
        os("-interaction=nonstopmode"),
        os("-file-line-error"),
        os("-no-shell-escape"),
        dir_arg("-outdir=", out),
        file_arg(name),
    ]
}

/// The arguments for pdflatex, xelatex or lualatex run directly.
pub(crate) fn program_args(out: &Path, name: &str) -> Vec<OsString> {
    vec![
        os("-interaction=nonstopmode"),
        os("-file-line-error"),
        os("-no-shell-escape"),
        dir_arg("-output-directory=", out),
        file_arg(name),
    ]
}

/// Tectonic's arguments. `--untrusted` turns off shell escape and its other unsafe features.
pub(crate) fn tectonic_args(out: &Path, name: &str) -> Vec<OsString> {
    vec![
        os("-X"),
        os("compile"),
        os("--untrusted"),
        os("--keep-logs"),
        os("--outdir"),
        out.as_os_str().to_os_string(),
        file_arg(name),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installed(ids: &[&'static str]) -> Installed {
        Installed {
            engines: ENGINE_IDS
                .iter()
                .filter(|id| ids.contains(id))
                .map(|id| (*id, PathBuf::from(format!("/tex/bin/{id}"))))
                .collect(),
            bibtex: None,
        }
    }

    #[test]
    fn a_magic_comment_names_the_program() {
        assert_eq!(
            wanted_program("% !TEX program = xelatex\n\\documentclass{article}"),
            Program::Xelatex
        );
        assert_eq!(
            wanted_program("%!TEX TS-program=LuaLaTeX\n"),
            Program::Lualatex
        );
        assert_eq!(
            wanted_program("%% !tex program = xetex\n"),
            Program::Xelatex
        );
        assert_eq!(
            wanted_program("% !TeX program = luatex\n"),
            Program::Lualatex
        );
        assert_eq!(
            wanted_program("% !TEX program = pdflatex\n\\usepackage{fontspec}"),
            Program::Pdflatex
        );
        // An unknown program, or a comment too far down, says nothing.
        assert_eq!(
            wanted_program("% !TEX program = arara\n"),
            Program::Pdflatex
        );
        let late = format!("{}% !TEX program = xelatex\n", "\n".repeat(20));
        assert_eq!(wanted_program(&late), Program::Pdflatex);
        // Other magic comments are not programs.
        assert_eq!(
            wanted_program("% !TEX root = ../main.tex\n"),
            Program::Pdflatex
        );
    }

    #[test]
    fn packages_name_the_program() {
        assert_eq!(
            wanted_program("\\documentclass{article}\n\\usepackage{amsmath}\n"),
            Program::Pdflatex
        );
        assert_eq!(
            wanted_program("\\usepackage[no-math]{fontspec}\n"),
            Program::Xelatex
        );
        assert_eq!(
            wanted_program("\\usepackage{amsmath, unicode-math}\n"),
            Program::Xelatex
        );
        assert_eq!(wanted_program("\\usepackage{xeCJK}\n"), Program::Xelatex);
        assert_eq!(
            wanted_program("\\usepackage{fontspec}\n\\usepackage{luacode}\n"),
            Program::Lualatex
        );
        // Commented out, or after the preamble: not loaded.
        assert_eq!(
            wanted_program("% \\usepackage{fontspec}\n"),
            Program::Pdflatex
        );
        assert_eq!(
            wanted_program("\\begin{document}\n\\verb|\\usepackage{fontspec}|\n"),
            Program::Pdflatex
        );
        assert_eq!(
            wanted_program("50\\% \\usepackage{fontspec}\n"),
            Program::Xelatex
        );
    }

    #[test]
    fn latexmk_runs_the_program_the_document_asks_for() {
        let all = installed(&["latexmk", "pdflatex", "xelatex", "lualatex"]);
        let p = plan(None, &all, "\\documentclass{article}").unwrap();
        assert_eq!((p.engine, p.program), ("latexmk", "pdflatex"));
        let p = plan(None, &all, "\\usepackage{fontspec}").unwrap();
        assert_eq!((p.engine, p.program), ("latexmk", "xelatex"));
        // XeLaTeX isn't installed: pdfLaTeX is tried instead.
        let some = installed(&["latexmk", "pdflatex", "lualatex"]);
        let p = plan(None, &some, "\\usepackage{fontspec}").unwrap();
        assert_eq!((p.engine, p.program), ("latexmk", "pdflatex"));
    }

    #[test]
    fn the_engine_asked_for_is_used_when_it_is_installed() {
        let all = installed(&["latexmk", "tectonic", "pdflatex", "xelatex"]);
        let p = plan(Some("xelatex"), &all, "").unwrap();
        assert_eq!((p.engine, p.program), ("xelatex", "xelatex"));
        assert_eq!(p.engine_path, PathBuf::from("/tex/bin/xelatex"));
        let p = plan(Some("tectonic"), &all, "\\usepackage{fontspec}").unwrap();
        assert_eq!((p.engine, p.program), ("tectonic", "tectonic"));
        // Not installed, or not an engine: the best one is used.
        let p = plan(Some("lualatex"), &all, "").unwrap();
        assert_eq!(p.engine, "latexmk");
        let p = plan(Some("rm -rf"), &all, "").unwrap();
        assert_eq!(p.engine, "latexmk");
        assert_eq!(plan(None, &installed(&[]), ""), Err(NoPlan::NoEngine));
    }

    #[test]
    fn lualatex_runs_only_when_asked_for_by_name() {
        let all = installed(&["latexmk", "pdflatex", "lualatex"]);
        let lua = "% !TEX program = lualatex\n\\documentclass{article}";
        assert_eq!(
            plan(None, &all, lua),
            Err(NoPlan::NeedsLua { engine: "latexmk" })
        );
        assert_eq!(
            plan(Some("latexmk"), &all, "\\usepackage{luacode}"),
            Err(NoPlan::NeedsLua { engine: "latexmk" })
        );
        assert_eq!(
            plan(Some("pdflatex"), &all, lua).unwrap().program,
            "pdflatex"
        );
        let p = plan(Some("lualatex"), &all, "").unwrap();
        assert_eq!((p.engine, p.program), ("lualatex", "lualatex"));
        // The only engine there is, but nobody picked it.
        let only = installed(&["lualatex"]);
        assert_eq!(
            plan(None, &only, ""),
            Err(NoPlan::NeedsLua { engine: "lualatex" })
        );
        let with_latexmk = installed(&["latexmk", "lualatex"]);
        assert_eq!(
            plan(None, &with_latexmk, ""),
            Err(NoPlan::NeedsLua { engine: "latexmk" })
        );
    }

    #[test]
    fn arguments_keep_the_engine_inside_its_limits() {
        let out = Path::new("/tmp/build");
        let strings = |args: Vec<OsString>| -> Vec<String> {
            args.iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(
            strings(latexmk_args("pdflatex", out, "main.tex")),
            [
                "-norc",
                "-g",
                "-pdf",
                "-interaction=nonstopmode",
                "-file-line-error",
                "-no-shell-escape",
                "-outdir=/tmp/build",
                "./main.tex"
            ]
        );
        assert!(
            strings(latexmk_args("xelatex", out, "main.tex")).contains(&"-xelatex".to_string())
        );
        assert_eq!(
            strings(program_args(out, "-shell-escape.tex")),
            [
                "-interaction=nonstopmode",
                "-file-line-error",
                "-no-shell-escape",
                "-output-directory=/tmp/build",
                "./-shell-escape.tex"
            ]
        );
        assert_eq!(
            strings(tectonic_args(out, "my paper.tex")),
            [
                "-X",
                "compile",
                "--untrusted",
                "--keep-logs",
                "--outdir",
                "/tmp/build",
                "./my paper.tex"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn engines_are_found_in_the_folders_given() {
        use std::os::unix::fs::PermissionsExt;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!(
            "astra-latex-engines-{}-{nanos}",
            std::process::id()
        ));
        let (a, b) = (base.join("a"), base.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let program = |dir: &Path, name: &str, body: &str, mode: u32| {
            let path = dir.join(name);
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        program(&a, "latexmk", "#!/bin/sh\necho 'Latexmk test 1.0'\n", 0o755);
        let dirs = vec![a.clone(), b.clone(), PathBuf::from("relative")];
        // Latexmk alone can't build anything.
        assert!(engines_in(&dirs).is_empty());
        program(
            &b,
            "pdflatex",
            "#!/bin/sh\necho\necho '  pdfTeX 3.14 (test)  '\necho more\n",
            0o755,
        );
        program(&b, "xelatex", "#!/bin/sh\nexit 3\n", 0o755);
        // Not executable: not a program.
        program(&b, "tectonic", "#!/bin/sh\necho tectonic\n", 0o644);
        std::fs::create_dir_all(b.join("lualatex")).unwrap();
        let found = engines_in(&dirs);
        assert_eq!(
            found,
            vec![
                Engine {
                    id: "latexmk".into(),
                    label: "Latexmk".into(),
                    version: Some("Latexmk test 1.0".into())
                },
                Engine {
                    id: "pdflatex".into(),
                    label: "pdfLaTeX".into(),
                    version: Some("pdfTeX 3.14 (test)".into())
                },
                Engine {
                    id: "xelatex".into(),
                    label: "XeLaTeX".into(),
                    version: None
                },
            ]
        );
        assert_eq!(find_in("pdflatex", &dirs), Some(b.join("pdflatex")));
        assert_eq!(find_in("bibtex", &dirs), None);
        let _ = std::fs::remove_dir_all(&base);
    }
}
