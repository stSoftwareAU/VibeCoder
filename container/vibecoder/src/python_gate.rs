//! The pre-push check for a uv-managed Python project.
//!
//! The Deno migration leaves small scripts in Python, run with uv. This is the
//! gate they meet: the lock is current, dependencies wait seven days before
//! they can be used, and ruff and pytest pass with the locked versions.
//!
//! Runs in the project's directory, the one that holds `uv.lock`.

use std::fs;
use std::time::Duration;

use crate::start_process::{self, Finished};

/// How long one uv command may run.
const UV_LIMIT: Duration = Duration::from_secs(30 * 60);

/// The youngest release a lock may take, in hours: seven days.
const MIN_AGE_HOURS: u64 = 7 * 24;

/// uv's arguments, in order. The lock comes first, because the age check reads
/// it, and `--locked` keeps every later step on it.
const LOCK_CHECK: &[&str] = &["lock", "--check"];
const CHECKS: &[&[&str]] = &[
    &["run", "--locked", "ruff", "format", "--check", "."],
    &["run", "--locked", "ruff", "check", "."],
    &["run", "--locked", "pytest"],
];

/// Gate the project in the current directory. Takes no arguments.
pub fn run(args: &[String]) -> Result<String, String> {
    if let Some(arg) = args.first() {
        return Err(format!("python-gate: unknown argument: {arg}"));
    }
    gate(
        || fs::read_to_string("uv.lock").map_err(|error| error.to_string()),
        uv,
    )
    .map_err(|reason| format!("python-gate: {reason}"))?;
    Ok("python-gate: lock, dependency age, ruff and pytest passed".to_string())
}

/// Run uv with its output going straight to the caller's.
fn uv(args: &[&str]) -> Result<(), String> {
    let finished = start_process::start("python-gate", "uv", args, UV_LIMIT, &[])
        .map_err(|error| format!("could not run uv: {error}"))?;
    outcome(args, finished)
}

/// What a finished uv call means for the gate.
fn outcome(args: &[&str], finished: Finished) -> Result<(), String> {
    match finished {
        Finished::Exited(0) => Ok(()),
        Finished::Exited(code) => Err(format!(
            "uv {} failed (exit status: {code})",
            args.join(" ")
        )),
        Finished::TimedOut => Err(format!(
            "uv {} timed out after {} minutes",
            args.join(" "),
            UV_LIMIT.as_secs() / 60
        )),
    }
}

/// Stops at the first failure.
fn gate(
    read_lock: impl FnOnce() -> Result<String, String>,
    mut uv: impl FnMut(&[&str]) -> Result<(), String>,
) -> Result<(), String> {
    uv(LOCK_CHECK)?;
    let lock = read_lock().map_err(|error| format!("cannot read uv.lock: {error}"))?;
    check_dependency_age(&lock)?;
    CHECKS.iter().try_for_each(|check| uv(check))
}

/// uv copies the project's `exclude-newer` into the lock's options and
/// `uv lock --check` fails when the two differ, so the lock is the only file
/// to read. A fixed date is refused: it stops waiting as it ages.
fn check_dependency_age(lock: &str) -> Result<(), String> {
    const REMEDY: &str = "set exclude-newer = \"7 days\" under [tool.uv] in pyproject.toml, \
        then run uv lock";
    // The options come before the first package.
    let options = lock.split("[[package]]").next().unwrap_or_default();
    if options.contains("[options.exclude-newer-package]") {
        return Err("exclude-newer-package lets a package skip the seven-day wait".to_string());
    }
    let span = options
        .lines()
        .find_map(|line| line.strip_prefix("exclude-newer-span = \""))
        .and_then(|rest| rest.strip_suffix('"'))
        .ok_or_else(|| format!("dependencies do not wait seven days: {REMEDY}"))?;
    match span_hours(span) {
        Some(hours) if hours >= MIN_AGE_HOURS => Ok(()),
        Some(_) => Err(format!(
            "dependencies wait {span}, less than seven days: {REMEDY}"
        )),
        None => Err(format!(
            "cannot read the dependency wait {span:?}: {REMEDY}"
        )),
    }
}

