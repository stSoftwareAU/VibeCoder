//! Where this program starts processes (Issue #6242).
//!
//! `clippy.toml` refuses `Command::new` elsewhere. For a caller, a group fixes
//! which programs may run and which of the parent's environment variables they
//! receive; each start has a time limit, at which the program is stopped with
//! all its children. `helper` runs the crate's own short tools from a fixed
//! list with a ten-second limit; they start no children. The one start outside
//! this module is the operator-configured callback hook in `run_callbacks.rs`,
//! which has its own time limit and stops its tree with `stop_tree` from here.
//!
//! A descendant that left both the process group and its parent before the
//! limit is found on Linux by `MARK_ENV` in its environment. It keeps running
//! if it cleared that variable, if its environment cannot be read (it runs as
//! another user or made itself non-dumpable), if a callback hook started it (a
//! hook gets no mark), or on another system.
//!
//! A signal sent to this program itself is not passed on to what it started.
//!
//! `vibecoder start-process --group <name> --timeout-ms <n> [--env <NAME>]...
//! -- <program> [args...]` returns the program's own exit code. `--env` takes
//! names only, never values: other processes can read argv.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant, UNIX_EPOCH};

struct Group {
    name: &'static str,
    /// Bare names, matched exactly, so a path is never on the list.
    programs: &'static [&'static str],
    /// Variables admitted on top of the common ones.
    env_names: &'static [&'static str],
    env_prefixes: &'static [&'static str],
}

const GIT_ENV_NAMES: &[&str] = &["GITHUB_TOKEN", "SSH_AUTH_SOCK", "SSH_ASKPASS"];
const GIT_ENV_PREFIXES: &[&str] = &["GIT_", "GH_"];

const GROUPS: &[Group] = &[
    Group {
        name: "gh",
        programs: &["gh"],
        env_names: GIT_ENV_NAMES,
        env_prefixes: GIT_ENV_PREFIXES,
    },
    Group {
        name: "git",
        programs: &["git"],
        env_names: GIT_ENV_NAMES,
        env_prefixes: GIT_ENV_PREFIXES,
    },
    Group {
        name: "python-gate",
        programs: &["uv"],
        env_names: &["CI", "VIRTUAL_ENV"],
        env_prefixes: &["UV_", "PYTHON", "PYTEST_", "RUFF_"],
    },
];

/// Admitted to every group. No secret belongs here.
const COMMON_ENV_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
    "TMPDIR",
    "TMP",
    "TEMP",
    "NO_COLOR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // Tool homes that repository hooks need.
    "DENO_DIR",
    "CARGO_HOME",
    "CARGO_TARGET_DIR",
    "CARGO_BUILD_JOBS",
    "RUSTUP_HOME",
    "GEM_HOME",
    "npm_config_cache",
    "PLAYWRIGHT_BROWSERS_PATH",
    "CHROMIUM_PATH",
    // The switches `container/Containerfile` sets for every process: telemetry
    // and update checks off, and repository gates keep the baked toolchain.
    "DO_NOT_TRACK",
    "POWERSHELL_TELEMETRY_OPTOUT",
    "POWERSHELL_UPDATECHECK",
    "RTK_TELEMETRY_DISABLED",
    "RTK_SUPPRESS_HOOK_WARNING",
    "EMULATOR_TELEMETRY",
    "SEMGREP_ENABLE_VERSION_CHECK",
    "QUALITY_SKIP_RUST_UPDATE",
    // Windows.
    "SystemRoot",
    "SYSTEMDRIVE",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PATHEXT",
    "COMSPEC",
];
const COMMON_ENV_PREFIXES: &[&str] = &["LC_", "XDG_"];

/// The marks of the starts a process descends from, outermost first and joined
/// by `:`. A child inherits it, so it still tells whose a daemon is after the
/// daemon has left its parent and its process group.
const MARK_ENV: &str = "VIBECODER_START_MARK";

/// The crate's own short tools, by bare name. They start no children: `sh` is
/// only given built-ins to run.
const HELPERS: &[&str] = if cfg!(windows) {
    &["taskkill"]
} else {
    &["ps", "sh"]
};

/// How long one of those tools may run, its output included. At the limit only
/// the tool itself is stopped: `stop_tree` needs these tools.
const HELPER_LIMIT: Duration = Duration::from_secs(10);

/// How long a process has to leave after TERM before it is killed.
const GRACE: Duration = Duration::from_secs(5);

/// How a started process ended.
#[derive(Debug, PartialEq)]
pub enum Finished {
    /// Its exit code; on unix, 128 plus the signal that killed it.
    Exited(i32),
    /// It ran past the limit and was stopped.
    TimedOut,
}

/// Why nothing ran.
#[derive(Debug)]
pub enum StartError {
    Refused {
        program: String,
        reason: String,
    },
    NotStarted {
        program: String,
        error: std::io::Error,
    },
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused { program, reason } => write!(f, "program {program:?} {reason}"),
            Self::NotStarted { error, .. } => write!(f, "{error}"),
        }
    }
}

/// Run `program` from `group` with the caller's stdin, stdout and stderr.
/// `extra_env` names further variables to pass on from this process.
pub fn start(
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    extra_env: &[String],
) -> Result<Finished, StartError> {
    let parent = std::env::vars_os();
    start_with(parent, group, program, args, limit, extra_env, GRACE)
}

