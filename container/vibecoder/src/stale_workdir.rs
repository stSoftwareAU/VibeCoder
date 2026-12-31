//! Stale clone housekeeping. Preview names the stale clones; the caller rescues
//! one through the shared, audited git rescue and applies it (`only`) before the
//! next, then applies once over the rest (`skip`). Apply rechecks freshness and
//! never removes an unrescued stale clone.
//! Classification order: fresh heartbeat (active), missing `.git` (partial), mtime.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
struct Request {
    reserved: HashSet<String>,
    prefixes: Vec<String>,
    rescues: HashMap<String, Rescue>,
    /// Limits the sweep to one name; other entries are left to the final sweep.
    only: Option<String>,
    /// Names already handled by an `only` sweep.
    skip: HashSet<String>,
}
struct Rescue {
    ok: bool,
    detail: String,
    untrusted: bool,
    pushed: Vec<String>,
}
struct Classification {
    kind: &'static str,
    reason: String,
}
impl Classification {
    pub(super) fn json(&self) -> String {
        format!(
            "{{\"kind\":{},\"reason\":{}}}",
            json(self.kind),
            json(&self.reason)
        )
    }
}

/// The wire fields are UTF-8 encoded as hex, including arbitrary callback text.
pub(super) fn decode(raw: &str) -> Result<String, String> {
    if !raw.len().is_multiple_of(2) {
        return Err("stale-workdir: odd hex field length".into());
    }
    let bytes = raw
        .as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let digit = |b: u8| {
                (b as char)
                    .to_digit(16)
                    .ok_or("stale-workdir: invalid hex field")
            };
            Ok((digit(pair[0])? * 16 + digit(pair[1])?) as u8)
        })
        .collect::<Result<Vec<_>, &str>>()?;
    String::from_utf8(bytes).map_err(|e| format!("stale-workdir: non-UTF-8 field: {e}"))
}
fn request(body: &str) -> Result<Request, String> {
    let mut result = Request::default();
    for line in body.lines() {
        let fields: Vec<_> = line.split('\t').collect();
        match fields.as_slice() {
            ["reserved", name] => {
                result.reserved.insert(decode(name)?);
            }
            ["prefix", prefix] => result.prefixes.push(decode(prefix)?),
            ["only", name] => result.only = Some(decode(name)?),
            ["skip", name] => {
                result.skip.insert(decode(name)?);
            }
            [
                "rescue",
                name,
                ok @ ("0" | "1"),
                detail,
                untrusted @ ("0" | "1"),
                pushed @ ..,
            ] => {
                result.rescues.insert(
                    decode(name)?,
                    Rescue {
                        ok: *ok == "1",
                        detail: decode(detail)?,
                        untrusted: *untrusted == "1",
                        pushed: pushed.iter().map(|s| decode(s)).collect::<Result<_, _>>()?,
                    },
                );
            }
            _ => return Err("stale-workdir: malformed request record".into()),
        }
    }
    Ok(result)
}
pub(super) fn json(value: &str) -> String {
    let mut out = String::from("\"");
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c < '\u{20}' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
pub(super) fn array(items: &[String]) -> String {
    format!(
        "[{}]",
        items.iter().map(|s| json(s)).collect::<Vec<_>>().join(",")
    )
}

/// The repo segment of a `.heartbeat_{owner}_{repo}_{issue}` file name.
pub(super) fn heartbeat_repo(filename: &str) -> Option<&str> {
    let body = filename.strip_prefix(".heartbeat_")?;
    let (owner_repo, issue) = body.rsplit_once('_')?;
    if issue.is_empty() || !issue.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    owner_repo.split_once('_').map(|(_, name)| name)
}
fn references_repo(filename: &str, repo: &str) -> bool {
    heartbeat_repo(filename) == Some(repo)
}
// Match parseInt's integer prefix, as used by the heartbeat writer's TS readers.
fn epoch(raw: &str) -> Option<f64> {
    let raw = raw.trim();
    let sign = usize::from(raw.starts_with(['+', '-']));
    let digits = raw[sign..].bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        None
    } else {
        raw[..sign + digits].parse().ok()
    }
}
/// Whole seconds since the epoch, rounded down.
pub(super) fn epoch_seconds(time: SystemTime) -> f64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs_f64().floor(),
        Err(e) => -e.duration().as_secs_f64().ceil(),
    }
}

