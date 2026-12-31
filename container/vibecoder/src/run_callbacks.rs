//! The post-run callback contract: the Rust twin of
//! `worker/deno/lib/run_callbacks.ts`, which the worker still runs.
//!
//! A change to the contract there changes here too. Only the facts the
//! conformance fixture sets are carried.
//! `worker/deno/tests/callback_conformance_rust_test.ts` compares the two on
//! the environments, context documents, reports, the 4,000-character limit and
//! credential masking. It does not compare the 5s kill grace or the clean-up
//! of a timed-out hook's descendants, so keep those in step by hand.

use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use crate::hook_redaction::redact;
use crate::json::{Value, object};
use crate::start_process::helper;

pub const SCHEMA_VERSION: u32 = 2;

/// In UTF-16 code units, as TypeScript's `length` counts.
const MAX_CAPTURED_OUTPUT_CHARS: usize = 4000;

/// After SIGTERM, how long a hook has before SIGKILL.
const KILL_GRACE: Duration = Duration::from_secs(5);

/// A value with `@` may hold `user:password@`, so it is dropped whole.
const PROXY_ENV_VARS: &[&str] = &[
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
];

/// All a hook takes from the worker's environment, besides the proxies.
const INHERITED_ENV_VARS: &[&str] = &["PATH", "HOME", "LANG", "TZ", "TMPDIR"];

pub type Env = Vec<(String, String)>;

/// The inherited minimum, read through `read`.
pub fn inherited_env(read: &dyn Fn(&str) -> Option<String>) -> Env {
    INHERITED_ENV_VARS
        .iter()
        .chain(PROXY_ENV_VARS)
        .filter_map(|&name| {
            let value = read(name)?;
            let dropped = PROXY_ENV_VARS.contains(&name) && value.contains('@');
            (!dropped).then(|| (name.to_string(), value))
        })
        .collect()
}

/// The hooks to run and their wall-clock budget.
#[derive(Default)]
pub struct Callbacks {
    pub success: Option<String>,
    pub failure: Option<String>,
    pub always: Option<String>,
    pub cycle: Option<String>,
    pub timeout_seconds: u64,
}

#[derive(Clone, Copy, PartialEq)]
pub enum RunResult {
    Success,
    Failure,
}

impl RunResult {
    pub fn as_str(self) -> &'static str {
        match self {
            RunResult::Success => "success",
            RunResult::Failure => "failure",
        }
    }
}

/// Where the run's transcript is, or why there is none.
#[derive(Clone, PartialEq)]
pub enum SessionLog {
    Unstated,
    Path(String),
    Absent(&'static str),
}

/// One terminal issue run.
#[derive(Clone)]
pub struct RunContext {
    pub run_id: String,
    pub result: RunResult,
    pub repository: &'static str,
    pub issue_number: u32,
    pub host: &'static str,
    pub started_at: &'static str,
    pub finished_at: &'static str,
    pub duration_seconds: u32,
    pub exit_code: i32,
    pub session_log: SessionLog,
    pub telemetry_absent_reason: Option<&'static str>,
}

/// One finished scan cycle. The fleet counters the fixture leaves at nought
/// are written as nought.
pub struct CycleContext {
    pub run_id: &'static str,
    pub host: &'static str,
    pub started_at: &'static str,
    pub finished_at: &'static str,
    pub duration_seconds: u32,
    pub issues_scanned: u32,
    pub claims_attempted: u32,
    pub claims_taken: u32,
    pub end_reason: &'static str,
    pub idle_seconds: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    Ok,
    Failed,
    TimedOut,
    SpawnFailed,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Failed => "failed",
            Status::TimedOut => "timed_out",
            Status::SpawnFailed => "spawn_failed",
        }
    }
}

/// Record of one hook invocation.
pub struct Invocation {
    pub event: &'static str,
    pub status: Status,
    /// 124 on timeout, -1 when the spawn itself failed.
    pub exit_code: i32,
    /// Redacted and truncated.
    pub stderr: String,
}

/// What a spawned hook did. `stderr` is trimmed and not yet redacted.
pub struct HookOutput {
    pub status: Status,
    pub exit_code: i32,
    pub stderr: String,
}

/// How a hook is spawned: [`spawn_hook`], unless a test breaks the file first.
pub type Spawner = dyn Fn(&str, &Env, Duration) -> io::Result<HookOutput> + Sync;

