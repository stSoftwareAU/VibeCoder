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
//! On Linux the starter adopts the orphans a start leaves, so a descendant that
//! left both the process group and its parent before the limit is still
//! stopped, whatever it did to its environment or session; one that exits while
//! the program runs is reaped. A daemon keeps running past the limit on other
//! systems, if a callback hook started it (what runs a hook adopts nothing), or
//! if it runs as another user (it cannot be signalled; it is named on stderr).
//!
//! A signal sent to this program itself is not passed on to what it started.
//!
//! `vibecoder start-process --group <name> --timeout-ms <n> [--env <NAME>]...
//! -- <program> [args...]` returns the program's own exit code. `--env` takes
//! names only, never values: other processes can read argv.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant};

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
    // The crash channel's webhook (Issue #6591): proxies and certificates come
    // from the common names, and nothing else is needed.
    Group {
        name: "webhook",
        programs: &["curl"],
        env_names: &[],
        env_prefixes: &[],
    },
    // The restart recorder's Deno helper (Issue #6675): the crash comment's
    // `gh` needs the git names, and the worker's `gh` chokepoint its GitHub
    // App settings and the config file that names them. The caller puts
    // Deno's own directory first on PATH, since a group lists bare names only.
    Group {
        name: "deno-helper",
        programs: &["deno"],
        env_names: &[
            "GITHUB_TOKEN",
            "SSH_AUTH_SOCK",
            "SSH_ASKPASS",
            "CONFIG_FILE",
            "CONFIG_PATH",
            "GITHUB_APP_ID",
            "GITHUB_APP_INSTALLATION_ID",
            "GITHUB_APP_PRIVATE_KEY_PATH",
            "GITHUB_APP_REQUIRED",
        ],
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

/// How a process that outran its limit is stopped.
#[derive(Clone, Copy)]
#[cfg_attr(windows, allow(dead_code))]
pub(crate) struct Stop {
    /// How long a process has to leave after TERM before it is killed.
    pub(crate) grace: Duration,
    /// On Linux, this process adopts the orphans the start leaves, so each of
    /// its children belongs to the start, and any that exits while the start is
    /// waited for is reaped. Only for a process whose starts run one at a time
    /// and belong to one job: at the limit every child it has is stopped,
    /// including a daemon an earlier start left behind.
    pub(crate) adopts: bool,
}

/// For the `start-process` command and the Python gate.
const STOP: Stop = Stop {
    grace: Duration::from_secs(5),
    adopts: true,
};

/// For a client that starts no daemon, called where other starts may run at
/// the same time: adopting would reap their children (Issue #6591).
pub(crate) const CLIENT: Stop = Stop {
    grace: Duration::from_secs(5),
    adopts: false,
};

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
    start_with(parent, group, program, args, limit, extra_env, STOP)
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
/// the limit is dropped. `overrides` replace (or add) variables of this
/// process's environment before the group's list filters it, so a value the
/// caller resolved wins over an ambient one of the same name.
pub fn capture(
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
    overrides: &[(String, String)],
) -> Result<Captured, StartError> {
    capture_with(
        overridden(overrides),
        group,
        program,
        args,
        limit,
        cwd,
        STOP,
        None,
    )
}

/// [`capture`], stopped as `stop` says.
pub(crate) fn capture_stopped(
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
    overrides: &[(String, String)],
    stop: Stop,
) -> Result<Captured, StartError> {
    capture_with(
        overridden(overrides),
        group,
        program,
        args,
        limit,
        cwd,
        stop,
        None,
    )
}

/// [`capture_stopped`], with `input` written to the program's stdin and then
/// closed (Issue #6675), so a request never travels in argv, which other
/// processes can read.
#[expect(
    clippy::too_many_arguments,
    reason = "capture_stopped's, plus what goes to stdin"
)]
pub(crate) fn capture_input(
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
    overrides: &[(String, String)],
    stop: Stop,
    input: Vec<u8>,
) -> Result<Captured, StartError> {
    capture_with(
        overridden(overrides),
        group,
        program,
        args,
        limit,
        cwd,
        stop,
        Some(input),
    )
}

