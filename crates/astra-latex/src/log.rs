//! Reads what the engines write (TeX's log, BibTeX's, Tectonic's messages) into diagnostics: what went
//! wrong, in which file of the repository, on which line.

use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;

use crate::paths::repo_relative;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Error,
    Warning,
}

/// One thing the engine said about the document.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub severity: Severity,
    pub message: String,
    /// The file it is about, relative to the repository with `/` separators. `None` when the engine didn't
    /// say, or the file is outside the repository (a package's own file); the message then names it.
    pub file: Option<String>,
    /// The line in `file`, from 1. With no `file`, a line is in the file that was compiled.
    pub line: Option<u32>,
}

/// The most diagnostics one build reports.
const MAX_DIAGNOSTICS: usize = 200;

struct Collector<'a> {
    root: &'a Path,
    cwd: &'a Path,
    out: Vec<Diagnostic>,
    seen: HashSet<Diagnostic>,
}

impl<'a> Collector<'a> {
    fn new(root: &'a Path, cwd: &'a Path) -> Self {
        Collector {
            root,
            cwd,
            out: Vec::new(),
            seen: HashSet::new(),
        }
    }

    /// Adds a diagnostic once. `file` is the name as the log has it.
    fn push(&mut self, severity: Severity, message: &str, file: Option<&str>, line: Option<u32>) {
        let mut message = message.trim().to_string();
        if message.is_empty() {
            return;
        }
        let (file, line) = match file {
            None => (None, line),
            Some(name) => match repo_relative(name, self.root, self.cwd) {
                Some(rel) => (Some(rel), line),
                None => {
                    // A line number in a file the editor can't open would point at the wrong file.
                    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
                    message = format!("{message} (in {base})");
                    (None, None)
                }
            },
        };
        let d = Diagnostic {
            severity,
            message,
            file,
            line,
        };
        if self.seen.insert(d.clone()) {
            self.out.push(d);
        }
    }

    fn finish(mut self) -> Vec<Diagnostic> {
        // "Emergency stop." only says that the error before it was fatal.
        let other_errors = self
            .out
            .iter()
            .any(|d| d.severity == Severity::Error && !is_emergency_stop(&d.message));
        if other_errors {
            self.out.retain(|d| !is_emergency_stop(&d.message));
        }
        self.out.truncate(MAX_DIAGNOSTICS);
        self.out
    }
}

fn is_emergency_stop(message: &str) -> bool {
    message.starts_with("Emergency stop")
}

const SOURCE_EXTENSIONS: &[&str] = &[
    "tex", "ltx", "latex", "sty", "cls", "bbl", "aux", "toc", "def", "cfg", "fd", "clo", "bib",
];

fn extension(name: &str) -> Option<&str> {
    let base = name.rsplit(['/', '\\']).next()?;
    let (stem, ext) = base.rsplit_once('.')?;
    let known = !stem.is_empty()
        && (1..=8).contains(&ext.len())
        && ext.chars().all(|c| c.is_ascii_alphanumeric());
    known.then_some(ext)
}

