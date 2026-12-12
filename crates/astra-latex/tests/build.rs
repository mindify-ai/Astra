//! Builds real documents with the TeX engines on this machine. Machines without TeX (CI) skip these: each
//! test returns early, saying so, when the engine it needs isn't installed.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use astra_latex::{Build, Diagnostic, Options, Severity, build_dir, compile, compile_with, pdf};

/// A scratch folder holding `repo/` (the repository) and room beside it; removed on drop with its builds.
struct Tmp {
    dir: PathBuf,
    built: std::cell::RefCell<Vec<String>>,
}

impl Tmp {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "astra-latex-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join("repo")).unwrap();
        Tmp {
            dir: dir.canonicalize().unwrap(),
            built: Default::default(),
        }
    }

    fn root(&self) -> String {
        self.dir.join("repo").to_string_lossy().into_owned()
    }

    fn write(&self, path: &str, text: &str) {
        let file = self.dir.join("repo").join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn build(&self, path: &str, engine: &str) -> Build {
        self.built.borrow_mut().push(path.to_string());
        compile(&self.root(), path, Some(engine)).unwrap()
    }

    /// Every file and folder in the repository, with file sizes.
    fn listing(&self) -> Vec<String> {
        fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                let rel = path
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                if path.is_dir() {
                    out.push(format!("{rel}/"));
                    walk(&path, base, out);
                } else {
                    out.push(format!("{rel} ({} bytes)", entry.metadata().unwrap().len()));
                }
            }
        }
        let root = self.dir.join("repo");
        let mut out = Vec::new();
        walk(&root, &root, &mut out);
        out.sort();
        out
    }
}