/// This process's environment with `overrides` replacing (or adding) names.
fn overridden(overrides: &[(String, String)]) -> impl Iterator<Item = (OsString, OsString)> + '_ {
    std::env::vars_os()
        .filter(|(name, _)| !overrides.iter().any(|(set, _)| name == set.as_str()))
        .chain(
            overrides
                .iter()
                .map(|(name, value)| (OsString::from(name), OsString::from(value))),
        )
}

#[expect(
    clippy::too_many_arguments,
    reason = "capture_stopped's, plus what goes to stdin"
)]
fn capture_with(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    group: &str,
    program: &str,
    args: &[impl AsRef<OsStr>],
    limit: Duration,
    cwd: &std::path::Path,
    stop: Stop,
    input: Option<Vec<u8>>,
) -> Result<Captured, StartError> {
    let mut output = Output::Capture {
        cwd: cwd.to_path_buf(),
        input,
        stdout: None,
        stderr: None,
    };
    let finished = start_into(parent, group, program, args, limit, &[], stop, &mut output)?;
    let Output::Capture { stdout, stderr, .. } = output else {
        unreachable!("the output mode is set above")
    };
    // The pipes close when the program ends; a descendant that still holds
    // one open costs at most one more grace period.
    let collect = |pipe: Option<Receiver<std::io::Result<Vec<u8>>>>| {
        pipe.and_then(|pipe| pipe.recv_timeout(stop.grace).ok())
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
        /// Written to stdin, which is otherwise empty.
        input: Option<Vec<u8>>,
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
    stop: Stop,
) -> Result<Finished, StartError> {
    start_into(
        parent,
        group,
        program,
        args,
        limit,
        extra_env,
        stop,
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
    stop: Stop,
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

    let env = parent
        .into_iter()
        .filter(|(name, _)| admits(group, extra_env, name));

    #[expect(clippy::disallowed_methods)]
    let mut command = Command::new(program);
    command.args(args).env_clear().envs(env);
    if let Output::Capture { cwd, input, .. } = output {
        command
            .current_dir(cwd)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
    }
    // Its own process group, so children that lose their parent are still found.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    if stop.adopts {
        adoption::adopt_orphans().map_err(not_started)?;
    }
    let mut child = command.spawn().map_err(not_started)?;
    if let Output::Capture {
        input,
        stdout,
        stderr,
        ..
    } = output
    {
        // Written from its own thread, so a program that does not read its
        // stdin cannot block this one; closed once written.
        if let (Some(bytes), Some(mut stdin)) = (input.take(), child.stdin.take()) {
            spawn(move || {
                use std::io::Write;
                let _ = stdin.write_all(&bytes);
            });
        }
        // Drained while waiting: a full pipe would block the program.
        *stdout = child.stdout.take().map(drain);
        *stderr = child.stderr.take().map(drain);
    }

    match wait_until(&mut child, limit, stop.adopts) {
        // `child` may be reaped behind std's back, so it is not touched again.
        Ok(Some(status)) => Ok(Finished::Exited(exit_code(status))),
        Ok(None) => {
            stop_tree(&mut child, stop);
            Ok(Finished::TimedOut)
        }
        Err(error) => {
            stop_tree(&mut child, stop);
            Err(not_started(error))
        }
    }
}

/// The two Linux calls std lacks: adopting orphans and reaping them.
#[cfg(target_os = "linux")]
#[expect(
    unsafe_code,
    reason = "std has neither call, and a dependency's build script would run on every host"
)]
mod adoption {
    use std::ffi::{c_int, c_ulong};
    use std::io::{Error, ErrorKind, Result};
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Child, ExitStatus};

    unsafe extern "C" {
        fn prctl(option: c_int, ...) -> c_int;
        fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    }

    /// Have every orphan among this process's descendants re-parented to it.
    pub(super) fn adopt_orphans() -> Result<()> {
        const PR_SET_CHILD_SUBREAPER: c_int = 36;
        let (on, unused): (c_ulong, c_ulong) = (1, 0);
        // SAFETY: the declaration matches prctl(2), and this option takes
        // integers only and touches no memory.
        let result = unsafe { prctl(PR_SET_CHILD_SUBREAPER, on, unused, unused, unused) };
        if result == -1 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    /// Reap every child that has exited, and return `child`'s status if it is
    /// one of them. std does not know of that, so `child` must then be neither
    /// waited on nor signalled.
    pub(super) fn reap(child: &mut Child) -> Result<Option<ExitStatus>> {
        const ANY_CHILD: c_int = -1;
        const WNOHANG: c_int = 1;
        loop {
            let mut status: c_int = 0;
            // SAFETY: the declaration matches waitpid(2), and `status` is a
            // live, writable int for the whole call.
            let pid = unsafe { waitpid(ANY_CHILD, &mut status, WNOHANG) };
            match u32::try_from(pid) {
                Ok(0) => return Ok(None),
                Ok(pid) if pid == child.id() => return Ok(Some(ExitStatus::from_raw(status))),
                Ok(_) => {}
                Err(_) => {
                    let error = Error::last_os_error();
                    if error.kind() != ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
            }
        }
    }
}

/// macOS and Windows have no equivalent here, so nothing is adopted.
#[cfg(not(target_os = "linux"))]
mod adoption {
    use std::process::{Child, ExitStatus};

    pub(super) fn adopt_orphans() -> std::io::Result<()> {
        Ok(())
    }

    pub(super) fn reap(child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
        child.try_wait()
    }
}

/// Poll for the child's exit; `None` when it is still running after `limit`.
/// With `adopts`, every child that exits meanwhile is reaped (on Linux).
fn wait_until(
    child: &mut Child,
    limit: Duration,
    adopts: bool,
) -> std::io::Result<Option<ExitStatus>> {
    let deadline = Instant::now().checked_add(limit);
    let mut pause = Duration::from_millis(1);
    loop {
        let exited = if adopts {
            adoption::reap(child)?
        } else {
            child.try_wait()?
        };
        if let Some(status) = exited {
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
    let status = match wait_until(&mut child, limit, false) {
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
pub(crate) fn stop_tree(child: &mut Child, _stop: Stop) {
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
    }

    type Known = HashSet<(u32, String)>;

    /// TERM the tree, wait up to `stop.grace`, then KILL until none of it
    /// remains.
    pub(crate) fn stop_tree(child: &mut Child, stop: Stop) {
        let root = child.id();
        let adopter = (stop.adopts && cfg!(target_os = "linux")).then(std::process::id);
        let scan =
            |root, reaped, known: &mut Known| select(snapshot(), root, reaped, adopter, known);
        let mut known = Known::new();
        let mut reaped = false;
        signal("TERM", &with_root(scan(root, reaped, &mut known), root));
        let end = Instant::now() + stop.grace;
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
    /// snapshot. Every child of `adopter` is in it.
    pub(super) fn select(
        processes: Vec<Proc>,
        root: u32,
        reaped: bool,
        adopter: Option<u32>,
        known: &mut Known,
    ) -> Vec<u32> {
        let is_known = |p: &Proc| known.contains(&(p.pid, p.started.clone()));
        // Once the child is reaped its pid can be reused, unless a process we
        // already know still holds the group open.
        let ours = !reaped || processes.iter().any(|p| p.pgrp == root && is_known(p));
        let mut tree: HashSet<u32> = processes
            .iter()
            .filter(|p| {
                Some(p.ppid) == adopter
                    || is_known(p)
                    || (ours && (p.pgrp == root || p.pid == root))
            })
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
    fn snapshot() -> Vec<Proc> {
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
                parse_stat(pid, &String::from_utf8_lossy(&stat))
            })
            .collect()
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
        })
    }

    #[cfg(not(target_os = "linux"))]
    fn snapshot() -> Vec<Proc> {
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
        })
    }
}

