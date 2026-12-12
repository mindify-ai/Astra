//! Compiles LaTeX for the code editor. `engines` finds the TeX engines on this machine; `compile` builds one
//! file of a repository to PDF and reads the engine's log into diagnostics; `pdf` returns the result.
//!
//! A build may start the moment a file is opened, on a document an agent wrote, so the engine is held to what
//! a document may safely do:
//! - shell escape is off, and a `latexmkrc` (Perl code) in the repository or anywhere else is never read;
//! - TeX writes only into the build's own folder, outside the repository, and reads no hidden files;
//! - LuaLaTeX runs only when a person asks for it by name: Lua in a document can write any file that person
//!   can, whatever TeX's own limits say;
//! - a build that hasn't finished after two minutes is stopped, with everything it started.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

mod engine;
mod log;
mod paths;
mod run;

pub use engine::{
    ENGINE_IDS, Engine, Program, engines, engines_in, find_in, search_dirs, wanted_program,
};
pub use log::{Diagnostic, Severity, parse_blg, parse_log, parse_tectonic};

use engine::{Installed, NoPlan, Plan};
use paths::Source;

/// What `compile` did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Build {
    /// A PDF was produced. It can be, with errors in `diagnostics`: TeX carries on past most of them.
    pub ok: bool,
    /// The engine that ran: `latexmk`, `tectonic`, `pdflatex`, `xelatex` or `lualatex`.
    pub engine: String,
    /// The TeX program that typeset the pages: `pdflatex`, `xelatex`, `lualatex` or `tectonic`.
    pub program: String,
    pub duration_ms: u64,
    /// The PDF's size; `None` when there is no PDF.
    pub pdf_bytes: Option<u64>,
    pub diagnostics: Vec<Diagnostic>,
    /// The end of TeX's log (at most 64 KiB), or of what the engine printed when it wrote no log.
    pub log: String,
    /// The build ran out of time and was stopped.
    pub timed_out: bool,
}

/// How a build is run. `compile` uses the defaults; tests shorten the timeout.
#[derive(Debug, Clone)]
pub struct Options {
    /// How long the whole build may take before it is stopped.
    pub timeout: Duration,
    /// Where engines are looked for; `None` for `search_dirs()`.
    pub dirs: Option<Vec<PathBuf>>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            timeout: Duration::from_secs(120),
            dirs: None,
        }
    }
}

const NO_ENGINE: &str = "No TeX engine was found on this machine. Install TeX Live, MacTeX, MiKTeX or Tectonic, then compile again.";
const NEEDS_LUA: &str = "This document asks for LuaLaTeX, which lets a document write any file on this machine while it compiles. Choose LuaLaTeX as the engine to compile it anyway.";

/// The most of a log that is read for diagnostics, and the most of it that is handed back.
const MAX_LOG_READ: u64 = 8 * 1024 * 1024;
const MAX_LOG_KEPT: usize = 64 * 1024;
/// The largest PDF handed to the editor.
const MAX_PDF_BYTES: u64 = 64 * 1024 * 1024;
/// How often the TeX program runs at most when there is no latexmk to decide.
const MAX_PASSES: usize = 4;

/// The folders being built into right now. Two builds of one file would overwrite each other's files.
static BUSY: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
static FREED: Condvar = Condvar::new();

struct Turn(PathBuf);

/// Waits for any build of the same file to finish, then takes its place.
fn take_turn(dir: &Path) -> Turn {
    let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    while busy.iter().any(|d| d == dir) {
        busy = FREED.wait(busy).unwrap_or_else(|e| e.into_inner());
    }
    busy.push(dir.to_path_buf());
    Turn(dir.to_path_buf())
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        busy.retain(|d| d != &self.0);
        FREED.notify_all();
    }
}

/// Compiles `path` (a `.tex`, `.ltx` or `.latex` file, relative to the repository folder `root`) to PDF.
///
/// `engine` names the engine to use (an id from `engines`); without one, or when it isn't installed, the
/// best one found is used. The engine runs in the file's own folder and writes to a build folder outside
/// the repository, never into it. `Err` means nothing was built (a path that leaves the repository, no
/// engine); a build that ran and failed is `Ok` with `ok: false` and the reasons in `diagnostics`.
pub fn compile(root: &str, path: &str, engine: Option<&str>) -> Result<Build, String> {
    compile_with(root, path, engine, &Options::default())
}

