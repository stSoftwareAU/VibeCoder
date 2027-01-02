//! Startup sweep of abandoned Claude sessions and durable CLI transcripts.
//!
//! Sessions (`.claude-sessions/{owner}/{repo}/{default,milestone-N}`) are
//! removed for age, then single size, then the cumulative cap, oldest first. A
//! repo with a live heartbeat keeps its sessions; an unreadable heartbeat file
//! is reported and judged by its modified time. When the work directory cannot
//! be listed no session is removed, and a session that cannot be read in full is
//! kept. The agent-state stores and the legacy stores in the work directory
//! share their caps (Issue #6360); heartbeats stay in the work directory.
//! Durable `claude-config/projects` transcripts then age out and are held to
//! the single-session size cap. Symlinks inside the stores are not followed.

use crate::stale_workdir::{array, epoch_seconds, heartbeat_repo, json, log_line};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

struct Caps {
    age: f64,
    session: f64,
    cumulative: f64,
    now: f64,
    skew: f64,
}

/// A session directory or a transcript file.
struct Item {
    path: PathBuf,
    bytes: u64,
    mtime: f64,
}

#[derive(Default)]
struct Sweep {
    scanned: usize,
    active: Vec<String>,
    removed: Vec<String>,
    errors: Vec<String>,
    logs: Vec<String>,
}

impl Sweep {
    fn unreadable(&mut self, path: &Path, error: io::Error) {
        self.errors
            .push(format!("Cannot read {}: {error}", path.display()));
    }
    fn record(&mut self, item: &Item, reason: &str) {
        self.removed.push(format!(
            "{{\"path\":{},\"reason\":{},\"bytes\":{},\"mtime\":{}}}",
            json(&item.path.to_string_lossy()),
            json(reason),
            item.bytes,
            item.mtime
        ));
    }
    fn exists(&mut self, path: &Path) -> bool {
        path.try_exists().unwrap_or_else(|error| {
            self.unreadable(path, error);
            false
        })
    }
    fn json(&self) -> String {
        format!(
            "{{\"result\":{{\"scanned\":{},\"active\":{},\"removed\":[{}],\"errors\":{}}},\"logs\":[{}]}}",
            self.scanned,
            array(&self.active),
            self.removed.join(","),
            array(&self.errors),
            self.logs.join(",")
        )
    }
}

fn entries(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    fs::read_dir(dir)?.collect()
}

fn mtime(metadata: &fs::Metadata) -> Option<f64> {
    metadata.modified().ok().map(epoch_seconds)
}

/// Whether a beat at `epoch` is inside the bounded liveness window.
fn within_window(epoch: f64, caps: &Caps) -> bool {
    let age = caps.now - epoch;
    age >= -caps.skew && age <= caps.age.max(3600.0)
}

/// The liveness rule, twin of `worker/deno/lib/heartbeat_freshness.ts`: change
/// both together. The parity test in
/// `worker/deno/tests/session_sweeper_test.ts` holds them to the same answers.
/// JavaScript's `trim` strips U+FEFF but not U+0085.
fn beat_is_live(raw: &str, caps: &Caps) -> bool {
    let text = raw.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if !(1..=12).contains(&text.len()) || !text.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    text.parse::<f64>()
        .is_ok_and(|epoch| within_window(epoch, caps))
}

/// Whether a heartbeat file is live. An unreadable one is reported and judged
/// by its own mtime.
fn heartbeat_is_live(file: &fs::DirEntry, caps: &Caps, sweep: &mut Sweep) -> bool {
    let path = file.path();
    match fs::read(&path) {
        Ok(raw) => beat_is_live(&String::from_utf8_lossy(&raw), caps),
        // Vanished since the listing: no claim.
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => {
            sweep.unreadable(&path, error);
            file.metadata()
                .ok()
                .and_then(|m| mtime(&m))
                .is_some_and(|m| within_window(m, caps))
        }
    }
}

/// Repo names with a live heartbeat in the work directory.
fn active_repos(root: &Path, caps: &Caps, sweep: &mut Sweep) -> io::Result<HashSet<String>> {
    let mut active = HashSet::new();
    for entry in entries(root)? {
        let name = entry.file_name();
        let Some(repo) = name.to_str().and_then(heartbeat_repo) else {
            continue;
        };
        if entry.file_type().is_ok_and(|t| t.is_file()) && heartbeat_is_live(&entry, caps, sweep) {
            active.insert(repo.to_string());
        }
    }
    Ok(active)
}

