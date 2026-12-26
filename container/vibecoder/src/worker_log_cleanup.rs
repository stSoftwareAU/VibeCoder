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

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::flags;

const NAME: &str = "worker-log-cleanup";

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;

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

/// Every limit is required: the worker's TypeScript shares them until it moves.
pub fn run(args: &[String]) -> Result<String, String> {
    let [
        log_dir,
        header_only_max_bytes,
        header_only_min_age_minutes,
        max_age_days,
        hard_cap_count,
        transcript_max_age_days,
        transcript_hard_cap_count,
        foreign_max_age_days,
        now_ms,
    ] = flags::parse(
        NAME,
        args,
        [
            "--log-dir",
            "--header-only-max-bytes",
            "--header-only-min-age-minutes",
            "--max-age-days",
            "--hard-cap-count",
            "--transcript-max-age-days",
            "--transcript-hard-cap-count",
            "--foreign-max-age-days",
            "--now-ms",
        ],
    )?;
    let log_dir = log_dir
        .filter(|dir| !dir.is_empty())
        .ok_or_else(|| format!("{NAME}: --log-dir is required"))?;
    let policy = Policy {
        header_only_max_bytes: number(header_only_max_bytes, "--header-only-max-bytes")?.into(),
        header_only_min_age: i64::from(number(
            header_only_min_age_minutes,
            "--header-only-min-age-minutes",
        )?) * MINUTE_MS,
        max_age: i64::from(number(max_age_days, "--max-age-days")?) * DAY_MS,
        hard_cap: number(hard_cap_count, "--hard-cap-count")? as usize,
        transcript_max_age: i64::from(number(
            transcript_max_age_days,
            "--transcript-max-age-days",
        )?) * DAY_MS,
        transcript_hard_cap: number(transcript_hard_cap_count, "--transcript-hard-cap-count")?
            as usize,
        foreign_max_age: i64::from(number(foreign_max_age_days, "--foreign-max-age-days")?)
            * DAY_MS,
    };
    let now = match now_ms {
        None => epoch_ms(SystemTime::now()),
        Some(raw) => raw
            .parse()
            .map_err(|_| format!("{NAME}: invalid --now-ms: {raw}"))?,
    };
    Ok(match cleanup(Path::new(log_dir), &policy, now) {
        Some(outcome) => render(&outcome, &policy),
        None => "kept=0\nmessage=log directory missing or unreadable".to_string(),
    })
}

/// A whole number that fits a `u32`, so no limit can overflow in milliseconds.
fn number(value: Option<&str>, flag: &str) -> Result<u32, String> {
    let raw = value.ok_or_else(|| format!("{NAME}: {flag} is required"))?;
    raw.parse()
        .map_err(|_| format!("{NAME}: invalid {flag}: {raw}"))
}

/// What one pass did. Files are named without their directory.
#[derive(Default)]
struct Outcome {
    deleted: Vec<String>,
    foreign_deleted: Vec<String>,
    kept: usize,
    transcripts_over_cap: usize,
}

/// A `deleted=` or `foreign=` line for each file, then `kept=` and `message=`.
/// Only names of a known shape are listed, so none can hold a newline.
fn render(outcome: &Outcome, policy: &Policy) -> String {
    let mut out = String::new();
    for (key, names) in [
        ("deleted", &outcome.deleted),
        ("foreign", &outcome.foreign_deleted),
    ] {
        for name in names {
            out += &format!("{key}={name}\n");
        }
    }
    out += &format!(
        "kept={}\nmessage=worker log cleanup: deleted {}, kept {}",
        outcome.kept,
        outcome.deleted.len(),
        outcome.kept
    );
    if outcome.transcripts_over_cap > 0 {
        out += &format!(
            ", transcript cap removed {} (may shorten {}-day retention)",
            outcome.transcripts_over_cap,
            policy.transcript_max_age / DAY_MS
        );
    }
    if !outcome.foreign_deleted.is_empty() {
        out += &format!(", foreign debris removed {}", outcome.foreign_deleted.len());
    }
    out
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
    let mut outcome = Outcome::default();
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
