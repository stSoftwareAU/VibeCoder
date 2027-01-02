//! The post-run callback contract: the Rust twin of
//! `worker/deno/lib/run_callbacks.ts`, which the worker still runs.
//!
//! A change to the contract there changes here too. Only the facts the
//! conformance fixture sets are carried.
//! `worker/deno/tests/callback_conformance_rust_test.ts` compares the two on
//! the environments, context documents, reports, the 4,000-character limit and
//! credential masking. It does not compare the 5s kill grace or the clean-up
//! of a timed-out hook's descendants (here `start_process::stop_tree`), so keep
//! those in step by hand. The clean-ups differ: this one also stops a process
//! still in the hook's group whose parent has exited, and on Linux every process
//! the hook left at the limit, such as a daemon in another session or what an
//! exited hook left holding its output, because each conformance hook runs
//! under a process of its own that adopts orphans. The host failure hook calls
//! `run_hook` directly without adoption.

use std::collections::hash_map::RandomState;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
#[cfg(unix)]
use std::process::ExitCode;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use crate::hook_redaction::redact;
use crate::json::{Value, object};
#[cfg(unix)]
use crate::start_process::this_program;
use crate::start_process::{Stop, adopt_orphans, poll_exit, stop_tree};

pub const SCHEMA_VERSION: u32 = 2;

/// In UTF-16 code units, as TypeScript's `length` counts.
const MAX_CAPTURED_OUTPUT_CHARS: usize = 4000;

/// The subcommand that runs one hook in a process of its own.
pub const SUBCOMMAND: &str = "run-callback-hook";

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
    /// Redacted and truncated, like `stderr`. The post-run report does not
    /// show it; the host failure hook answers with it.
    pub stdout: String,
    /// Redacted and truncated.
    pub stderr: String,
}

/// What a spawned hook did. `stdout` and `stderr` are trimmed and not yet
/// redacted.
pub struct HookOutput {
    pub status: Status,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// How a hook is spawned: isolated for conformance, direct on the host.
pub type Spawner = dyn Fn(&str, &Env, Duration) -> io::Result<HookOutput> + Sync;

/// JavaScript's `trim`, which differs from Rust's on U+0085 and U+FEFF.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// The pipes of a running hook, drained on their own threads so that a full
/// one never stalls it and a held one never stalls us.
struct Pipes {
    /// One message as each pipe ends.
    ended: Receiver<()>,
    open: u8,
    /// What has arrived so far, readable while the pipe is still held.
    stdout: Arc<Mutex<Vec<u8>>>,
    stderr: Arc<Mutex<Vec<u8>>>,
}

/// Copy a pipe into `bytes` until it ends, then say so on `ended`.
fn collect(
    pipe: Option<impl Read + Send + 'static>,
    ended: mpsc::Sender<()>,
) -> Arc<Mutex<Vec<u8>>> {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let bytes = Arc::clone(&captured);
    thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut chunk = [0; 4096];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(read) => bytes
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .extend_from_slice(&chunk[..read]),
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    // What arrived before a failed read is still worth showing.
                    Err(_) => break,
                }
            }
        }
        let _ = ended.send(());
    });
    captured
}

impl Pipes {
    fn drain(child: &mut Child) -> Pipes {
        let (sender, ended) = mpsc::channel();
        let stdout = collect(child.stdout.take(), sender.clone());
        let stderr = collect(child.stderr.take(), sender);
        Pipes {
            ended,
            open: 2,
            stdout,
            stderr,
        }
    }

    /// Wait until both pipes have ended or the deadline; true once they have.
    fn ended(&mut self, deadline: Instant) -> bool {
        while self.open > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.ended.recv_timeout(left) {
                Ok(()) => self.open -= 1,
                Err(RecvTimeoutError::Timeout) => return false,
                Err(RecvTimeoutError::Disconnected) => self.open = 0,
            }
        }
        true
    }

    fn captured(&self) -> String {
        Self::text(&self.stderr)
    }

    fn printed(&self) -> String {
        Self::text(&self.stdout)
    }

    fn text(stream: &Mutex<Vec<u8>>) -> String {
        let bytes = stream.lock().unwrap_or_else(PoisonError::into_inner);
        js_trim(&String::from_utf8_lossy(&bytes)).to_string()
    }
}