/// JavaScript's `trim`, which differs from Rust's on U+0085 and U+FEFF.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// The pipes of a running hook, drained on their own threads so that a full
/// one never stalls it and a held one never stalls us.
struct Pipes {
    /// `None` when stdout ends, the bytes when stderr does.
    ended: Receiver<Option<Vec<u8>>>,
    open: u8,
    stderr: Option<Vec<u8>>,
}

impl Pipes {
    fn drain(child: &mut Child) -> Pipes {
        let (sender, ended) = mpsc::channel();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let done = sender.clone();
        thread::spawn(move || {
            if let Some(mut pipe) = stdout {
                // Nothing reads a hook's stdout; a failed read ends it too.
                let _ = io::copy(&mut pipe, &mut io::sink());
            }
            let _ = done.send(None);
        });
        thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = stderr {
                // What arrived before a failed read is still worth showing.
                let _ = pipe.read_to_end(&mut bytes);
            }
            let _ = sender.send(Some(bytes));
        });
        Pipes {
            ended,
            open: 2,
            stderr: None,
        }
    }

    /// Wait until both pipes have ended and the child has exited. The child is
    /// only reaped after its pipes end, so a caller that gives up with them
    /// open can still signal its pid without it having been reused.
    fn finish(&mut self, child: &mut Child, deadline: Instant) -> Option<ExitStatus> {
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if self.open > 0 {
                match self.ended.recv_timeout(left) {
                    Ok(bytes) => {
                        self.open -= 1;
                        self.stderr = self.stderr.take().or(bytes);
                    }
                    Err(RecvTimeoutError::Timeout) => return None,
                    Err(RecvTimeoutError::Disconnected) => self.open = 0,
                }
            } else {
                if let Ok(Some(status)) = child.try_wait() {
                    return Some(status);
                }
                if left.is_zero() {
                    return None;
                }
                thread::sleep(left.min(Duration::from_millis(5)));
            }
        }
    }

    fn captured(&self) -> String {
        let bytes = self.stderr.as_deref().unwrap_or_default();
        js_trim(&String::from_utf8_lossy(bytes)).to_string()
    }
}

/// One line of a process snapshot. The start time tells a process from a later
/// one given the same pid.
#[derive(Clone, Debug, PartialEq)]
struct Process {
    pid: u32,
    parent: u32,
    started: String,
}

fn parse_snapshot(text: &str) -> Vec<Process> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            Some(Process {
                pid: fields.next()?.parse().ok()?,
                parent: fields.next()?.parse().ok()?,
                started: fields.collect::<Vec<_>>().join(" "),
            })
        })
        .collect()
}

/// Every process now running. Empty, with a warning, when `ps` cannot say, so
/// that only the direct child is signalled.
fn snapshot() -> Vec<Process> {
    let listed = helper("ps", &["-axo", "pid=,ppid=,lstart="]);
    let cause = match listed {
        Ok(out) if out.status.success() => {
            return parse_snapshot(&String::from_utf8_lossy(&out.stdout));
        }
        Ok(out) => format!(
            "{}: {}",
            out.status,
            redact(String::from_utf8_lossy(&out.stderr).trim())
        ),
        Err(error) => error.to_string(),
    };
    eprintln!("[callback] could not list the hook's descendants with ps: {cause}");
    Vec::new()
}

/// The `known` processes that `now` still shows with the same start time.
fn still_running(known: &[Process], now: &[Process]) -> Vec<Process> {
    let started: HashMap<u32, &str> = now
        .iter()
        .map(|process| (process.pid, process.started.as_str()))
        .collect();
    known
        .iter()
        .filter(|process| started.get(&process.pid) == Some(&process.started.as_str()))
        .cloned()
        .collect()
}

/// Everything `now` shows below `root` or below one of `known`, which leads the
/// list. Parents come before their children.
fn descendants(now: &[Process], root: u32, known: Vec<Process>) -> Vec<Process> {
    let mut children: HashMap<u32, Vec<&Process>> = HashMap::new();
    for process in now {
        children.entry(process.parent).or_default().push(process);
    }
    // A snapshot is not atomic, so reused pids could make it loop.
    let mut seen: HashSet<u32> = known.iter().map(|process| process.pid).collect();
    seen.insert(root);
    let mut found = known;
    let mut parents: Vec<u32> = [root]
        .into_iter()
        .chain(found.iter().map(|process| process.pid))
        .collect();
    let mut next = 0;
    while let Some(&parent) = parents.get(next) {
        next += 1;
        for &child in children.get(&parent).into_iter().flatten() {
            if seen.insert(child.pid) {
                parents.push(child.pid);
                found.push(child.clone());
            }
        }
    }
    found
}

