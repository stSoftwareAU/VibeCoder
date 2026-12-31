//! Quality-gate source checks on subprocess spawns: the `gh` chokepoint,
//! the `git` chokepoint (Issue #1214) and the explicit spawn timeout
//! (Issue #4248).
//!
//! `spawn-check <gh|git|timeout> <repo-root> <rel-dir>...` scans directories.
//! `spawn-check <gh|git|timeout> --stdin <repo-rel-path>` scans one file's text,
//! with no allow-list or exemption; it goes when the TypeScript tests move here.
//!
//! All matching is hand-written and linear in the size of the file.

use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Read};
use std::path::Path;

use crate::stale_workdir::json;

/// One check: what it guards and who is excused. An excused module is listed
/// with its reason, and is never a licence to spawn the binary directly.
struct Check {
    name: &'static str,
    /// Skip `*_test.ts`: test code spawns throwaway fixtures.
    exclude_tests: bool,
    /// Modules that own the spawn, and so are not scanned at all.
    allow: &'static [&'static str],
    /// The chokepoint rules; `None` is the spawn-timeout check.
    guard: Option<Guard>,
}

struct Guard {
    binary: &'static str,
    /// A file importing this module delegates to it, so is not flagged for
    /// indirection (Issue #1378).
    module: &'static str,
    /// Flag `new Deno.Command(cmd[0]!, …)` in a file that does not delegate
    /// (Issue #1553): a pass-through runner's callers are in other modules.
    flag_argv_head: bool,
    /// Exempt from the indirection rule only; literal and wrapper spawns are
    /// still violations.
    indirect_exempt: &'static [&'static str],
    /// Exempt from the pass-through rule only.
    pass_exempt: &'static [&'static str],
}

/// `prerequisite_install_plan.ts` names `gh` and `git` as *package data* (the
/// formula a host installs, `brewFormula("gh", "gh")`), which reads as an argv
/// head. The process it spawns is the package manager, never `gh` or `git`
/// (Issues #1227, #1259): a permanent false positive, not a known gap.
const PACKAGE_DATA: &[&str] = &["worker/deno/setup/prerequisite_install_plan.ts"];

const CHECKS: &[Check] = &[
    // Every `gh` spawn goes through the write-repo allow-list and audit
    // journal of `gh_spawn.ts`.
    Check {
        name: "gh",
        exclude_tests: false,
        allow: &["worker/deno/lib/gh_spawn.ts"],
        guard: Some(Guard {
            binary: "gh",
            module: "gh_spawn.ts",
            flag_argv_head: false,
            indirect_exempt: PACKAGE_DATA,
            pass_exempt: &[],
        }),
    },
    // Every `git` spawn goes through the timeout, audit journal and
    // work-volume fault detector of `git_timeout.ts`.
    Check {
        name: "git",
        exclude_tests: true,
        allow: &["worker/deno/lib/git_timeout.ts"],
        guard: Some(Guard {
            binary: "git",
            module: "git_timeout.ts",
            flag_argv_head: true,
            indirect_exempt: PACKAGE_DATA,
            // Each builds its argv head locally from literals, so no caller
            // can make it `git`.
            pass_exempt: &[
                // Runs the gate's own tools (`deno`, `bash`, `find`) with a
                // whole-environment replacement (`clearEnv`, Issue #1098) the
                // chokepoint does not offer. Its second match is prose in this
                // check's own failure message.
                "worker/deno/lib/quality_gate.ts",
                // Spawns the repository's own quality command as the untrusted
                // user under a built environment (Issues #571, #572), which
                // `runGitCommand` would drop.
                "worker/deno/lib/quality_gate_phase.ts",
                // Runs update tools (`brew`, `claude`, `deno`, `npm`, `which`)
                // under a caller's `AbortSignal`; `gh` is delegated by name.
                "worker/deno/lib/software_updates.ts",
                // Spawns a local `timeout … bash -c <command>` argv.
                "worker/deno/commands/quality_helpers.ts",
            ],
        }),
    },
    // Every other spawn carries a `signal` or `timeoutMs`; these modules are
    // the timeout implementation. No baseline of known gaps.
    Check {
        name: "timeout",
        exclude_tests: true,
        allow: &[
            "worker/deno/lib/gh_spawn.ts",
            "worker/deno/lib/git_timeout.ts",
            "worker/deno/lib/subprocess_timeout.ts",
        ],
        guard: None,
    },
];