/// The header carries JSON-escaped stdout; the remaining text is stderr.
#[cfg(unix)]
fn read_outcome(stdout: &str) -> Option<HookOutput> {
    let (line, stderr) = stdout.split_once('\n')?;
    let (word, rest) = line.split_once(' ')?;
    let (code, printed) = rest.split_once(' ')?;
    let Value::String(printed) = crate::json::parse(printed)? else {
        return None;
    };
    let status = [
        Status::Ok,
        Status::Failed,
        Status::TimedOut,
        Status::SpawnFailed,
    ]
    .into_iter()
    .find(|status| status.as_str() == word)?;
    Some(HookOutput {
        status,
        exit_code: code.parse().ok()?,
        stdout: printed,
        stderr: stderr.to_string(),
    })
}

/// Run one hook under a process of its own, with only `env`, for at most
/// `timeout`.
///
/// # Errors
/// Only when the hook cannot be started.
#[cfg(unix)]
pub fn spawn_hook(path: &str, env: &Env, timeout: Duration) -> io::Result<HookOutput> {
    let limit = timeout.as_millis().to_string();
    let runner = this_program(&[SUBCOMMAND, &limit, path], env)?;
    match read_outcome(&String::from_utf8_lossy(&runner.stdout)) {
        Some(output) if output.status == Status::SpawnFailed => {
            Err(io::Error::other(output.stderr))
        }
        Some(output) => Ok(output),
        None => Ok(HookOutput {
            status: Status::Failed,
            exit_code: exit_code(runner.status),
            stdout: String::new(),
            stderr: format!(
                "the process that ran the hook ended early: {}",
                runner.status
            ),
        }),
    }
}

/// `run-callback-hook <timeout-ms> <path>`: run the one hook, with this
/// process's environment, and print its outcome.
#[cfg(unix)]
pub fn command(args: &[String]) -> ExitCode {
    let parsed = match args {
        [limit, path] => limit.parse().ok().map(|limit| (limit, path)),
        _ => None,
    };
    let Some((limit, path)) = parsed else {
        eprintln!("vibecoder: {SUBCOMMAND} takes <timeout-ms> <path>");
        return ExitCode::FAILURE;
    };
    let limit = Duration::from_millis(limit);
    let output =
        run_hook(path, std::env::vars_os(), limit, true).unwrap_or_else(|error| HookOutput {
            status: Status::SpawnFailed,
            exit_code: -1,
            stdout: String::new(),
            stderr: error.to_string(),
        });
    print!(
        "{} {} {}\n{}",
        output.status.as_str(),
        output.exit_code,
        Value::String(output.stdout).compact(),
        output.stderr
    );
    ExitCode::SUCCESS
}