/// The subdirectories of `dir`; an unreadable `dir` is reported and has none.
fn subdirectories(dir: &Path, sweep: &mut Sweep) -> Vec<fs::DirEntry> {
    match entries(dir) {
        Ok(mut found) => {
            found.retain(|e| e.file_type().is_ok_and(|t| t.is_dir()));
            found
        }
        Err(error) => {
            sweep.unreadable(dir, error);
            Vec::new()
        }
    }
}

/// `None` for something that has vanished; any other error names its path.
fn present<T>(path: &Path, result: io::Result<T>) -> Result<Option<T>, (PathBuf, io::Error)> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err((path.to_path_buf(), error)),
    }
}

/// Add the files beneath `dir` to a session's size and latest mtime, or say
/// which path could not be read.
fn summarise(dir: &Path, session: &mut Item) -> Result<(), (PathBuf, io::Error)> {
    let Some(found) = present(dir, fs::read_dir(dir))? else {
        return Ok(());
    };
    for entry in found {
        let Some(entry) = present(dir, entry)? else {
            continue;
        };
        let path = entry.path();
        let Some(kind) = present(&path, entry.file_type())? else {
            continue;
        };
        if kind.is_dir() {
            summarise(&path, session)?;
        } else if kind.is_file()
            && let Some(metadata) = present(&path, entry.metadata())?
        {
            session.bytes += metadata.len();
            session.mtime = session.mtime.max(mtime(&metadata).unwrap_or(0.0));
        }
    }
    Ok(())
}

fn remove_session(session: &Item, reason: &str, sweep: &mut Sweep) {
    let path = session.path.display();
    match fs::remove_dir_all(&session.path) {
        Ok(()) => {
            sweep.record(session, reason);
            sweep.logs.push(log_line(
                &format!(
                    "SELF-HEALING: removed {reason} session {path} ({} bytes, mtime={})",
                    session.bytes, session.mtime
                ),
                false,
                Some(format!("session_sweeper removed {reason} {path}")),
            ));
        }
        Err(error) => {
            sweep
                .errors
                .push(format!("Failed to remove {path}: {error}"));
            sweep.logs.push(log_line(
                &format!("SELF-HEALING: failed to remove {reason} session {path}: {error}"),
                true,
                None,
            ));
        }
    }
}

fn sweep_sessions(root: &Path, session_roots: &[PathBuf], caps: &Caps, sweep: &mut Sweep) {
    let session_roots: Vec<_> = session_roots
        .iter()
        .filter(|path| sweep.exists(path))
        .collect();
    if session_roots.is_empty() {
        return;
    }
    // Liveness unknown: keep every session.
    let active = match active_repos(root, caps, sweep) {
        Ok(active) => active,
        Err(error) => return sweep.unreadable(root, error),
    };

    let mut survivors = Vec::new();
    for sessions_root in session_roots {
        for owner in subdirectories(sessions_root, sweep) {
            for repo in subdirectories(&owner.path(), sweep) {
                let live = repo
                    .file_name()
                    .to_str()
                    .is_some_and(|n| active.contains(n));
                for stream in subdirectories(&repo.path(), sweep) {
                    let name = stream.file_name();
                    if name != "default" && !name.as_encoded_bytes().starts_with(b"milestone-") {
                        continue;
                    }
                    sweep.scanned += 1;
                    let path = stream.path();
                    if live {
                        sweep.active.push(path.to_string_lossy().into_owned());
                        continue;
                    }
                    // The directory's own mtime is the floor.
                    let mut session = Item {
                        bytes: 0,
                        mtime: fs::metadata(&path)
                            .ok()
                            .and_then(|m| mtime(&m))
                            .unwrap_or(0.0),
                        path,
                    };
                    // Size and age unknown: keep it.
                    if let Err((path, error)) = summarise(&stream.path(), &mut session) {
                        sweep.unreadable(&path, error);
                        continue;
                    }
                    if caps.now - session.mtime > caps.age {
                        remove_session(&session, "age", sweep);
                    } else if session.bytes as f64 > caps.session {
                        remove_session(&session, "size", sweep);
                    } else {
                        survivors.push(session);
                    }
                }
            }
        }
    }

    let mut total: u64 = survivors.iter().map(|s| s.bytes).sum();
    survivors.sort_by(|a, b| a.mtime.total_cmp(&b.mtime));
    for session in &survivors {
        if total as f64 <= caps.cumulative {
            break;
        }
        remove_session(session, "cumulative", sweep);
        total -= session.bytes;
    }
}