const SUBPROCESS_MODULE: &str = "subprocess_timeout.ts";
const COMMAND: &str = "Deno.Command";
const NEW_COMMAND: &str = "new Deno.Command";
const RUN: &str = "runWithTimeout";
// Every spawn on a line carries its text, so a long line must not be copied whole.
const MAX_TEXT_CHARS: usize = 200;

struct Violation {
    file: String,
    line: usize,
    text: String,
    kind: Option<&'static str>,
}

// --- Lexer -----------------------------------------------------------------

/// Keywords after which a `/` opens a regular expression rather than divides.
const REGEX_PRECEDING: &[&str] = &[
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "new",
    "of",
    "return",
    "throw",
    "typeof",
    "void",
    "yield",
];

/// JavaScript's `\s` and `trim` set.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn blank(out: &mut [u8], from: usize, to: usize) {
    for b in &mut out[from..to] {
        if *b != b'\n' {
            *b = b' ';
        }
    }
}

/// Two views of one source, each with every newline kept in place.
struct Lexed {
    /// Comments blanked, literals kept.
    code: String,
    /// Comments and literals blanked; code inside `${…}` is kept.
    blanked: String,
}

/// The twin of `stripComments` in `worker/deno/lib/ts_comment_strip.ts` until
/// the checks that use it move here; `worker/deno/tests/source_scan_hidden_code_6153_test.ts`
/// runs the same hidden-code sources through both.
fn lex(source: &str) -> Lexed {
    let src = source.as_bytes();
    let end = src.len();
    let mut code = src.to_vec();
    let mut blanked = src.to_vec();
    // Brace depth at which each open `${…}` interpolation closes.
    let mut interpolations: Vec<isize> = Vec::new();
    let mut depth: isize = 0;
    let mut regex_next = true;
    let mut i = 0;

    while i < end {
        let c = src[i];
        let next = src.get(i + 1).copied();
        if c == b'/' && matches!(next, Some(b'/' | b'*')) {
            let stop = if next == Some(b'/') {
                source[i..].find('\n').map_or(end, |at| i + at)
            } else {
                source[i + 2..].find("*/").map_or(end, |at| i + at + 4)
            };
            blank(&mut code, i, stop);
            blank(&mut blanked, i, stop);
            i = stop;
        } else if c == b'"' || c == b'\'' {
            let start = i;
            i += 1;
            while i < end && src[i] != c && src[i] != b'\n' {
                i += if src[i] == b'\\' { 2 } else { 1 };
            }
            if i < end && src[i] == c {
                i += 1;
            }
            blank(&mut blanked, start, i.min(end));
            regex_next = false;
        } else if c == b'`' || (c == b'}' && interpolations.last() == Some(&(depth - 1))) {
            // A template body, entered at its backtick or resumed at the `}`
            // that closes an interpolation.
            if c == b'}' {
                interpolations.pop();
                depth -= 1;
            }
            let start = i;
            i += 1;
            let mut opened = false;
            while i < end {
                if src[i] == b'\\' {
                    i += 2;
                } else if src[i] == b'`' {
                    i += 1;
                    break;
                } else if src[i] == b'$' && src.get(i + 1) == Some(&b'{') {
                    i += 2;
                    opened = true;
                    break;
                } else {
                    i += 1;
                }
            }
            blank(&mut blanked, start, i.min(end));
            if opened {
                interpolations.push(depth);
                depth += 1;
            }
            regex_next = opened;
        } else if c == b'/' {
            let start = i;
            i += 1;
            if regex_next {
                let mut in_class = false;
                while i < end && src[i] != b'\n' {
                    if src[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    let r = src[i];
                    i += 1;
                    if r == b'[' {
                        in_class = true;
                    } else if r == b']' {
                        in_class = false;
                    } else if r == b'/' && !in_class {
                        // Only a closed literal is blanked: a division misread
                        // as a regex must not hide the rest of its line.
                        blank(&mut blanked, start, i);
                        break;
                    }
                }
                regex_next = false;
            } else {
                regex_next = true;
            }
        } else if is_word(c) {
            let start = i;
            while i < end && is_word(src[i]) {
                i += 1;
            }
            regex_next = REGEX_PRECEDING.contains(&&source[start..i]);
        } else if let Some(space) = source
            .get(i..)
            .and_then(|rest| rest.chars().next())
            .filter(|c| js_space(*c))
        {
            i += space.len_utf8();
        } else {
            if c == b'{' {
                depth += 1;
            } else if c == b'}' {
                depth -= 1;
            }
            regex_next = !matches!(c, b')' | b']' | b'}');
            i += 1;
        }
    }

    // Blanking covers whole tokens, so no character is left half replaced.
    Lexed {
        code: String::from_utf8_lossy(&code).into_owned(),
        blanked: String::from_utf8_lossy(&blanked).into_owned(),
    }
}

// --- Matching --------------------------------------------------------------

fn skip(s: &str) -> &str {
    s.trim_start_matches(js_space)
}

/// One of the three quote characters.
fn quote(s: &str) -> Option<&str> {
    s.strip_prefix(['"', '\'', '`'])
}

/// `"binary"`, returning what follows. The two quotes need not agree.
fn quoted<'a>(s: &'a str, word: &str) -> Option<&'a str> {
    quote(quote(s)?.strip_prefix(word)?)
}

