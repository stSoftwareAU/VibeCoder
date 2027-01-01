//! Self-heal events as `worker/deno/lib/self_heal_events.ts` writes them
//! (Issue #6589): one JSON line per event, appended to
//! `<workDir>/logs/self-heal.jsonl`.
//!
//! The worker's other modules still write through `emitSelfHealEvent`, so the
//! line format is shared. `worker/deno/tests/self_heal_events_rust_6589_test.ts`
//! holds a line written here equal to the one the TypeScript writes for the
//! same event. A change to the format changes both.

use crate::json::{self, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

/// The events file, relative to the logs directory.
pub const EVENTS_FILENAME: &str = "self-heal.jsonl";

/// One event, before it is stamped.
pub struct Event {
    pub module: &'static str,
    pub action: &'static str,
    pub reason: String,
    pub result: &'static str,
    pub details: Value,
}

/// The events log under `work_dir`.
pub fn events_path(work_dir: &str) -> String {
    format!("{work_dir}/logs/{EVENTS_FILENAME}")
}

/// `Date.prototype.toISOString` for milliseconds since the epoch.
pub fn iso_timestamp(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(86_400_000);
    let in_day = epoch_ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000,
    )
}

/// Howard Hinnant's `civil_from_days`: the proleptic Gregorian date.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// The line `emitSelfHealEvent` writes for `event` at `timestamp`: `details`
/// only when it holds something.
pub fn line(event: &Event, timestamp: &str) -> String {
    let head = json::object([
        ("timestamp", Value::from(timestamp)),
        ("module", Value::from(event.module)),
        ("action", Value::from(event.action)),
        ("reason", Value::from(event.reason.as_str())),
        ("result", Value::from(event.result)),
    ])
    .compact();
    match &event.details {
        Value::Object(fields) if !fields.is_empty() => format!(
            "{},\"details\":{}}}\n",
            &head[..head.len() - 1],
            event.details.compact()
        ),
        _ => format!("{head}\n"),
    }
}

/// Append `event`, stamped now. An empty `work_dir` writes nothing. A log
/// that cannot be written is said aloud, and never fails the caller.
pub fn emit(work_dir: &str, event: &Event, warn: &mut dyn FnMut(String)) {
    if work_dir.is_empty() {
        return;
    }
    let path = events_path(work_dir);
    let written = fs::create_dir_all(format!("{work_dir}/logs")).and_then(|()| {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?
            // One write per line keeps concurrent writers line-aligned.
            .write_all(line(event, &iso_timestamp(now_ms())).as_bytes())
    });
    if let Err(error) = written {
        warn(format!(
            "[self-heal] cannot record the {} {} event in {path}: {error}",
            event.module, event.action
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_read_as_to_iso_string_writes_them() {
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_timestamp(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
        assert_eq!(iso_timestamp(-1), "1969-12-31T23:59:59.999Z");
    }

    fn event(details: Value) -> Event {
        Event {
            module: "container_restart",
            action: "recovered",
            reason: "launcher \"succeeded\"".to_string(),
            result: "ok",
            details,
        }
    }

    #[test]
    fn a_line_carries_details_only_when_there_are_some() {
        let stamp = "2027-01-01T00:00:00.000Z";
        assert_eq!(
            line(&event(Value::Object(Vec::new())), stamp),
            "{\"timestamp\":\"2027-01-01T00:00:00.000Z\",\"module\":\"container_restart\",\
             \"action\":\"recovered\",\"reason\":\"launcher \\\"succeeded\\\"\",\"result\":\"ok\"}\n"
        );
        let with = line(
            &event(json::object([("previousFailures", Value::Number(3.0))])),
            stamp,
        );
        assert!(
            with.ends_with(",\"details\":{\"previousFailures\":3}}\n"),
            "{with}"
        );
    }

    #[test]
    fn events_are_appended_and_an_unwritable_log_is_said_aloud() {
        let dir = std::env::temp_dir().join(format!("self-heal-{}", std::process::id()));
        let dir = dir.to_str().unwrap().to_string();
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut seen = Vec::new();
        let mut warn = |message| seen.push(message);
        emit(&dir, &event(Value::Null), &mut warn);
        emit(&dir, &event(Value::Null), &mut warn);
        let text = fs::read_to_string(events_path(&dir)).unwrap();
        assert_eq!(text.lines().count(), 2);
        emit("", &event(Value::Null), &mut warn);
        fs::remove_dir_all(format!("{dir}/logs")).unwrap();
        fs::write(format!("{dir}/logs"), "a file where the directory goes").unwrap();
        emit(&dir, &event(Value::Null), &mut warn);
        assert_eq!(seen.len(), 1);
        assert!(
            seen[0].starts_with(&format!(
                "[self-heal] cannot record the container_restart recovered event in {dir}/logs/"
            )),
            "{}",
            seen[0]
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