fn collect_files(dir: &Path, now: f64, files: &mut Vec<Item>, sweep: &mut Sweep) {
    let found = match entries(dir) {
        Ok(found) => found,
        Err(error) => return sweep.unreadable(dir, error),
    };
    for entry in found {
        let path = entry.path();
        let kind = match present(&path, entry.file_type()) {
            Ok(Some(kind)) => kind,
            // Vanished since the listing: nothing to sweep.
            Ok(None) => continue,
            Err((path, error)) => {
                sweep.unreadable(&path, error);
                continue;
            }
        };
        if kind.is_dir() {
            collect_files(&path, now, files, sweep);
        } else if kind.is_file() {
            match present(&path, entry.metadata()) {
                Ok(Some(metadata)) => files.push(Item {
                    path,
                    bytes: metadata.len(),
                    mtime: mtime(&metadata).unwrap_or(now),
                }),
                Ok(None) => {}
                Err((path, error)) => sweep.unreadable(&path, error),
            }
        }
    }
}

fn remove_file(file: &Item, reason: &str, sweep: &mut Sweep) -> bool {
    match fs::remove_file(&file.path) {
        Ok(()) => {
            sweep.record(file, reason);
            true
        }
        Err(error) => {
            sweep
                .errors
                .push(format!("Cannot remove {}: {error}", file.path.display()));
            false
        }
    }
}

fn sweep_transcripts(projects_roots: &[PathBuf], caps: &Caps, sweep: &mut Sweep) {
    let mut files = Vec::new();
    for projects in projects_roots {
        if sweep.exists(projects) {
            collect_files(projects, caps.now, &mut files, sweep);
        }
    }
    sweep.scanned += files.len();

    let mut survivors = Vec::new();
    for file in files {
        if caps.now - file.mtime > caps.age {
            remove_file(&file, "age", sweep);
        } else {
            survivors.push(file);
        }
    }

    let mut total: u64 = survivors.iter().map(|f| f.bytes).sum();
    survivors.sort_by(|a, b| a.mtime.total_cmp(&b.mtime));
    for file in &survivors {
        if total as f64 <= caps.session {
            break;
        }
        // Under a day old may be a live or resumable session's transcript.
        if caps.now - file.mtime >= 86400.0 && remove_file(file, "size", sweep) {
            total -= file.bytes;
        }
    }
}

fn sweep(root: &Path, agent_state: Option<&Path>, caps: &Caps) -> Sweep {
    let mut result = Sweep::default();
    let mut sessions = Vec::new();
    let mut transcripts = Vec::new();
    if let Some(state) = agent_state {
        sessions.push(state.join(".claude-sessions"));
        transcripts.push(state.join("claude-config/projects"));
    }
    sessions.push(root.join(".claude-sessions"));
    transcripts.push(root.join(".claude-config/projects"));
    sweep_sessions(root, &sessions, caps, &mut result);
    sweep_transcripts(&transcripts, caps, &mut result);
    result
}

fn number(raw: &str, what: &str) -> Result<f64, String> {
    raw.parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("session-sweep: invalid {what}"))
}

pub fn run(args: &[String]) -> Result<String, String> {
    let [root, age, session, cumulative, now, skew, agent_state] = args else {
        return Err("session-sweep: expected work directory, age seconds, session bytes, cumulative bytes, now, skew seconds and agent-state directory".into());
    };
    if root.is_empty() {
        return Err("session-sweep: invalid work directory".into());
    }
    let caps = Caps {
        age: number(age, "age")?,
        session: number(session, "session size cap")?,
        cumulative: number(cumulative, "cumulative size cap")?,
        now: number(now, "clock")?,
        skew: number(skew, "heartbeat skew")?,
    };
    if caps.age < 0.0 {
        return Err("session-sweep: invalid age".into());
    }
    let state = (!agent_state.is_empty()).then(|| Path::new(agent_state));
    Ok(sweep(Path::new(root), state, &caps).json())
}

// Linux only: macOS refuses non-UTF-8 names.
#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    /// A work directory that is removed when the test ends.
    struct WorkDir(PathBuf);

    impl Drop for WorkDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn an_old_session_under_a_non_utf8_repo_name_is_removed() {
        let name = format!("vibecoder-session-non-utf8-{}", std::process::id());
        let work = WorkDir(std::env::temp_dir().join(name));
        fs::create_dir(&work.0).unwrap();
        let session = work
            .0
            .join(".claude-sessions/owner")
            .join(OsStr::from_bytes(b"bad-\xff"))
            .join("default");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("data.json"), "x").unwrap();
        // A clock far ahead makes the fresh files old.
        let caps = Caps {
            age: 60.0,
            session: 100.0,
            cumulative: 100.0,
            now: 4e10,
            skew: 300.0,
        };

        let result = sweep(&work.0, None, &caps);

        assert!(!session.exists());
        assert_eq!(result.removed.len(), 1, "{:?}", result.errors);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }
}
