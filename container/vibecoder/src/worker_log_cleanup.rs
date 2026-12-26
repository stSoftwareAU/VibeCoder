//! Retention for the worker's log directory.
//!
//! Issue #1902: retention goes by age, because a count alone let ten quick
//! restarts wipe the one long log that explained a stall. In order:
//!
//! 1. A header-only stub, a tiny `worker-<PID>.log`, goes early. A gzipped log
//!    is never a stub: a good log can compress below the threshold (Issue
//!    #4027).
//! 2. A log past its maximum age goes, whatever its size.
//! 3. A hard cap removes the oldest logs above it.
//!
//! Agent transcripts are evidence. They have their own age and cap and no stub
//! rule, so worker restarts cannot evict them (Issue #3700).
//!
//! Old debris from other subsystems goes too (Issue #4306), but only by a known
//! name (Issue #1218): `log_dir` can be the operator's home directory, so a
//! file this ecosystem did not create is left alone however old it is.

use std::fmt;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::flags;

const NAME: &str = "worker-log-cleanup";

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;

/// A log smaller than this is a header-only stub.
const HEADER_ONLY_MAX_BYTES: u32 = 200;
const HEADER_ONLY_MIN_AGE_MINUTES: u32 = 60;
const FOREIGN_MAX_AGE_DAYS: u32 = 14;

/// The limits of one pass. Ages are in milliseconds.
struct Policy {
    header_only_max_bytes: u64,
    header_only_min_age: i64,
    max_age: i64,
    hard_cap: usize,
    transcript_max_age: i64,
    transcript_hard_cap: usize,
    foreign_max_age: i64,
}

/// Prune `--log-dir`. The two ages and two caps of the logs and transcripts
/// are required: the worker's TypeScript shares them until it moves.
pub fn run(args: &[String]) -> Result<String, String> {
    let (log_dir, policy) = parse_args(args)?;
    Ok(
        match cleanup(Path::new(log_dir), &policy, epoch_ms(SystemTime::now())) {
            Some(outcome) => outcome.to_string(),
            None => "log directory missing or unreadable".to_string(),
        },
    )
}

fn parse_args(args: &[String]) -> Result<(&str, Policy), String> {
    let names = [
        "--log-dir",
        "--max-age-days",
        "--hard-cap-count",
        "--transcript-max-age-days",
        "--transcript-hard-cap-count",
        "--header-only-max-bytes",
        "--header-only-min-age-minutes",
    ];
    let values = flags::parse(NAME, args, names)?;
    let log_dir = values[0]
        .filter(|dir| !dir.is_empty())
        .ok_or_else(|| format!("{NAME}: --log-dir is required"))?;
    // A `u32` limit cannot overflow in milliseconds.
    let limit = |flag: usize, default: Option<u32>| match (values[flag], default) {
        (Some(raw), _) => raw
            .parse::<u32>()
            .map_err(|_| format!("{NAME}: invalid {}: {raw}", names[flag])),
        (None, Some(default)) => Ok(default),
        (None, None) => Err(format!("{NAME}: {} is required", names[flag])),
    };
    let policy = Policy {
        max_age: i64::from(limit(1, None)?) * DAY_MS,
        hard_cap: limit(2, None)? as usize,
        transcript_max_age: i64::from(limit(3, None)?) * DAY_MS,
        transcript_hard_cap: limit(4, None)? as usize,
        header_only_max_bytes: limit(5, Some(HEADER_ONLY_MAX_BYTES))?.into(),
        header_only_min_age: i64::from(limit(6, Some(HEADER_ONLY_MIN_AGE_MINUTES))?) * MINUTE_MS,
        foreign_max_age: i64::from(FOREIGN_MAX_AGE_DAYS) * DAY_MS,
    };
    Ok((log_dir, policy))
}