/// Run one hook directly, with only `env`, for at most `timeout`. With
/// `adopts`, which is only for a process that runs nothing but this hook, every
/// process the hook leaves is stopped at the limit (on Linux).
///
/// # Errors
/// Only when the hook cannot be started.
pub fn run_hook(
    path: &str,
    env: impl IntoIterator<Item = (impl AsRef<OsStr>, impl AsRef<OsStr>)>,
    timeout: Duration,
    adopts: bool,
) -> io::Result<HookOutput> {
    #[expect(
        clippy::disallowed_methods,
        reason = "the hook is the path the operator configured, so no fixed list can name it"
    )]
    let mut command = Command::new(path);
    command
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Its own process group, so children that lose their parent are still found.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    if adopts {
        adopt_orphans()?;
    }
    let mut child = command.spawn()?;
    let mut pipes = Pipes::drain(&mut child);

    let deadline = Instant::now() + timeout;
    let mut exited: Option<ExitStatus> = None;
    let finished = loop {
        // The first status only: an adopted process could later reuse the pid.
        // An error after it means no children are left; before it, the hook
        // simply runs to its limit. Polling also reaps adopted processes.
        if let Ok(Some(status)) = poll_exit(&mut child, adopts) {
            exited.get_or_insert(status);
        }
        if let Some(status) = exited
            && pipes.ended(Instant::now())
        {
            break Some(status);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break None;
        }
        thread::sleep(left.min(Duration::from_millis(5)));
    };
    if let Some(status) = finished {
        return Ok(HookOutput {
            status: if status.success() {
                Status::Ok
            } else {
                Status::Failed
            },
            exit_code: exit_code(status),
            stdout: pipes.printed(),
            stderr: pipes.captured(),
        });
    }

    // A hook that exited but left its pipes held is timed out too. With
    // `adopts`, what it left was adopted here and is stopped; where nothing is
    // adopted (macOS) it is left running.
    let stop = Stop {
        grace: KILL_GRACE,
        adopts,
    };
    stop_tree(&mut child, exited.is_some(), stop);
    pipes.ended(Instant::now() + Duration::from_secs(1));
    let mut stderr = format!("Timed out after {}ms", timeout.as_millis());
    let captured = pipes.captured();
    if !captured.is_empty() {
        stderr = format!("{stderr}\n{captured}");
    }
    Ok(HookOutput {
        status: Status::TimedOut,
        exit_code: 124,
        stdout: pipes.printed(),
        stderr,
    })
}

/// The hook's or starter's exit code, or 128 plus the signal that ended it.
#[cfg(unix)]
pub(crate) fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

