//! `vibecoder host-spent-credential`: the host's record of the Claude pool
//! labels its runs found spent (Issues #5973, #6666).
//!
//! A run that stops on a spent pool token says so in its quota-pause marker,
//! but the usage-limit signal behind it lives in the work volume, which the
//! host cannot read. So the restart backoff records the label here, on the
//! host, outside every container mount, and the next launch plan
//! (`worker/deno/commands/container_launch_plan.ts`) reads the list before it
//! selects a token. This program is the list's one writer and one reader.
//!
//! Usage: `vibecoder host-spent-credential <step> --request <json>`, one JSON
//! value out on stdout and each warning on its own stderr line.
//!
//! | step | request | answer |
//! | --- | --- | --- |
//! | `record` | `{stageRoot, label, resetEpochMs, nowMs}` | `null`; a label that is not a file stem is refused |
//! | `read` | `{stageRoot, nowMs}` | `[{label, resetEpochMs}]`, the entries still closed |
//!
//! The file is `.claude-spent.json` in the staging root: a versioned list of
//! `{label, resetEpochMs, recordedEpochMs}`. The marker the label comes from
//! is container-writable, so its reset is clamped when the host accepts it,
//! to seven days after acceptance, and that fixed expiry is what is kept: no
//! later read can extend it. Expired entries are dropped, a re-recorded label
//! replaces its entry, and the newest 16 are kept. The previous release's
//! single-record file is read as a list of one. The read refuses a link, a
//! hard link and anything over 64 KiB, and no warning quotes the contents.