/// Where `new` starts, when `new\s*` precedes `at`, and whether space did.
fn preceding_new(code: &str, at: usize) -> Option<(usize, bool)> {
    let before = &code[..at];
    let trimmed = before.trim_end_matches(js_space);
    trimmed
        .ends_with("new")
        .then(|| (trimmed.len() - 3, trimmed.len() < before.len()))
}

struct Lines<'a> {
    newlines: Vec<usize>,
    original: Vec<&'a str>,
}

impl<'a> Lines<'a> {
    /// `view` is a lexed view of `original`, with the same newlines.
    fn new(original: &'a str, view: &str) -> Self {
        Lines {
            newlines: view.match_indices('\n').map(|(at, _)| at).collect(),
            // Trimmed once here, not once per violation on the line.
            original: original
                .split('\n')
                .map(|line| line.trim_matches(js_space))
                .collect(),
        }
    }
    fn number(&self, at: usize) -> usize {
        self.newlines.partition_point(|&newline| newline < at) + 1
    }
    fn violation(&self, file: &str, line: usize, kind: Option<&'static str>) -> Violation {
        let text = self.original.get(line - 1).copied().unwrap_or("");
        let text = match text.char_indices().nth(MAX_TEXT_CHARS) {
            Some((cut, _)) => format!("{}…", &text[..cut]),
            None => text.to_string(),
        };
        Violation {
            file: file.to_string(),
            line,
            text,
            kind,
        }
    }
}

/// `from "…<module>"` anywhere.
fn imports_module(code: &str, module: &str) -> bool {
    code.match_indices("from").any(|(at, _)| {
        let rest = &code[at + 4..];
        let spaced = skip(rest);
        if spaced.len() == rest.len() {
            return false;
        }
        quote(spaced).is_some_and(|path| {
            path.find(['"', '\'', '`'])
                .is_some_and(|close| path[..close].ends_with(module))
        })
    })
}

/// `( "binary",` or `( [ "binary",`: the binary at the head of an argv.
fn names_argv_head(code: &str, binary: &str) -> bool {
    code.match_indices('(').any(|(at, _)| {
        let mut rest = skip(&code[at + 1..]);
        if let Some(inner) = rest.strip_prefix('[') {
            rest = skip(inner);
        }
        quoted(rest, binary).is_some_and(|after| skip(after).starts_with(','))
    })
}

/// `identifier [ 0 ]`, the head of a caller's argv.
fn is_argv_head(s: &str) -> bool {
    if !s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$') {
        return false;
    }
    let end = s
        .find(|c: char| !(c.is_ascii() && is_word(c as u8)))
        .unwrap_or(s.len());
    skip(&s[end..])
        .strip_prefix('[')
        .and_then(|rest| skip(rest).strip_prefix('0'))
        .is_some_and(|rest| skip(rest).starts_with(']'))
}