/// `compile`, with the timeout and the folders to look for engines in given.
pub fn compile_with(
    root: &str,
    path: &str,
    engine: Option<&str>,
    options: &Options,
) -> Result<Build, String> {
    let source = paths::source(root, path)?;
    let text = std::fs::read(&source.file).map_err(|e| format!("Cannot read {path}: {e}"))?;
    let text = String::from_utf8_lossy(&text);
    let dirs = options.dirs.clone().unwrap_or_else(search_dirs);
    let installed = engine::installed_in(&dirs);
    let plan = match engine::plan(engine, &installed, &text) {
        Ok(plan) => plan,
        Err(NoPlan::NoEngine) => return Err(NO_ENGINE.into()),
        Err(NoPlan::NeedsLua { engine }) => {
            return Ok(Build {
                ok: false,
                engine: engine.to_string(),
                program: "lualatex".into(),
                duration_ms: 0,
                pdf_bytes: None,
                diagnostics: vec![problem(NEEDS_LUA.into())],
                log: String::new(),
                timed_out: false,
            });
        }
    };

    let out = paths::prepare_out_dir(&source.file)?;
    let _turn = take_turn(&out);
    paths::mirror_folders(&source.dir, &out);
    let pdf = out.join(format!("{}.pdf", source.stem));
    let log = out.join(format!("{}.log", source.stem));
    // Whatever is there afterwards is this build's.
    let _ = std::fs::remove_file(&pdf);
    let _ = std::fs::remove_file(&log);

    let started = Instant::now();
    let job = Job {
        source: &source,
        out: &out,
        dirs: &dirs,
        deadline: started + options.timeout,
    };
    let ran = match plan.engine {
        "latexmk" => job.once(
            &plan,
            engine::latexmk_args(plan.program, &out, &source.name),
        ),
        "tectonic" => job.once(&plan, engine::tectonic_args(&out, &source.name)),
        _ => job.passes(&plan, &installed, &log),
    };
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    let log_text = read_text(&log);
    let mut diagnostics = match &log_text {
        Some(text) => parse_log(text, &source.root, &source.dir),
        None => Vec::new(),
    };
    // BibTeX's log counts for as long as the document has a bibliography.
    let aux = out.join(format!("{}.aux", source.stem));
    if has_bibliography(&aux)
        && let Some(blg) = read_text(&out.join(format!("{}.blg", source.stem)))
    {
        add(&mut diagnostics, parse_blg(&blg, &source.root, &source.dir));
    }
    if plan.engine == "tectonic" {
        add(
            &mut diagnostics,
            parse_tectonic(&ran.console, &source.root, &source.dir),
        );
    }
    if ran.timed_out {
        let message = format!(
            "The build was stopped after {}: the document never finished compiling.",
            spoken(options.timeout)
        );
        add(&mut diagnostics, vec![problem(message)]);
    }
    if let Some(error) = &ran.failed_to_start {
        add(&mut diagnostics, vec![problem(error.clone())]);
    }
    let pdf_bytes = std::fs::symlink_metadata(&pdf)
        .ok()
        .filter(|m| m.is_file() && m.len() > 0)
        .map(|m| m.len());
    let ok = pdf_bytes.is_some();
    if !ok && !diagnostics.iter().any(|d| d.severity == Severity::Error) {
        let message = "The engine stopped without making a PDF. The log has the details.";
        add(&mut diagnostics, vec![problem(message.into())]);
    }
    diagnostics.truncate(200);

    Ok(Build {
        ok,
        engine: plan.engine.to_string(),
        program: plan.program.to_string(),
        duration_ms,
        pdf_bytes,
        diagnostics,
        log: tail(log_text.as_deref().unwrap_or(&ran.console)),
        timed_out: ran.timed_out,
    })
}

/// The folder the build of `path` writes to: outside the repository, the same one every time.
pub fn build_dir(root: &str, path: &str) -> Result<PathBuf, String> {
    Ok(paths::out_dir(&paths::source(root, path)?.file))
}

/// The PDF the last build of `path` produced. `Err` when there is none: the file was never compiled, or its
/// last build made no PDF.
pub fn pdf(root: &str, path: &str) -> Result<Vec<u8>, String> {
    let source = paths::source(root, path)?;
    let file = paths::out_dir(&source.file).join(format!("{}.pdf", source.stem));
    let none = || format!("{path} has no compiled PDF yet.");
    let meta = std::fs::symlink_metadata(&file).map_err(|_| none())?;
    if !meta.is_file() {
        return Err(none());
    }
    if meta.len() > MAX_PDF_BYTES {
        return Err(format!("The PDF of {path} is larger than 64 MB."));
    }
    std::fs::read(&file).map_err(|e| format!("Cannot read the PDF of {path}: {e}"))
}

