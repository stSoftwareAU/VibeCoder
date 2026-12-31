//! The worker's Rust binary: subcommands moved off Deno, one at a time.
//!
//! The container image build compiles it (`container/Containerfile`), so
//! nothing is compiled inside a running container. TypeScript that has not
//! moved yet reaches it through `worker/deno/lib/vibecoder_binary.ts`.
//!
//! A subcommand prints its result to stdout and exits 0. A usage error or a
//! failure prints one line to stderr and exits non-zero.
//!
//! `callback-conformance` is the exception: like the Deno command it ports, it
//! prints its report and its argument refusals to stdout, and exits 1 for
//! either, so `main` dispatches it before [`run`].

#[cfg(unix)]
mod callback_conformance;
mod deno_cache_guard;
#[cfg(unix)]
mod hook_redaction;
#[cfg(unix)]
mod json;
mod python_gate;
#[cfg(unix)]
mod run_callbacks;
mod stale_workdir;
mod unpushed_branch_rescue;

use std::process::ExitCode;

fn run(args: &[String]) -> Result<String, String> {
    match args.split_first() {
        Some((name, rest)) if name == "deno-cache-guard" => deno_cache_guard::run(rest),
        Some((name, rest)) if name == "unpushed-branch-rescue" => unpushed_branch_rescue::run(rest),
        Some((name, rest)) if name == "stale-workdir" => stale_workdir::run(rest),
        Some((name, rest)) if name == "python-gate" => python_gate::run(rest),
        Some((name, [])) if name == "--version" => {
            Ok(format!("vibecoder {}", env!("CARGO_PKG_VERSION")))
        }
        Some((name, _)) => Err(format!("unknown subcommand: {name}")),
        None => Err("a subcommand is required".to_string()),
    }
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

fn main() -> ExitCode {
    // Refused, not decoded lossily: a repaired path would name another file.
    let args: Result<Vec<String>, String> = std::env::args_os()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|arg| format!("argument is not UTF-8: {arg:?}"))
        })
        .collect();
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