/// Violations of one chokepoint in one file, one per line, in line order.
fn scan_guard(guard: &Guard, content: &str, file: &str, exempt: bool) -> Vec<Violation> {
    let code = lex(content).code;
    let lines = Lines::new(content, &code);
    let delegates = imports_module(&code, guard.module);
    let indirect = !delegates
        && !(exempt && guard.indirect_exempt.contains(&file))
        && names_argv_head(&code, guard.binary);
    let pass_through =
        !delegates && guard.flag_argv_head && !(exempt && guard.pass_exempt.contains(&file));
    let mut offending = BTreeSet::new();

    for (at, _) in code.match_indices(COMMAND) {
        let new = preceding_new(&code, at);
        let Some(argument) = skip(&code[at + COMMAND.len()..]).strip_prefix('(') else {
            continue;
        };
        let argument = skip(argument);
        if quoted(argument, guard.binary).is_some() {
            let start = new.filter(|(_, spaced)| *spaced).map_or(at, |(n, _)| n);
            offending.insert(lines.number(start));
        }
        // The rules for a variable binary require `new`.
        let Some((start, true)) = new else {
            continue;
        };
        let variable = !argument.is_empty() && quote(argument).is_none();
        if (indirect && variable) || (pass_through && is_argv_head(argument)) {
            offending.insert(lines.number(start));
        }
    }

    // A generic wrapper has no routing for the binary.
    for (at, _) in code.match_indices(RUN) {
        let bounded = at == 0 || {
            let before = code.as_bytes()[at - 1];
            !(before.is_ascii_alphanumeric() || before == b'_')
        };
        let calls_binary = skip(&code[at + RUN.len()..])
            .strip_prefix('(')
            .is_some_and(|rest| quoted(skip(rest), guard.binary).is_some());
        if bounded && calls_binary {
            offending.insert(lines.number(at));
        }
    }

    offending
        .into_iter()
        .map(|line| lines.violation(file, line, None))
        .collect()
}

// --- Spawn timeout ---------------------------------------------------------

/// True when the word of `len` bytes at `at` has no identifier beside it.
fn word_at(code: &[u8], at: usize, len: usize) -> bool {
    (at == 0 || !is_word(code[at - 1])) && code.get(at + len).is_none_or(|&b| !is_word(b))
}

fn word_positions(code: &str, word: &str) -> Vec<usize> {
    code.match_indices(word)
        .map(|(at, _)| at)
        .filter(|&at| word_at(code.as_bytes(), at, word.len()))
        .collect()
}

/// For each `(`, the offset just past its `)`, or the end of the file.
fn call_ends(code: &[u8]) -> Vec<usize> {
    let mut ends = vec![code.len(); code.len()];
    let mut open = Vec::new();
    for (at, &b) in code.iter().enumerate() {
        if b == b'(' {
            open.push(at);
        } else if b == b')'
            && let Some(start) = open.pop()
        {
            ends[start] = at + 1;
        }
    }
    ends
}

/// The timeout check's narrower notion of space.
fn ascii_space(b: u8) -> bool {
    matches!(b, b' ' | b'\n' | b'\t' | b'\r')
}

/// True when `runWithTimeout` is imported from the subprocess module, so a
/// local helper of the same name is not held to it.
fn imports_run_with_timeout(code: &str) -> bool {
    let bytes = code.as_bytes();
    let (mut imported, mut named) = (false, false);
    for (at, _) in code.char_indices() {
        let rest = &bytes[at..];
        if rest.starts_with(b"import") && word_at(bytes, at, 6) {
            (imported, named) = (true, false);
        } else if imported && rest.starts_with(RUN.as_bytes()) && word_at(bytes, at, RUN.len()) {
            named = true;
        } else if named && rest.starts_with(SUBPROCESS_MODULE.as_bytes()) {
            return true;
        }
    }
    false
}

/// True when `at` is the name in `function name(`.
fn is_definition(code: &[u8], at: usize) -> bool {
    let mut end = at;
    while end > 0 && ascii_space(code[end - 1]) {
        end -= 1;
    }
    code[..end].ends_with(b"function") && (end == 8 || !is_word(code[end - 9]))
}

