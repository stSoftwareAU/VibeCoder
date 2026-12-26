//! Removal of orphaned temp files (Issue #337).
//!
//! A run that dies leaves its temp files behind, and an unattended machine has
//! nobody to clear them. This removes the entries directly in a directory that
//! nothing has changed for a while.

use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use crate::flags;
use crate::remove::remove;

const NAME: &str = "cleanup-stale-temp-files";

/// Remove stale entries from `--directory` and print how many went.
pub fn run(args: &[String]) -> Result<String, String> {
    let [directory, max_age_minutes] =
        flags::parse(NAME, args, ["--directory", "--max-age-minutes"])?;
    let directory = directory
        .filter(|directory| !directory.is_empty())
        .ok_or_else(|| format!("{NAME}: --directory is required"))?;
    let raw = max_age_minutes.ok_or_else(|| format!("{NAME}: --max-age-minutes is required"))?;
    // A `u32` of minutes cannot overflow in seconds.
    let minutes: u32 = raw
        .parse()
        .map_err(|_| format!("{NAME}: invalid --max-age-minutes: {raw}"))?;
    let max_age = Duration::from_secs(u64::from(minutes) * 60);
    Ok(cleanup(Path::new(directory), max_age, SystemTime::now()).to_string())
}

/// Remove the entries of `directory` last changed more than `max_age` before
/// `now`, and return how many went. A directory that cannot be read has none,
/// and an entry that cannot be read or removed is left for the next run.
fn cleanup(directory: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(directory) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_stale(path, max_age, now) && remove(path).is_ok())
        .count()
}

/// Whether `path` is older than `max_age`. A link has the age of its target.
fn is_stale(path: &Path, max_age: Duration, now: SystemTime) -> bool {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .is_ok_and(|modified| now.duration_since(modified).is_ok_and(|age| age > max_age))
}