/// The `start-process` subcommand. Nothing is printed to stdout.
pub fn command(args: &[String]) -> ExitCode {
    let (code, message) = cli(std::env::vars_os(), args, STOP);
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
    stop: Stop,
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
        stop,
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

    /// Cases are threads of one process, which must never adopt.
    const NO_ADOPT: Stop = Stop {
        grace: Duration::from_millis(200),
        adopts: false,
    };

    fn words(args: &[&str]) -> Vec<String> {
        args.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn the_table_is_exactly_this() {
        let table: Vec<_> = GROUPS.iter().map(|g| (g.name, g.programs)).collect();
        let expected: [(&str, &[&str]); 5] = [
            ("gh", &["gh"]),
            ("git", &["git"]),
            ("webhook", &["curl"]),
            ("deno-helper", &["deno"]),
            ("python-gate", &["uv"]),
        ];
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
    fn the_deno_helper_keeps_the_app_identity_and_config_and_nothing_else() {
        let group = GROUPS.iter().find(|g| g.name == "deno-helper").unwrap();
        for name in [
            "CONFIG_FILE",
            "CONFIG_PATH",
            "GITHUB_APP_ID",
            "GITHUB_APP_INSTALLATION_ID",
            "GITHUB_APP_PRIVATE_KEY_PATH",
            "GITHUB_APP_REQUIRED",
            "GITHUB_TOKEN",
            "GH_CONFIG_DIR",
            "GIT_SSH_COMMAND",
        ] {
            assert!(admits(group, &[], OsStr::new(name)), "{name} was dropped");
        }
        for name in [
            "CRASH_WEBHOOK_URL",
            "ANTHROPIC_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
        ] {
            assert!(!admits(group, &[], OsStr::new(name)), "{name} was kept");
        }
        // The other groups gain none of them.
        let gh = GROUPS.iter().find(|g| g.name == "gh").unwrap();
        assert!(!admits(gh, &[], OsStr::new("GITHUB_APP_PRIVATE_KEY_PATH")));
    }

    #[test]
    fn every_group_refuses_what_is_not_on_its_list() {
        for group in GROUPS {
            let paths = group.programs.iter().map(|p| format!("/usr/bin/{p}"));
            // A bare name the group lists (the webhook group's curl) is its own.
            let strangers = words(&["sh", "curl", "/tmp/git", ""])
                .into_iter()
                .filter(|name| !group.programs.contains(&name.as_str()));
            for program in paths.chain(strangers) {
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
            let (got, message) = cli(Vec::new(), &words(args), NO_ADOPT);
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
                let parent = self.parent(more);
                let program = group.programs[0];
                start_with(parent, group.name, program, &args, limit, extra, NO_ADOPT).unwrap()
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
            let (code, message) = cli(stubs.parent(&[]), &args, NO_ADOPT);
            assert_eq!(code, 124);
            // `stop_tree` names the ones it saw survive; it cannot see them all.
            let expected = "timeout: git ran longer than 300 ms and was stopped";
            assert_eq!(message.unwrap(), expected);
        }

        #[test]
        fn a_program_that_is_not_installed_could_not_start() {
            let parent = [("PATH".into(), Path::new("/nonexistent").into())];
            let args = words(&["--group", "git", "--timeout-ms", "5000", "--", "git"]);
            let (code, message) = cli(parent, &args, NO_ADOPT);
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

        /// Capture `script` run as `gh` in `cwd`, with this directory as `$0`.
        fn captured(stubs: &Stubs, script: &str, limit: Duration, cwd: &Path) -> Captured {
            let args: [&OsStr; 3] = ["-c".as_ref(), script.as_ref(), stubs.0.as_ref()];
            capture_with(
                stubs.parent(&[]),
                "gh",
                "gh",
                &args,
                limit,
                cwd,
                NO_ADOPT,
                None,
            )
            .unwrap()
        }

        #[test]
        fn a_capture_given_input_reads_it_on_stdin_to_its_end() {
            let stubs = Stubs::new();
            // 1 MiB, past a pipe buffer, with a program that reads it all.
            let input = vec![b'x'; 1_048_576];
            let args: [&OsStr; 3] = ["-c".as_ref(), "wc -c".as_ref(), stubs.0.as_ref()];
            let out = capture_with(
                stubs.parent(&[]),
                "gh",
                "gh",
                &args,
                LONG,
                &stubs.0,
                NO_ADOPT,
                Some(input),
            )
            .unwrap();
            assert_eq!(out.finished, Finished::Exited(0));
            assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "1048576");
        }

        #[test]
        fn a_capture_whose_program_ignores_its_input_is_not_held_by_it() {
            let stubs = Stubs::new();
            let args: [&OsStr; 3] = ["-c".as_ref(), "echo done".as_ref(), stubs.0.as_ref()];
            let out = capture_with(
                stubs.parent(&[]),
                "gh",
                "gh",
                &args,
                LONG,
                &stubs.0,
                NO_ADOPT,
                Some(vec![b'x'; 1_048_576]),
            )
            .unwrap();
            assert_eq!(out.finished, Finished::Exited(0));
            assert_eq!(String::from_utf8(out.stdout).unwrap(), "done\n");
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
            let refused = capture_with(
                stubs.parent(&[]),
                "gh",
                "git",
                &args,
                LONG,
                &stubs.0,
                NO_ADOPT,
                None,
            );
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
            start_with(parent, "gh", "gh", &args, LONG, &[], NO_ADOPT).unwrap();
            assert_eq!(std::fs::read(stubs.0.join("value")).unwrap(), [b'a', 0xff]);
        }

        #[test]
        fn a_timeout_stops_the_whole_tree_and_nothing_else() {
            // A child and grandchild that ignore TERM, a process whose parent
            // has exited, and (where there is `setsid`) one in another session.
            const TREE: &str = r#"
                (trap '' TERM
                 sh -c 'sleep 60 & echo $! > "$0/grandchild"; wait' "$0" &
                 echo $! > "$0/child"
                 if command -v setsid >/dev/null; then
                     setsid sleep 60 & echo $! > "$0/session"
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
                    })
                    .collect()
            };
            let mut known = std::collections::HashSet::new();
            let mut select = |rows| {
                let mut found = unix::select(snapshot(rows), 10, false, None, &mut known);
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
                    })
                    .collect();
                let mut known = known
                    .iter()
                    .map(|&(pid, started)| (pid, started.to_string()))
                    .collect();
                let mut found = unix::select(processes, 10, true, None, &mut known);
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
        fn a_child_of_the_adopter_is_ours() {
            // (pid, ppid); each leads its own group.
            let select = |adopter| {
                let rows = [(10, 500), (20, 500), (21, 20), (30, 500), (99, 1)];
                let processes = rows
                    .iter()
                    .map(|&(pid, ppid)| unix::Proc {
                        pid,
                        ppid,
                        pgrp: pid,
                        started: "0".to_string(),
                    })
                    .collect();
                let mut known = std::collections::HashSet::new();
                let mut found = unix::select(processes, 10, false, adopter, &mut known);
                found.sort_unstable();
                found
            };
            assert_eq!(select(Some(500)), [10, 20, 21, 30]);
            assert_eq!(select(None), [10]);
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
                })
            );
            assert!(unix::parse_ps("12 1 12 Z Thu Dec 31 07:00:00 2026").is_none());
            assert!(unix::parse_ps("12 1 12 S").is_none());
        }
    }
}