/// What a captured start printed, and how it ended.
#[derive(Debug)]
pub struct Captured {
    pub finished: Finished,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Run `program` from `group` in `cwd`, with no stdin, and keep what it prints
/// instead of passing it on (Issue #6369). The same list, environment and
/// time limit as [`start`]; output that a stopped program leaves unread after
/// the limit is dropped.
pub fn capture(
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
) -> Result<Captured, StartError> {
    capture_with(std::env::vars_os(), group, program, args, limit, cwd, GRACE)
}

fn capture_with(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
    grace: Duration,
) -> Result<Captured, StartError> {
    let mut output = Output::Capture {
        cwd: cwd.to_path_buf(),
        stdout: None,
        stderr: None,
    };
    let finished = start_into(parent, group, program, args, limit, &[], grace, &mut output)?;
    let Output::Capture { stdout, stderr, .. } = output else {
        unreachable!("the output mode is set above")
    };
    // The pipes close when the program ends; a descendant that still holds
    // one open costs at most one more grace period.
    let collect = |pipe: Option<Receiver<std::io::Result<Vec<u8>>>>| {
        pipe.and_then(|pipe| pipe.recv_timeout(grace).ok())
            .and_then(Result::ok)
            .unwrap_or_default()
    };
    Ok(Captured {
        finished,
        stdout: collect(stdout),
        stderr: collect(stderr),
    })
}

/// Where a started program's output goes.
enum Output {
    Inherit,
    Capture {
        cwd: std::path::PathBuf,
        stdout: Option<Receiver<std::io::Result<Vec<u8>>>>,
        stderr: Option<Receiver<std::io::Result<Vec<u8>>>>,
    },
}

fn start_with(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    extra_env: &[String],
    grace: Duration,
) -> Result<Finished, StartError> {
    start_into(
        parent,
        group,
        program,
        args,
        limit,
        extra_env,
        grace,
        &mut Output::Inherit,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "start_with's, plus where output goes"
)]
fn start_into(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    extra_env: &[String],
    grace: Duration,
    output: &mut Output,
) -> Result<Finished, StartError> {
    let refused = |reason: String| StartError::Refused {
        program: program.to_string(),
        reason,
    };
    let group = GROUPS
        .iter()
        .find(|known| known.name == group)
        .ok_or_else(|| refused(format!("has an unknown group: {group:?}")))?;
    if !group.programs.contains(&program) {
        return Err(refused(format!("is not on the {} list", group.name)));
    }
    if limit.is_zero() {
        return Err(refused("was given a time limit of zero".to_string()));
    }
    let not_started = |error| StartError::NotStarted {
        program: program.to_string(),
        error,
    };

    let mark = new_mark();
    let mut marks = OsString::new();
    let mut env = Vec::new();
    for (name, value) in parent {
        if name == MARK_ENV {
            // Kept, so an outer start still finds what this one leaves.
            marks = value;
            marks.push(":");
        } else if admits(group, extra_env, &name) {
            env.push((name, value));
        }
    }
    marks.push(&mark);

    #[expect(clippy::disallowed_methods)]
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .env(MARK_ENV, marks);
    if let Output::Capture { cwd, .. } = output {
        command
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
    }
    // Its own process group, so children that lose their parent are still found.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.spawn().map_err(not_started)?;
    if let Output::Capture { stdout, stderr, .. } = output {
        // Drained while waiting: a full pipe would block the program.
        *stdout = child.stdout.take().map(drain);
        *stderr = child.stderr.take().map(drain);
    }

    match wait_until(&mut child, limit) {
        Ok(Some(status)) => Ok(Finished::Exited(exit_code(status))),
        Ok(None) => {
            stop_tree(&mut child, grace, Some(&mark));
            Ok(Finished::TimedOut)
        }
        Err(error) => {
            stop_tree(&mut child, grace, Some(&mark));
            Err(not_started(error))
        }
    }
}

/// A mark no other start has: a pid alone is reused.
fn new_mark() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let next = NEXT.fetch_add(1, Ordering::Relaxed);
    // Before 1970 the pid and the counter are all there is.
    let now = UNIX_EPOCH.elapsed().map_or(0, |now| now.as_nanos());
    format!("{}-{now}-{next}", std::process::id())
}

/// Poll for the child's exit; `None` when it is still running after `limit`.
fn wait_until(child: &mut Child, limit: Duration) -> std::io::Result<Option<ExitStatus>> {
    let deadline = Instant::now().checked_add(limit);
    let mut pause = Duration::from_millis(1);
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        let left = deadline.map(|end| end.saturating_duration_since(Instant::now()));
        if left.is_some_and(|left| left.is_zero()) {
            return Ok(None);
        }
        sleep(left.map_or(pause, |left| pause.min(left)));
        pause = (pause * 2).min(Duration::from_millis(20));
    }
}

fn admits(group: &Group, extra_env: &[String], name: &OsStr) -> bool {
    let name = name.as_encoded_bytes();
    // Windows variable names have no case.
    let same = |a: &[u8], b: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b.as_bytes())
        } else {
            a == b.as_bytes()
        }
    };
    COMMON_ENV_NAMES
        .iter()
        .chain(group.env_names)
        .copied()
        .chain(extra_env.iter().map(String::as_str))
        .any(|admitted| same(name, admitted))
        || COMMON_ENV_PREFIXES
            .iter()
            .chain(group.env_prefixes)
            .any(|prefix| {
                name.get(..prefix.len())
                    .is_some_and(|head| same(head, prefix))
            })
}

fn exit_code(status: ExitStatus) -> i32 {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return 128 + signal;
    }
    status.code().unwrap_or(1)
}

/// Run one of the crate's own tools, given nothing but PATH (and, on Windows,
/// SystemRoot, which its programs need to start).
pub fn helper(program: &str, args: &[impl AsRef<OsStr>]) -> std::io::Result<std::process::Output> {
    helper_within(program, args, HELPER_LIMIT)
}

