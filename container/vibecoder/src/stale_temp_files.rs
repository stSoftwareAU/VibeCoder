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

/// A day: longer than any run whose files could still be in use.
const DEFAULT_MAX_AGE_MINUTES: u32 = 24 * 60;

/// Remove stale entries from `--directory` and say how many went.
pub fn run(args: &[String]) -> Result<String, String> {
    let (directory, minutes) = parse_args(args)?;
    let max_age = Duration::from_secs(u64::from(minutes) * 60);
    let removed = cleanup(Path::new(directory), max_age, SystemTime::now());
    Ok(if removed > 0 {
        format!(
            "Cleaned up {removed} stale temp file(s) older than {minutes} minutes in {directory}"
        )
    } else {
        format!("No stale temp files found in {directory}")
    })
}

fn parse_args(args: &[String]) -> Result<(&str, u32), String> {
    let [directory, max_age_minutes] =
        flags::parse(NAME, args, ["--directory", "--max-age-minutes"])?;
    let directory = directory
        .filter(|directory| !directory.is_empty())
        .ok_or_else(|| format!("{NAME}: --directory is required"))?;
    let minutes = match max_age_minutes {
        None => DEFAULT_MAX_AGE_MINUTES,
        Some(raw) => raw
            .parse()
            .map_err(|_| format!("{NAME}: invalid --max-age-minutes: {raw}"))?,
    };
    Ok((directory, minutes))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use std::fs::File;

    const HOUR: Duration = Duration::from_secs(3600);

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(ToString::to_string).collect()
    }

    /// Set the time that `path` was last changed to `age` ago.
    fn backdate(path: &Path, age: Duration) {
        File::open(path)
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    }

    #[test]
    fn stale_files_and_directories_go_and_fresh_ones_stay() {
        let dir = TestDir::new("stale");
        for name in ["old", "fresh"] {
            let nested = dir.0.join(format!("{name}-dir"));
            fs::create_dir(&nested).unwrap();
            fs::write(nested.join("inner"), "data").unwrap();
            fs::write(dir.0.join(name), "data").unwrap();
        }
        backdate(&dir.0.join("old"), 2 * HOUR);
        backdate(&dir.0.join("old-dir"), 2 * HOUR);
        assert_eq!(cleanup(&dir.0, HOUR, SystemTime::now()), 2);
        assert!(!dir.0.join("old").exists());
        assert!(!dir.0.join("old-dir").exists());
        assert!(dir.0.join("fresh").exists());
        assert!(dir.0.join("fresh-dir/inner").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_stale_link_goes_and_its_target_stays() {
        let dir = TestDir::new("stale-link");
        let target = TestDir::new("stale-link-target");
        fs::write(target.0.join("kept"), "data").unwrap();
        backdate(&target.0, 2 * HOUR);
        std::os::unix::fs::symlink(&target.0, dir.0.join("link")).unwrap();
        assert_eq!(cleanup(&dir.0, HOUR, SystemTime::now()), 1);
        assert!(fs::symlink_metadata(dir.0.join("link")).is_err());
        assert!(target.0.join("kept").exists());
    }

    #[test]
    fn an_empty_or_missing_directory_has_nothing_to_remove() {
        let dir = TestDir::new("stale-empty");
        assert_eq!(cleanup(&dir.0, HOUR, SystemTime::now()), 0);
        assert_eq!(
            run(&args(&["--directory", "/no/such/directory"])),
            Ok("No stale temp files found in /no/such/directory".to_string())
        );
    }

    #[test]
    fn the_report_gives_the_count_the_age_and_the_directory() {
        let dir = TestDir::new("stale-report");
        fs::write(dir.0.join("old"), "data").unwrap();
        backdate(&dir.0.join("old"), 2 * HOUR);
        let directory = dir.0.to_str().unwrap();
        assert_eq!(
            run(&args(&[
                "--directory",
                directory,
                "--max-age-minutes",
                "60"
            ])),
            Ok(format!(
                "Cleaned up 1 stale temp file(s) older than 60 minutes in {directory}"
            ))
        );
    }

    #[test]
    fn a_directory_is_required_and_the_age_has_a_default() {
        assert_eq!(parse_args(&args(&["--directory", "/t"])), Ok(("/t", 1440)));
        for given in [args(&[]), args(&["--directory", ""])] {
            assert_eq!(
                parse_args(&given),
                Err("cleanup-stale-temp-files: --directory is required".to_string())
            );
        }
        assert_eq!(
            parse_args(&args(&["--directory", "/t", "--max-age-minutes", "soon"])),
            Err("cleanup-stale-temp-files: invalid --max-age-minutes: soon".to_string())
        );
    }
}