fn has_path_prefix(name: &str) -> bool {
    let bytes = name.as_bytes();
    name.starts_with("./")
        || name.starts_with("../")
        || name.starts_with('/')
        || name.starts_with(".\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\'))
}

/// Whether text after a `(` in the log is a file being opened rather than a remark in brackets.
fn looks_like_file(name: &str) -> bool {
    if has_path_prefix(name) {
        return true;
    }
    name.chars().next().is_some_and(char::is_alphanumeric)
        && extension(name).is_some_and(|e| {
            SOURCE_EXTENSIONS
                .iter()
                .any(|known| known.eq_ignore_ascii_case(e))
        })
}

/// `./sections/intro.tex:12: Undefined control sequence.`, the form `-file-line-error` gives errors.
fn file_line_error(line: &str) -> Option<(&str, u32, &str)> {
    let bytes = line.as_bytes();
    let mut from = 0;
    while let Some(at) = line[from..].find(':').map(|i| i + from) {
        from = at + 1;
        let digits = bytes[from..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digits == 0 || digits > 9 {
            continue;
        }
        let Some(message) = line[from + digits..].strip_prefix(": ") else {
            continue;
        };
        let file = &line[..at];
        // A name with a space in it must at least start like a path: prose has colons and numbers too.
        let named = if has_path_prefix(file) {
            extension(file).is_some()
        } else {
            !file.contains(char::is_whitespace) && looks_like_file(file)
        };
        if !named {
            continue;
        }
        let number = line[from..from + digits].parse().ok()?;
        return Some((file, number, message));
    }
    None
}

/// The line number of `l.12 \foo`, TeX's pointer to where it stopped, and the text it had read.
fn context_line(line: &str) -> Option<(u32, &str)> {
    let rest = line.strip_prefix("l.")?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let number = rest[..digits].parse().ok()?;
    Some((number, rest[digits..].trim()))
}

/// Whether a line starts a new message, so a search for an earlier one's context stops.
fn starts_message(line: &str) -> bool {
    line.starts_with("! ") || file_line_error(line).is_some() || warning(line).is_some()
}

/// Looks below an error for TeX's `l.N` pointer: the line, and the text TeX had read. An error that stops
/// the run is followed by `file:N: Emergency stop.` before the pointer; that gives the line just as well.
fn context_below<'a>(
    lines: &[&'a str],
    from: usize,
    reach: usize,
) -> Option<(u32, Option<&'a str>)> {
    for line in lines.iter().skip(from).take(reach) {
        if let Some((number, text)) = context_line(line) {
            return Some((number, Some(text)));
        }
        if let Some((_, number, message)) = file_line_error(line)
            && is_emergency_stop(message.trim())
        {
            return Some((number, None));
        }
        if starts_message(line) {
            return None;
        }
    }
    None
}

fn error_text(message: &str, read_so_far: Option<&str>) -> String {
    let message = message.trim();
    let message = message.strip_prefix("LaTeX Error: ").unwrap_or(message);
    // TeX stops right after the command it doesn't know: that is the last thing it had read.
    if message.starts_with("Undefined control sequence")
        && let Some(read) = read_so_far
        && let Some(at) = read.rfind('\\')
    {
        let command = read[at..].trim();
        if command.len() > 1 && !command.contains(char::is_whitespace) {
            return format!("Undefined control sequence {command}.");
        }
    }
    message.to_string()
}

/// `LaTeX Warning: …`, `Package natbib Warning: …` or `Class acmart Warning: …`: who warns (a package or
/// class, by name) and what it says.
fn warning(line: &str) -> Option<(Option<&str>, &str)> {
    if let Some(rest) = line.strip_prefix("LaTeX Warning: ") {
        return Some((None, rest));
    }
    let rest = line
        .strip_prefix("Package ")
        .or_else(|| line.strip_prefix("Class "))?;
    let (name, rest) = rest.split_once(" Warning: ")?;
    (!name.is_empty() && !name.contains(char::is_whitespace)).then_some((Some(name), rest))
}

/// Warnings that are about the build, not the document: they go away by themselves or mean nothing to fix.
fn is_noise(who: Option<&str>, text: &str) -> bool {
    who == Some("rerunfilecheck")
        || text.starts_with("There were")
        || text.contains("Rerun")
        || text.contains("rerun")
        || text.contains("may have changed")
        || text.contains("float specifier changed")
        || text.starts_with("Marginpar on page")
        || text.starts_with("Font shape")
}

/// Takes ` on input line 12.` out of a warning, giving the line.
fn input_line(text: &str) -> (String, Option<u32>) {
    const MARK: &str = " on input line ";
    let Some(at) = text.rfind(MARK) else {
        return (text.trim().to_string(), None);
    };
    let after = &text[at + MARK.len()..];
    let digits = after.bytes().take_while(u8::is_ascii_digit).count();
    let Ok(number) = after[..digits].parse::<u32>() else {
        return (text.trim().to_string(), None);
    };
    let tail = after[digits..].trim_start_matches('.').trim();
    let mut message = text[..at].trim().to_string();
    if !tail.is_empty() {
        message.push(' ');
        message.push_str(tail);
    }
    if !message.ends_with(['.', '!', '?', ':']) {
        message.push('.');
    }
    (message, Some(number))
}

/// The file name that starts `text` (what follows a `(` in the log). Names may hold spaces, so a name with
/// no extension yet is read on for a few more words.
fn opened_file(text: &str) -> Option<&str> {
    let end = text.find(['(', ')']).unwrap_or(text.len());
    let text = &text[..end];
    let first = text.split(char::is_whitespace).next()?;
    if first.is_empty() || !looks_like_file(first) {
        return None;
    }
    if extension(first).is_some() || !has_path_prefix(first) {
        return Some(first);
    }
    let mut at = first.len();
    for _ in 0..4 {
        let rest = &text[at..];
        let gap = rest.len() - rest.trim_start().len();
        let word = rest.trim_start().split(char::is_whitespace).next()?;
        if word.is_empty() {
            break;
        }
        at += gap + word.len();
        if extension(&text[..at]).is_some() {
            return Some(&text[..at]);
        }
    }
    Some(first)
}

/// Follows the log's brackets: `(` and a file name opens that file, the matching `)` closes it.
fn track_files(line: &str, stack: &mut Vec<Option<String>>) {
    let mut at = 0;
    while let Some(found) = line[at..].find(['(', ')']).map(|i| i + at) {
        at = found + 1;
        if line.as_bytes()[found] == b')' {
            stack.pop();
            continue;
        }
        match opened_file(&line[at..]) {
            Some(name) => {
                at += name.len();
                stack.push(Some(name.to_string()));
            }
            None => stack.push(None),
        }
    }
}

/// Reads a TeX log into diagnostics, in the order the log has them. `root` is the repository folder and
/// `cwd` the folder the engine ran in, both absolute; files the log names are reported relative to `root`.
/// Box warnings (overfull, underfull), font substitutions and requests to run again are left out.
pub fn parse_log(log: &str, root: &Path, cwd: &Path) -> Vec<Diagnostic> {
    let lines: Vec<&str> = log.lines().map(str::trim_end).collect();
    let mut found = Collector::new(root, cwd);
    let mut stack: Vec<Option<String>> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        if let Some((file, number, message)) = file_line_error(line) {
            if message.trim_start().starts_with("==>") {
                continue;
            }
            let read = context_below(&lines, i, 8).and_then(|(_, text)| text);
            found.push(
                Severity::Error,
                &error_text(message, read),
                Some(file),
                Some(number),
            );
            continue;
        }
        if let Some(message) = line.strip_prefix("! ") {
            let message = message.trim();
            if message.starts_with("==>") || message.is_empty() {
                continue;
            }
            let context = context_below(&lines, i, 15);
            let file = stack.iter().rev().find_map(|f| f.as_deref());
            found.push(
                Severity::Error,
                &error_text(message, context.and_then(|(_, text)| text)),
                file,
                context.map(|(number, _)| number),
            );
            continue;
        }
        if let Some((who, first)) = warning(line) {
            let mut text = first.trim().to_string();
            if let Some(name) = who {
                // A package continues its warning on lines that start with its name in brackets.
                let mark = format!("({name})");
                while let Some(more) = lines.get(i).and_then(|l| l.strip_prefix(mark.as_str())) {
                    text.push(' ');
                    text.push_str(more.trim());
                    i += 1;
                }
            }
            if is_noise(who, &text) {
                continue;
            }
            let (message, number) = input_line(&text);
            let message = match who {
                Some(name) => format!("{name}: {message}"),
                None => message,
            };
            let file = stack.iter().rev().find_map(|f| f.as_deref());
            found.push(Severity::Warning, &message, file, number);
            continue;
        }
        if let Some(name) = line
            .strip_prefix("No file ")
            .and_then(|l| l.strip_suffix('.'))
        {
            // The first run of a document has no .aux or .toc yet; a missing .tex is a mistake.
            if extension(name).is_some_and(|e| e.eq_ignore_ascii_case("tex")) {
                let file = stack.iter().rev().find_map(|f| f.as_deref());
                found.push(Severity::Warning, line, file, None);
            }
            continue;
        }
        if line.starts_with("Missing character:") {
            let file = stack.iter().rev().find_map(|f| f.as_deref());
            found.push(Severity::Warning, line, file, None);
            continue;
        }
        if line.starts_with("Overfull ") || line.starts_with("Underfull ") {
            // The paragraph's text follows, brackets and all, up to a blank line.
            let mut skipped = 0;
            while skipped < 6 && lines.get(i).is_some_and(|l| !l.is_empty()) {
                i += 1;
                skipped += 1;
            }
            continue;
        }
        if context_line(line).is_some() {
            // The rest of the source line follows, indented.
            if lines.get(i).is_some_and(|l| l.starts_with(' ')) {
                i += 1;
            }
            continue;
        }
        track_files(line, &mut stack);
    }
    found.finish()
}

/// Reads BibTeX's log (`.blg`): entries it couldn't find, and mistakes in the `.bib` files.
pub fn parse_blg(blg: &str, root: &Path, cwd: &Path) -> Vec<Diagnostic> {
    let lines: Vec<&str> = blg.lines().map(str::trim_end).collect();
    let mut found = Collector::new(root, cwd);
    for (i, line) in lines.iter().enumerate() {
        if let Some(message) = line.strip_prefix("Warning--") {
            found.push(Severity::Warning, &format!("BibTeX: {message}"), None, None);
        } else if let Some(at) = line.find("---line ") {
            // "I was expecting a `,' or a `}'---line 5 of file refs.bib"; some messages sit on the line above.
            let Some((number, file)) = line[at + "---line ".len()..].split_once(" of file ") else {
                continue;
            };
            let before = line[..at].trim();
            let message = if before.is_empty() {
                lines[..i]
                    .iter()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .copied()
                    .unwrap_or("BibTeX found a mistake")
            } else {
                before
            };
            found.push(
                Severity::Error,
                &format!("BibTeX: {message}"),
                Some(file.trim()),
                number.trim().parse().ok(),
            );
        } else if let Some((message, _)) = line.split_once("---while reading file ") {
            found.push(Severity::Error, &format!("BibTeX: {message}"), None, None);
        }
    }
    found.finish()
}

/// Reads what Tectonic prints: `error: main.tex:3: Undefined control sequence`, `warning: …`.
pub fn parse_tectonic(output: &str, root: &Path, cwd: &Path) -> Vec<Diagnostic> {
    let mut found = Collector::new(root, cwd);
    for line in output.lines().map(str::trim) {
        let (severity, rest) = if let Some(rest) = line.strip_prefix("error: ") {
            (Severity::Error, rest)
        } else if let Some(rest) = line.strip_prefix("warning: ") {
            (Severity::Warning, rest)
        } else {
            continue;
        };
        if severity == Severity::Warning
            && (rest.contains("Overfull") || rest.contains("Underfull") || is_noise(None, rest))
        {
            continue;
        }
        match file_line_error(rest) {
            Some((file, number, message)) => {
                found.push(severity, message, Some(file), Some(number))
            }
            None => found.push(severity, rest, None, None),
        }
    }
    found.finish()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn parse(log: &str) -> Vec<Diagnostic> {
        parse_log(log, Path::new("/work/repo"), Path::new("/work/repo/paper"))
    }

    fn diag(
        severity: Severity,
        message: &str,
        file: Option<&str>,
        line: Option<u32>,
    ) -> Diagnostic {
        Diagnostic {
            severity,
            message: message.to_string(),
            file: file.map(str::to_string),
            line,
        }
    }
    use Severity::{Error, Warning};

    #[test]
    fn file_line_errors_carry_their_file_and_line() {
        let log = "\
(./main.tex
LaTeX2e <2023-11-01> patch level 1
(/usr/share/texlive/texmf-dist/tex/latex/base/article.cls
Document Class: article 2023/05/17 v1.4n Standard LaTeX document class
(/usr/share/texlive/texmf-dist/tex/latex/base/size10.clo)) (./sections/intro.tex
./sections/intro.tex:3: Undefined control sequence.
l.3 Some \\undefinedthing
                         here.
The control sequence at the end of the top line
of your error message was never \\def'ed.

) [1{/var/lib/texmf/fonts/map/pdftex/updmap/pdftex.map}] (./main.aux) )
";
        assert_eq!(
            parse(log),
            vec![diag(
                Error,
                "Undefined control sequence \\undefinedthing.",
                Some("paper/sections/intro.tex"),
                Some(3)
            )]
        );
    }

    #[test]
    fn latex_errors_lose_their_prefix() {
        let log = "\
./main.tex:5: LaTeX Error: Environment foo undefined.

See the LaTeX manual or LaTeX Companion for explanation.
Type  H <return>  for immediate help.
 ...

l.5 \\begin{foo}

./main.tex:9: LaTeX Error: File `missing.sty' not found.
./main.tex:12: Package pdftex.def Error: File `figures/plot.png' not found: using draft setting.
./main.tex:14: Emergency stop.
!  ==> Fatal error occurred, no output PDF file produced!
";
        assert_eq!(
            parse(log),
            vec![
                diag(
                    Error,
                    "Environment foo undefined.",
                    Some("paper/main.tex"),
                    Some(5)
                ),
                diag(
                    Error,
                    "File `missing.sty' not found.",
                    Some("paper/main.tex"),
                    Some(9)
                ),
                diag(
                    Error,
                    "Package pdftex.def Error: File `figures/plot.png' not found: using draft setting.",
                    Some("paper/main.tex"),
                    Some(12)
                ),
            ]
        );
    }

    #[test]
    fn classic_errors_take_the_file_from_the_brackets_and_the_line_from_the_pointer() {
        let log = "\
(./main.tex (./sections/method.tex
! Undefined control sequence.
l.7 We use \\adamw
                  to train.
! LaTeX Error: Missing \\begin{document}.

See the LaTeX manual or LaTeX Companion for explanation.
l.9 T
     ext
) (./main.aux)
Runaway argument?
{Results
! File ended while scanning use of \\section.
<inserted text>
                \\par
<*> ./main.tex

! Emergency stop.
<*> ./main.tex

";
        assert_eq!(
            parse(log),
            vec![
                diag(
                    Error,
                    "Undefined control sequence \\adamw.",
                    Some("paper/sections/method.tex"),
                    Some(7)
                ),
                diag(
                    Error,
                    "Missing \\begin{document}.",
                    Some("paper/sections/method.tex"),
                    Some(9)
                ),
                diag(
                    Error,
                    "File ended while scanning use of \\section.",
                    Some("paper/main.tex"),
                    None
                ),
            ]
        );
    }

    #[test]
    fn a_missing_input_takes_its_line_from_the_emergency_stop() {
        let log = "\
(./main.tex

! LaTeX Error: File `no-such-file.tex' not found.

Type X to quit or <RETURN> to proceed,
or enter new name. (Default extension: tex)

Enter file name: 
./main.tex:4: Emergency stop.
<read *> 
         
l.4 \\input{no-such-file}
                        ^^M
*** (cannot \\read from terminal in nonstop modes)

./main.tex:4:  ==> Fatal error occurred, no output PDF file produced!
";
        assert_eq!(
            parse(log),
            vec![diag(
                Error,
                "File `no-such-file.tex' not found.",
                Some("paper/main.tex"),
                Some(4)
            )]
        );
    }

    #[test]
    fn an_emergency_stop_alone_is_reported() {
        let log = "(./main.tex\n! Emergency stop.\n<*> ./main.tex\n";
        assert_eq!(
            parse(log),
            vec![diag(Error, "Emergency stop.", Some("paper/main.tex"), None)]
        );
    }

    #[test]
    fn warnings_carry_their_line_and_the_file_being_read() {
        let log = "\
(./main.tex (./sections/intro.tex

LaTeX Warning: Reference `sec:method' on page 1 undefined on input line 4.


LaTeX Warning: Citation `vaswani2017' on page 1 undefined on input line 6.

) (./sections/related work.tex

Package natbib Warning: Citation `kingma2015' on page 2 undefined on input line 2.

)

Package hyperref Warning: Token not allowed in a PDF string (Unicode):
(hyperref)                removing `math shift' on input line 31.

Class acmart Warning: A possible image without description on input line 40.

LaTeX Warning: Label `eq:loss' multiply defined.

No file sections/appendix.tex.
No file main.toc.
Missing character: There is no é in font cmr10!
)
";
        assert_eq!(
            parse(log),
            vec![
                diag(
                    Warning,
                    "Reference `sec:method' on page 1 undefined.",
                    Some("paper/sections/intro.tex"),
                    Some(4)
                ),
                diag(
                    Warning,
                    "Citation `vaswani2017' on page 1 undefined.",
                    Some("paper/sections/intro.tex"),
                    Some(6)
                ),
                diag(
                    Warning,
                    "natbib: Citation `kingma2015' on page 2 undefined.",
                    Some("paper/sections/related work.tex"),
                    Some(2)
                ),
                diag(
                    Warning,
                    "hyperref: Token not allowed in a PDF string (Unicode): removing `math shift'.",
                    Some("paper/main.tex"),
                    Some(31)
                ),
                diag(
                    Warning,
                    "acmart: A possible image without description.",
                    Some("paper/main.tex"),
                    Some(40)
                ),
                diag(
                    Warning,
                    "Label `eq:loss' multiply defined.",
                    Some("paper/main.tex"),
                    None
                ),
                diag(
                    Warning,
                    "No file sections/appendix.tex.",
                    Some("paper/main.tex"),
                    None
                ),
                diag(
                    Warning,
                    "Missing character: There is no é in font cmr10!",
                    Some("paper/main.tex"),
                    None
                ),
            ]
        );
    }

    #[test]
    fn box_font_and_rerun_noise_is_left_out() {
        let log = "\
(./main.tex
Overfull \\hbox (15.0pt too wide) in paragraph at lines 12--14
[]\\OT1/cmr/m/n/10 A very long line (with an unbalanced bracket
 []

Underfull \\vbox (badness 10000) has occurred while \\output is active []

LaTeX Font Warning: Font shape `OT1/cmr/m/sc' in size <7> not available
(Font)              size <8> substituted on input line 20.

LaTeX Warning: There were undefined references.

LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.

Package natbib Warning: Citation(s) may have changed.
(natbib)                Rerun to get citations correct.

Package rerunfilecheck Warning: File `main.out' has changed.
(rerunfilecheck)                Rerun to get outlines right

LaTeX Warning: `h' float specifier changed to `ht'.

LaTeX Warning: Unused global option(s):
)
";
        assert_eq!(
            parse(log),
            vec![diag(
                Warning,
                "Unused global option(s):",
                Some("paper/main.tex"),
                None
            )]
        );
    }

    #[test]
    fn a_problem_in_a_file_outside_the_repository_names_it_and_drops_the_line() {
        let log = "\
(./main.tex (/usr/share/texlive/texmf-dist/tex/latex/foo/foo.sty
/usr/share/texlive/texmf-dist/tex/latex/foo/foo.sty:40: Undefined control sequence.
l.40 \\oops

Package foo Warning: Something is deprecated on input line 41.

))
";
        assert_eq!(
            parse(log),
            vec![
                diag(
                    Error,
                    "Undefined control sequence \\oops. (in foo.sty)",
                    None,
                    None
                ),
                diag(
                    Warning,
                    "foo: Something is deprecated. (in foo.sty)",
                    None,
                    None
                ),
            ]
        );
    }

    #[test]
    fn the_same_message_is_reported_once_and_the_list_is_capped() {
        let twice = "./main.tex:3: Undefined control sequence.\nl.3 \\x\n".repeat(2);
        assert_eq!(parse(&twice).len(), 1);
        let many: String = (1..=500)
            .map(|n| format!("./main.tex:{n}: Missing $ inserted.\n"))
            .collect();
        let found = parse(&many);
        assert_eq!(found.len(), MAX_DIAGNOSTICS);
        assert_eq!(found[0].line, Some(1));
        assert_eq!(found[199].line, Some(200));
    }

    #[test]
    fn lines_that_only_look_like_errors_are_not() {
        let log = "\
(./main.tex
Output written on /tmp/build/main.pdf (1 page, 36741 bytes).
Transcript written on /tmp/build/main.log.
 12:30: not a file
See http://example.org:80: a link
)
";
        assert!(parse(log).is_empty());
        assert_eq!(
            file_line_error("C:\\work\\main.tex:12: Missing $ inserted."),
            Some(("C:\\work\\main.tex", 12, "Missing $ inserted."))
        );
        assert_eq!(
            file_line_error("./my paper.tex:3: x"),
            Some(("./my paper.tex", 3, "x"))
        );
        assert_eq!(file_line_error("no colon here"), None);
    }

    #[test]
    fn bibtex_mistakes_point_into_the_bib_file() {
        let blg = "\
This is BibTeX, Version 0.99d (TeX Live 2023/Debian)
The top-level auxiliary file: main.aux
The style file: plain.bst
Database file #1: refs.bib
I was expecting a `,' or a `}'---line 5 of file refs.bib
 :
 : year = 1984