/// How far ahead of now a beat may be and still count (Issue #6361), the twin of
/// `HEARTBEAT_FUTURE_SKEW_SECONDS` in `worker/deno/lib/heartbeat_freshness.ts`.
/// A beat further ahead is forged, or from a clock too wrong to say anything,
/// so it cannot keep a clone for ever.
const HEARTBEAT_FUTURE_SKEW_SECONDS: f64 = 300.0;

/// Whether a beat at `t` is inside the window, the rule of
/// `isHeartbeatEpochLive`: no older than `age` and no more than the skew ahead.
fn beat_within_window(t: f64, age: f64, now: f64) -> bool {
    let elapsed = now - t;
    (-HEARTBEAT_FUTURE_SKEW_SECONDS..=age).contains(&elapsed)
}

fn classify(root: &Path, repo: &Path, age: f64, now: f64) -> Classification {
    let name = repo.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let filename = entry.file_name();
            let Some(filename) = filename.to_str() else {
                continue;
            };
            if !references_repo(filename, name) || !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            if fs::read_to_string(entry.path())
                .ok()
                .and_then(|s| epoch(&s))
                .is_some_and(|t| beat_within_window(t, age, now))
            {
                return Classification {
                    kind: "active",
                    reason: format!("heartbeat {filename} within window"),
                };
            }
        }
    }
    if fs::metadata(repo.join(".git")).is_err() {
        return Classification {
            kind: "partial",
            reason: ".git missing or inaccessible".into(),
        };
    }
    match fs::metadata(repo).and_then(|m| m.modified()) {
        Ok(modified) => {
            let elapsed = now - epoch_seconds(modified);
            Classification {
                kind: if elapsed <= age { "active" } else { "stale" },
                reason: format!(
                    "modified {:.1} days ago{}",
                    elapsed / 86400.0,
                    if elapsed <= age {
                        ""
                    } else {
                        ", exceeds threshold"
                    }
                ),
            }
        }
        Err(e) => Classification {
            kind: "stale",
            reason: format!("no mtime available: {e}"),
        },
    }
}
/// Candidate directory names, plus one problem per entry that had to be skipped.
fn candidates(root: &Path, request: &Request) -> Result<(Vec<String>, Vec<Problem>), String> {
    let entries = fs::read_dir(root).map_err(|e| format!("Cannot read {}: {e}", root.display()))?;
    let mut names = Vec::new();
    let mut problems = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("Cannot read {}: {e}", root.display()))?;
        let raw = entry.file_name();
        let name = raw.to_string_lossy();
        if name.starts_with('.')
            || request.reserved.contains(name.as_ref())
            || request.prefixes.iter().any(|p| name.starts_with(p))
            || request.skip.contains(name.as_ref())
            || request.only.as_ref().is_some_and(|o| o != name.as_ref())
        {
            continue;
        }
        match entry.file_type() {
            Ok(kind) if !kind.is_dir() => {}
            Ok(_) => match raw.to_str() {
                Some(name) => names.push(name.to_string()),
                None => problems.push(Problem {
                    message: format!("Kept {}: non-UTF-8 directory name", entry.path().display()),
                    failed: false,
                }),
            },
            Err(error) => problems.push(Problem {
                message: format!("Cannot inspect {}: {error}", entry.path().display()),
                failed: true,
            }),
        }
    }
    Ok((names, problems))
}
struct Problem {
    message: String,
    failed: bool,
}
/// One log event for the TypeScript caller to emit.
pub(super) fn log_line(message: &str, warning: bool, removed: Option<String>) -> String {
    format!(
        "{{\"message\":{},\"warning\":{},\"removed\":{}}}",
        json(message),
        warning,
        removed.map_or("null".into(), |s| json(&s))
    )
}
#[derive(Default)]
struct Summary {
    scanned: usize,
    active: Vec<String>,
    stale: Vec<String>,
    partial: Vec<String>,
    errors: Vec<String>,
    /// The sweep itself failed; a kept clone does not set this.
    failed: bool,
    logs: Vec<String>,
}
impl Summary {
    fn log(&mut self, message: &str, warning: bool, removed: Option<String>) {
        self.logs.push(log_line(message, warning, removed));
    }
    pub(super) fn json(&self) -> String {
        format!(
            "{{\"result\":{{\"scanned\":{},\"active\":{},\"removedStale\":{},\"removedPartial\":{},\"errors\":{},\"failed\":{}}},\"logs\":[{}]}}",
            self.scanned,
            array(&self.active),
            array(&self.stale),
            array(&self.partial),
            array(&self.errors),
            self.failed,
            self.logs.join(",")
        )
    }
}
fn apply(root: &Path, age: f64, now: f64, request: &Request) -> Summary {
    let mut result = Summary::default();
    let (names, problems) = match candidates(root, request) {
        Ok(found) => found,
        Err(error) => {
            result.errors.push(error);
            result.failed = true;
            return result;
        }
    };
    for problem in problems {
        result.failed |= problem.failed;
        result.log(&problem.message, true, None);
        result.errors.push(problem.message);
    }
    for name in names {
        result.scanned += 1;
        let path = root.join(&name);
        let c = classify(root, &path, age, now);
        if c.kind == "active" {
            result.active.push(name);
            continue;
        }
        // A failed rescue keeps the clone whatever it now classifies as: a
        // rescue that lost `.git` mid-run must not turn into a partial removal.
        let rescue = request.rescues.get(&name);
        if let Some(rescue) = rescue.filter(|r| !r.ok) {
            let message = if rescue.untrusted {
                format!(
                    "Kept untrusted clone {} for inspection ({})",
                    path.display(),
                    rescue.detail
                )
            } else {
                format!(
                    "Kept {}: it may hold unpushed commits ({})",
                    path.display(),
                    rescue.detail
                )
            };
            let advice = if rescue.untrusted {
                format!("SELF-HEALING: {message}")
            } else {
                format!(
                    "SELF-HEALING: NOT removing stale work directory {} — it may hold unpushed commits ({}). The work is preserved for another cycle; check it and push it manually if this repeats.",
                    path.display(),
                    rescue.detail
                )
            };
            result.errors.push(message);
            result.log(&advice, true, None);
            continue;
        }
        if c.kind == "stale" {
            let Some(rescue) = rescue else {
                let message = format!("Kept {}: no rescue result available", path.display());
                result.errors.push(message.clone());
                result.log(&message, true, None);
                continue;
            };
            if !rescue.pushed.is_empty() {
                result.log(
                    &format!(
                        "SELF-HEALING: pushed unpushed work from {} before removal (branches: {})",
                        path.display(),
                        rescue.pushed.join(", ")
                    ),
                    false,
                    None,
                );
            }
        }
        match fs::remove_dir_all(&path) {
            Ok(()) => {
                if c.kind == "stale" {
                    result.stale.push(name);
                } else {
                    result.partial.push(name);
                }
                result.log(
                    &format!(
                        "SELF-HEALING: removed {} work directory {} ({})",
                        c.kind,
                        path.display(),
                        c.reason
                    ),
                    false,
                    Some(format!(
                        "stale_workdir removed {} {}",
                        c.kind,
                        path.display()
                    )),
                );
            }
            Err(error) => {
                result.failed = true;
                result
                    .errors
                    .push(format!("Failed to remove {}: {error}", path.display()));
                result.log(
                    &format!(
                        "SELF-HEALING: failed to remove {} work directory {}: {error}",
                        c.kind,
                        path.display()
                    ),
                    true,
                    None,
                );
            }
        }
    }
    result
}
pub fn run(args: &[String]) -> Result<String, String> {
    let [mode, root, age, now, rest @ ..] = args else {
        return Err("stale-workdir: expected mode, work directory, age seconds and now".into());
    };
    let age = age
        .parse::<f64>()
        .map_err(|_| "stale-workdir: invalid age")?;
    let now = now
        .parse::<f64>()
        .map_err(|_| "stale-workdir: invalid clock")?;
    if !age.is_finite() || age < 0.0 || !now.is_finite() || root.is_empty() {
        return Err("stale-workdir: invalid directory, age or clock".into());
    }
    let root = Path::new(root);
    if mode == "classify" {
        let [repo] = rest else {
            return Err("stale-workdir classify: repository path required".into());
        };
        return Ok(classify(root, Path::new(repo), age, now).json());
    }
    if !rest.is_empty() {
        return Err("stale-workdir: unexpected arguments".into());
    }
    let mut body = String::new();
    io::stdin()
        .read_to_string(&mut body)
        .map_err(|e| format!("stale-workdir: reading request: {e}"))?;
    let request = request(&body)?;
    match mode.as_str() {
        "preview" => Ok(array(
            &candidates(root, &request)?
                .0
                .into_iter()
                .filter(|name| classify(root, &root.join(name), age, now).kind == "stale")
                .collect::<Vec<_>>(),
        )),
        "apply" => Ok(apply(root, age, now, &request).json()),
        _ => Err(format!("stale-workdir: unknown mode: {mode}")),
    }
}