use std::fs;
use std::io::{ErrorKind, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

use crate::json::{self, Value};

/// The record's name in the staging root. It starts with a dot, which no
/// per-container staging directory's name can.
pub const SPENT_FILE: &str = ".claude-spent.json";

/// The largest record read, the host's cap for every credential input.
pub const MAX_INPUT_BYTES: u64 = 64 * 1024;

/// The longest a spent window can run: Claude's seven-day usage window.
const MAX_RESET_MS: f64 = 7.0 * 24.0 * 3_600_000.0;

/// How many entries are kept; the newest win beyond this.
const MAX_ENTRIES: usize = 16;

const USAGE: &str = "usage: vibecoder host-spent-credential <record|read> --request <json>";

/// One accepted record.
#[derive(Debug, Clone, PartialEq)]
struct Entry {
    label: String,
    reset_epoch_ms: f64,
    recorded_epoch_ms: f64,
}

impl Entry {
    /// When it stops counting: its reset, or seven days after acceptance.
    fn expiry(&self) -> f64 {
        self.reset_epoch_ms
            .min(self.recorded_epoch_ms + MAX_RESET_MS)
    }

    fn from_json(value: &Value) -> Option<Entry> {
        let label = match value.get("label") {
            Some(Value::String(label)) if is_pool_label(label) => label.clone(),
            _ => return None,
        };
        let number = |key| match value.get(key) {
            Some(Value::Number(n)) if n.is_finite() => Some(*n),
            _ => None,
        };
        Some(Entry {
            label,
            reset_epoch_ms: number("resetEpochMs")?,
            recorded_epoch_ms: number("recordedEpochMs")?,
        })
    }

    fn to_json(&self) -> Value {
        json::object([
            ("label", Value::from(self.label.as_str())),
            ("resetEpochMs", Value::Number(self.reset_epoch_ms)),
            ("recordedEpochMs", Value::Number(self.recorded_epoch_ms)),
        ])
    }
}

/// A pool token's file stem: `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`.
pub fn is_pool_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    bytes.len() <= 64
        && first.is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn spent_warning(path: &str, what: &str) -> String {
    format!(
        "host-spent-credential: {path} {what}, selecting on the budget probe alone (Issue #5973)"
    )
}

/// Why a bounded, no-follow read was refused. The kind alone is reported,
/// never what the file holds.
enum Refused {
    Link,
    NotRegular,
    TooLarge,
    Io,
}

/// Read `path` within [`MAX_INPUT_BYTES`], refusing a symbolic link, a hard
/// link and anything that is not a regular file. An absent file is `None`.
fn read_no_follow(path: &str) -> Result<Option<String>, Refused> {
    let before = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Refused::Io),
    };
    check_regular(&before)?;
    if before.len() > MAX_INPUT_BYTES {
        return Err(Refused::TooLarge);
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "linux")]
    options.custom_flags(0o400_000); // O_NOFOLLOW
    #[cfg(target_os = "macos")]
    options.custom_flags(0x0100); // O_NOFOLLOW
    let file = options.open(path).map_err(|error| {
        // ELOOP: the name became a link between the check and the open.
        if error.raw_os_error() == Some(if cfg!(target_os = "macos") { 62 } else { 40 }) {
            Refused::Link
        } else {
            Refused::Io
        }
    })?;
    let opened = file.metadata().map_err(|_| Refused::Io)?;
    check_regular(&opened)?;
    #[cfg(unix)]
    if opened.dev() != before.dev() || opened.ino() != before.ino() {
        return Err(Refused::Link);
    }
    let mut bytes = Vec::new();
    file.take(MAX_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Refused::Io)?;
    if bytes.len() as u64 > MAX_INPUT_BYTES {
        return Err(Refused::TooLarge);
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn check_regular(meta: &fs::Metadata) -> Result<(), Refused> {
    if meta.file_type().is_symlink() {
        return Err(Refused::Link);
    }
    if !meta.is_file() {
        return Err(Refused::NotRegular);
    }
    #[cfg(unix)]
    if meta.nlink() > 1 {
        return Err(Refused::Link);
    }
    Ok(())
}

/// The entries kept in `stage_root`, in the list shape or the previous
/// release's single record. Warns once per problem and never fails.
fn read_persisted(stage_root: &str, warn: &mut dyn FnMut(String)) -> Vec<Entry> {
    let path = format!("{stage_root}/{SPENT_FILE}");
    let text = match read_no_follow(&path) {
        Ok(Some(text)) => text,
        Ok(None) => return Vec::new(),
        Err(_) => {
            warn(format!(
                "host-spent-credential: {path} unreadable or over the {MAX_INPUT_BYTES}-byte cap, \
                 selecting on the budget probe alone: Error (Issue #5973)"
            ));
            return Vec::new();
        }
    };
    let Ok(parsed) = json::parse_at(&text) else {
        warn(format!(
            "host-spent-credential: {path} is not valid JSON, selecting on the budget probe \
             alone: SyntaxError (Issue #5973)"
        ));
        return Vec::new();
    };
    if !matches!(parsed, Value::Object(_)) {
        warn(spent_warning(&path, "is not a valid spent record"));
        return Vec::new();
    }
    let version = parsed.get("version");
    if version == Some(&Value::Number(2.0)) || parsed.get("entries").is_some() {
        let (Some(Value::Number(v)), Some(Value::Array(raw))) = (version, parsed.get("entries"))
        else {
            warn(spent_warning(&path, "is not a valid spent list"));
            return Vec::new();
        };
        if *v != 2.0 {
            warn(spent_warning(&path, "is not a valid spent list"));
            return Vec::new();
        }
        let mut entries = Vec::new();
        for item in raw {
            match Entry::from_json(item) {
                Some(entry) => entries.push(entry),
                None => warn(format!(
                    "host-spent-credential: {path} holds an invalid spent entry, skipping it \
                     (Issue #5973)"
                )),
            }
        }
        return entries;
    }
    match Entry::from_json(&parsed) {
        Some(entry) => vec![entry],
        None => {
            warn(spent_warning(&path, "is not a valid spent record"));
            Vec::new()
        }
    }
}

/// The labels still spent at `now_ms`, each with when it reopens.
fn read(stage_root: &str, now_ms: f64, warn: &mut dyn FnMut(String)) -> Vec<(String, f64)> {
    read_persisted(stage_root, warn)
        .into_iter()
        .filter(|entry| entry.expiry() > now_ms)
        .map(|entry| {
            let expiry = entry.expiry();
            (entry.label, expiry)
        })
        .collect()
}

/// Record `label` as spent until `reset_epoch_ms`, clamped at acceptance.
fn record(
    stage_root: &str,
    label: &str,
    reset_epoch_ms: f64,
    now_ms: f64,
    warn: &mut dyn FnMut(String),
) -> Result<(), String> {
    if !is_pool_label(label) {
        return Err(format!(
            "Refusing to record spent credential label {}: not a credential file stem \
             (Issue #5973).",
            Value::from(label).compact()
        ));
    }
    if !reset_epoch_ms.is_finite() {
        return Err("resetEpochMs must be a finite number".to_string());
    }
    make_private_dir(stage_root)
        .map_err(|error| format!("could not create {stage_root}: {error}"))?;
    let mut kept: Vec<Entry> = read_persisted(stage_root, warn)
        .into_iter()
        .filter(|entry| entry.label != label && entry.expiry() > now_ms)
        .collect();
    kept.push(Entry {
        label: label.to_string(),
        reset_epoch_ms: reset_epoch_ms.min(now_ms + MAX_RESET_MS),
        recorded_epoch_ms: now_ms,
    });
    let start = kept.len().saturating_sub(MAX_ENTRIES);
    let list = json::object([
        ("version", Value::Number(2.0)),
        (
            "entries",
            Value::Array(kept[start..].iter().map(Entry::to_json).collect()),
        ),
    ]);
    let path = format!("{stage_root}/{SPENT_FILE}");
    write_private(&path, &list.compact())
        .map_err(|error| format!("could not write {path}: {error}"))
}

fn make_private_dir(path: &str) -> std::io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Write `text` to `path` through a new 0600 file renamed over it, so a link
/// planted at `path` is replaced rather than written through.
fn write_private(path: &str, text: &str) -> std::io::Result<()> {
    let temp = format!("{path}.{}.tmp", std::process::id());
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let written = options.open(&temp).and_then(|mut file| {
        file.write_all(text.as_bytes())
            .and_then(|()| file.sync_all())
    });
    if let Err(error) = written.and_then(|()| fs::rename(&temp, path)) {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    Ok(())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

fn number(value: &Value, key: &str) -> Option<f64> {
    match value.get(key) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    }
}

fn answer(step: &str, request: &Value, warn: &mut dyn FnMut(String)) -> Result<Value, String> {
    let stage_root = match text(request, "stageRoot") {
        Some(root) if !root.is_empty() => root,
        _ => {
            return Err(format!(
                "host-spent-credential {step}: stageRoot is required"
            ));
        }
    };
    let now_ms = number(request, "nowMs")
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("host-spent-credential {step}: nowMs must be a number"))?;
    match step {
        "record" => {
            let label = text(request, "label").unwrap_or("");
            let reset = number(request, "resetEpochMs").unwrap_or(f64::NAN);
            record(stage_root, label, reset, now_ms, warn)?;
            Ok(Value::Null)
        }
        "read" => Ok(Value::Array(
            read(stage_root, now_ms, warn)
                .into_iter()
                .map(|(label, reset)| {
                    json::object([
                        ("label", Value::from(label.as_str())),
                        ("resetEpochMs", Value::Number(reset)),
                    ])
                })
                .collect(),
        )),
        _ => Err(USAGE.to_string()),
    }
}

/// The command line: `<step> --request <json>`.
pub fn run(args: &[String]) -> Result<String, String> {
    let [step, flag, request] = args else {
        return Err(USAGE.to_string());
    };
    if flag != "--request" {
        return Err(USAGE.to_string());
    }
    let request = match json::parse_at(request) {
        Ok(request @ Value::Object(_)) => request,
        Ok(_) => return Err("the request must be a JSON object".to_string()),
        Err((line, column)) => {
            return Err(format!(
                "the request is not valid JSON (it stops at line {line}, column {column})"
            ));
        }
    };
    answer(step, &request, &mut |message| eprintln!("{message}")).map(|answer| answer.compact())
}

/// Whether `path` exists as anything, link included (for tests).
#[cfg(test)]
fn exists(path: &str) -> bool {
    std::path::Path::new(path).symlink_metadata().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: f64 = 24.0 * 3_600_000.0;
    const NOW: f64 = 1_800_000_000_000.0;

    fn scratch(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-spent-{name}-{}-{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        dir.to_string_lossy().into_owned()
    }

    fn quiet() -> impl FnMut(String) {
        |_| {}
    }

    #[test]
    fn a_recorded_label_is_read_back_until_it_reopens() {
        let root = scratch("roundtrip");
        record(&root, "work-1", NOW + DAY, NOW, &mut quiet()).unwrap();
        assert_eq!(
            read(&root, NOW, &mut quiet()),
            vec![("work-1".to_string(), NOW + DAY)]
        );
        assert_eq!(read(&root, NOW + DAY, &mut quiet()), vec![]);
        #[cfg(unix)]
        {
            let mode = |p: &str| fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&root), 0o700);
            assert_eq!(mode(&format!("{root}/{SPENT_FILE}")), 0o600);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_reset_is_clamped_to_seven_days_after_acceptance() {
        let root = scratch("clamp");
        record(&root, "a", NOW + 30.0 * DAY, NOW, &mut quiet()).unwrap();
        // Read much later, the bound is still acceptance plus seven days.
        assert_eq!(
            read(&root, NOW + DAY, &mut quiet()),
            vec![("a".to_string(), NOW + 7.0 * DAY)]
        );
        assert_eq!(read(&root, NOW + 7.0 * DAY, &mut quiet()), vec![]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_file_is_the_list_the_launch_plan_reads() {
        let root = scratch("shape");
        record(&root, "a", NOW + DAY, NOW, &mut quiet()).unwrap();
        let text = fs::read_to_string(format!("{root}/{SPENT_FILE}")).unwrap();
        assert_eq!(
            text,
            r#"{"version":2,"entries":[{"label":"a","resetEpochMs":1800086400000,"recordedEpochMs":1800000000000}]}"#
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn labels_are_kept_replaced_expired_and_capped() {
        let root = scratch("list");
        record(&root, "old", NOW + 1.0, NOW, &mut quiet()).unwrap();
        record(&root, "a", NOW + DAY, NOW, &mut quiet()).unwrap();
        record(&root, "a", NOW + 2.0 * DAY, NOW + 2.0, &mut quiet()).unwrap();
        // "old" had expired when "a" was re-recorded, so it is dropped.
        let kept = read_persisted(&root, &mut quiet());
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(kept[0].reset_epoch_ms, NOW + 2.0 * DAY);
        for i in 0..20 {
            record(&root, &format!("t{i}"), NOW + DAY, NOW + 3.0, &mut quiet()).unwrap();
        }
        let labels: Vec<String> = read_persisted(&root, &mut quiet())
            .into_iter()
            .map(|e| e.label)
            .collect();
        assert_eq!(labels.len(), 16);
        assert_eq!(labels.first().map(String::as_str), Some("t4"));
        assert_eq!(labels.last().map(String::as_str), Some("t19"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_label_that_is_not_a_file_stem_is_refused() {
        let root = scratch("label");
        for bad in ["", "../x", "-a", "a b", &"a".repeat(65)] {
            let error = record(&root, bad, NOW + DAY, NOW, &mut quiet()).unwrap_err();
            assert!(error.contains("not a credential file stem"), "{error}");
        }
        record(&root, &"a".repeat(64), NOW + DAY, NOW, &mut quiet()).unwrap();
        assert!(!exists(&format!("{root}/x")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn faults_in_the_file_are_warned_about_and_read_as_empty() {
        let root = scratch("faults");
        fs::create_dir_all(&root).unwrap();
        let path = format!("{root}/{SPENT_FILE}");
        let cases = [
            ("{not json", "is not valid JSON"),
            ("[]", "is not a valid spent record"),
            (r#"{"version":1,"entries":[]}"#, "is not a valid spent list"),
            (r#"{"entries":[]}"#, "is not a valid spent list"),
            (
                r#"{"label":"a","resetEpochMs":1}"#,
                "is not a valid spent record",
            ),
        ];
        for (body, expected) in cases {
            fs::write(&path, body).unwrap();
            let mut seen = Vec::new();
            assert_eq!(read(&root, NOW, &mut |m| seen.push(m)), vec![], "{body}");
            assert_eq!(seen.len(), 1, "{body}: {seen:?}");
            assert!(seen[0].contains(expected), "{body}: {seen:?}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_previous_single_record_and_a_bad_entry_in_a_list() {
        let root = scratch("shapes");
        fs::create_dir_all(&root).unwrap();
        let path = format!("{root}/{SPENT_FILE}");
        let single = format!(
            r#"{{"label":"a","resetEpochMs":{},"recordedEpochMs":{NOW}}}"#,
            NOW + DAY
        );
        fs::write(&path, single).unwrap();
        assert_eq!(
            read(&root, NOW, &mut quiet()),
            vec![("a".to_string(), NOW + DAY)]
        );
        let list = format!(
            r#"{{"version":2,"entries":[{{"label":"../x","resetEpochMs":1,"recordedEpochMs":1}},{{"label":"b","resetEpochMs":{},"recordedEpochMs":{NOW}}}]}}"#,
            NOW + DAY
        );
        fs::write(&path, list).unwrap();
        let mut seen = Vec::new();
        assert_eq!(
            read(&root, NOW, &mut |m| seen.push(m)),
            vec![("b".to_string(), NOW + DAY)]
        );
        assert_eq!(seen.len(), 1);
        assert!(seen[0].contains("holds an invalid spent entry"), "{seen:?}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_oversized_file_is_refused_unread_and_one_within_the_cap_is_read() {
        let root = scratch("cap");
        fs::create_dir_all(&root).unwrap();
        let path = format!("{root}/{SPENT_FILE}");
        let entry = format!(
            r#"{{"label":"a","resetEpochMs":{},"recordedEpochMs":{NOW}}}"#,
            NOW + DAY
        );
        let within = format!(
            "{entry}{}",
            " ".repeat(MAX_INPUT_BYTES as usize - entry.len())
        );
        fs::write(&path, &within).unwrap();
        assert_eq!(read(&root, NOW, &mut quiet()).len(), 1);
        fs::write(&path, format!("{within} ")).unwrap();
        let mut seen = Vec::new();
        assert_eq!(read(&root, NOW, &mut |m| seen.push(m)), vec![]);
        assert!(
            seen[0].contains("unreadable or over the 65536-byte cap"),
            "{seen:?}"
        );
        assert!(!seen[0].contains("label"), "{seen:?}");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn links_are_refused_and_never_written_through() {
        let root = scratch("links");
        fs::create_dir_all(&root).unwrap();
        let outside = format!("{root}/outside.json");
        let entry = format!(
            r#"{{"label":"a","resetEpochMs":{},"recordedEpochMs":{NOW}}}"#,
            NOW + DAY
        );
        fs::write(&outside, &entry).unwrap();
        let path = format!("{root}/{SPENT_FILE}");
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        let mut seen = Vec::new();
        assert_eq!(read(&root, NOW, &mut |m| seen.push(m)), vec![]);
        assert!(seen[0].contains("unreadable"), "{seen:?}");
        record(&root, "b", NOW + DAY, NOW, &mut quiet()).unwrap();
        // The link was replaced, and what it pointed at is unchanged.
        assert!(
            !fs::symlink_metadata(&path)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(fs::read_to_string(&outside).unwrap(), entry);
        fs::remove_file(&path).unwrap();
        fs::hard_link(&outside, &path).unwrap();
        let mut seen = Vec::new();
        assert_eq!(read(&root, NOW, &mut |m| seen.push(m)), vec![]);
        assert_eq!(seen.len(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_command_line_answers_json() {
        let root = scratch("cli");
        let args =
            |step: &str, request: String| vec![step.to_string(), "--request".to_string(), request];
        let recorded = run(&args(
            "record",
            format!(
                r#"{{"stageRoot":"{root}","label":"a","resetEpochMs":{},"nowMs":{NOW}}}"#,
                NOW + DAY
            ),
        ));
        assert_eq!(recorded.as_deref(), Ok("null"));
        let listed = run(&args(
            "read",
            format!(r#"{{"stageRoot":"{root}","nowMs":{NOW}}}"#),
        ));
        assert_eq!(
            listed.as_deref(),
            Ok(r#"[{"label":"a","resetEpochMs":1800086400000}]"#)
        );
        assert!(run(&args("read", r#"{"nowMs":1}"#.to_string())).is_err());
        assert!(
            run(&args(
                "other",
                format!(r#"{{"stageRoot":"{root}","nowMs":1}}"#)
            ))
            .is_err()
        );
        fs::remove_dir_all(root).unwrap();
    }
}
