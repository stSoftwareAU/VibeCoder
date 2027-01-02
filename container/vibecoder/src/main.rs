//! The worker's Rust binary: subcommands moved off Deno, one at a time.
//!
//! The container image build compiles it (`container/Containerfile`), so
//! nothing is compiled inside a running container. TypeScript that has not
//! moved yet reaches it through `worker/deno/lib/vibecoder_binary.ts`.
//!
//! A subcommand prints its result to stdout and exits 0. A usage error or a
//! failure prints one line to stderr and exits non-zero.
//!
//! Three subcommands are exceptions. `start-process` prints nothing to stdout,
//! leaves the child's output alone and returns the child's exit code (or 124
//! timed out, 125 usage, 126 refused, 127 could not start; see
//! `start_process`). `callback-conformance`, like the Deno command it ports,
//! prints its report and its argument refusals to stdout, and exits 1 for
//! either, so `main` dispatches it before [`run`]. `run-callback-hook` is
//! started only by `callback-conformance`: it prints the hook's outcome for it
//! and exits 0 whatever the hook did.

#[cfg(unix)]
mod callback_conformance;
mod container_restart_backoff;
mod crash_notification;
mod deno_cache_guard;
mod hook_redaction;
mod host_failure_hook;
mod host_path;
mod host_spent_credential;
#[cfg_attr(not(unix), allow(dead_code))]
mod json;
mod log_dir;
mod python_gate;
mod release_check;
mod release_notice;
mod restart_escalation;
mod restart_outcome_events;
// Only the host failure hook runs on Windows; the post-run contract is the
// container's.
#[cfg_attr(not(unix), allow(dead_code))]
mod run_callbacks;
mod run_mode;
mod self_heal_events;
mod spawn_check;
mod stale_workdir;
mod start_process;
mod unpushed_branch_rescue;

use std::ffi::OsStr;
use std::process::ExitCode;

fn run(args: &[String]) -> Result<String, String> {
    match args.split_first() {
        Some((name, rest)) if name == "deno-cache-guard" => deno_cache_guard::run(rest),
        Some((name, rest)) if name == "unpushed-branch-rescue" => unpushed_branch_rescue::run(rest),
        Some((name, rest)) if name == "stale-workdir" => stale_workdir::run(rest),
        Some((name, rest)) if name == "python-gate" => python_gate::run(rest),
        Some((name, rest)) if name == "spawn-check" => spawn_check::run(rest),
        Some((name, rest)) if name == "log-dir" => log_dir::run(rest),
        Some((name, rest)) if name == "run-mode" => run_mode::run(rest),
        Some((name, rest)) if name == "release-notice" => release_notice::run(rest),
        Some((name, rest)) if name == "release-check" => release_check::run(rest),
        Some((name, rest)) if name == "host-failure-hook" => host_failure_hook::run(rest),
        Some((name, rest)) if name == "crash-notification" => crash_notification::run(rest),
        Some((name, rest)) if name == "host-spent-credential" => host_spent_credential::run(rest),
        Some((name, rest)) if name == "container-restart-backoff" => {
            container_restart_backoff::run(rest)
        }
        Some((name, [])) if name == "--version" => {
            Ok(format!("vibecoder {}", env!("CARGO_PKG_VERSION")))
        }
        Some((name, _)) => Err(format!("unknown subcommand: {name}")),
        None => Err("a subcommand is required".to_string()),
    }
}

fn not_utf8(arg: &OsStr) -> String {
    let quoted = hook_redaction::redact(&format!("{arg:?}"));
    format!("argument is not UTF-8: {quoted}")
}

#[cfg(unix)]
fn conformance(args: &[String]) -> ExitCode {
    callback_conformance::main(args)
}

/// The worker only ever runs hooks inside its Linux container.
#[cfg(not(unix))]
fn conformance(_args: &[String]) -> ExitCode {
    println!(
        "callback-conformance needs a POSIX shell; run it where the worker runs (inside the container)."
    );
    ExitCode::FAILURE
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    #[test]
    fn a_refused_argument_is_quoted_with_its_secret_masked() {
        let token = format!("gh{}_{}", "p", "A1".repeat(18));
        let mut bytes = token.clone().into_bytes();
        bytes.push(0xFF);
        let message = not_utf8(&OsString::from_vec(bytes));
        assert!(message.starts_with("argument is not UTF-8: "), "{message}");
        assert!(!message.contains(&token), "{message}");
    }
}

fn main() -> ExitCode {
    // Refused, not decoded lossily: a repaired path would name another file.
    let args: Result<Vec<String>, String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string().map_err(|arg| not_utf8(&arg)))
        .collect();
    if let Ok(args) = &args
        && let Some((name, rest)) = args.split_first()
        && name == "start-process"
    {
        return start_process::command(rest);
    }
    #[cfg(unix)]
    {
        if let Ok([name, rest @ ..]) = args.as_deref()
            && name == run_callbacks::SUBCOMMAND
        {
            return run_callbacks::command(rest);
        }
    }
    if let Ok([name, rest @ ..]) = args.as_deref()
        && name == "callback-conformance"
    {
        return conformance(rest);
    }
    match args.and_then(|args| run(&args)) {
        Ok(output) => {
            println!("{output}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("vibecoder: {message}");
            ExitCode::FAILURE
        }
    }
}