/// The hook's or starter's exit code. Windows always has one.
#[cfg(not(unix))]
pub(crate) fn exit_code(status: ExitStatus) -> i32 {
    status.code().unwrap_or(1)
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
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            // Windows gives a new file in the user's temp directory to that user.
            #[cfg(unix)]
            options.mode(0o600);
            let opened = options.open(&path);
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

pub(crate) fn invoke(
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
        stdout: String::new(),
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
            stdout: capture(&output.stdout),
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::callback_conformance::{Scratch, write_hook};
    use crate::start_process::helper;

    #[test]
    fn exit_status_conversion_keeps_the_delivered_unix_contract() {
        // POSIX's continued status has neither an exit code nor a signal.
        let continued = ExitStatus::from_raw(0xffff);
        assert_eq!(continued.code(), None);
        assert_eq!(continued.signal(), None);
        for (status, expected) in [
            (ExitStatus::from_raw(0), 0),
            (ExitStatus::from_raw(7 << 8), 7),
            (ExitStatus::from_raw(9), 137),
            (continued, 128),
        ] {
            assert_eq!(exit_code(status), expected, "{status}");
        }
    }

    /// Run a `/bin/sh` hook with the inherited environment and one second.
    fn run_script(body: &str) -> HookOutput {
        let scratch = Scratch::new().unwrap();
        let hook = write_hook(scratch.path(), "hook.sh", body).unwrap();
        let env = inherited_env(&|name| std::env::var(name).ok());
        run_hook(&hook, env, Duration::from_secs(1), false).unwrap()
    }

    /// The pid a hook wrote to `name` beside itself, and its `ps` stat, which
    /// is empty once the process has gone.
    fn recorded(scratch: &Scratch, name: &str) -> (String, String) {
        let pid = fs::read_to_string(format!("{}/{name}", scratch.path())).unwrap();
        let pid = pid.trim().to_string();
        let listed = helper("ps", &["-o", "stat=", "-p", &pid]).unwrap();
        let stat = String::from_utf8_lossy(&listed.stdout).trim().to_string();
        (pid, stat)
    }

    #[test]
    fn a_hook_that_ignores_term_is_still_stopped() {
        let output = run_script("trap '' TERM\necho stuck >&2\nwhile :; do sleep 1; done");
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstuck");
    }

    #[test]
    fn a_child_holding_the_pipes_is_stopped_with_its_hook() {
        let scratch = Scratch::new().unwrap();
        // The child records its pid and keeps hold of stderr.
        let body = "echo started >&2\nsh -c 'echo $$ > \"$1\"; exec sleep 30' sh \"$(dirname \"$0\")/child\"\ntrue";
        let hook = write_hook(scratch.path(), "hook.sh", body).unwrap();
        let env = inherited_env(&|name| std::env::var(name).ok());
        let output = run_hook(&hook, env, Duration::from_secs(1), false).unwrap();
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstarted");
        let (_, stat) = recorded(&scratch, "child");
        assert!(stat.is_empty() || stat.starts_with('Z'), "{stat}");
    }

    #[test]
    fn an_orphan_of_a_running_hook_is_stopped_too() {
        let scratch = Scratch::new().unwrap();
        // The subshell exits at once, so the sleep loses its parent.
        let body = "(sleep 60 >/dev/null 2>&1 & echo $! > \"$(dirname \"$0\")/orphan\")\nsleep 30";
        let hook = write_hook(scratch.path(), "hook.sh", body).unwrap();
        let env = inherited_env(&|name| std::env::var(name).ok());
        let output = run_hook(&hook, env, Duration::from_secs(1), false).unwrap();
        assert_eq!(output.status, Status::TimedOut);
        let (_, stat) = recorded(&scratch, "orphan");
        assert!(stat.is_empty() || stat.starts_with('Z'), "{stat}");
    }

    // There is no `setsid` on macOS.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_process_outside_the_hooks_tree_holding_stderr_does_not_lose_it() {
        let scratch = Scratch::new().unwrap();
        // The sleep leaves both the group and its parent, and this process does
        // not adopt, so nothing stops it.
        let body = "trap '' TERM\necho stuck >&2\n(setsid sleep 30 >/dev/null & echo $! > \"$(dirname \"$0\")/holder\")\nwhile :; do sleep 1; done";
        let hook = write_hook(scratch.path(), "hook.sh", body).unwrap();
        let env = inherited_env(&|name| std::env::var(name).ok());
        let output = run_hook(&hook, env, Duration::from_secs(1), false).unwrap();
        let (pid, stat) = recorded(&scratch, "holder");
        // Killed before asserting, so a failure does not leave it behind.
        helper("sh", &["-c", &format!("kill -KILL {pid}")]).unwrap();
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstuck");
        assert!(!stat.is_empty() && !stat.starts_with('Z'), "{stat}");
    }

    #[test]
    fn a_hook_that_leaves_its_stderr_held_is_timed_out() {
        let output = run_script("echo gone >&2\nsleep 3 >/dev/null &\nexit 0");
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms\ngone");
    }

    #[test]
    fn a_signal_killed_hook_reports_the_signal() {
        let output = run_script("kill -KILL $$");
        assert_eq!(output.status, Status::Failed);
        assert_eq!(output.exit_code, 137);
    }

    #[test]
    fn a_runners_outcome_is_read_back_or_refused() {
        let output =
            read_outcome("timed_out 124 \"sent\\nline\"\nTimed out after 1000ms\nstuck").unwrap();
        assert_eq!(output.status, Status::TimedOut);
        assert_eq!(output.exit_code, 124);
        assert_eq!(output.stderr, "Timed out after 1000ms\nstuck");
        assert_eq!(output.stdout, "sent\nline");
        assert!(read_outcome("").is_none());
        for refused in [
            "odd 0 \"\"\n",
            "ok x \"\"\n",
            "ok 0",
            "ok 0 []\n",
            "ok 0 \"unterminated\n",
        ] {
            assert!(read_outcome(refused).is_none(), "{refused:?}");
        }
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
