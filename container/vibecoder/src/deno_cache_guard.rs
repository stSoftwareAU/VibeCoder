//! Size guard for the durable Deno cache (Issue #4302).
//!
//! The container entrypoint points `DENO_DIR` at `<work dir>/.deno-cache` so
//! the module and emit cache survives the per-cycle container replacement. A
//! cache on a durable volume needs a bound, so this guard wipes the directory
//! outright when it exceeds the cap. Wiping rather than trimming is correct:
//! losing it costs one cold start, and Deno's cache layout is not safely
//! trimmable from outside.

use std::fs;
use std::io;
use std::path::Path;

/// Directory under the work directory that the entrypoint uses for the cache.
const CACHE_DIR_NAME: &str = ".deno-cache";

/// Parse `--work-dir <dir> --max-bytes <n>`, run the guard and render it.
pub fn run(args: &[String]) -> Result<String, String> {
    let (work_dir, max_bytes) = parse_args(args)?;
    Ok(render(&guard(Path::new(work_dir), max_bytes)))
}

fn parse_args(args: &[String]) -> Result<(&str, u64), String> {
    let mut work_dir = None;
    let mut max_bytes = None;
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        let slot = match flag.as_str() {
            "--work-dir" => &mut work_dir,
            "--max-bytes" => &mut max_bytes,
            other => return Err(format!("deno-cache-guard: unknown argument: {other}")),
        };
        let value = rest
            .next()
            .ok_or_else(|| format!("deno-cache-guard: {flag} needs a value"))?;
        *slot = Some(value.as_str());
    }
    let work_dir = work_dir
        .filter(|dir| !dir.is_empty())
        .ok_or("deno-cache-guard: --work-dir is required")?;
    let raw = max_bytes.ok_or("deno-cache-guard: --max-bytes is required")?;
    match raw.parse::<u64>() {
        Ok(bytes) if bytes > 0 => Ok((work_dir, bytes)),
        _ => Err(format!("deno-cache-guard: invalid --max-bytes: {raw}")),
    }
}

/// Outcome of a guard pass.
struct Outcome {
    /// Total bytes found under the cache directory.
    bytes: u64,
    /// Whether the cache was wiped this pass.
    wiped: bool,
    /// Human-readable summary.
    message: String,
}

/// `bytes=` and `wiped=` lines, then `message=`, which runs to the end: an
/// error message can hold a newline.
fn render(outcome: &Outcome) -> String {
    format!(
        "bytes={}\nwiped={}\nmessage={}",
        outcome.bytes, outcome.wiped, outcome.message
    )
}

/// Measure the cache and wipe it when it exceeds `max_bytes`.
///
/// A missing cache is a clean no-op, and a failed removal is reported in the
/// message rather than as an error: housekeeping must not abort start-up.
fn guard(work_dir: &Path, max_bytes: u64) -> Outcome {
    let dir = work_dir.join(CACHE_DIR_NAME);
    let Some(bytes) = cache_size(&dir) else {
        return Outcome {
            bytes: 0,
            wiped: false,
            message: "deno cache absent — nothing to guard".to_string(),
        };
    };
    let (size, cap) = (format_mb(bytes), format_mb(max_bytes));
    if bytes <= max_bytes {
        return Outcome {
            bytes,
            wiped: false,
            message: format!("deno cache {size} within the {cap} cap"),
        };
    }
    match remove(&dir) {
        Ok(()) => Outcome {
            bytes,
            wiped: true,
            message: format!(
                "deno cache {size} exceeded the {cap} cap — wiped (next launch is a cold start)"
            ),
        },
        Err(error) => Outcome {
            bytes,
            wiped: false,
            message: format!(
                "deno cache {size} exceeds the {cap} cap but could not be removed: {error}"
            ),
        },
    }
}

/// Remove whatever is at `path`, without following a link at `path` itself.
fn remove(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

/// Bytes at `root`; `None` when nothing is there.
fn cache_size(root: &Path) -> Option<u64> {
    let metadata = fs::metadata(root).ok()?;
    Some(if metadata.is_dir() {
        directory_size(root)
    } else {
        metadata.len()
    })
}

/// Bytes of the regular files under `dir`. Links are neither followed nor
/// counted, and an entry that vanishes mid-walk is skipped.
fn directory_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => directory_size(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map_or(0, |metadata| metadata.len()),
            _ => 0,
        })
        .sum()
}

/// Whole mebibytes, rounded half up.
fn format_mb(bytes: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    format!("{}MB", bytes / MIB + u64::from(bytes % MIB >= MIB / 2))
}

#[cfg(test)]
mod tests {
    use super::{Outcome, parse_args, render};

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn both_flags_are_required() {
        assert!(parse_args(&args(&["--max-bytes", "1"])).is_err());
        assert!(parse_args(&args(&["--work-dir", "", "--max-bytes", "1"])).is_err());
        assert!(parse_args(&args(&["--work-dir", "/w"])).is_err());
        assert_eq!(
            parse_args(&args(&["--work-dir", "/w", "--max-bytes", "1"])),
            Ok(("/w", 1))
        );
    }

    #[test]
    fn a_cap_that_is_not_a_positive_whole_number_is_refused() {
        for raw in ["0", "-1", "1.5", "not-a-number", ""] {
            assert!(
                parse_args(&args(&["--work-dir", "/w", "--max-bytes", raw])).is_err(),
                "{raw:?} was accepted"
            );
        }
    }

    #[test]
    fn unknown_and_valueless_flags_are_refused() {
        assert!(parse_args(&args(&["--wipe", "yes"])).is_err());
        assert!(parse_args(&args(&["--work-dir"])).is_err());
    }

    #[test]
    fn the_message_is_rendered_last_so_a_newline_in_it_is_safe() {
        let outcome = Outcome {
            bytes: 7,
            wiped: false,
            message: "one\ntwo".to_string(),
        };
        assert_eq!(render(&outcome), "bytes=7\nwiped=false\nmessage=one\ntwo");
    }
}