fn helper_within(
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
) -> std::io::Result<std::process::Output> {
    if !HELPERS.contains(&program) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("program {program:?} is not on the helper list"),
        ));
    }
    // The shell is not looked up: a caller's PATH need not hold one.
    let path = if program == "sh" { "/bin/sh" } else { program };
    #[expect(clippy::disallowed_methods)]
    let mut command = Command::new(path);
    command
        .args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let names: &[&str] = if cfg!(windows) {
        &["PATH", "SystemRoot"]
    } else {
        &["PATH"]
    };
    for name in names {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let too_long = || {
        std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "{program} ran longer than {} ms and was stopped",
                limit.as_millis()
            ),
        )
    };
    let deadline = Instant::now().checked_add(limit);
    let mut child = command.spawn()?;
    // Both are drained while waiting: a full pipe would block the child.
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);
    let status = match wait_until(&mut child, limit) {
        Ok(Some(status)) => status,
        result => {
            // Only the direct child: `stop_tree` itself uses `helper`. Both
            // fail only when the child has already gone.
            let _ = child.kill();
            let _ = child.wait();
            return Err(result.err().unwrap_or_else(too_long));
        }
    };
    // Bounded too, should anything else ever hold a pipe open.
    let collect = |pipe: Option<Receiver<std::io::Result<Vec<u8>>>>| match pipe {
        Some(pipe) => {
            let left = deadline.map_or(limit, |end| end.saturating_duration_since(Instant::now()));
            pipe.recv_timeout(left).map_err(|_| too_long())?
        }
        None => Ok(Vec::new()),
    };
    Ok(std::process::Output {
        status,
        stdout: collect(stdout)?,
        stderr: collect(stderr)?,
    })
}

/// Read a pipe to its end on another thread.
fn drain(mut pipe: impl Read + Send + 'static) -> Receiver<std::io::Result<Vec<u8>>> {
    let (send, receive) = channel();
    spawn(move || {
        let mut bytes = Vec::new();
        let read = pipe.read_to_end(&mut bytes).map(|_| bytes);
        // Fails only when the caller has given up.
        let _ = send.send(read);
    });
    receive
}

/// Why a tool failed, its stderr redacted; `None` when it succeeded.
#[cfg(any(test, not(target_os = "linux")))]
fn failure(result: &std::io::Result<std::process::Output>) -> Option<String> {
    match result {
        Ok(output) if output.status.success() => None,
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stderr = crate::hook_redaction::redact(stderr.trim());
            Some(format!("{}: {stderr}", output.status))
        }
        Err(error) => Some(error.to_string()),
    }
}

#[cfg(windows)]
fn stop_tree(child: &mut Child, _grace: Duration, _mark: Option<&str>) {
    let pid = child.id().to_string();
    if let Some(why) = failure(&helper("taskkill", &["/T", "/F", "/PID", &pid])) {
        eprintln!("vibecoder: taskkill failed: {why}");
    }
    // Both fail only when the child has already gone.
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(unix)]
pub(crate) use unix::stop_tree;

#[cfg(unix)]
mod unix {
    use super::*;
    use std::collections::HashSet;
    use std::sync::Once;

    /// A live process. The start time tells a reused pid from the original.
    #[derive(Debug, PartialEq)]
    pub(super) struct Proc {
        pub(super) pid: u32,
        pub(super) ppid: u32,
        pub(super) pgrp: u32,
        pub(super) started: String,
        /// Its environment holds the mark of the start being stopped.
        pub(super) marked: bool,
    }

    type Known = HashSet<(u32, String)>;

    /// TERM the tree, wait up to `grace`, then KILL until none of it remains.
    /// `mark` is what the child was started with in `MARK_ENV`, if anything.
    pub(crate) fn stop_tree(child: &mut Child, grace: Duration, mark: Option<&str>) {
        let root = child.id();
        let scan = |root, reaped, known: &mut Known| select(snapshot(mark), root, reaped, known);
        let mut known = Known::new();
        let mut reaped = false;
        signal("TERM", &with_root(scan(root, reaped, &mut known), root));
        let end = Instant::now() + grace;
        loop {
            reaped |= matches!(child.try_wait(), Ok(Some(_)));
            let gone = scan(root, reaped, &mut known).is_empty() && reaped;
            if gone || Instant::now() >= end {
                break;
            }
            sleep(Duration::from_millis(20));
        }
        for _ in 0..20 {
            let left = scan(root, reaped, &mut known);
            if left.is_empty() {
                break;
            }
            signal("KILL", &left);
            // Fails only when the child has already gone.
            let _ = child.kill();
            sleep(Duration::from_millis(50));
            reaped |= matches!(child.try_wait(), Ok(Some(_)));
        }
        let _ = child.kill();
        let _ = child.wait();
        let left = scan(root, true, &mut known);
        if !left.is_empty() {
            eprintln!("vibecoder: still running after KILL: {left:?}");
        }
    }

    /// The unreaped child's pid is ours even when the snapshot failed.
    pub(super) fn with_root(mut pids: Vec<u32>, root: u32) -> Vec<u32> {
        if !pids.contains(&root) {
            pids.push(root);
        }
        pids
    }

