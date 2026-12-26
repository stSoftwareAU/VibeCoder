//! The worker's Rust binary: subcommands moved off Deno, one at a time.
//!
//! The container image build compiles it (`container/Containerfile`), so
//! nothing is compiled inside a running container. TypeScript that has not
//! moved yet reaches it through `worker/deno/lib/vibecoder_binary.ts`.
//!
//! A subcommand prints its result to stdout and exits 0. A usage error or a
//! failure prints one line to stderr and exits non-zero.

mod deno_cache_guard;
mod flags;
mod python_gate;
mod remove;
mod stale_temp_files;
#[cfg(test)]
mod test_dir;
mod worker_log_cleanup;

use std::process::ExitCode;

fn run(args: &[String]) -> Result<String, String> {
    match args.split_first() {
        Some((name, rest)) if name == "cleanup-stale-temp-files" => stale_temp_files::run(rest),
        Some((name, rest)) if name == "deno-cache-guard" => deno_cache_guard::run(rest),
        Some((name, rest)) if name == "python-gate" => python_gate::run(rest),
        Some((name, rest)) if name == "worker-log-cleanup" => worker_log_cleanup::run(rest),
        Some((name, [])) if name == "--version" => {
            Ok(format!("vibecoder {}", env!("CARGO_PKG_VERSION")))
        }
        Some((name, _)) => Err(format!("unknown subcommand: {name}")),
        None => Err("a subcommand is required".to_string()),
    }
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