impl Drop for Tmp {
    fn drop(&mut self) {
        for path in self.built.borrow().iter() {
            if let Ok(dir) = build_dir(&self.root(), path) {
                let _ = fs::remove_dir_all(dir);
            }
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// The engines to test with: latexmk and pdflatex run directly, whichever are installed.
fn engines(test: &str) -> Vec<&'static str> {
    let installed = astra_latex::engines();
    let found: Vec<&'static str> = ["latexmk", "pdflatex"]
        .into_iter()
        .filter(|id| installed.iter().any(|e| e.id == *id))
        .collect();
    if found.is_empty() {
        eprintln!("skipping {test}: no TeX engine is installed on this machine");
    }
    found
}

fn errors(build: &Build) -> Vec<&Diagnostic> {
    build
        .diagnostics
        .iter()
        .filter(|d| d.severity == Severity::Error)
        .collect()
}

const ARTICLE: &str = "\\documentclass{article}\n\\begin{document}\n\\section{Hello}\\label{sec:hello}\nSection~\\ref{sec:hello} says hello.\n\\end{document}\n";

#[test]
fn a_good_document_becomes_a_pdf_outside_the_repository() {
    for engine in engines("a_good_document_becomes_a_pdf_outside_the_repository") {
        let tmp = Tmp::new("good");
        tmp.write("paper/main.tex", ARTICLE);
        let before = tmp.listing();
        let build = tmp.build("paper/main.tex", engine);
        assert!(build.ok, "{engine}: {build:#?}");
        assert_eq!(build.engine, engine);
        assert_eq!(build.program, "pdflatex");
        assert!(!build.timed_out);
        assert_eq!(build.diagnostics, vec![], "{engine}");
        assert!(
            build.log.contains("Output written on"),
            "{engine}: {}",
            build.log
        );
        let bytes = pdf(&tmp.root(), "paper/main.tex").unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert_eq!(build.pdf_bytes, Some(bytes.len() as u64));
        // Nothing was written into the repository: the build has a folder of its own.
        assert_eq!(tmp.listing(), before, "{engine}");
        let out = build_dir(&tmp.root(), "paper/main.tex").unwrap();
        assert!(out.join("main.pdf").is_file());
        assert!(!out.starts_with(&tmp.dir));
    }
}

#[test]
fn inputs_citations_and_references_resolve() {
    for engine in engines("inputs_citations_and_references_resolve") {
        let tmp = Tmp::new("bib");
        tmp.write(
            "paper/main.tex",
            "\\documentclass{article}\n\\begin{document}\n\\tableofcontents\n\\section{Intro}\\label{sec:intro}\n\\input{sections/intro}\n\\include{chapters/one}\nSee \\cite{knuth84} and Section~\\ref{sec:intro}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n",
        );
        tmp.write("paper/sections/intro.tex", "Hello from the introduction.\n");
        tmp.write(
            "paper/chapters/one.tex",
            "\\section{One}\\label{sec:one}\nChapter one, see~\\ref{sec:intro}.\n",
        );
        tmp.write(
            "paper/refs.bib",
            "@book{knuth84,\n  author = {Donald E. Knuth},\n  title = {The {\\TeX}book},\n  year = {1984},\n  publisher = {Addison-Wesley}\n}\n",
        );
        let before = tmp.listing();
        let build = tmp.build("paper/main.tex", engine);
        assert!(build.ok, "{engine}: {build:#?}");
        // No undefined citation or reference is left once the build has settled.
        assert_eq!(build.diagnostics, vec![], "{engine}");
        assert!(!build.log.contains("undefined"), "{engine}: {}", build.log);
        assert_eq!(tmp.listing(), before, "{engine}");
        let out = build_dir(&tmp.root(), "paper/main.tex").unwrap();
        assert!(out.join("main.bbl").is_file(), "{engine}");
        assert!(out.join("chapters/one.aux").is_file(), "{engine}");
    }
}

#[test]
fn an_error_points_at_its_file_and_line_and_a_fix_builds_cleanly() {
    for engine in engines("an_error_points_at_its_file_and_line_and_a_fix_builds_cleanly") {
        let tmp = Tmp::new("error");
        tmp.write(
            "paper/main.tex",
            "\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\nSee \\ref{nowhere}.\n\\end{document}\n",
        );
        tmp.write(
            "paper/sections/intro.tex",
            "Hello.\n\nSome \\undefinedthing here.\n",
        );
        let build = tmp.build("paper/main.tex", engine);
        assert_eq!(
            errors(&build),
            vec![&Diagnostic {
                severity: Severity::Error,
                message: "Undefined control sequence \\undefinedthing.".into(),
                file: Some("paper/sections/intro.tex".into()),
                line: Some(3),
            }],
            "{engine}: {build:#?}"
        );
        // TeX carries on past the error, so there is still a PDF to show.
        assert!(build.ok, "{engine}");
        assert!(
            build.diagnostics.contains(&Diagnostic {
                severity: Severity::Warning,
                message: "Reference `nowhere' on page 1 undefined.".into(),
                file: Some("paper/main.tex".into()),
                line: Some(4),
            }),
            "{engine}: {build:#?}"
        );

        // Building again without a change says the same.
        let again = tmp.build("paper/main.tex", engine);
        assert_eq!(errors(&again), errors(&build), "{engine}");
        assert!(again.ok, "{engine}");

        tmp.write("paper/sections/intro.tex", "Hello. Fixed.\n");
        tmp.write(
            "paper/main.tex",
            "\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\nSee nothing.\n\\end{document}\n",
        );
        let fixed = tmp.build("paper/main.tex", engine);
        assert!(fixed.ok, "{engine}: {fixed:#?}");
        assert_eq!(fixed.diagnostics, vec![], "{engine}");
    }
}

#[test]
fn a_fatal_error_leaves_no_pdf_not_even_the_last_good_one() {
    for engine in engines("a_fatal_error_leaves_no_pdf_not_even_the_last_good_one") {
        let tmp = Tmp::new("fatal");
        tmp.write("main.tex", ARTICLE);
        assert!(tmp.build("main.tex", engine).ok, "{engine}");
        assert!(pdf(&tmp.root(), "main.tex").is_ok());

        tmp.write(
            "main.tex",
            "\\documentclass{article}\n\\begin{document}\nText.\n\\input{no-such-file}\n\\end{document}\n",
        );
        let build = tmp.build("main.tex", engine);
        assert!(!build.ok, "{engine}: {build:#?}");
        assert_eq!(build.pdf_bytes, None);
        assert_eq!(
            errors(&build),
            vec![&Diagnostic {
                severity: Severity::Error,
                message: "File `no-such-file.tex' not found.".into(),
                file: Some("main.tex".into()),
                line: Some(4),
            }],
            "{engine}: {build:#?}"
        );
        assert_eq!(
            pdf(&tmp.root(), "main.tex").unwrap_err(),
            "main.tex has no compiled PDF yet."
        );
    }
}

#[test]
fn a_mistake_in_the_bib_file_is_reported() {
    for engine in engines("a_mistake_in_the_bib_file_is_reported") {
        let tmp = Tmp::new("badbib");
        tmp.write(
            "main.tex",
            "\\documentclass{article}\n\\begin{document}\nSee \\cite{knuth84} and \\cite{missing2020}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n",
        );
        tmp.write(
            "refs.bib",
            "@book{knuth84,\n  author = {Donald E. Knuth},\n  title = {The TeXbook}\n  year = {1984}\n}\n",
        );
        let build = tmp.build("main.tex", engine);
        let bib_error = build
            .diagnostics
            .iter()
            .find(|d| d.severity == Severity::Error && d.file.as_deref() == Some("refs.bib"));
        assert!(
            bib_error.is_some_and(
                |d| d.message.starts_with("BibTeX: I was expecting") && d.line == Some(4)
            ),
            "{engine}: {build:#?}"
        );
        assert!(
            build
                .diagnostics
                .iter()
                .any(|d| d.severity == Severity::Warning
                    && d.message == "BibTeX: I didn't find a database entry for \"missing2020\""),
            "{engine}: {build:#?}"
        );
    }
}

#[test]
fn a_document_cannot_run_commands_or_write_into_the_repository() {
    for engine in engines("a_document_cannot_run_commands_or_write_into_the_repository") {
        let tmp = Tmp::new("escape");
        let marker = tmp.dir.join("SHELL_RAN");
        let outside = tmp.dir.join("WRITTEN_OUTSIDE");
        tmp.write(
            "paper/main.tex",
            &format!(
                "\\documentclass{{article}}\n\\begin{{document}}\nQuiet.\n\\immediate\\write18{{touch {marker}}}\n\\newwrite\\file\n\\immediate\\openout\\file=planted.txt\n\\immediate\\write\\file{{x}}\n\\immediate\\closeout\\file\n\\immediate\\openout\\file={outside}\n\\immediate\\write\\file{{x}}\n\\immediate\\closeout\\file\n\\immediate\\openout\\file=../planted-above.txt\n\\immediate\\write\\file{{x}}\n\\immediate\\closeout\\file\n\\end{{document}}\n",
                marker = marker.display(),
                outside = outside.display(),
            ),
        );
        // A latexmkrc is Perl that latexmk would run before it reads a single line of TeX.
        let rc_marker = tmp.dir.join("RC_RAN");
        let rc = format!("system('touch {}');\n", rc_marker.display());
        tmp.write("paper/latexmkrc", &rc);
        tmp.write("paper/.latexmkrc", &rc);
        let before = tmp.listing();
        let build = tmp.build("paper/main.tex", engine);
        assert!(!marker.exists(), "{engine}: \\write18 ran");
        assert!(!rc_marker.exists(), "{engine}: latexmkrc ran");
        assert!(
            !outside.exists(),
            "{engine}: wrote outside the build folder"
        );
        assert!(!tmp.dir.join("repo/planted-above.txt").exists(), "{engine}");
        assert_eq!(tmp.listing(), before, "{engine}: {build:#?}");
    }
}

#[test]
fn lualatex_is_not_run_because_a_document_asks_for_it() {
    if engines("lualatex_is_not_run_because_a_document_asks_for_it").is_empty() {
        return;
    }
    let tmp = Tmp::new("lua");
    let marker = tmp.dir.join("LUA_WROTE");
    tmp.write(
        "main.tex",
        &format!(
            "% !TEX program = lualatex\n\\documentclass{{article}}\n\\begin{{document}}\n\\directlua{{io.open(\"{}\", \"w\"):close()}}\nText.\n\\end{{document}}\n",
            marker.display()
        ),
    );
    let build = compile(&tmp.root(), "main.tex", None).unwrap();
    assert!(!build.ok);
    assert_eq!(build.program, "lualatex");
    assert_eq!(build.diagnostics.len(), 1);
    assert!(
        build.diagnostics[0]
            .message
            .starts_with("This document asks for LuaLaTeX")
    );
    let by_name = compile(&tmp.root(), "main.tex", Some("latexmk")).unwrap();
    assert!(!by_name.ok);
    assert!(!marker.exists());
}

#[test]
fn a_build_that_never_ends_is_stopped() {
    for engine in engines("a_build_that_never_ends_is_stopped") {
        let tmp = Tmp::new("loop");
        tmp.write(
            "main.tex",
            "\\documentclass{article}\n\\begin{document}\n\\def\\spin{\\spin}\\spin\n\\end{document}\n",
        );
        tmp.built.borrow_mut().push("main.tex".into());
        let options = Options {
            timeout: Duration::from_secs(3),
            dirs: None,
        };
        let started = std::time::Instant::now();
        let build = compile_with(&tmp.root(), "main.tex", Some(engine), &options).unwrap();
        assert!(build.timed_out, "{engine}: {build:#?}");
        assert!(!build.ok);
        assert!(started.elapsed() < Duration::from_secs(30), "{engine}");
        assert!(
            build.diagnostics.iter().any(|d| d.severity == Severity::Error
                && d.message == "The build was stopped after 3 seconds: the document never finished compiling."),
            "{engine}: {build:#?}"
        );
        // Nothing the build started is still running.
        #[cfg(target_os = "linux")]
        {
            let out = build_dir(&tmp.root(), "main.tex").unwrap();
            let needle = out.to_string_lossy().into_owned();
            std::thread::sleep(Duration::from_millis(200));
            let left: Vec<String> = fs::read_dir("/proc")
                .unwrap()
                .flatten()
                .filter_map(|e| fs::read(e.path().join("cmdline")).ok())
                .map(|c| String::from_utf8_lossy(&c).replace('\0', " "))
                .filter(|c| c.contains(&needle))
                .collect();
            assert_eq!(left, Vec::<String>::new(), "{engine}");
        }
    }
}

#[test]
fn a_name_with_a_space_or_a_leading_dash_builds() {
    for engine in engines("a_name_with_a_space_or_a_leading_dash_builds") {
        let tmp = Tmp::new("names");
        tmp.write("my paper/first draft.tex", ARTICLE);
        let build = tmp.build("my paper/first draft.tex", engine);
        assert!(build.ok, "{engine}: {build:#?}");
        assert!(
            pdf(&tmp.root(), "my paper/first draft.tex")
                .unwrap()
                .starts_with(b"%PDF")
        );
        // Not read as an option that turns shell escape on.
        tmp.write("-shell-escape.tex", ARTICLE);
        let build = tmp.build("-shell-escape.tex", engine);
        assert!(build.ok, "{engine}: {build:#?}");
    }
}

#[test]
fn paths_outside_the_repository_are_never_compiled() {
    let tmp = Tmp::new("confine");
    fs::write(tmp.dir.join("outside.tex"), ARTICLE).unwrap();
    tmp.write("notes.md", "# notes\n");
    let root = tmp.root();
    assert!(compile(&root, "../outside.tex", None).is_err());
    assert!(compile(&root, &tmp.dir.join("outside.tex").to_string_lossy(), None).is_err());
    assert!(compile(&root, "notes.md", None).is_err());
    assert!(compile(&root, "missing.tex", None).is_err());
    assert!(pdf(&root, "../outside.tex").is_err());
    assert!(build_dir(&root, "../outside.tex").is_err());
}

#[test]
fn a_machine_without_tex_says_so() {
    let tmp = Tmp::new("none");
    tmp.write("main.tex", ARTICLE);
    let empty = tmp.dir.join("empty-bin");
    fs::create_dir_all(&empty).unwrap();
    let options = Options {
        timeout: Duration::from_secs(5),
        dirs: Some(vec![empty]),
    };
    assert_eq!(
        compile_with(&tmp.root(), "main.tex", None, &options).unwrap_err(),
        "No TeX engine was found on this machine. Install TeX Live, MacTeX, MiKTeX or Tectonic, then compile again."
    );
    assert_eq!(
        pdf(&tmp.root(), "main.tex").unwrap_err(),
        "main.tex has no compiled PDF yet."
    );
}