    /// The pids of `processes` in the tree, remembered in `known` for the next
    /// snapshot.
    pub(super) fn select(
        processes: Vec<Proc>,
        root: u32,
        reaped: bool,
        known: &mut Known,
    ) -> Vec<u32> {
        let is_known = |p: &Proc| known.contains(&(p.pid, p.started.clone()));
        // Once the child is reaped its pid can be reused, unless a process we
        // already know still holds the group open.
        let ours = !reaped || processes.iter().any(|p| p.pgrp == root && is_known(p));
        let mut tree: HashSet<u32> = processes
            .iter()
            .filter(|p| p.marked || is_known(p) || (ours && (p.pgrp == root || p.pid == root)))
            .map(|p| p.pid)
            .collect();
        loop {
            let before = tree.len();
            for process in &processes {
                if tree.contains(&process.ppid) {
                    tree.insert(process.pid);
                }
            }
            if tree.len() == before {
                break;
            }
        }
        tree.retain(|&pid| pid > 1 && pid != std::process::id());
        known.extend(
            processes
                .into_iter()
                .filter(|p| tree.contains(&p.pid))
                .map(|p| (p.pid, p.started)),
        );
        tree.into_iter().collect()
    }

    /// std has no call that sends a signal; the shell's built-in `kill` needs no program on PATH.
    fn signal(name: &str, pids: &[u32]) {
        if pids.is_empty() {
            return;
        }
        let script = r#"signal=$1; shift; kill -s "$signal" "$@""#;
        let mut args = vec!["-c".into(), script.into(), "sh".into(), name.to_string()];
        args.extend(pids.iter().map(u32::to_string));
        // A failing status only means a process left first.
        if let Err(error) = helper("sh", &args) {
            eprintln!("vibecoder: could not run kill: {error}");
        }
    }

    #[cfg(target_os = "linux")]
    fn snapshot(mark: Option<&str>) -> Vec<Proc> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            // Once only: `stop_tree` polls.
            static WARNED: Once = Once::new();
            WARNED.call_once(|| eprintln!("vibecoder: cannot read /proc"));
            return Vec::new();
        };
        entries
            .filter_map(|entry| {
                let pid = entry.ok()?.file_name().to_str()?.parse().ok()?;
                let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
                let mut process = parse_stat(pid, &String::from_utf8_lossy(&stat))?;
                process.marked = mark.is_some_and(|mark| {
                    // Unreadable for another user's process, one that made
                    // itself non-dumpable, or one that left.
                    std::fs::read(format!("/proc/{pid}/environ"))
                        .is_ok_and(|environ| holds_mark(&environ, mark))
                });
                Some(process)
            })
            .collect()
    }

    /// Whether `environ`, as `/proc` shows it, has `mark` in `MARK_ENV`.
    #[cfg(target_os = "linux")]
    pub(super) fn holds_mark(environ: &[u8], mark: &str) -> bool {
        environ.split(|&byte| byte == 0).any(|entry| {
            entry
                .strip_prefix(MARK_ENV.as_bytes())
                .and_then(|rest| rest.strip_prefix(b"="))
                .is_some_and(|marks| marks.split(|&b| b == b':').any(|m| m == mark.as_bytes()))
        })
    }

    /// `/proc/<pid>/stat`. The name may hold spaces and `)`, so the fields are
    /// read after the last `)`. A zombie has already stopped.
    #[cfg(target_os = "linux")]
    fn parse_stat(pid: u32, stat: &str) -> Option<Proc> {
        let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
        if matches!(*fields.first()?, "Z" | "X") {
            return None;
        }
        Some(Proc {
            pid,
            ppid: fields.get(1)?.parse().ok()?,
            pgrp: fields.get(2)?.parse().ok()?,
            started: (*fields.get(19)?).to_string(),
            marked: false,
        })
    }

    /// `ps` does not show every process's environment, so nothing is marked.
    #[cfg(not(target_os = "linux"))]
    fn snapshot(_mark: Option<&str>) -> Vec<Proc> {
        let result = helper("ps", &["-axo", "pid=,ppid=,pgid=,stat=,lstart="]);
        if let Some(why) = failure(&result) {
            // Once only: `stop_tree` polls.
            static WARNED: Once = Once::new();
            WARNED.call_once(|| eprintln!("vibecoder: could not list processes: {why}"));
        }
        match result {
            Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter_map(parse_ps)
                .collect(),
            _ => Vec::new(),
        }
    }

    /// One `ps` line; `lstart` is the rest of it.
    #[cfg(any(test, not(target_os = "linux")))]
    pub(super) fn parse_ps(line: &str) -> Option<Proc> {
        let mut fields = line.split_whitespace();
        let pid = fields.next()?.parse().ok()?;
        let ppid = fields.next()?.parse().ok()?;
        let pgrp = fields.next()?.parse().ok()?;
        if fields.next()?.starts_with('Z') {
            return None;
        }
        let started = fields.collect::<Vec<_>>().join(" ");
        (!started.is_empty()).then_some(Proc {
            pid,
            ppid,
            pgrp,
            started,
            marked: false,
        })
    }
}

/// The `start-process` subcommand. Nothing is printed to stdout.
pub fn command(args: &[String]) -> ExitCode {
    let (code, message) = cli(std::env::vars_os(), args);
    if let Some(message) = message {
        // The child's stderr may end mid-line; the caller reads whole lines.
        if code == 124 {
            eprintln!();
        }
        eprintln!("vibecoder start-process: {message}");
    }
    ExitCode::from(code)
}

/// The exit code and the line for stderr.
fn cli(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    args: &[String],
) -> (u8, Option<String>) {
    let request = match parse(args) {
        Ok(request) => request,
        Err(reason) => return (125, Some(format!("usage: {reason}"))),
    };
    let (program, limit) = (request.program, Duration::from_millis(request.timeout_ms));
    match start_with(
        parent,
        request.group,
        program,
        request.args,
        limit,
        &request.env,
        GRACE,
    ) {
        // Never 0 for a code that does not fit (Windows).
        Ok(Finished::Exited(code)) => (u8::try_from(code).unwrap_or(1), None),
        Ok(Finished::TimedOut) => (
            124,
            Some(format!(
                "timeout: {program} ran longer than {} ms and was stopped",
                request.timeout_ms
            )),
        ),
        Err(error @ StartError::Refused { .. }) => (126, Some(format!("refused: {error}"))),
        Err(StartError::NotStarted { program, error }) => {
            (127, Some(format!("not started: {program}: {error}")))
        }
    }
}