/// What one pass did. Files are named without their directory.
#[derive(Default)]
struct Outcome {
    deleted: Vec<String>,
    foreign_deleted: Vec<String>,
    kept: usize,
    transcripts_over_cap: usize,
    /// The retention that the transcript cap may have cut short.
    transcript_days: i64,
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "worker log cleanup: deleted {}, kept {}",
            self.deleted.len(),
            self.kept
        )?;
        if self.transcripts_over_cap > 0 {
            write!(
                f,
                ", transcript cap removed {} (may shorten {}-day retention)",
                self.transcripts_over_cap, self.transcript_days
            )?;
        }
        if !self.foreign_deleted.is_empty() {
            write!(f, ", foreign debris removed {}", self.foreign_deleted.len())?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    WorkerLog,
    Transcript,
    Debris,
}

impl Kind {
    /// `None` for a file that is none of the worker's business.
    fn of(name: &str) -> Option<Self> {
        if is_worker_log(name) {
            Some(Self::WorkerLog)
        } else if is_transcript(name) {
            Some(Self::Transcript)
        } else if is_debris(name) {
            Some(Self::Debris)
        } else {
            None
        }
    }
}

struct Entry {
    name: String,
    kind: Kind,
    size: u64,
    mtime: i64,
}

/// Apply `policy` to the files directly in `dir`. `None` when it cannot be
/// read. A file that vanishes or cannot be removed is skipped.
fn cleanup(dir: &Path, policy: &Policy, now: i64) -> Option<Outcome> {
    let mut outcome = Outcome {
        transcript_days: policy.transcript_max_age / DAY_MS,
        ..Outcome::default()
    };
    let mut young = Vec::new();
    for entry in scan(dir, now)? {
        let age = now - entry.mtime;
        let expired = match entry.kind {
            Kind::WorkerLog => {
                let stub =
                    entry.size < policy.header_only_max_bytes && !entry.name.ends_with(".gz");
                (stub && age > policy.header_only_min_age) || age > policy.max_age
            }
            Kind::Transcript => age > policy.transcript_max_age,
            Kind::Debris => age > policy.foreign_max_age,
        };
        let removed = expired && remove(dir, &entry);
        match (entry.kind, removed) {
            (Kind::Debris, true) => outcome.foreign_deleted.push(entry.name),
            (Kind::Debris, false) => {}
            (_, true) => outcome.deleted.push(entry.name),
            (_, false) => young.push(entry),
        }
    }

    let covered = young.len() + outcome.deleted.len();
    young.sort_by_key(|entry| entry.mtime);
    for (kind, cap) in [
        (Kind::WorkerLog, policy.hard_cap),
        (Kind::Transcript, policy.transcript_hard_cap),
    ] {
        let of_kind: Vec<&Entry> = young.iter().filter(|entry| entry.kind == kind).collect();
        let excess = of_kind.len().saturating_sub(cap);
        for entry in &of_kind[..excess] {
            if remove(dir, entry) {
                outcome.deleted.push(entry.name.clone());
                if kind == Kind::Transcript {
                    outcome.transcripts_over_cap += 1;
                }
            }
        }
    }
    outcome.kept = covered - outcome.deleted.len();
    Some(outcome)
}

/// The plain files in `dir` that the policy covers. Links and directories are
/// never touched.
fn scan(dir: &Path, now: i64) -> Option<Vec<Entry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(kind) = Kind::of(&name) else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        entries.push(Entry {
            name,
            kind,
            size: metadata.len(),
            mtime: metadata.modified().map_or(now, epoch_ms),
        });
    }
    Some(entries)
}

fn remove(dir: &Path, entry: &Entry) -> bool {
    fs::remove_file(dir.join(&entry.name)).is_ok()
}