/// Whole hours in an ISO 8601 duration of weeks, days and hours, the units uv
/// writes. Minutes and seconds count as nothing; months and years are refused.
fn span_hours(span: &str) -> Option<u64> {
    let mut hours = 0_u64;
    let mut number = String::new();
    let mut in_time = false;
    for c in span.strip_prefix('P')?.chars() {
        let unit = match (c, in_time) {
            ('0'..='9', _) => {
                number.push(c);
                continue;
            }
            ('T', false) if number.is_empty() => {
                in_time = true;
                continue;
            }
            ('W', false) => 7 * 24,
            ('D', false) => 24,
            ('H', true) => 1,
            ('M' | 'S', true) => 0,
            _ => return None,
        };
        let count: u64 = number.parse().ok()?;
        number.clear();
        hours = hours.checked_add(count.checked_mul(unit)?)?;
    }
    number.is_empty().then_some(hours)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock_with(options: &str) -> String {
        format!("version = 1\n\n[options]\n{options}\n\n[[package]]\nname = \"ruff\"\n")
    }

    /// Run the gate with a scripted uv that fails on the call holding `fail`.
    fn run_gate(lock: &str, fail: &str) -> (Vec<String>, Result<(), String>) {
        let mut calls = Vec::new();
        let result = gate(
            || Ok(lock.to_string()),
            |args| {
                let call = args.join(" ");
                let failed = !fail.is_empty() && call.contains(fail);
                calls.push(call);
                if failed {
                    Err("failed".to_string())
                } else {
                    Ok(())
                }
            },
        );
        (calls, result)
    }

    #[test]
    fn each_uv_outcome_has_its_own_result() {
        let args = ["lock", "--check"];
        assert_eq!(outcome(&args, Finished::Exited(0)), Ok(()));
        assert_eq!(
            outcome(&args, Finished::Exited(7)),
            Err("uv lock --check failed (exit status: 7)".to_string())
        );
        assert_eq!(
            outcome(&args, Finished::TimedOut),
            Err("uv lock --check timed out after 30 minutes".to_string())
        );
    }

    #[test]
    fn a_clean_project_runs_every_check_on_the_lock() {
        let (calls, result) = run_gate(&lock_with("exclude-newer-span = \"P7D\""), "");
        assert_eq!(result, Ok(()));
        assert_eq!(
            calls,
            [
                "lock --check",
                "run --locked ruff format --check .",
                "run --locked ruff check .",
                "run --locked pytest",
            ]
        );
    }

    #[test]
    fn a_failure_stops_the_gate() {
        let lock = lock_with("exclude-newer-span = \"P7D\"");
        for (fail, ran) in [
            ("lock --check", 1),
            ("format", 2),
            ("ruff check", 3),
            ("pytest", 4),
        ] {
            let (calls, result) = run_gate(&lock, fail);
            assert!(result.is_err(), "{fail} was ignored");
            assert_eq!(calls.len(), ran, "after {fail} failed");
        }
    }

    #[test]
    fn a_young_dependency_window_blocks_before_anything_is_installed() {
        let (calls, result) = run_gate(&lock_with("exclude-newer-span = \"P1D\""), "");
        assert!(result.unwrap_err().contains("less than seven days"));
        assert_eq!(calls, ["lock --check"]);
    }

    #[test]
    fn a_lock_with_no_moving_window_is_refused() {
        assert!(check_dependency_age("version = 1\n\n[[package]]\n").is_err());
        assert!(
            check_dependency_age(&lock_with("exclude-newer = \"2026-12-01T00:00:00Z\"")).is_err()
        );
        // A package's own text is not the lock's options.
        let late = "version = 1\n\n[[package]]\nexclude-newer-span = \"P7D\"\n";
        assert!(check_dependency_age(late).is_err());
    }

    #[test]
    fn a_package_may_not_skip_the_wait() {
        let options = "exclude-newer-span = \"P7D\"\n\n[options.exclude-newer-package]\n\
            ruff = { span = \"P1D\" }";
        assert!(check_dependency_age(&lock_with(options)).is_err());
    }

    #[test]
    fn spans_are_read_in_every_form_uv_writes() {
        for (span, hours) in [
            ("P7D", Some(168)),
            ("P1W", Some(168)),
            ("PT168H", Some(168)),
            ("P7DT1H", Some(169)),
            ("P6DT23H59M", Some(167)),
            ("P1M", None),
            ("7D", None),
            ("P7", None),
            ("PD", None),
            ("P99999999999999999999D", None),
        ] {
            assert_eq!(span_hours(span), hours, "{span}");
        }
    }
}