struct Request<'a> {
    group: &'a str,
    timeout_ms: u64,
    env: Vec<String>,
    program: &'a str,
    args: &'a [String],
}

fn parse(args: &[String]) -> Result<Request<'_>, String> {
    let (mut group, mut timeout_ms, mut env) = (None, None, Vec::new());
    let mut rest = args.iter();
    loop {
        let option = rest.next().ok_or("-- <program> is required")?;
        if option == "--" {
            break;
        }
        if !["--group", "--timeout-ms", "--env"].contains(&option.as_str()) {
            return Err(format!("unknown option: {option}"));
        }
        let value = rest
            .next()
            .ok_or_else(|| format!("{option} needs a value"))?;
        match option.as_str() {
            "--group" => group = Some(value.as_str()),
            "--timeout-ms" => {
                let number = value.parse::<u64>();
                timeout_ms = Some(number.map_err(|_| "--timeout-ms takes a whole number")?);
            }
            // The text is not echoed: after `=` it may be a secret.
            _ if value.is_empty() || value.contains('=') => {
                return Err("--env takes a variable name only".to_string());
            }
            _ => env.push(value.clone()),
        }
    }
    let (program, args) = rest
        .as_slice()
        .split_first()
        .ok_or("-- <program> is required")?;
    Ok(Request {
        group: group.ok_or("--group is required")?,
        timeout_ms: timeout_ms.ok_or("--timeout-ms is required")?,
        env,
        program,
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(60);

    fn words(args: &[&str]) -> Vec<String> {
        args.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn the_table_is_exactly_this() {
        let table: Vec<_> = GROUPS.iter().map(|g| (g.name, g.programs)).collect();
        let expected: [(&str, &[&str]); 3] =
            [("gh", &["gh"]), ("git", &["git"]), ("python-gate", &["uv"])];
        assert_eq!(table, expected);
    }

    #[test]
    fn every_group_passes_on_the_settings_the_image_bakes_in() {
        // The worker's own: no program a group lists has a use for them.
        let worker_only = [
            "VIBE_BASE_DIR",
            "VIBE_IMAGE_AGENT_PROVIDERS",
            "VIBE_DENO_SEED_DIR",
        ];
        let containerfile = include_str!("../../Containerfile").replace("\\\n", " ");
        let baked: Vec<&str> = containerfile
            .lines()
            .filter_map(|line| line.strip_prefix("ENV "))
            .flat_map(str::split_whitespace)
            .filter_map(|pair| pair.split_once('=').map(|(name, _)| name))
            .collect();
        // Both ends of the file, and a continued line, were read.
        for name in ["PATH", "LANG", "DO_NOT_TRACK", "VIBE_DENO_SEED_DIR"] {
            assert!(baked.contains(&name), "{name} was not read: {baked:?}");
        }
        for group in GROUPS {
            for name in baked.iter().filter(|name| !worker_only.contains(name)) {
                assert!(
                    admits(group, &[], OsStr::new(name)),
                    "{} drops {name}",
                    group.name
                );
            }
        }
    }

    #[test]
    fn every_group_refuses_what_is_not_on_its_list() {
        for group in GROUPS {
            let paths = group.programs.iter().map(|p| format!("/usr/bin/{p}"));
            for program in paths.chain(words(&["sh", "curl", "/tmp/git", ""])) {
                let none: [&str; 0] = [];
                let error = start(group.name, &program, &none, LONG, &[]).unwrap_err();
                assert!(matches!(error, StartError::Refused { .. }), "{error:?}");
                assert!(error.to_string().contains(&format!("{program:?}")));
            }
        }
    }

    #[test]
    fn the_command_line_reports_usage_and_refusals() {
        for (args, code, start) in [
            (
                &["--group", "git", "--timeout-ms", "5"][..],
                125,
                "usage: -- <program> is required",
            ),
            (
                &["--group", "git", "--timeout-ms", "5", "--"][..],
                125,
                "usage: -- <program> is required",
            ),
            (
                &["--timeout-ms", "5", "--", "git"][..],
                125,
                "usage: --group is required",
            ),
            (
                &["--group", "git", "--", "git"][..],
                125,
                "usage: --timeout-ms is required",
            ),
            (
                &["--group", "git", "--timeout-ms", "x", "--", "git"][..],
                125,
                "usage: --timeout-ms takes a whole number",
            ),
            (
                &[
                    "--group",
                    "git",
                    "--timeout-ms",
                    "5",
                    "--env",
                    "A=hidden",
                    "--",
                    "git",
                ][..],
                125,
                "usage: --env takes a variable name only",
            ),
            (
                &[
                    "--group",
                    "git",
                    "--timeout-ms",
                    "5",
                    "--env",
                    "",
                    "--",
                    "git",
                ][..],
                125,
                "usage: --env takes a variable name only",
            ),
            (
                &["--group", "git", "--timeout-ms", "5", "--env"][..],
                125,
                "usage: --env needs a value",
            ),
            (
                &[
                    "--group",
                    "git",
                    "--timeout-ms",
                    "5",
                    "--other",
                    "x",
                    "--",
                    "git",
                ][..],
                125,
                "usage: unknown option: --other",
            ),
            (
                &["--group", "git", "--timeout-ms", "5", "--", "gh"][..],
                126,
                "refused: program \"gh\" is not on the git list",
            ),
            (
                &["--group", "no", "--timeout-ms", "5", "--", "gh"][..],
                126,
                "refused: program \"gh\" has an unknown group: \"no\"",
            ),
            (
                &["--group", "gh", "--timeout-ms", "0", "--", "gh"][..],
                126,
                "refused: program \"gh\" was given a time limit of zero",
            ),
        ] {
            let (got, message) = cli(Vec::new(), &words(args));
            let message = message.unwrap();
            assert_eq!(got, code, "{args:?}: {message}");
            assert!(message.starts_with(start), "{args:?}: {message}");
            assert!(!message.contains("hidden"), "{message}");
        }
    }

    #[cfg(unix)]
    mod running {
        use super::*;
        use std::path::{Path, PathBuf};
        use std::sync::atomic::{AtomicUsize, Ordering};

        /// A directory where every listed program is a link to `sh`. Links are
        /// not written to, so a parallel fork cannot leave one "text file busy".
        struct Stubs(PathBuf);

        impl Stubs {
            fn new() -> Self {
                static NEXT: AtomicUsize = AtomicUsize::new(0);
                let next = NEXT.fetch_add(1, Ordering::Relaxed);
                let name = format!("vibecoder-start-{}-{next}", std::process::id());
                let dir = std::env::temp_dir().join(name);
                std::fs::create_dir(&dir).unwrap();
                for program in GROUPS.iter().flat_map(|group| group.programs) {
                    std::os::unix::fs::symlink("/bin/sh", dir.join(program)).unwrap();
                }
                Self(dir)
            }

            fn parent(&self, more: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
                let path = format!("{}:/usr/bin:/bin", self.0.display());
                [("PATH", path.as_str())]
                    .iter()
                    .chain(more)
                    .map(|&(name, value)| (name.into(), value.into()))
                    .collect()
            }

            /// Run `script` as `group`'s program, with this directory as `$0`.
            fn sh(
                &self,
                group: &Group,
                script: &str,
                limit: Duration,
                more: &[(&str, &str)],
                extra: &[String],
            ) -> Finished {
                let args: [&OsStr; 3] = ["-c".as_ref(), script.as_ref(), self.0.as_ref()];
                let grace = Duration::from_millis(200);
                let parent = self.parent(more);
                let program = group.programs[0];
                start_with(parent, group.name, program, &args, limit, extra, grace).unwrap()
            }

            fn pid(&self, name: &str) -> String {
                let text = std::fs::read_to_string(self.0.join(name)).unwrap();
                text.trim().to_string()
            }
        }

        impl Drop for Stubs {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        #[expect(clippy::disallowed_methods)]
        fn tool(program: &str, args: &[&str]) -> std::process::Output {
            Command::new(program).args(args).output().unwrap()
        }

        fn alive(pid: &str) -> bool {
            let output = tool("ps", &["-o", "stat=", "-p", pid]);
            let stat = String::from_utf8_lossy(&output.stdout);
            !stat.trim().is_empty() && !stat.trim().starts_with('Z')
        }

        #[test]
        fn helper_runs_only_the_tools_on_its_list() {
            for program in ["curl", "/bin/sh", ""] {
                let none: [&str; 0] = [];
                let error = helper(program, &none).unwrap_err();
                assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
                let expected = format!("program {program:?} is not on the helper list");
                assert_eq!(error.to_string(), expected);
            }
            let output = helper("sh", &["-c", "exit 3"]).unwrap();
            assert_eq!(output.status.code(), Some(3));
        }

        #[test]
        fn a_failed_tool_is_reported_with_its_stderr_redacted() {
            let run = |script| failure(&helper("sh", &["-c", script]));
            assert_eq!(run("exit 0"), None);
            let token = format!("ghp_{}", "aB3dE6".repeat(6));
            let why = run(&format!("echo denied {token} >&2; exit 3")).unwrap();
            assert!(why.starts_with("exit status: 3: denied "), "{why}");
            assert!(!why.contains(&token), "{why}");
            let none: [&str; 0] = [];
            let why = failure(&helper("curl", &none)).unwrap();
            assert_eq!(why, "program \"curl\" is not on the helper list");
        }

        #[test]
        fn a_helper_that_outruns_its_limit_is_stopped() {
            let limit = Duration::from_millis(200);
            let error = helper_within("sh", &["-c", "exec sleep 60"], limit).unwrap_err();
            assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
            let expected = "sh ran longer than 200 ms and was stopped";
            assert_eq!(error.to_string(), expected);
        }

        #[test]
        fn a_helper_may_write_more_than_a_pipe_holds() {
            let script = "i=0; while [ $i -lt 20000 ]; do echo 0123456789; i=$((i+1)); done";
            let output = helper("sh", &["-c", script]).unwrap();
            assert!(output.status.success(), "{}", output.status);
            assert_eq!(output.stdout.len(), 220_000);
        }

        #[test]
        fn a_listed_program_runs_and_its_exit_code_passes_through() {
            let stubs = Stubs::new();
            for group in GROUPS {
                let finished = stubs.sh(group, "exit 7", LONG, &[], &[]);
                assert_eq!(finished, Finished::Exited(7), "{}", group.name);
            }
            let killed = stubs.sh(&GROUPS[0], "kill -KILL $$", LONG, &[], &[]);
            assert_eq!(killed, Finished::Exited(128 + 9));
        }

        #[test]
        fn a_timeout_message_makes_no_claim_about_children() {
            let stubs = Stubs::new();
            let args = ["--group", "git", "--timeout-ms", "300", "--", "git"];
            let args = words(&[&args[..], &["-c", "exec sleep 60"]].concat());
            let (code, message) = cli(stubs.parent(&[]), &args);
            assert_eq!(code, 124);
            // `stop_tree` names the ones it saw survive; it cannot see them all.
            let expected = "timeout: git ran longer than 300 ms and was stopped";
            assert_eq!(message.unwrap(), expected);
        }

        #[test]
        fn a_program_that_is_not_installed_could_not_start() {
            let parent = [("PATH".into(), Path::new("/nonexistent").into())];
            let args = words(&["--group", "git", "--timeout-ms", "5000", "--", "git"]);
            let (code, message) = cli(parent, &args);
            assert_eq!(code, 127);
            let message = message.unwrap();
            assert!(message.starts_with("not started: git: "), "{message}");
            assert!(message.contains("No such file or directory"), "{message}");
        }

        #[test]
        fn only_admitted_variables_reach_the_child() {
            let stubs = Stubs::new();
            let parent = [
                ("GH_TOKEN", "a"),
                ("LC_ALL", "C"),
                ("GITHUB_APP_PRIVATE_KEY_PATH", "b"),
                ("ANTHROPIC_API_KEY", "c"),
                ("NAMED_BY_CALLER", "d"),
                ("UNNAMED", "e"),
                ("DO_NOT_TRACK", "1"),
            ];
            let extra = words(&["NAMED_BY_CALLER"]);
            stubs.sh(&GROUPS[0], "env > \"$0/env\"", LONG, &parent, &extra);
            let env = std::fs::read_to_string(stubs.0.join("env")).unwrap();
            let has = |name: &str| env.lines().any(|l| l.starts_with(&format!("{name}=")));
            for name in ["PATH", "GH_TOKEN", "LC_ALL", "NAMED_BY_CALLER"] {
                assert!(has(name), "{name} is missing");
            }
            assert!(env.lines().any(|l| l == "DO_NOT_TRACK=1"), "{env}");
            for name in [
                "GITHUB_APP_PRIVATE_KEY_PATH",
                "ANTHROPIC_API_KEY",
                "UNNAMED",
                "HOME",
            ] {
                assert!(!has(name), "{name} leaked");
            }
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn each_start_adds_its_own_mark_to_the_ones_it_was_given() {
            let stubs = Stubs::new();
            let mut seen = Vec::new();
            for _ in 0..2 {
                let script = "printf %s \"$VIBECODER_START_MARK\" > \"$0/mark\"";
                stubs.sh(&GROUPS[0], script, LONG, &[(MARK_ENV, "outer")], &[]);
                let marks = std::fs::read_to_string(stubs.0.join("mark")).unwrap();
                let own = marks.strip_prefix("outer:").unwrap().to_string();
                let environ = format!("A=b\0{MARK_ENV}={marks}\0C=d\0");
                for (mark, held) in [("outer", true), (&own, true), ("oute", false), ("b", false)] {
                    assert_eq!(unix::holds_mark(environ.as_bytes(), mark), held, "{mark}");
                }
                seen.push(own);
            }
            assert_ne!(seen[0], seen[1]);
        }

        /// Capture `script` run as `gh` in `cwd`, with this directory as `$0`.
        fn captured(stubs: &Stubs, script: &str, limit: Duration, cwd: &Path) -> Captured {
            let args: [&OsStr; 3] = ["-c".as_ref(), script.as_ref(), stubs.0.as_ref()];
            let grace = Duration::from_millis(200);
            capture_with(stubs.parent(&[]), "gh", "gh", &args, limit, cwd, grace).unwrap()
        }

        #[test]
        fn a_capture_keeps_both_streams_runs_in_the_directory_given_and_reads_no_stdin() {
            let stubs = Stubs::new();
            let script = "pwd; printf 'on err' >&2; cat; exit 3";
            let out = captured(&stubs, script, LONG, &stubs.0);
            assert_eq!(out.finished, Finished::Exited(3));
            let pwd = std::fs::canonicalize(&stubs.0).unwrap();
            assert_eq!(
                String::from_utf8(out.stdout).unwrap(),
                format!("{}\n", pwd.display())
            );
            assert_eq!(String::from_utf8(out.stderr).unwrap(), "on err");
        }

        #[test]
        fn a_capture_drains_more_than_a_pipe_holds() {
            let stubs = Stubs::new();
            // 1 MiB, far past a pipe buffer: undrained, the program would block.
            let script = "head -c 1048576 /dev/zero";
            let out = captured(&stubs, script, LONG, &stubs.0);
            assert_eq!(out.finished, Finished::Exited(0));
            assert_eq!(out.stdout.len(), 1_048_576);
        }

        #[test]
        fn a_capture_past_its_limit_is_stopped_and_says_so() {
            let stubs = Stubs::new();
            let started = Instant::now();
            let out = captured(
                &stubs,
                "echo begun; sleep 30",
                Duration::from_millis(300),
                &stubs.0,
            );
            assert_eq!(out.finished, Finished::TimedOut);
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn a_capture_refuses_what_start_refuses() {
            let stubs = Stubs::new();
            let args: [&str; 0] = [];
            let grace = Duration::from_millis(200);
            let refused =
                capture_with(stubs.parent(&[]), "gh", "git", &args, LONG, &stubs.0, grace);
            assert!(
                matches!(refused, Err(StartError::Refused { .. })),
                "{refused:?}"
            );
        }

        #[test]
        fn a_value_that_is_not_utf8_passes_unharmed() {
            use std::os::unix::ffi::OsStringExt;
            let stubs = Stubs::new();
            let mut parent = stubs.parent(&[]);
            parent.push(("GH_TOKEN".into(), OsString::from_vec(vec![b'a', 0xff])));
            let args: [&OsStr; 3] = [
                "-c".as_ref(),
                "printf %s \"$GH_TOKEN\" > \"$0/value\"".as_ref(),
                stubs.0.as_ref(),
            ];
            start_with(parent, "gh", "gh", &args, LONG, &[], GRACE).unwrap();
            assert_eq!(std::fs::read(stubs.0.join("value")).unwrap(), [b'a', 0xff]);
        }

        #[test]
        fn a_timeout_stops_the_whole_tree_and_nothing_else() {
            // A child and grandchild that ignore TERM, a process whose parent
            // has exited, and (where there is `setsid`) one in another session
            // and a daemon: another session, and its parent has exited.
            const TREE: &str = r#"
                (trap '' TERM
                 sh -c 'sleep 60 & echo $! > "$0/grandchild"; wait' "$0" &
                 echo $! > "$0/child"
                 if command -v setsid >/dev/null; then
                     setsid sleep 60 & echo $! > "$0/session"
                     setsid sh -c 'sleep 60 & echo $! > "$0/daemon"' "$0"
                 fi
                 wait) >/dev/null 2>&1 &
                (sleep 60 >/dev/null 2>&1 & echo $! > "$0/orphan")
                wait
            "#;
            let stubs = Stubs::new();
            #[expect(clippy::disallowed_methods)]
            let mut bystander = Command::new("sleep").arg("60").spawn().unwrap();
            let limit = Duration::from_secs(3);
            let finished = stubs.sh(&GROUPS[1], TREE, limit, &[], &[]);
            assert_eq!(finished, Finished::TimedOut);
            let mut names = vec!["child", "grandchild", "orphan"];
            if stubs.0.join("session").exists() {
                names.push("session");
                // Only Linux shows the mark that finds it.
                if cfg!(target_os = "linux") {
                    names.push("daemon");
                }
            }
            for name in names {
                assert!(!alive(&stubs.pid(name)), "{name} is still running");
            }
            assert!(alive(&bystander.id().to_string()));
            bystander.kill().unwrap();
            bystander.wait().unwrap();
        }

        #[test]
        fn a_normal_exit_leaves_background_children_running() {
            let stubs = Stubs::new();
            // It ends by itself: its pid is not ours to signal once adopted.
            let script = "sleep 10 >/dev/null 2>&1 & echo $! > \"$0/background\"";
            let finished = stubs.sh(&GROUPS[1], script, LONG, &[], &[]);
            assert_eq!(finished, Finished::Exited(0));
            assert!(alive(&stubs.pid("background")));
        }

        #[test]
        fn only_processes_still_the_same_are_followed() {
            // (pid, ppid, second started); each but 10 leads its own group.
            let snapshot = |rows: &[(u32, u32, u32)]| -> Vec<unix::Proc> {
                rows.iter()
                    .map(|&(pid, ppid, started)| unix::Proc {
                        pid,
                        ppid,
                        pgrp: pid,
                        started: started.to_string(),
                        marked: false,
                    })
                    .collect()
            };
            let mut known = std::collections::HashSet::new();
            let mut select = |rows| {
                let mut found = unix::select(snapshot(rows), 10, false, &mut known);
                found.sort_unstable();
                found
            };
            let before = [
                (10, 1, 0),
                (11, 10, 1),
                (12, 11, 2),
                (13, 10, 2),
                (99, 1, 0),
            ];
            assert_eq!(select(&before), [10, 11, 12, 13]);
            // 11 has gone, 12 was adopted and has a child, 13's pid was reused.
            let after = [(10, 1, 0), (12, 1, 2), (14, 12, 3), (13, 1, 4), (99, 1, 0)];
            assert_eq!(select(&after), [10, 12, 14]);
        }

        #[test]
        fn a_reused_root_pid_is_left_alone_once_the_child_is_reaped() {
            // (pid, group, second started), all adopted by init.
            let select = |known: &[(u32, u32)], rows: &[(u32, u32, u32)]| {
                let processes = rows
                    .iter()
                    .map(|&(pid, pgrp, started)| unix::Proc {
                        pid,
                        ppid: 1,
                        pgrp,
                        started: started.to_string(),
                        marked: false,
                    })
                    .collect();
                let mut known = known
                    .iter()
                    .map(|&(pid, started)| (pid, started.to_string()))
                    .collect();
                let mut found = unix::select(processes, 10, true, &mut known);
                found.sort_unstable();
                found
            };
            let strangers = [(10, 10, 9), (20, 10, 9)];
            assert!(select(&[], &strangers).is_empty());
            assert!(select(&[(10, 0)], &strangers).is_empty());
            // A known member still holds the group open, so it is still ours.
            assert_eq!(select(&[(11, 1)], &[(11, 10, 1), (12, 10, 2)]), [11, 12]);
        }

        #[test]
        fn the_first_term_always_includes_the_child() {
            assert_eq!(unix::with_root(Vec::new(), 10), [10]);
            assert_eq!(unix::with_root(vec![11], 10), [11, 10]);
            assert_eq!(unix::with_root(vec![10, 11], 10), [10, 11]);
        }

        #[test]
        fn a_ps_line_is_read_and_a_zombie_is_skipped() {
            let line = "  12  1  34 Ss   Thu Dec 31 07:00:00 2026";
            assert_eq!(
                unix::parse_ps(line),
                Some(unix::Proc {
                    pid: 12,
                    ppid: 1,
                    pgrp: 34,
                    started: "Thu Dec 31 07:00:00 2026".to_string(),
                    marked: false,
                })
            );
            assert!(unix::parse_ps("12 1 12 Z Thu Dec 31 07:00:00 2026").is_none());
            assert!(unix::parse_ps("12 1 12 S").is_none());
        }
    }
}