/// Whole milliseconds since the epoch; 0 for a time before it.
fn epoch_ms(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

/// `worker-<digits>[-<digits>...].log`, plain or gzipped.
fn is_worker_log(name: &str) -> bool {
    name.strip_suffix(".gz")
        .unwrap_or(name)
        .strip_prefix("worker-")
        .and_then(|rest| rest.strip_suffix(".log"))
        .is_some_and(|ids| ids.split('-').all(is_digits))
}

/// `agent-vibe-<id>.jsonl`, rotated, gzipped or both.
fn is_transcript(name: &str) -> bool {
    unrotated(name)
        .strip_prefix("agent-vibe-")
        .and_then(|rest| rest.strip_suffix(".jsonl"))
        .is_some_and(|id| {
            !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// The debris the sweep may remove: native-run node logs and stage markers
/// (Issue #4306), launcher logs, and leftovers of the worker's own files.
fn is_debris(name: &str) -> bool {
    let shaped = |name: &str, prefix: &str, suffix: &str| {
        name.strip_prefix(prefix)
            .and_then(|rest| rest.strip_suffix(suffix))
            .is_some_and(|middle| {
                middle
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
    };
    let base = unrotated(name);
    shaped(name, "stage-", ".state")
        || shaped(base, "agent-", ".jsonl")
        || ["node-", "launch-", "worker-"]
            .iter()
            .any(|prefix| shaped(base, prefix, ".log"))
}

/// `name` without `.gz` and then without a `.<digits>` rotation number.
fn unrotated(name: &str) -> &str {
    let name = name.strip_suffix(".gz").unwrap_or(name);
    match name.rsplit_once('.') {
        Some((base, number)) if is_digits(number) => base,
        _ => name,
    }
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use std::fs::File;
    use std::time::Duration;

    /// 1 October 2026. Ages are measured back from here.
    const NOW: i64 = 1_790_812_800_000;
    const HOUR_MS: i64 = 60 * MINUTE_MS;

    /// The limits the worker runs with.
    fn policy() -> Policy {
        let args = args(&[]);
        parse_args(&args).unwrap().1
    }

    /// The required arguments, then `more`.
    fn args(more: &[&str]) -> Vec<String> {
        let required = "--log-dir /logs --max-age-days 3 --hard-cap-count 200 \
            --transcript-max-age-days 30 --transcript-hard-cap-count 2000";
        required
            .split_whitespace()
            .chain(more.iter().copied())
            .map(str::to_string)
            .collect()
    }

    fn write(dir: &TestDir, name: &str, bytes: usize, age: i64) {
        let path = dir.0.join(name);
        fs::write(&path, "x".repeat(bytes)).unwrap();
        let mtime = UNIX_EPOCH + Duration::from_millis((NOW - age).try_into().unwrap());
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    }

    fn left(dir: &TestDir) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&dir.0)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// Write `(name, bytes, age)` files, run one pass, and say what it did.
    fn pass(test: &str, policy: &Policy, files: &[(&str, usize, i64)]) -> (Outcome, Vec<String>) {
        let dir = TestDir::new(test);
        for (name, bytes, age) in files {
            write(&dir, name, *bytes, *age);
        }
        let outcome = cleanup(&dir.0, policy, NOW).unwrap();
        (outcome, left(&dir))
    }

    #[test]
    fn a_long_log_survives_a_restart_storm() {
        let mut files = vec![("worker-67319.log", 6903, 8 * HOUR_MS)];
        let stubs: Vec<String> = (1..=10).map(|pid| format!("worker-{pid}.log")).collect();
        files.extend(stubs.iter().map(|name| (name.as_str(), 54, MINUTE_MS)));
        let (outcome, left) = pass("storm", &policy(), &files);
        assert!(left.contains(&"worker-67319.log".to_string()));
        assert_eq!((outcome.deleted.len(), outcome.kept), (0, 11));
    }

    #[test]
    fn a_stub_goes_after_an_hour() {
        let (outcome, left) = pass(
            "stub",
            &policy(),
            &[
                ("worker-1.log", 54, 90 * MINUTE_MS),
                ("worker-2.log", 54, 30 * MINUTE_MS),
                ("worker-3.log", 54, 1000),
                ("worker-4.log", 200, 90 * MINUTE_MS),
            ],
        );
        assert_eq!(outcome.deleted, ["worker-1.log"]);
        assert_eq!(left, ["worker-2.log", "worker-3.log", "worker-4.log"]);
    }

    #[test]
    fn a_small_gzipped_log_is_not_a_stub() {
        let (_, left) = pass(
            "gzip-stub",
            &policy(),
            &[("worker-1.log.gz", 120, 6 * HOUR_MS)],
        );
        assert_eq!(left, ["worker-1.log.gz"]);
    }

    #[test]
    fn a_log_past_the_maximum_age_goes_whatever_its_size_or_form() {
        let (outcome, left) = pass(
            "age",
            &policy(),
            &[
                ("worker-1.log", 10_000, 5 * DAY_MS),
                ("worker-2.log", 10_000, 2 * DAY_MS),
                ("worker-3.log.gz", 5000, 5 * DAY_MS),
                ("worker-4.log.gz", 5000, 2 * HOUR_MS),
            ],
        );
        assert_eq!(left, ["worker-2.log", "worker-4.log.gz"]);
        assert_eq!(outcome.to_string(), "worker log cleanup: deleted 2, kept 2");
    }

    #[test]
    fn the_cap_removes_the_oldest_plain_and_gzipped_logs() {
        let policy = Policy {
            hard_cap: 4,
            ..policy()
        };
        let (outcome, left) = pass(
            "cap",
            &policy,
            &[
                ("worker-5.log.gz", 5000, MINUTE_MS),
                ("worker-0.log", 5000, 6 * MINUTE_MS),
                ("worker-3.log.gz", 5000, 3 * MINUTE_MS),
                ("worker-1.log.gz", 5000, 5 * MINUTE_MS),
                ("worker-2.log", 5000, 4 * MINUTE_MS),
                ("worker-4.log", 5000, 2 * MINUTE_MS),
            ],
        );
        assert_eq!(outcome.deleted, ["worker-0.log", "worker-1.log.gz"]);
        assert_eq!((outcome.kept, left.len()), (4, 4));
    }

    #[test]
    fn transcripts_last_thirty_days_however_small_or_capped_the_logs_are() {
        let policy = Policy {
            hard_cap: 0,
            ..policy()
        };
        let (outcome, left) = pass(
            "transcripts",
            &policy,
            &[
                ("agent-vibe-tiny.jsonl", 2, 30 * DAY_MS),
                ("agent-vibe-rotated.jsonl.1", 2, 30 * DAY_MS),
                ("agent-vibe-gzipped.jsonl.gz", 2, 30 * DAY_MS),
                ("agent-vibe-old.jsonl", 4096, 31 * DAY_MS),
                ("agent-vibe-old.jsonl.2", 4096, 31 * DAY_MS),
                ("agent-vibe-old.jsonl.gz", 4096, 31 * DAY_MS),
                ("worker-1.log", 5000, HOUR_MS),
            ],
        );
        assert_eq!(outcome.deleted.len(), 4);
        assert_eq!(
            left,
            [
                "agent-vibe-gzipped.jsonl.gz",
                "agent-vibe-rotated.jsonl.1",
                "agent-vibe-tiny.jsonl"
            ]
        );
    }

    #[test]
    fn the_transcript_cap_is_its_own_and_is_reported() {
        let policy = Policy {
            transcript_hard_cap: 1,
            ..policy()
        };
        let (outcome, left) = pass(
            "transcript-cap",
            &policy,
            &[
                ("agent-vibe-older.jsonl", 300, 2 * MINUTE_MS),
                ("agent-vibe-newer.jsonl", 300, MINUTE_MS),
                ("worker-1.log", 300, MINUTE_MS),
            ],
        );
        assert_eq!(left, ["agent-vibe-newer.jsonl", "worker-1.log"]);
        assert_eq!(
            outcome.to_string(),
            "worker log cleanup: deleted 1, kept 2, \
             transcript cap removed 1 (may shorten 30-day retention)"
        );
    }

    #[test]
    fn debris_goes_after_a_fortnight() {
        let (outcome, left) = pass(
            "debris",
            &policy(),
            &[
                ("node-10022.log", 5088, 20 * DAY_MS),
                ("stage-10022.state", 12, 20 * DAY_MS),
                ("stage-99.state", 12, 13 * DAY_MS),
                ("worker-1.log", 4096, DAY_MS),
            ],
        );
        assert_eq!(left, ["stage-99.state", "worker-1.log"]);
        assert_eq!(
            outcome.to_string(),
            "worker log cleanup: deleted 0, kept 1, foreign debris removed 2"
        );
    }

    #[test]
    fn a_file_this_ecosystem_did_not_create_is_left_alone() {
        let names = [
            ".bash_history",
            ".gitconfig",
            ".netrc",
            "backup.tar.gz",
            "id_rsa",
            "notes.txt",
            "postgres.log",
            "run_core.log",
            "self-heal.jsonl",
            "tax-return.pdf",
            "worker-4200.log.gz.tmp",
        ];
        let files = names.map(|name| (name, 50, 60 * DAY_MS));
        let (_, left) = pass("unrelated", &policy(), &files);
        assert_eq!(left, names);
    }

    #[test]
    fn names_are_sorted_into_logs_transcripts_and_debris() {
        let of = |name| match Kind::of(name) {
            Some(Kind::WorkerLog) => "log",
            Some(Kind::Transcript) => "transcript",
            Some(Kind::Debris) => "debris",
            None => "none",
        };
        for (name, kind) in [
            ("worker-99.log", "log"),
            ("worker-20260101-000000.log.gz", "log"),
            ("worker-99.log.3", "debris"),
            ("worker-9-.log", "debris"),
            ("agent-vibe-a1-b2.jsonl.12.gz", "transcript"),
            ("agent-vibe-.jsonl", "debris"),
            ("agent-other.jsonl.1", "debris"),
            ("node-17422.log.gz", "debris"),
            ("launch-2026-01-01.log", "debris"),
            ("stage-build.state", "debris"),
            ("stage-build.state.gz", "none"),
            ("node-a b.log", "none"),
            ("worker.log", "none"),
        ] {
            assert_eq!(of(name), kind, "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_and_directories_are_never_touched() {
        let dir = TestDir::new("links");
        write(&dir, "target", 5000, 60 * DAY_MS);
        std::os::unix::fs::symlink(dir.0.join("target"), dir.0.join("worker-1.log")).unwrap();
        fs::create_dir(dir.0.join("worker-2.log")).unwrap();
        cleanup(&dir.0, &policy(), i64::MAX / 2).unwrap();
        assert_eq!(left(&dir), ["target", "worker-1.log", "worker-2.log"]);
    }

    #[test]
    fn a_missing_directory_is_a_clean_no_op() {
        assert!(cleanup(Path::new("/no/such/directory"), &policy(), NOW).is_none());
        let given = args(&["--log-dir", "/no/such/directory"]);
        assert_eq!(
            run(&given),
            Ok("log directory missing or unreadable".to_string())
        );
    }

    #[test]
    fn the_stub_and_debris_limits_have_defaults() {
        let policy = policy();
        assert_eq!(policy.header_only_max_bytes, 200);
        assert_eq!(policy.header_only_min_age, HOUR_MS);
        assert_eq!(policy.foreign_max_age, 14 * DAY_MS);
    }

    #[test]
    fn a_missing_or_malformed_limit_is_refused() {
        let error = |given: &[String]| parse_args(given).err();
        assert_eq!(
            error(&args(&["--hard-cap-count", "many"])),
            Some("worker-log-cleanup: invalid --hard-cap-count: many".to_string())
        );
        assert_eq!(
            error(&args(&[])[..2]),
            Some("worker-log-cleanup: --max-age-days is required".to_string())
        );
        assert_eq!(
            error(&[]),
            Some("worker-log-cleanup: --log-dir is required".to_string())
        );
    }
}