(Error may have been on previous line)
I'm skipping whatever remains of this entry
Warning--I didn't find a database entry for \"missing2020\"
Warning--empty year in knuth84
(There was 1 error message)
";
        assert_eq!(
            parse_blg(blg, Path::new("/work/repo"), Path::new("/work/repo/paper")),
            vec![
                diag(
                    Error,
                    "BibTeX: I was expecting a `,' or a `}'",
                    Some("paper/refs.bib"),
                    Some(5)
                ),
                diag(
                    Warning,
                    "BibTeX: I didn't find a database entry for \"missing2020\"",
                    None,
                    None
                ),
                diag(Warning, "BibTeX: empty year in knuth84", None, None),
            ]
        );
        let missing = "I couldn't open database file nope.bib\n---line 4 of file /tmp/build/main.aux\n : \\bibdata{nope\n :               }\nI found no database files---while reading file /tmp/build/main.aux\n";
        assert_eq!(
            parse_blg(
                missing,
                Path::new("/work/repo"),
                Path::new("/work/repo/paper")
            ),
            vec![
                diag(
                    Error,
                    "BibTeX: I couldn't open database file nope.bib (in main.aux)",
                    None,
                    None
                ),
                diag(Error, "BibTeX: I found no database files", None, None),
            ]
        );
    }

    #[test]
    fn tectonic_messages_are_read() {
        let output = "\
note: Running TeX ...
error: main.tex:3: Undefined control sequence
warning: sections/intro.tex:8: Reference `x' on page 1 undefined
warning: main.tex:10: Overfull \\hbox (3.2pt too wide) in paragraph at lines 10--11
error: halted on potentially-recoverable error as specified
";
        assert_eq!(
            parse_tectonic(
                output,
                Path::new("/work/repo"),
                Path::new("/work/repo/paper")
            ),
            vec![
                diag(
                    Error,
                    "Undefined control sequence",
                    Some("paper/main.tex"),
                    Some(3)
                ),
                diag(
                    Warning,
                    "Reference `x' on page 1 undefined",
                    Some("paper/sections/intro.tex"),
                    Some(8)
                ),
                diag(
                    Error,
                    "halted on potentially-recoverable error as specified",
                    None,
                    None
                ),
            ]
        );
    }
}