// Linux only: macOS refuses non-UTF-8 names.
#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::path::PathBuf;

    /// A work directory that is removed when the test ends.
    struct WorkDir(PathBuf);

    impl Drop for WorkDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_beat_far_ahead_of_now_is_outside_the_window() {
        let now = 1_000_000.0;
        let age = 7.0 * 86400.0;
        assert!(beat_within_window(now - 60.0, age, now));
        assert!(beat_within_window(now + 300.0, age, now));
        assert!(!beat_within_window(now + 301.0, age, now));
        assert!(!beat_within_window(9_999_999_999.0, age, now));
        assert!(!beat_within_window(now - age - 1.0, age, now));
    }

    #[test]
    fn an_only_sweep_reports_problems_with_its_entry() {
        let name = format!("vibecoder-stale-only-{}", std::process::id());
        let work = WorkDir(std::env::temp_dir().join(name));
        fs::create_dir(&work.0).unwrap();
        fs::create_dir(work.0.join(OsStr::from_bytes(b"bad-\xff"))).unwrap();
        let request = Request {
            only: Some("bad-\u{fffd}".into()),
            ..Request::default()
        };

        let result = apply(&work.0, 0.0, 0.0, &request);

        assert_eq!(result.errors.len(), 1, "{:?}", result.errors);
    }

    #[test]
    fn a_non_utf8_directory_does_not_stop_the_sweep() {
        let name = format!("vibecoder-stale-non-utf8-{}", std::process::id());
        let work = WorkDir(std::env::temp_dir().join(name));
        fs::create_dir(&work.0).unwrap();
        let bad = work.0.join(OsStr::from_bytes(b"bad-\xff"));
        fs::create_dir(&bad).unwrap();
        fs::write(work.0.join(OsStr::from_bytes(b"file-\xfe")), "").unwrap();
        fs::create_dir(work.0.join("partial")).unwrap();

        let result = apply(&work.0, 0.0, 0.0, &Request::default());

        assert_eq!(result.partial, ["partial"]);
        assert!(!work.0.join("partial").exists());
        assert!(bad.exists());
        assert!(!result.failed);
        assert_eq!(result.errors.len(), 1, "{:?}", result.errors);
        assert!(result.errors[0].contains("bad-"), "{:?}", result.errors);
    }
}