/// Adds diagnostics that aren't there yet.
fn add(diagnostics: &mut Vec<Diagnostic>, found: Vec<Diagnostic>) {
    for d in found {
        if !diagnostics.contains(&d) {
            diagnostics.push(d);
        }
    }
}

/// An error about the build as a whole, not a line of the document.
fn problem(message: String) -> Diagnostic {
    Diagnostic {
        severity: Severity::Error,
        message,
        file: None,
        line: None,
    }
}

fn spoken(timeout: Duration) -> String {
    match timeout.as_secs() {
        120 => "two minutes".into(),
        1 => "1 second".into(),
        s if s > 0 => format!("{s} seconds"),
        _ => format!("{} ms", timeout.as_millis()),
    }
}

/// A text file as far as it is worth reading, with bytes that aren't UTF-8 replaced. TeX writes a log in
/// whatever encoding the document's file names and text were in.
fn read_text(path: &Path) -> Option<String> {
    use std::io::Read;
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_LOG_READ)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The end of `text`, at most 64 KiB, starting on a whole line where there is one.
fn tail(text: &str) -> String {
    if text.len() <= MAX_LOG_KEPT {
        return text.to_string();
    }
    let mut from = text.len() - MAX_LOG_KEPT;
    while !text.is_char_boundary(from) {
        from += 1;
    }
    let rest = &text[from..];
    match rest.find('\n') {
        Some(line) if line + 1 < rest.len() => rest[line + 1..].to_string(),
        _ => rest.to_string(),
    }
}

/// Whether the document's `.aux` names a bibliography for BibTeX.
fn has_bibliography(aux: &Path) -> bool {
    read_text(aux).is_some_and(|text| text.contains("\\bibdata{"))
}

/// Whether TeX asked to be run again: labels, citations or the contents moved, or this was the first run
/// and there was no `.aux` (or contents) to read yet.
fn wants_rerun(log: &str, stem: &str) -> bool {
    log.contains("Rerun to get")
        || log.contains("Rerun LaTeX")
        || log.contains("rerun LaTeX")
        || log.contains("Please rerun")
        || log.contains(&format!("No file {stem}."))
}

/// What running the engine came to.
#[derive(Default)]
struct Ran {
    /// What the engine printed, for when it wrote no log.
    console: String,
    timed_out: bool,
    failed_to_start: Option<String>,
    /// The exit code of the last program run.
    code: Option<i32>,
}

struct Job<'a> {
    source: &'a Source,
    out: &'a Path,
    dirs: &'a [PathBuf],
    deadline: Instant,
}

