//! Size guard for the durable Deno cache (Issue #4302).
//!
//! The container entrypoint points `DENO_DIR` at `<work dir>/.deno-cache` so
//! the module and emit cache survives the per-cycle container replacement. A
//! cache on a durable volume needs a bound, so this guard wipes the directory
//! outright when it exceeds the cap. Wiping rather than trimming is correct:
//! losing it costs one cold start, and Deno's cache layout is not safely
//! trimmable from outside.

use std::fmt;
use std::fs;
use std::io;
use std::path::Path;

/// Directory under the work directory that the entrypoint uses for the cache.
const CACHE_DIR_NAME: &str = ".deno-cache";

/// Default cap. A healthy worker cache is a few hundred MB; two GiB means
/// something is accreting (orphaned versions after many dependency bumps) and
/// a cold start is cheaper than the disk.
const DEFAULT_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Parse `--work-dir <dir> [--max-bytes <n>]`, run the guard and report it.
pub fn run(args: &[String]) -> Result<String, String> {
    let (work_dir, max_bytes) = parse_args(args)?;
    Ok(guard(Path::new(work_dir), max_bytes).to_string())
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
    let Some(raw) = max_bytes else {
        return Ok((work_dir, DEFAULT_MAX_BYTES));
    };
    match raw.parse::<u64>() {
        Ok(bytes) if bytes > 0 => Ok((work_dir, bytes)),
        _ => Err(format!("deno-cache-guard: invalid --max-bytes: {raw}")),
    }
}

/// What one guard pass found and did. Sizes are in bytes.
enum Outcome {
    Absent,
    Within {
        size: u64,
        cap: u64,
    },
    Wiped {
        size: u64,
        cap: u64,
    },
    NotRemoved {
        size: u64,
        cap: u64,
        error: io::Error,
    },
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Absent => write!(f, "deno cache absent — nothing to guard"),
            Self::Within { size, cap } => {
                write!(f, "deno cache {} within the {} cap", mb(*size), mb(*cap))
            }
            Self::Wiped { size, cap } => write!(
                f,
                "deno cache {} exceeded the {} cap — wiped (next launch is a cold start)",
                mb(*size),
                mb(*cap)
            ),
            Self::NotRemoved { size, cap, error } => write!(
                f,
                "deno cache {} exceeds the {} cap but could not be removed: {error}",
                mb(*size),
                mb(*cap)
            ),
        }
    }
}

/// Measure the cache and wipe it when it exceeds `cap` bytes.
///
/// A missing cache is a clean no-op, and a failed removal is an outcome rather
/// than an error: housekeeping must not abort start-up.
fn guard(work_dir: &Path, cap: u64) -> Outcome {
    let dir = work_dir.join(CACHE_DIR_NAME);
    match cache_size(&dir) {
        None => Outcome::Absent,
        Some(size) if size <= cap => Outcome::Within { size, cap },
        Some(size) => match remove(&dir) {
            Ok(()) => Outcome::Wiped { size, cap },
            Err(error) => Outcome::NotRemoved { size, cap, error },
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
fn mb(bytes: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    format!("{}MB", bytes / MIB + u64::from(bytes % MIB >= MIB / 2))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A work directory that is removed when the test ends.
    struct WorkDir(PathBuf);

    impl WorkDir {
        fn new(test: &str) -> Self {
            let name = format!("vibecoder-{test}-{}", std::process::id());
            let path = std::env::temp_dir().join(name);
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        /// Write `len` bytes to `file` inside the cache.
        fn cache_file(&self, file: &str, len: usize) -> PathBuf {
            let path = self.0.join(".deno-cache").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "x".repeat(len)).unwrap();
            path
        }
    }

    impl Drop for WorkDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn an_absent_cache_is_a_clean_no_op() {
        let work = WorkDir::new("absent");
        let outcome = guard(&work.0, DEFAULT_MAX_BYTES);
        assert!(matches!(outcome, Outcome::Absent));
    }

    #[test]
    fn a_cache_at_the_cap_is_preserved() {
        let work = WorkDir::new("within");
        let module = work.cache_file("deps/module.ts", 500);
        let outcome = guard(&work.0, 500);
        assert!(matches!(outcome, Outcome::Within { size: 500, .. }));
        assert!(module.exists());
    }

    #[test]
    fn a_cache_over_the_cap_is_wiped_and_the_work_dir_is_kept() {
        let work = WorkDir::new("over");
        work.cache_file("deps/a.ts", 600);
        work.cache_file("deps/nested/b.ts", 600);
        let sibling = work.0.join("clone");
        fs::write(&sibling, "kept").unwrap();
        let outcome = guard(&work.0, 1000);
        assert!(matches!(outcome, Outcome::Wiped { size: 1200, .. }));
        assert!(outcome.to_string().contains("wiped"));
        assert!(!work.0.join(".deno-cache").exists());
        assert!(sibling.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_inside_the_cache_is_neither_counted_nor_followed() {
        let work = WorkDir::new("link");
        work.cache_file("deps/a.ts", 600);
        let outside = work.0.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("big"), "x".repeat(5000)).unwrap();
        std::os::unix::fs::symlink(&outside, work.0.join(".deno-cache/link")).unwrap();
        let kept = guard(&work.0, 1000);
        assert!(matches!(kept, Outcome::Within { size: 600, .. }));
        assert!(matches!(guard(&work.0, 100), Outcome::Wiped { .. }));
        assert!(outside.join("big").exists());
    }

    #[test]
    fn sizes_are_rounded_to_the_nearest_mebibyte() {
        assert_eq!(mb(512 * 1024 - 1), "0MB");
        assert_eq!(mb(512 * 1024), "1MB");
        assert_eq!(mb(DEFAULT_MAX_BYTES), "2048MB");
    }

    #[test]
    fn a_work_dir_is_required_and_the_cap_has_a_default() {
        assert!(parse_args(&args(&["--max-bytes", "1"])).is_err());
        assert!(parse_args(&args(&["--work-dir", "", "--max-bytes", "1"])).is_err());
        assert_eq!(
            parse_args(&args(&["--work-dir", "/w"])),
            Ok(("/w", DEFAULT_MAX_BYTES))
        );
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
}