/// Signal the hook, then its descendants, one pid at a time and never a group.
/// `std` cannot send TERM.
fn signal_each(signal: &str, hook: u32, others: &[Process]) {
    let script = r#"signal=$1; shift; kill -s "$signal" "$@""#;
    let mut args: Vec<String> = ["-c", script, "sh", signal].map(String::from).to_vec();
    args.push(hook.to_string());
    args.extend(others.iter().map(|process| process.pid.to_string()));
    let sent = helper("sh", &args);
    // A process that has already gone is not a fault; no shell is.
    if let Err(error) = sent {
        eprintln!("[callback] could not send {signal} to hook {hook}: {error}");
    }
}

/// Run one hook directly, with only `env`, for at most `timeout`.
///
/// # Errors
/// Only when the hook cannot be started.
pub fn spawn_hook(path: &str, env: &Env, timeout: Duration) -> io::Result<HookOutput> {
    #[expect(
        clippy::disallowed_methods,
        reason = "the hook is the path the operator configured, so no fixed list can name it"
    )]
    let mut child = Command::new(path)
        .env_clear()
        .envs(env.iter().map(|(name, value)| (name, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut pipes = Pipes::drain(&mut child);

    if let Some(status) = pipes.finish(&mut child, Instant::now() + timeout) {
        let exit_code = status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
        return Ok(HookOutput {
            status: if status.success() {
                Status::Ok
            } else {
                Status::Failed
            },
            exit_code,
            stderr: pipes.captured(),
        });
    }

    // A hook that exited but left its pipes held is timed out, and nothing is
    // signalled: a background process may be left, but its parent has gone, so
    // it can no longer be proved ours.
    if !matches!(child.try_wait(), Ok(Some(_))) {
        // The hook is unreaped, so its pid is ours. Every other pid is checked
        // against a fresh snapshot just before it is signalled.
        let mut others = descendants(&snapshot(), child.id(), Vec::new());
        others = still_running(&others, &snapshot());
        signal_each("TERM", child.id(), &others);
        if pipes
            .finish(&mut child, Instant::now() + KILL_GRACE)
            .is_none()
        {
            let now = snapshot();
            let others = descendants(&now, child.id(), still_running(&others, &now));
            signal_each("KILL", child.id(), &others);
            // Already exited is the only failure, and it is what we want.
            let _ = child.kill();
            pipes.finish(&mut child, Instant::now() + Duration::from_secs(1));
        }
    }
    let mut stderr = format!("Timed out after {}ms", timeout.as_millis());
    let captured = pipes.captured();
    if !captured.is_empty() {
        stderr = format!("{stderr}\n{captured}");
    }
    Ok(HookOutput {
        status: Status::TimedOut,
        exit_code: 124,
        stderr,
    })
}

/// Redact, then bound: the other way round can cut a secret below the length
/// that gets it masked.
fn capture(raw: &str) -> String {
    bound(redact(raw))
}

/// Cut to the limit, keeping characters whole.
fn bound(mut text: String) -> String {
    let mut units = 0;
    let over = text.char_indices().find(|(_, c)| {
        units += c.len_utf16();
        units > MAX_CAPTURED_OUTPUT_CHARS
    });
    if let Some((end, _)) = over {
        text.truncate(end);
        text.push_str("… [truncated]");
    }
    text
}

/// The 0600 context document, removed when the hook is done with it.
struct ContextFile(PathBuf);

impl ContextFile {
    fn write(document: &Value) -> io::Result<ContextFile> {
        loop {
            let random = RandomState::new().build_hasher().finish();
            let path = std::env::temp_dir().join(format!("vibecoder-callback-{random:016x}.json"));
            let opened = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path);
            match opened {
                Ok(mut file) => {
                    let written = ContextFile(path);
                    writeln!(file, "{}", document.pretty())?;
                    return Ok(written);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for ContextFile {
    fn drop(&mut self) {
        match fs::remove_file(&self.0) {
            // A hook that moved the file leaves nothing to remove.
            Err(error) if error.kind() != io::ErrorKind::NotFound => eprintln!(
                "Callback context file {} could not be removed: {error}",
                self.0.display()
            ),
            _ => {}
        }
    }
}

fn invoke(
    event: &'static str,
    path: &str,
    document: &Value,
    mut env: Env,
    timeout_seconds: u64,
    spawn: &Spawner,
) -> Invocation {
    let failed_to_start = |stderr: String| Invocation {
        event,
        status: Status::SpawnFailed,
        exit_code: -1,
        stderr,
    };
    let file = match ContextFile::write(document) {
        Ok(file) => file,
        Err(error) => return failed_to_start(capture(&error.to_string())),
    };
    env.push((
        "VIBECODER_CALLBACK_CONTEXT".to_string(),
        file.0.to_string_lossy().into_owned(),
    ));
    match spawn(path, &env, Duration::from_secs(timeout_seconds)) {
        Ok(output) => Invocation {
            event,
            status: output.status,
            exit_code: output.exit_code,
            stderr: capture(&output.stderr),
        },
        Err(error) => failed_to_start(bound(format!(
            "Failed to spawn '{}': {error}",
            redact(path)
        ))),
    }
}

/// The worker's inherited minimum plus the `VIBECODER_*` scalars that are set.
fn hook_env<const N: usize>(event: &str, scalars: [(&str, Option<String>); N]) -> Env {
    let mut env = inherited_env(&|name| std::env::var(name).ok());
    let head = [
        ("CALLBACK_SCHEMA_VERSION", Some(SCHEMA_VERSION.to_string())),
        ("CALLBACK_EVENT", Some(event.to_string())),
    ];
    for (name, value) in head.into_iter().chain(scalars) {
        if let Some(value) = value {
            env.push((format!("VIBECODER_{name}"), value));
        }
    }
    env
}

fn number(value: impl Into<f64>) -> Value {
    Value::Number(value.into())
}

/// The block a run with no Graft, CodeGraph or RTK step reports.
fn off() -> Value {
    object([("enabled", Value::Bool(false)), ("status", "off".into())])
}

fn run_document(context: &RunContext, event: &str) -> Value {
    let mut entries = vec![
        ("schemaVersion", number(SCHEMA_VERSION)),
        ("event", event.into()),
        ("runId", context.run_id.as_str().into()),
        ("result", context.result.as_str().into()),
        ("repository", context.repository.into()),
        ("issueNumber", number(context.issue_number)),
        ("host", context.host.into()),
        ("startedAt", context.started_at.into()),
        ("finishedAt", context.finished_at.into()),
        ("durationSeconds", number(context.duration_seconds)),
        ("exitCode", number(context.exit_code)),
    ];
    match &context.session_log {
        SessionLog::Unstated => {}
        SessionLog::Path(path) => entries.push(("sessionLogPath", path.as_str().into())),
        SessionLog::Absent(reason) => entries.push(("sessionLogAbsentReason", (*reason).into())),
    }
    if let Some(reason) = context.telemetry_absent_reason {
        entries.push(("telemetryAbsentReason", reason.into()));
    }
    entries.extend([("graft", off()), ("codegraph", off()), ("rtk", off())]);
    Value::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect(),
    )
}

fn run_env(context: &RunContext, event: &str) -> Env {
    let (path, absent) = match &context.session_log {
        SessionLog::Unstated => (None, None),
        SessionLog::Path(path) => (Some(path.clone()), None),
        SessionLog::Absent(reason) => (None, Some(reason.to_string())),
    };
    let text = |value: &str| Some(value.to_string());
    hook_env(
        event,
        [
            ("RUN_ID", text(&context.run_id)),
            ("RESULT", text(context.result.as_str())),
            ("REPOSITORY", text(context.repository)),
            ("ISSUE_NUMBER", Some(context.issue_number.to_string())),
            ("HOST", text(context.host)),
            ("SESSION_LOG_PATH", path),
            ("SESSION_LOG_ABSENT_REASON", absent),
            ("STARTED_AT", text(context.started_at)),
            ("FINISHED_AT", text(context.finished_at)),
            (
                "DURATION_SECONDS",
                Some(context.duration_seconds.to_string()),
            ),
            ("EXIT_CODE", Some(context.exit_code.to_string())),
            (
                "TELEMETRY_ABSENT_REASON",
                context.telemetry_absent_reason.map(str::to_string),
            ),
            ("GRAFT_ENABLED", text("false")),
            ("GRAFT_STATUS", text("off")),
            ("CODEGRAPH_ENABLED", text("false")),
            ("CODEGRAPH_STATUS", text("off")),
            ("RTK_ENABLED", text("false")),
            ("RTK_STATUS", text("off")),
        ],
    )
}

/// The outcome hook matching the result, then `always`.
pub fn invoke_run_callbacks(
    callbacks: &Callbacks,
    context: &RunContext,
    spawn: &Spawner,
) -> Vec<Invocation> {
    let outcome = match context.result {
        RunResult::Success => &callbacks.success,
        RunResult::Failure => &callbacks.failure,
    };
    [
        (context.result.as_str(), outcome),
        ("always", &callbacks.always),
    ]
    .into_iter()
    .filter_map(|(event, path)| {
        Some(invoke(
            event,
            path.as_deref()?,
            &run_document(context, event),
            run_env(context, event),
            callbacks.timeout_seconds,
            spawn,
        ))
    })
    .collect()
}

fn cycle_document(context: &CycleContext) -> Value {
    object([
        ("schemaVersion", number(SCHEMA_VERSION)),
        ("event", "cycle".into()),
        ("runId", context.run_id.into()),
        ("host", context.host.into()),
        ("startedAt", context.started_at.into()),
        ("finishedAt", context.finished_at.into()),
        ("durationSeconds", number(context.duration_seconds)),
        ("issuesScanned", number(context.issues_scanned)),
        ("claimsAttempted", number(context.claims_attempted)),
        ("claimsTaken", number(context.claims_taken)),
        ("endReason", context.end_reason.into()),
        (
            "fleetSummary",
            object([
                ("claims", number(0)),
                ("successes", number(0)),
                ("failures", number(0)),
                ("skips", number(0)),
                ("idleSeconds", number(context.idle_seconds)),
                ("occupiedSeconds", number(0)),
                ("rateLimitedSeconds", number(0)),
                ("tokenBlockedSeconds", number(0)),
            ]),
        ),
    ])
}

/// `callbacks.cycle`, once, when configured. No run-only scalars.
pub fn invoke_cycle_callback(
    callbacks: &Callbacks,
    context: &CycleContext,
    spawn: &Spawner,
) -> Vec<Invocation> {
    let Some(path) = callbacks.cycle.as_deref() else {
        return Vec::new();
    };
    let text = |value: &str| Some(value.to_string());
    let count = |value: u32| Some(value.to_string());
    let env = hook_env(
        "cycle",
        [
            ("RUN_ID", text(context.run_id)),
            ("HOST", text(context.host)),
            ("STARTED_AT", text(context.started_at)),
            ("FINISHED_AT", text(context.finished_at)),
            ("DURATION_SECONDS", count(context.duration_seconds)),
            ("ISSUES_SCANNED", count(context.issues_scanned)),
            ("CLAIMS_ATTEMPTED", count(context.claims_attempted)),
            ("CLAIMS_TAKEN", count(context.claims_taken)),
            ("CYCLE_END_REASON", text(context.end_reason)),
        ],
    );
    vec![invoke(
        "cycle",
        path,
        &cycle_document(context),
        env,
        callbacks.timeout_seconds,
        spawn,
    )]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::callback_conformance::{Scratch, write_hook};

    /// Run a `/bin/sh` hook with the inherited environment and one second.
    fn run_hook(body: &str) -> HookOutput {
        let scratch = Scratch::new().unwrap();
        let hook = write_hook(scratch.path(), "hook.sh", body).unwrap();
        let env = inherited_env(&|name| std::env::var(name).ok());
        spawn_hook(&hook, &env, Duration::from_secs(1)).unwrap()
    }

    #[test]
    fn a_hook_that_ignores_term_is_still_stopped() {
        let output = run_hook("trap '' TERM\necho stuck >&2\nwhile :; do sleep 1; done");
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstuck");
    }

    #[test]
    fn a_child_holding_the_pipes_is_stopped_with_its_hook() {
        // The captured line only shows once every holder of stderr has gone.
        let output = run_hook("echo started >&2\nsleep 30\ntrue");
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstarted");
    }

    #[test]
    fn only_descendants_that_are_still_the_same_process_are_selected() {
        let before = parse_snapshot(
            " 10  1 Thu Dec 31 10:00:00 2026\n\
             11 10 Thu Dec 31 10:00:01 2026\n\
             12 11 Thu Dec 31 10:00:02 2026\n\
             13 10 Thu Dec 31 10:00:02 2026\n\
             99  1 Thu Dec 31 09:00:00 2026\n",
        );
        let pids = |found: &[Process]| found.iter().map(|p| p.pid).collect::<Vec<_>>();
        let found = descendants(&before, 10, Vec::new());
        assert_eq!(pids(&found), [11, 13, 12]);

        // 11 has gone, 12 was adopted and has a child, 13's pid was reused.
        let after = parse_snapshot(
            " 10  1 Thu Dec 31 10:00:00 2026\n\
             12  1 Thu Dec 31 10:00:02 2026\n\
             14 12 Thu Dec 31 10:00:03 2026\n\
             13  1 Thu Dec 31 10:00:04 2026\n\
             99  1 Thu Dec 31 09:00:00 2026\n",
        );
        let same = still_running(&found, &after);
        assert_eq!(pids(&same), [12]);
        assert_eq!(pids(&descendants(&after, 10, same)), [12, 14]);
    }

    #[test]
    fn a_hook_that_leaves_its_stderr_held_is_timed_out() {
        let output = run_hook("echo gone >&2\nsleep 3 >/dev/null &\nexit 0");
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms");
    }

    #[test]
    fn a_signal_killed_hook_reports_the_signal() {
        let output = run_hook("kill -KILL $$");
        assert_eq!(output.status, Status::Failed);
        assert_eq!(output.exit_code, 137);
    }

    #[test]
    fn a_proxy_value_with_userinfo_is_not_inherited() {
        let env = inherited_env(&|name| match name {
            "PATH" => Some("/bin".to_string()),
            "HTTPS_PROXY" => Some(format!("http://user:{}@proxy:3128", "pw")),
            "HTTP_PROXY" => Some("http://proxy:3128".to_string()),
            "SOMETHING_ELSE" => Some("x".to_string()),
            _ => None,
        });
        let expected = [("PATH", "/bin"), ("HTTP_PROXY", "http://proxy:3128")]
            .map(|(name, value)| (name.to_string(), value.to_string()));
        assert_eq!(env, expected);
    }

    #[test]
    fn the_limit_counts_utf_16_code_units_and_keeps_characters_whole() {
        let cut = "… [truncated]";
        let fits = "😀".repeat(2000);
        assert_eq!(capture(&fits), fits);
        assert_eq!(capture(&"😀".repeat(2500)), format!("{fits}{cut}"));
        // The 4,000th unit is half a character, so that character goes.
        let odd = format!("a{}", "😀".repeat(1999));
        assert_eq!(capture(&format!("{odd}😀")), format!("{odd}{cut}"));
    }

    #[test]
    fn a_spawn_failure_masks_the_path_and_is_bounded() {
        let failed = |path: String| {
            let callbacks = Callbacks {
                cycle: Some(path),
                timeout_seconds: 1,
                ..Callbacks::default()
            };
            let context = CycleContext {
                run_id: "run",
                host: "host",
                started_at: "then",
                finished_at: "now",
                duration_seconds: 0,
                issues_scanned: 0,
                claims_attempted: 0,
                claims_taken: 0,
                end_reason: "no_eligible_work",
                idle_seconds: 0,
            };
            let spawn = |_: &str, _: &Env, _: Duration| Err(io::Error::other("nope"));
            invoke_cycle_callback(&callbacks, &context, &spawn)
                .remove(0)
                .stderr
        };
        let token = format!("gh{}_{}", "p", "A1".repeat(18));
        assert_eq!(
            failed(format!("/nope/{token}")),
            "Failed to spawn '/nope/***REDACTED***': nope"
        );
        let long = failed("/a".repeat(2500));
        assert_eq!(
            long.encode_utf16().count(),
            4000 + "… [truncated]".chars().count()
        );
        assert!(long.ends_with("… [truncated]"), "{long}");
    }

    #[test]
    fn a_secret_straddling_the_limit_is_masked_before_the_cut() {
        let secret = format!("gh{}_{}", "p", "A1".repeat(18));
        let lead = "x ".repeat(1995);
        let captured = capture(&format!("{lead}{secret}"));
        assert_eq!(captured, format!("{lead}***REDACTE… [truncated]"));
    }
}