/// Spawns with no `signal` or `timeoutMs`: every command first, then every
/// wrapper call.
fn scan_timeout(content: &str, file: &str) -> Vec<Violation> {
    let Lexed { code, blanked } = lex(content);
    let bytes = blanked.as_bytes();
    let lines = Lines::new(content, &blanked);
    let ends = call_ends(bytes);
    let mut found = Vec::new();

    let mut check = |needle: &str, kind: &'static str, required: &str| {
        let words = word_positions(&blanked, required);
        for (at, _) in blanked.match_indices(needle) {
            if needle == RUN && is_definition(bytes, at) {
                continue;
            }
            let mut open = at + needle.len();
            while bytes.get(open).is_some_and(|&b| ascii_space(b)) {
                open += 1;
            }
            if bytes.get(open) != Some(&b'(') {
                continue;
            }
            let first = words.partition_point(|&word| word < open);
            if words
                .get(first)
                .is_some_and(|&word| word + required.len() <= ends[open])
            {
                continue;
            }
            found.push(lines.violation(file, lines.number(at), Some(kind)));
        }
    };
    check(NEW_COMMAND, "deno-command", "signal");
    if imports_run_with_timeout(&code) {
        check(RUN, "run-with-timeout", "timeoutMs");
    }
    found
}

// --- Walking and output ----------------------------------------------------

/// `exempt` applies the check's per-file exemptions; a lone content scan has
/// none.
fn scan(check: &Check, content: &str, file: &str, exempt: bool) -> Vec<Violation> {
    match &check.guard {
        Some(guard) => scan_guard(guard, content, file, exempt),
        None => scan_timeout(content, file),
    }
}

/// Decoded lossily, as `Deno.readTextFile` does.
fn read_source(path: &Path) -> Result<String, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("spawn-check: cannot read {}: {e}", path.display()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

struct Report {
    files_scanned: usize,
    violations: Vec<Violation>,
}

impl Report {
    fn json(&self) -> String {
        let violations: Vec<String> = self
            .violations
            .iter()
            .map(|v| {
                let kind = v
                    .kind
                    .map_or(String::new(), |kind| format!(",\"kind\":{}", json(kind)));
                format!(
                    "{{\"file\":{},\"line\":{},\"text\":{}{kind}}}",
                    json(&v.file),
                    v.line,
                    json(&v.text)
                )
            })
            .collect();
        format!(
            "{{\"filesScanned\":{},\"violations\":[{}]}}",
            self.files_scanned,
            violations.join(",")
        )
    }
}

/// Scan every `.ts` file under `dir`, in name order. Symlinks are not
/// followed, and a missing directory holds nothing.
fn walk(check: &Check, dir: &Path, rel: &str, report: &mut Report) -> Result<(), String> {
    let failed = |e: io::Error| format!("spawn-check: cannot read {}: {e}", dir.display());
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(failed(e)),
    };
    let mut entries: Vec<_> = entries.collect::<Result<_, _>>().map_err(failed)?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let kind = entry.file_type().map_err(failed)?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let rel = format!("{rel}/{name}");
        if kind.is_dir() {
            walk(check, &entry.path(), &rel, report)?;
        } else if kind.is_file()
            && name.ends_with(".ts")
            && !(check.exclude_tests && name.ends_with("_test.ts"))
            && !check.allow.contains(&rel.as_str())
        {
            report.files_scanned += 1;
            let content = read_source(&entry.path())?;
            report.violations.extend(scan(check, &content, &rel, true));
        }
    }
    Ok(())
}

pub fn run(args: &[String]) -> Result<String, String> {
    const USAGE: &str = "spawn-check: expected <gh|git|timeout> then <repo-root> <rel-dir>... \
                         or --stdin <repo-rel-path>";
    let [name, target, rest @ ..] = args else {
        return Err(USAGE.into());
    };
    let check = CHECKS
        .iter()
        .find(|check| check.name == name)
        .ok_or_else(|| format!("spawn-check: unknown check: {name}"))?;
    let mut report = Report {
        files_scanned: 0,
        violations: Vec::new(),
    };
    if target == "--stdin" {
        let [file] = rest else {
            return Err(USAGE.into());
        };
        let mut body = Vec::new();
        io::stdin()
            .read_to_end(&mut body)
            .map_err(|e| format!("spawn-check: cannot read stdin for {file}: {e}"))?;
        report.files_scanned = 1;
        report.violations = scan(check, &String::from_utf8_lossy(&body), file, false);
    } else {
        if target.is_empty() || target.starts_with('-') {
            return Err(USAGE.into());
        }
        // Scanning nothing would read as a clean result.
        if rest.is_empty() {
            return Err("spawn-check: no directories to scan".into());
        }
        for rel in rest {
            walk(check, &Path::new(target).join(rel), rel, &mut report)?;
        }
    }
    Ok(report.json())
}