impl Job<'_> {
    /// A program set up the way every program of a build runs: in `cwd`, finding the other TeX programs,
    /// writing nowhere but the build folder, and with a log that isn't wrapped at 79 columns.
    fn command(&self, program: &Path, cwd: &Path) -> Command {
        let mut cmd = Command::new(program);
        cmd.current_dir(cwd)
            .env("openout_any", "p")
            .env("openin_any", "r")
            .env("max_print_line", "1000")
            .env("error_line", "254")
            .env("half_error_line", "238");
        if let Some(path) = engine::path_value(self.dirs) {
            cmd.env("PATH", path);
        }
        cmd
    }

    fn run(&self, mut cmd: Command, name: &str, ran: &mut Ran) {
        match run::run(&mut cmd, self.deadline) {
            Ok(out) => {
                ran.console = format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                ran.timed_out = out.timed_out;
                ran.code = out.code;
            }
            Err(e) => {
                ran.failed_to_start = Some(format!("{name} couldn't be started: {e}"));
                ran.code = None;
            }
        }
    }

    /// Latexmk and Tectonic run the TeX program as often as the document needs by themselves.
    fn once(&self, plan: &Plan, args: Vec<std::ffi::OsString>) -> Ran {
        let mut ran = Ran::default();
        let mut cmd = self.command(&plan.engine_path, &self.source.dir);
        cmd.args(args);
        self.run(cmd, plan.engine, &mut ran);
        ran
    }

    /// A TeX program run directly: once, then BibTeX when the document has a bibliography, then again for
    /// as long as TeX asks to be (labels and citations settle in a run or two). An error stops it.
    fn passes(&self, plan: &Plan, installed: &Installed, log: &Path) -> Ran {
        let mut ran = Ran::default();
        let mut bibtex_ran = false;
        for pass in 1..=MAX_PASSES {
            let mut cmd = self.command(&plan.engine_path, &self.source.dir);
            cmd.args(engine::program_args(self.out, &self.source.name));
            self.run(cmd, plan.engine, &mut ran);
            if ran.timed_out || ran.failed_to_start.is_some() || ran.code != Some(0) {
                break;
            }
            if pass == MAX_PASSES {
                break;
            }
            let aux = self.out.join(format!("{}.aux", self.source.stem));
            if !bibtex_ran
                && has_bibliography(&aux)
                && let Some(bibtex) = &installed.bibtex
            {
                bibtex_ran = true;
                if self.bibtex(bibtex) {
                    ran.timed_out = true;
                    break;
                }
                continue;
            }
            let again = read_text(log).is_some_and(|text| wants_rerun(&text, &self.source.stem));
            if !again {
                break;
            }
        }
        ran
    }

    /// Runs BibTeX in the build folder, where it writes, reading `.bib` and `.bst` files from the source
    /// folder. Its mistakes are read from its log afterwards. True when it ran out of time.
    fn bibtex(&self, bibtex: &Path) -> bool {
        let mut cmd = self.command(bibtex, self.out);
        let separator = if cfg!(windows) { ";" } else { ":" };
        for var in ["BIBINPUTS", "BSTINPUTS"] {
            // An empty last entry keeps TeX's own folders in the search.
            let mut value = self.source.dir.as_os_str().to_os_string();
            value.push(separator);
            if let Some(existing) = std::env::var_os(var) {
                value.push(existing);
            }
            cmd.env(var, value);
        }
        let stem = &self.source.stem;
        if stem.starts_with('-') {
            cmd.arg(format!("./{stem}"));
        } else {
            cmd.arg(stem);
        }
        run::run(&mut cmd, self.deadline).is_ok_and(|out| out.timed_out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_log_keeps_its_end() {
        assert_eq!(tail("short\nlog\n"), "short\nlog\n");
        let long = format!("{}\nlast line é\n", "x".repeat(MAX_LOG_KEPT * 2));
        assert_eq!(tail(&long), "last line é\n");
        let lines: String = (0..20_000).map(|n| format!("line {n}\n")).collect();
        let kept = tail(&lines);
        assert!(kept.len() <= MAX_LOG_KEPT);
        assert!(kept.starts_with("line "));
        assert!(kept.ends_with("line 19999\n"));
        // Cut inside a character: the cut moves to the next whole one.
        let wide = "é".repeat(MAX_LOG_KEPT);
        assert!(tail(&wide).len() <= MAX_LOG_KEPT);
    }

    #[test]
    fn tex_asks_to_be_run_again() {
        let again =
            "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.";
        assert!(wants_rerun(again, "main"));
        assert!(wants_rerun("No file main.aux.", "main"));
        assert!(wants_rerun("No file main.toc.", "main"));
        assert!(!wants_rerun("No file sections/missing.tex.", "main"));
        assert!(!wants_rerun("Output written on main.pdf (1 page).", "main"));
    }

    #[test]
    fn timeouts_are_spoken() {
        assert_eq!(spoken(Duration::from_secs(120)), "two minutes");
        assert_eq!(spoken(Duration::from_secs(3)), "3 seconds");
        assert_eq!(spoken(Duration::from_millis(500)), "500 ms");
    }

    #[test]
    fn a_build_is_json_in_camel_case_with_explicit_nulls() {
        let build = Build {
            ok: false,
            engine: "latexmk".into(),
            program: "pdflatex".into(),
            duration_ms: 812,
            pdf_bytes: None,
            diagnostics: vec![Diagnostic {
                severity: Severity::Error,
                message: "Undefined control sequence \\foo.".into(),
                file: Some("paper/main.tex".into()),
                line: Some(12),
            }],
            log: "log".into(),
            timed_out: false,
        };
        assert_eq!(
            serde_json::to_value(&build).unwrap(),
            serde_json::json!({
                "ok": false,
                "engine": "latexmk",
                "program": "pdflatex",
                "durationMs": 812,
                "pdfBytes": null,
                "diagnostics": [{
                    "severity": "error",
                    "message": "Undefined control sequence \\foo.",
                    "file": "paper/main.tex",
                    "line": 12
                }],
                "log": "log",
                "timedOut": false
            })
        );
        let engine = Engine {
            id: "tectonic".into(),
            label: "Tectonic".into(),
            version: None,
        };
        assert_eq!(
            serde_json::to_value(&engine).unwrap(),
            serde_json::json!({ "id": "tectonic", "label": "Tectonic", "version": null })
        );
        let warning = Diagnostic {
            severity: Severity::Warning,
            message: "m".into(),
            file: None,
            line: None,
        };
        assert_eq!(
            serde_json::to_value(&warning).unwrap(),
            serde_json::json!({ "severity": "warning", "message": "m", "file": null, "line": null })
        );
    }
}