// The Deno tests cover the rules; these cover what they cannot reach.
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A directory that is removed when the test ends.
    struct WorkDir(PathBuf);

    impl WorkDir {
        fn new(label: &str) -> Self {
            let name = format!("vibecoder-spawn-check-{label}-{}", std::process::id());
            let path = std::env::temp_dir().join(name);
            fs::create_dir(&path).unwrap();
            WorkDir(path)
        }
    }

    impl Drop for WorkDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn args(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    fn check(name: &str) -> &'static Check {
        CHECKS.iter().find(|check| check.name == name).unwrap()
    }

    fn lines(name: &str, content: &str) -> Vec<usize> {
        scan(check(name), content, "a.ts", false)
            .iter()
            .map(|v| v.line)
            .collect()
    }

    #[test]
    fn bad_arguments_are_refused() {
        const EXPECTED: &str = "spawn-check: expected <gh|git|timeout>";
        for (bad, message) in [
            (&[][..], EXPECTED),
            (&["gh"], EXPECTED),
            (
                &["docker", "/nowhere"],
                "spawn-check: unknown check: docker",
            ),
            (&["gh", ""], EXPECTED),
            (&["gh", "--stdin"], EXPECTED),
            (&["gh", "--stdin", "a.ts", "b.ts"], EXPECTED),
            (&["gh", "--other"], EXPECTED),
            (&["gh", "/nowhere"], "spawn-check: no directories to scan"),
        ] {
            let error = run(&args(bad)).unwrap_err();
            assert!(error.starts_with(message), "{bad:?}: {error}");
        }
    }

    #[test]
    fn an_unreadable_path_fails_by_name() {
        let work = WorkDir::new("unreadable");
        let error = read_source(&work.0).unwrap_err();
        assert!(error.contains(work.0.to_str().unwrap()), "{error}");
        #[cfg(unix)]
        assert!(error.contains("Is a directory"), "{error}");

        fs::write(work.0.join("lib"), "").unwrap();
        let root = work.0.to_str().unwrap();
        let error = run(&args(&["gh", root, "lib"])).unwrap_err();
        assert!(error.contains("lib"), "{error}");
        #[cfg(unix)]
        assert!(error.contains("Not a directory"), "{error}");
        assert_eq!(
            run(&args(&["gh", root, "absent"])).unwrap(),
            "{\"filesScanned\":0,\"violations\":[]}"
        );
    }

    #[test]
    fn a_division_or_a_quote_in_a_regex_hides_no_spawn() {
        let spawn = "new Deno.Command(\"ps\", {});";
        for opener in ["a++ / 2; ", "x.match(/\"/); ", "const s = `${/`/}`; "] {
            assert_eq!(
                lines("timeout", &format!("{opener}{spawn}")),
                [1],
                "{opener}"
            );
        }
    }

    #[test]
    fn a_long_line_is_cut_in_the_violation_text() {
        let spawn = "new Deno.Command(\"ps\", {}); //";
        // `é` is two bytes and is the last character kept.
        let kept = format!("{spawn}{}é", "x".repeat(MAX_TEXT_CHARS - spawn.len() - 1));
        assert_eq!(kept.chars().count(), MAX_TEXT_CHARS);
        let content = format!("\n  {kept}é and more\n{kept}");
        let found = scan(check("timeout"), &content, "a.ts", false);
        let found: Vec<_> = found.iter().map(|v| (v.line, v.text.as_str())).collect();
        let cut = format!("{kept}…");
        assert_eq!(found, [(2, cut.as_str()), (3, kept.as_str())]);
    }

    #[test]
    fn hostile_long_input_is_scanned_in_one_pass() {
        let many = 200_000;
        let calls = "new Deno.Command(".repeat(many);
        assert_eq!(lines("timeout", &calls).len(), many);
        let spawns = "new Deno.Command(\"gh\",\n".repeat(many);
        assert_eq!(lines("gh", &spawns).len(), many);
        let imports = format!(
            "{}{}",
            "import x from \"".repeat(many),
            "subprocess_timeout.ts ".repeat(many)
        );
        assert!(lines("timeout", &imports).is_empty());
        let spaces = format!("new{}Deno.Command{0}({0}\"git\"", " ".repeat(many));
        assert_eq!(lines("git", &spaces), [1]);
    }
}
