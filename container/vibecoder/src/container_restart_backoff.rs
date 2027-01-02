//! `container-restart-backoff`: the decision and state half of the host
//! supervisor's outcome recorder (Issues #4072, #6580, part of #6371).
//!
//! After every launcher run the supervisor records what happened. This module
//! owns the part of that which decides: what the run was, which phase a
//! failure belongs to, how long to wait, whether the streak has reached its
//! phase's threshold, whether this failure should reach the escalation
//! channel, and the state file that carries the streak from one run to the
//! next. It also consumes the markers the run and the launcher leave behind,
//! and (Issue #6589, `record-outcome`) writes each outcome's self-heal events
//! up to the escalation, through `restart_outcome_events.rs`. Since Issue
//! #6590 it also owns the escalation's bookkeeping, through
//! `restart_escalation.rs`: the report's marker and parameters, the in-flight
//! issue, and the settlement of each attempt (whether anyone was told, the
//! retry queue, the `escalated` and cap-reached `escalation_lost` events, the
//! escalation state persisted with the streak). The recorder in TypeScript
//! (`worker/deno/lib/container_restart_backoff.ts`) asks this module for each
//! step and delivers between them, through the crash channel
//! (`crash_notification.rs` for its rate limit and webhook; the issue comment
//! on the worker's `gh` chokepoint) and the host's `callbacks.host_failure`
//! hook (`host_failure_hook.rs`), Issue #6591.
//!
//! Usage: `vibecoder container-restart-backoff <step> --request <json>`, one
//! JSON object in and one JSON value out on stdout. Numbers are JavaScript
//! numbers throughout, so an answer means what the TypeScript it replaced
//! returned. A step that finds something unusable on disk says so on stderr
//! and still answers, as the TypeScript did, so the supervisor keeps a backoff.
//!
//! The steps:
//!
//! | step | request | answer |
//! | --- | --- | --- |
//! | `defaults` | `{}` | the tunables, attempt cap and exit-status sets |
//! | `config` | `{overrides}` | the tunables, with unusable overrides refused |
//! | `classify` | `{exitStatus, quotaPause, networkUnavailable, terminated}` | the outcome kind |
//! | `quota-sleep` | `{quotaPause, config, nowMs, anotherTokenHasBudget}` | seconds |
//! | `phase` | `{marker, exitStatus}` | the failure phase |
//! | `threshold` | `{phase, config}` | failures before it escalates |
//! | `backoff` | `{consecutiveFailures, config}` | seconds |
//! | `renotify` | `{delivered}` | seconds until the next update |
//! | `decide` | `{previous, exitStatus, marker, config, nowSeconds, quotaPause, networkUnavailable, terminated, anotherTokenHasBudget}` | the decision |
//! | `plan-escalation` | `{previous, decision, nowSeconds}` | the escalation plan |
//! | `load-state` | `{workDir, nowSeconds}` | the state |
//! | `persist-state` | `{workDir, state}` | `null`, or a refusal |
//! | `read-phase-marker` | `{path}` | the marker, or `null` |
//! | `consume-quota-pause` | `{logDir, nowMs, maxAgeSeconds}` | the marker, or `null` |
//! | `consume-termination` | `{path, nowMs, maxAgeSeconds}` | the marker, or `null` |
//! | `launch-log-tail` | `{path, maxLines}` | the log's tail, fenced and labelled, or why there is none |
//! | `record-outcome` | `{workDir, previous, decision, exitStatus, nowSeconds, terminated, quotaPause, hostId, phaseDescription, parkedCapacity}` | `{escalationFollows, capacityLine}`, with the outcome's events written |
//! | `escalation-marker` | `{phase, streakStartedAt}` | the report's dedup marker |
//! | `escalation-params` | the report's inputs but the log tail, with `phaseDescription`, `exitExplanation` and `unavailableReason` | the crash-notification parameters, the tail for the caller to append |
//! | `in-flight-issue` | `{workDir}` | `{repo, issueNumber}`, or `null` |
//! | `settle-escalation` | `{workDir, previous, decision, nowSeconds, delivery}` | `{escalated, escalationReason, escalationsDelivered, escalationPendingAttempts}`, with the events written and the state persisted |
//!
//! The state file, the phase marker, the quota-pause marker and the
//! termination marker keep the formats the TypeScript wrote: a host carries
//! them across the update.

use crate::host_path::js_trim;
use crate::json::{self, Value};
use crate::restart_escalation;
use crate::restart_outcome_events;
use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{ErrorKind, Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};

/// Backoff state file, relative to the work directory.
pub const STATE_FILENAME: &str = ".container_restart_state.json";

/// The quota-pause marker the run writes under the log directory (#342).
pub const QUOTA_PAUSE_MARKER_FILENAME: &str = "quota-pause.json";

/// A quota-pause marker older than this describes some other run.
pub const QUOTA_PAUSE_MARKER_MAX_AGE_SECONDS: f64 = 6.0 * 3600.0;

/// A termination marker older than this describes some other launch (#1072).
pub const LAUNCH_TERMINATION_MARKER_MAX_AGE_SECONDS: f64 = 3600.0;

/// The status a run exits with when the host is out of quota (#342).
const QUOTA_PAUSE_EXIT_STATUS: f64 = 75.0;

/// The status the launchers exit with when another worker is running (#1056).
const ANOTHER_WORKER_RUNNING_STATUS: f64 = 4.0;

/// The status a run exits with when its root filesystem went read-only (#3179).
const ROOT_FS_FAULT_EXIT_STATUS: f64 = 74.0;

/// Runtime client statuses that mean the container never started.
const CONTAINER_START_EXIT_CODES: [f64; 3] = [125.0, 126.0, 127.0];

/// `timeout`'s statuses: the supervisor's own deadline ended the run (#322).
const SUPERVISOR_DEADLINE_EXIT_CODES: [f64; 2] = [124.0, 137.0];

/// Delivery attempts for one streak before its escalation is lost (#343).
pub(crate) const ESCALATION_MAX_ATTEMPTS: f64 = 5.0;

/// Seconds between escalations of one streak, by deliveries so far (#343).
const ESCALATION_RENOTIFY_SCHEDULE_SECONDS: [f64; 3] = [0.0, 3600.0, 86400.0];

/// The tunables, with the production defaults.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Config {
    pub base_sleep_seconds: f64,
    pub max_backoff_seconds: f64,
    pub escalation_threshold: f64,
    pub image_build_escalation_threshold: f64,
    pub egress_escalation_threshold: f64,
    pub quota_pause_sleep_seconds: f64,
}

pub const DEFAULTS: Config = Config {
    base_sleep_seconds: 60.0,
    max_backoff_seconds: 1800.0,
    escalation_threshold: 3.0,
    image_build_escalation_threshold: 2.0,
    egress_escalation_threshold: 1.0,
    quota_pause_sleep_seconds: 3600.0,
};

/// The configuration keys, in the order the TypeScript object carries them.
const CONFIG_KEYS: [&str; 6] = [
    "baseSleepSeconds",
    "maxBackoffSeconds",
    "escalationThreshold",
    "imageBuildEscalationThreshold",
    "egressEscalationThreshold",
    "quotaPauseSleepSeconds",
];

impl Config {
    fn values(&self) -> [f64; 6] {
        [
            self.base_sleep_seconds,
            self.max_backoff_seconds,
            self.escalation_threshold,
            self.image_build_escalation_threshold,
            self.egress_escalation_threshold,
            self.quota_pause_sleep_seconds,
        ]
    }

    fn to_json(self) -> Value {
        Value::Object(
            CONFIG_KEYS
                .iter()
                .zip(self.values())
                .map(|(key, value)| (key.to_string(), Value::Number(value)))
                .collect(),
        )
    }

    /// A configuration the caller already resolved: every key is read as it
    /// is, and a missing one is its default.
    fn from_json(value: Option<&Value>) -> Config {
        let key = |name: &str, default: f64| match value.and_then(|v| v.get(name)) {
            Some(Value::Number(n)) => *n,
            _ => default,
        };
        Config {
            base_sleep_seconds: key(CONFIG_KEYS[0], DEFAULTS.base_sleep_seconds),
            max_backoff_seconds: key(CONFIG_KEYS[1], DEFAULTS.max_backoff_seconds),
            escalation_threshold: key(CONFIG_KEYS[2], DEFAULTS.escalation_threshold),
            image_build_escalation_threshold: key(
                CONFIG_KEYS[3],
                DEFAULTS.image_build_escalation_threshold,
            ),
            egress_escalation_threshold: key(CONFIG_KEYS[4], DEFAULTS.egress_escalation_threshold),
            quota_pause_sleep_seconds: key(CONFIG_KEYS[5], DEFAULTS.quota_pause_sleep_seconds),
        }
    }
}

/// JavaScript's `Number(value)` for what JSON can carry; `undefined` for a
/// missing value.
fn js_to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Value::Number(n)) => *n,
        Some(Value::String(text)) => string_to_number(text),
        Some(Value::Array(_) | Value::Object(_)) => f64::NAN,
    }
}

/// `Number(text)`: decimal, `Infinity`, or a 0x/0o/0b integer; blank is 0.
fn string_to_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    let radix = |prefix: [&str; 2], radix: u32| {
        prefix
            .iter()
            .find_map(|p| text.strip_prefix(p))
            .map(|digits| match u128::from_str_radix(digits, radix) {
                Ok(n) if !digits.starts_with('+') => n as f64,
                _ => f64::NAN,
            })
    };
    if let Some(n) = radix(["0x", "0X"], 16)
        .or_else(|| radix(["0o", "0O"], 8))
        .or_else(|| radix(["0b", "0B"], 2))
    {
        return n;
    }
    let (sign, unsigned) = match text.as_bytes()[0] {
        b'-' => (-1.0, &text[1..]),
        b'+' => (1.0, &text[1..]),
        _ => (1.0, text),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    let decimal = unsigned
        .bytes()
        .all(|b| b.is_ascii_digit() || b"eE.+-".contains(&b))
        && unsigned
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_digit() || b == b'.');
    match unsigned.parse::<f64>() {
        Ok(n) if decimal && n.is_finite() || decimal && unsigned.contains(['e', 'E']) => sign * n,
        _ => f64::NAN,
    }
}

/// A caller's number floored into range, or the default when it is not one.
fn positive_integer(value: Option<&Value>, fallback: f64) -> f64 {
    let n = js_to_number(value);
    if !n.is_finite() {
        return fallback;
    }
    n.floor().max(1.0)
}

/// Overrides merged over the defaults. A zero or negative sleep, a threshold
/// below one and a ceiling under the base sleep would each disable the
/// protection, so none is kept.
pub fn resolve_config(overrides: Option<&Value>) -> Config {
    let key = |index: usize| overrides.and_then(|o| o.get(CONFIG_KEYS[index]));
    let base = positive_integer(key(0), DEFAULTS.base_sleep_seconds);
    Config {
        base_sleep_seconds: base,
        max_backoff_seconds: base.max(positive_integer(key(1), DEFAULTS.max_backoff_seconds)),
        escalation_threshold: positive_integer(key(2), DEFAULTS.escalation_threshold),
        image_build_escalation_threshold: positive_integer(
            key(3),
            DEFAULTS.image_build_escalation_threshold,
        ),
        egress_escalation_threshold: positive_integer(key(4), DEFAULTS.egress_escalation_threshold),
        quota_pause_sleep_seconds: positive_integer(key(5), DEFAULTS.quota_pause_sleep_seconds),
    }
}

/// What the run declared on its way out because the host is out of quota.
#[derive(Clone, Debug, PartialEq)]
pub struct QuotaPause {
    pub declared_at_ms: f64,
    pub reset_epoch_ms: Option<f64>,
    pub reason: String,
    /// The pool credential the run found spent, so the host reselects (#5973).
    pub spent_credential: Option<(String, f64)>,
}

impl QuotaPause {
    fn to_json(&self) -> Value {
        let mut entries = vec![(
            "declaredAtMs".to_string(),
            Value::Number(self.declared_at_ms),
        )];
        if let Some(reset) = self.reset_epoch_ms {
            entries.push(("resetEpochMs".to_string(), Value::Number(reset)));
        }
        entries.push(("reason".to_string(), Value::from(self.reason.as_str())));
        if let Some((label, reset)) = &self.spent_credential {
            entries.push((
                "spentCredential".to_string(),
                json::object([
                    ("label", Value::from(label.as_str())),
                    ("resetEpochMs", Value::Number(*reset)),
                ]),
            ));
        }
        Value::Object(entries)
    }

    /// A marker the caller already holds, as the decision reads it: present
    /// is present, and a spent credential counts when one is named at all.
    fn from_request(value: Option<&Value>) -> Option<QuotaPause> {
        let marker = value.filter(|v| matches!(v, Value::Object(_)))?;
        let number = |v: Option<&Value>| match v {
            Some(Value::Number(n)) if n.is_finite() => Some(*n),
            _ => None,
        };
        let spent = marker
            .get("spentCredential")
            .filter(|v| matches!(v, Value::Object(_)))
            .map(|spent| {
                let label = match spent.get("label") {
                    Some(Value::String(label)) => label.clone(),
                    _ => String::new(),
                };
                (label, number(spent.get("resetEpochMs")).unwrap_or(f64::NAN))
            });
        Some(QuotaPause {
            declared_at_ms: number(marker.get("declaredAtMs")).unwrap_or(0.0),
            reset_epoch_ms: number(marker.get("resetEpochMs")),
            reason: match marker.get("reason") {
                Some(Value::String(reason)) => reason.clone(),
                _ => String::new(),
            },
            spent_credential: spent,
        })
    }
}

/// What one launcher invocation was (#342).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Success,
    QuotaPause,
    NetworkUnavailable,
    AnotherWorkerRunning,
    Terminated,
    RootFsFault,
    Failure,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Success => "success",
            Kind::QuotaPause => "quota_pause",
            Kind::NetworkUnavailable => "network_unavailable",
            Kind::AnotherWorkerRunning => "another_worker_running",
            Kind::Terminated => "terminated",
            Kind::RootFsFault => "root_fs_fault",
            Kind::Failure => "failure",
        }
    }
}

/// Classify a launcher outcome. A declaration beats the exit status: the run
/// writes it on its way out, so it survives a runtime that loses the
/// container's own status.
pub fn classify(
    exit_status: f64,
    quota_pause: bool,
    network_unavailable: bool,
    terminated: bool,
) -> Kind {
    if quota_pause || exit_status == QUOTA_PAUSE_EXIT_STATUS {
        return Kind::QuotaPause;
    }
    if exit_status == 0.0 {
        return Kind::Success;
    }
    // One worker per host is the design holding, not a fault (#26, #1056).
    if exit_status == ANOTHER_WORKER_RUNNING_STATUS {
        return Kind::AnotherWorkerRunning;
    }
    if exit_status == ROOT_FS_FAULT_EXIT_STATUS {
        return Kind::RootFsFault;
    }
    // A stop from outside is not this host failing (#1072), unless it was the
    // supervisor's own deadline, which is a fault (#322).
    if terminated && !SUPERVISOR_DEADLINE_EXIT_CODES.contains(&exit_status) {
        return Kind::Terminated;
    }
    // After success, so a run that reached its end is never reclassified by
    // a marker left earlier in its log (#949).
    if network_unavailable {
        return Kind::NetworkUnavailable;
    }
    Kind::Failure
}

/// Seconds to wait while out of quota: the cadence, unless the window reopens
/// sooner; the base sleep when another token can run now. Never below the
/// base sleep, so never a hot loop.
pub fn quota_pause_sleep(
    quota_pause: Option<&QuotaPause>,
    config: &Config,
    now_ms: f64,
    another_token_has_budget: bool,
) -> f64 {
    // Another subscription in the pool has budget (#919): nothing to wait for.
    if another_token_has_budget {
        return config.base_sleep_seconds;
    }
    // The run ended only so the host reselects (#5973).
    if quota_pause.is_some_and(|q| q.spent_credential.is_some()) {
        return config.base_sleep_seconds;
    }
    if let Some(reset) = quota_pause.and_then(|q| q.reset_epoch_ms) {
        let remaining = ((reset - now_ms) / 1000.0).ceil();
        if remaining > 0.0 && remaining < config.quota_pause_sleep_seconds {
            return config.base_sleep_seconds.max(remaining);
        }
    }
    config.quota_pause_sleep_seconds
}

/// The phase a failed invocation is attributed to, from the launcher's marker.
pub fn failure_phase(marker: Option<&str>, exit_status: f64) -> &'static str {
    match js_trim(marker.unwrap_or("")) {
        "runtime_detection" => "runtime_detection",
        "container_egress" => "container_egress",
        "image_build" => "image_build",
        "volume_init" => "volume_init",
        "container_run" if CONTAINER_START_EXIT_CODES.contains(&exit_status) => "container_start",
        // No marker, an older launcher's, or the run itself: the worker run
        // owns the status it exited with.
        _ => "worker_run",
    }
}

/// Failures before a phase escalates. A host that cannot route out of a
/// container cannot fix itself (#997), and one that cannot build its image
/// cannot rebuild its environment, so both escalate sooner.
pub fn threshold_for(phase: &str, config: &Config) -> f64 {
    match phase {
        "container_egress" => config.egress_escalation_threshold,
        "image_build" => config.image_build_escalation_threshold,
        _ => config.escalation_threshold,
    }
}

/// Doubling from the base sleep per failure, capped.
pub fn backoff_seconds(consecutive_failures: f64, config: &Config) -> f64 {
    if consecutive_failures <= 1.0 {
        return config.base_sleep_seconds;
    }
    let grown = config.base_sleep_seconds * 2f64.powf(consecutive_failures - 1.0);
    grown.min(config.max_backoff_seconds)
}

/// Seconds between updates of one streak, given the deliveries so far.
pub fn renotify_interval(delivered: f64) -> f64 {
    let last = ESCALATION_RENOTIFY_SCHEDULE_SECONDS.len() - 1;
    let index = delivered.floor().max(0.0);
    ESCALATION_RENOTIFY_SCHEDULE_SECONDS[if index >= last as f64 {
        last
    } else {
        index as usize
    }]
}

/// An escalation attempted but not delivered (#343).
#[derive(Clone, Debug, PartialEq)]
pub struct Pending {
    pub attempts: f64,
    pub last_reason: String,
    pub first_attempted_at: f64,
    pub reported: bool,
}

/// The escalation bookkeeping of one streak (#343).
#[derive(Clone, Debug, PartialEq)]
pub struct Escalation {
    pub phase: String,
    pub streak_started_at: f64,
    pub delivered: f64,
    pub last_notified_at: f64,
    pub last_attempt_at: f64,
    pub pending: Option<Pending>,
}

impl Pending {
    fn to_json(&self) -> Value {
        json::object([
            ("attempts", Value::Number(self.attempts)),
            ("lastReason", Value::from(self.last_reason.as_str())),
            ("firstAttemptedAt", Value::Number(self.first_attempted_at)),
            ("reported", Value::Bool(self.reported)),
        ])
    }
}

impl Escalation {
    fn to_json(&self) -> Value {
        json::object([
            ("phase", Value::from(self.phase.as_str())),
            ("streakStartedAt", Value::Number(self.streak_started_at)),
            ("delivered", Value::Number(self.delivered)),
            ("lastNotifiedAt", Value::Number(self.last_notified_at)),
            ("lastAttemptAt", Value::Number(self.last_attempt_at)),
            (
                "pending",
                self.pending.as_ref().map_or(Value::Null, Pending::to_json),
            ),
        ])
    }

    /// Persisted bookkeeping; anything malformed reads as none.
    fn coerce(value: Option<&Value>) -> Option<Escalation> {
        let raw = value.filter(|v| matches!(v, Value::Object(_)))?;
        let Some(Value::String(phase)) = raw.get("phase") else {
            return None;
        };
        let finite = |v: Option<&Value>| match v {
            Some(Value::Number(n)) if n.is_finite() => n.floor().max(0.0),
            _ => 0.0,
        };
        let pending = raw
            .get("pending")
            .filter(|p| matches!(p.get("attempts"), Some(Value::Number(_))))
            .map(|p| Pending {
                attempts: finite(p.get("attempts")),
                last_reason: match p.get("lastReason") {
                    Some(Value::String(reason)) => clip(reason),
                    _ => "unknown".to_string(),
                },
                first_attempted_at: finite(p.get("firstAttemptedAt")),
                reported: p.get("reported") == Some(&Value::Bool(true)),
            });
        Some(Escalation {
            phase: clip(phase),
            streak_started_at: finite(raw.get("streakStartedAt")),
            delivered: finite(raw.get("delivered")),
            last_notified_at: finite(raw.get("lastNotifiedAt")),
            last_attempt_at: finite(raw.get("lastAttemptAt")),
            pending,
        })
    }
}

/// The persisted backoff state.
#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub consecutive_failures: f64,
    pub last_phase: Option<String>,
    pub last_exit_status: Option<f64>,
    pub last_updated: f64,
    /// When the current streak began, 0 when there is none (#343).
    pub streak_started_at: f64,
    pub escalation: Option<Escalation>,
}

impl State {
    pub fn empty(now: f64) -> State {
        State {
            consecutive_failures: 0.0,
            last_phase: None,
            last_exit_status: None,
            last_updated: now,
            streak_started_at: 0.0,
            escalation: None,
        }
    }

    /// A clean slate at `now`, with the last exit status recorded.
    fn cleared(exit_status: f64, now: f64) -> State {
        State {
            last_exit_status: Some(exit_status),
            ..State::empty(now)
        }
    }

    pub fn to_json(&self) -> Value {
        json::object([
            (
                "consecutiveFailures",
                Value::Number(self.consecutive_failures),
            ),
            (
                "lastPhase",
                self.last_phase.as_deref().map_or(Value::Null, Value::from),
            ),
            (
                "lastExitStatus",
                self.last_exit_status.map_or(Value::Null, Value::Number),
            ),
            ("lastUpdated", Value::Number(self.last_updated)),
            ("streakStartedAt", Value::Number(self.streak_started_at)),
            (
                "escalation",
                self.escalation
                    .as_ref()
                    .map_or(Value::Null, Escalation::to_json),
            ),
        ])
    }

    /// A state the caller holds, read with the rules a state file is read by.
    /// `None` when its failure count is not a number.
    fn from_json(value: &Value, now: f64) -> Option<State> {
        let Some(Value::Number(failures)) = value.get("consecutiveFailures") else {
            return None;
        };
        // An overflowing count (`1e999`) reads as Infinity, which JSON cannot
        // carry back: it is as unusable as no number at all.
        if !failures.is_finite() {
            return None;
        }
        Some(State {
            consecutive_failures: failures.floor().max(0.0),
            last_phase: match value.get("lastPhase") {
                Some(Value::String(phase)) => Some(clip(phase)),
                _ => None,
            },
            last_exit_status: match value.get("lastExitStatus") {
                Some(Value::Number(status)) => Some(*status),
                _ => None,
            },
            last_updated: match value.get("lastUpdated") {
                Some(Value::Number(updated)) => *updated,
                _ => now,
            },
            // A state written before #343 has no streak identity yet.
            streak_started_at: match value.get("streakStartedAt") {
                Some(Value::Number(start)) if start.is_finite() => start.floor().max(0.0),
                _ => 0.0,
            },
            escalation: Escalation::coerce(value.get("escalation")),
        })
    }
}

/// What one recorded outcome implies.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub state: State,
    pub kind: Kind,
    pub phase: Option<&'static str>,
    pub backoff_seconds: f64,
    pub escalate: bool,
    pub recovered: bool,
    pub threshold: f64,
}

impl Decision {
    fn to_json(&self) -> Value {
        json::object([
            ("state", self.state.to_json()),
            ("kind", Value::from(self.kind.name())),
            ("phase", self.phase.map_or(Value::Null, Value::from)),
            ("backoffSeconds", Value::Number(self.backoff_seconds)),
            ("escalate", Value::Bool(self.escalate)),
            ("recovered", Value::Bool(self.recovered)),
            ("threshold", Value::Number(self.threshold)),
        ])
    }
}

/// Everything a decision is made from.
pub struct Outcome<'a> {
    pub exit_status: f64,
    pub marker: Option<&'a str>,
    pub quota_pause: Option<&'a QuotaPause>,
    pub network_unavailable: bool,
    pub terminated: bool,
    pub another_token_has_budget: bool,
}

/// The transition for one launcher outcome.
pub fn decide(previous: &State, outcome: &Outcome, config: &Config, now: f64) -> Decision {
    let kind = classify(
        outcome.exit_status,
        outcome.quota_pause.is_some(),
        outcome.network_unavailable,
        outcome.terminated,
    );
    let quiet = |state: State, backoff_seconds: f64, recovered: bool| Decision {
        state,
        kind,
        phase: None,
        backoff_seconds,
        escalate: false,
        recovered,
        threshold: 0.0,
    };
    match kind {
        // A stop counts neither up nor down (#1072): the streak it interrupted
        // is carried through, and whoever stopped the run wants it back.
        Kind::Terminated => {
            let state = State {
                last_exit_status: Some(outcome.exit_status),
                last_updated: now,
                ..previous.clone()
            };
            return quiet(state, config.base_sleep_seconds, false);
        }
        // Nothing for a person to fix, and waiting longer clears nothing: the
        // streak resets and the wait is the base cadence (#949, #1056).
        Kind::AnotherWorkerRunning | Kind::NetworkUnavailable => {
            let state = State::cleared(outcome.exit_status, now);
            return quiet(state, config.base_sleep_seconds, false);
        }
        // A scheduled outcome, not an error, and not a recovery either (#342).
        Kind::QuotaPause => {
            let sleep = quota_pause_sleep(
                outcome.quota_pause,
                config,
                now * 1000.0,
                outcome.another_token_has_budget,
            );
            return quiet(State::cleared(outcome.exit_status, now), sleep, false);
        }
        Kind::Success => {
            let recovered = previous.consecutive_failures > 0.0;
            return quiet(
                State::cleared(0.0, now),
                config.base_sleep_seconds,
                recovered,
            );
        }
        Kind::RootFsFault | Kind::Failure => {}
    }
    let phase = failure_phase(outcome.marker, outcome.exit_status);
    let consecutive_failures = previous.consecutive_failures + 1.0;
    let threshold = threshold_for(phase, config);
    // A streak keeps its start until a clean run clears it (#343).
    let streak_started_at =
        if previous.consecutive_failures > 0.0 && previous.streak_started_at > 0.0 {
            previous.streak_started_at
        } else {
            now
        };
    // A fresh container is the repair for a read-only root (#3179); a host
    // that cannot route out of one is parked at the ceiling (#997).
    let backoff = if kind == Kind::RootFsFault {
        config.base_sleep_seconds
    } else if phase == "container_egress" {
        config.max_backoff_seconds
    } else {
        backoff_seconds(consecutive_failures, config)
    };
    Decision {
        state: State {
            consecutive_failures,
            last_phase: Some(phase.to_string()),
            last_exit_status: Some(outcome.exit_status),
            last_updated: now,
            streak_started_at,
            escalation: previous.escalation.clone(),
        },
        kind,
        phase: Some(phase),
        backoff_seconds: backoff,
        escalate: consecutive_failures >= threshold,
        recovered: false,
        threshold,
    }
}

/// Whether this failure reaches the escalation channel (#343).
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    BelowThreshold,
    Suppressed {
        due_in_seconds: f64,
    },
    Send {
        kind: &'static str,
        delivered: f64,
        pending: Option<Pending>,
    },
}

impl Plan {
    fn to_json(&self) -> Value {
        match self {
            Plan::BelowThreshold => json::object([
                ("send", Value::Bool(false)),
                ("reason", Value::from("below_threshold")),
            ]),
            Plan::Suppressed { due_in_seconds } => json::object([
                ("send", Value::Bool(false)),
                ("reason", Value::from("suppressed_same_streak")),
                ("dueInSeconds", Value::Number(*due_in_seconds)),
            ]),
            Plan::Send {
                kind,
                delivered,
                pending,
            } => json::object([
                ("send", Value::Bool(true)),
                ("kind", Value::from(*kind)),
                ("delivered", Value::Number(*delivered)),
                (
                    "pending",
                    pending.as_ref().map_or(Value::Null, Pending::to_json),
                ),
            ]),
        }
    }
}

/// One report per streak: the crossing, a retry of one the channel refused,
/// or an update on the decaying schedule; every other failure is suppressed.
pub fn plan_escalation(
    previous: Option<&Escalation>,
    escalate: bool,
    phase: Option<&str>,
    streak_started_at: f64,
    now: f64,
) -> Plan {
    let Some(phase) = phase.filter(|_| escalate) else {
        return Plan::BelowThreshold;
    };
    // Another phase is another fault, another start another incident.
    let Some(previous) =
        previous.filter(|p| p.phase == phase && p.streak_started_at == streak_started_at)
    else {
        return Plan::Send {
            kind: "crossing",
            delivered: 0.0,
            pending: None,
        };
    };
    if let Some(pending) = previous
        .pending
        .as_ref()
        .filter(|p| p.attempts < ESCALATION_MAX_ATTEMPTS)
    {
        return Plan::Send {
            kind: "retry",
            delivered: previous.delivered,
            pending: Some(pending.clone()),
        };
    }
    // The crossing was attempted, so the schedule's immediate slot is spent.
    let interval = renotify_interval(previous.delivered.max(1.0));
    let due = previous.last_notified_at.max(previous.last_attempt_at) + interval;
    if now >= due {
        return Plan::Send {
            kind: if previous.pending.is_some() {
                "retry"
            } else {
                "renotify"
            },
            delivered: previous.delivered,
            pending: previous.pending.clone(),
        };
    }
    Plan::Suppressed {
        due_in_seconds: due - now,
    }
}

fn state_path(work_dir: &str) -> String {
    format!("{work_dir}/{STATE_FILENAME}")
}

fn state_load_failure(path: &str, detail: &str) -> String {
    format!(
        "[STATE_LOAD_FAILURE] container-restart state at {path} could not be loaded ({detail}) \
         — falling back to empty state, so every recorded entry has been discarded."
    )
}

/// The most a state file or a marker may hold. A valid one is a few hundred
/// bytes; the log directory is shared with the container, so a larger one is
/// refused rather than carried into a request the program is asked next.
pub const MAX_FILE_BYTES: u64 = 16 * 1024;

/// The most characters of free text (a reason, a signal, a phase) carried
/// out of a file, so every request built from an answer fits one argument on
/// every host, the 32,767-character Windows command line included.
pub const MAX_TEXT_CHARS: usize = 256;

/// `text` cut to `MAX_TEXT_CHARS` characters.
fn clip(text: &str) -> String {
    text.chars().take(MAX_TEXT_CHARS).collect()
}

/// How much of the failing run's log to quote (Issue #633): enough to show
/// what the run was doing when it stopped, short enough that the alert stays
/// readable in a GitHub comment.
pub const LAUNCH_LOG_TAIL_LINES: f64 = 40.0;

/// The tail of the launcher's log, fenced and labelled, or a line saying why
/// there is none (Issue #633). An alert that silently omits the log reads
/// like one whose log was empty, and those need different responses, so the
/// absence is always stated. An empty log is itself the finding: the run died
/// before reaching anything that logs.
pub fn launch_log_tail(path: &str, max_lines: f64) -> String {
    let content = match fs::read(path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) => return format!("No log tail: could not read {path} ({error})."),
    };
    let lines: Vec<&str> = content
        .split('\n')
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return format!(
            "The log at {path} is empty — the run produced no output at all before it exited, \
             so it died before reaching anything that logs."
        );
    }
    // As `lines.slice(-maxLines)`: 0 keeps every line.
    let keep = match max_lines {
        n if n.is_finite() && n >= 1.0 => (n as usize).min(lines.len()),
        _ => lines.len(),
    };
    let tail = &lines[lines.len() - keep..];
    let header = if keep < lines.len() {
        format!("Last {keep} of {} lines from {path}:", lines.len())
    } else {
        format!("All {} line(s) from {path}:", lines.len())
    };
    let mut out = vec![header.as_str(), "```"];
    out.extend_from_slice(tail);
    out.push("```");
    out.join("\n")
}

/// What reading a bounded file found.
enum Bounded {
    Missing,
    Text(String),
    TooLarge,
    Failed(std::io::Error),
}

/// Read at most `MAX_FILE_BYTES` of `path`. Invalid UTF-8 is replaced, as
/// `Deno.readTextFile` does.
fn read_bounded(path: &str) -> Bounded {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Bounded::Missing,
        Err(error) => return Bounded::Failed(error),
    };
    let mut bytes = Vec::new();
    if let Err(error) = file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes) {
        return Bounded::Failed(error);
    }
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Bounded::TooLarge;
    }
    Bounded::Text(String::from_utf8_lossy(&bytes).into_owned())
}

/// The backoff state. A missing file is the first run and stays quiet; an
/// unreadable or corrupt one is reported rather than silently discarded.
pub fn load_state(work_dir: &str, now: f64, warn: &mut dyn FnMut(String)) -> State {
    if work_dir.is_empty() {
        return State::empty(now);
    }
    let path = state_path(work_dir);
    let text = match read_bounded(&path) {
        Bounded::Text(text) => text,
        Bounded::Missing => return State::empty(now),
        Bounded::TooLarge => {
            let detail = format!("larger than {MAX_FILE_BYTES} bytes");
            warn(state_load_failure(&path, &detail));
            return State::empty(now);
        }
        Bounded::Failed(error) => {
            warn(state_load_failure(&path, &error.to_string()));
            return State::empty(now);
        }
    };
    let parsed = match json::parse_at(&text) {
        Ok(parsed) => parsed,
        Err((line, column)) => {
            let detail = format!("not valid JSON: it stops at line {line}, column {column}");
            warn(state_load_failure(&path, &detail));
            return State::empty(now);
        }
    };
    State::from_json(&parsed, now).unwrap_or_else(|| {
        let detail = "malformed state: consecutiveFailures is not a number";
        warn(state_load_failure(&path, detail));
        State::empty(now)
    })
}

/// Replace `target` with `content` in one rename, through a 0600 temporary
/// file that is created fresh, so a planted path is never followed. Shared by
/// the backoff state and the host's spent-credential record.
pub(crate) fn atomic_write(target: &str, content: &str) -> Result<(), String> {
    let dir = &target[..target.rfind('/').unwrap_or(0)];
    match fs::metadata(dir) {
        Ok(info) if info.is_dir() => {}
        Ok(_) => {
            return Err(format!(
                "atomicWrite — target path is not a directory: {dir}"
            ));
        }
        Err(_) => {
            return Err(format!(
                "atomicWrite — target directory does not exist: {dir}"
            ));
        }
    }
    let (temp, mut file) = loop {
        let random = RandomState::new().build_hasher().finish();
        let temp = format!("{target}.tmp.{random:016x}");
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&temp) {
            Ok(file) => break (temp, file),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => {
                return Err(format!(
                    "atomicWrite — failed to create temp file: {temp}: {error}"
                ));
            }
        }
    };
    let cleanup = |message: String| {
        let _ = fs::remove_file(&temp);
        Err(message)
    };
    if let Err(error) = file.write_all(content.as_bytes()) {
        return cleanup(format!(
            "atomicWrite — failed to write temp file: {temp}: {error}"
        ));
    }
    if let Err(error) = file.sync_all() {
        return cleanup(format!(
            "atomicWrite — failed to sync temp file: {temp}: {error}"
        ));
    }
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&temp, fs::Permissions::from_mode(0o600)) {
            return cleanup(format!(
                "atomicWrite — failed to set permissions on temp file: {temp}: {error}"
            ));
        }
    }
    if let Err(error) = fs::rename(&temp, target) {
        return cleanup(format!(
            "atomicWrite — failed to rename temp file to target: {target}: {error}"
        ));
    }
    Ok(())
}

/// Write the state as the TypeScript wrote it: two-space JSON, no newline.
pub fn persist_state(work_dir: &str, state: &State) -> Result<(), String> {
    if work_dir.is_empty() {
        return Err("no work directory for state".to_string());
    }
    atomic_write(&state_path(work_dir), &state.to_json().pretty())
        .map_err(|error| format!("Failed to persist container restart state: {error}"))
}

/// The launcher's phase marker, trimmed; `None` when there is none.
pub fn read_phase_marker(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    match read_bounded(path) {
        Bounded::Text(text) => Some(clip(js_trim(&text))),
        _ => None,
    }
}

/// JavaScript's `Math.round`.
fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// Read and remove a marker, so it describes one outcome only, and return
/// its JSON once it is known to be recent. Everything unusable is said aloud.
fn consume(
    tag: &str,
    path: &str,
    now_ms: f64,
    max_age_seconds: f64,
    stale_suffix: &str,
    warn: &mut dyn FnMut(String),
) -> Option<(Value, f64)> {
    if path.is_empty() {
        return None;
    }
    let text = match read_bounded(path) {
        Bounded::Text(text) => Some(text),
        Bounded::Missing => return None,
        Bounded::TooLarge => None,
        Bounded::Failed(error) => {
            warn(format!("[{tag}] cannot read {path}: {error}"));
            return None;
        }
    };
    // Removed before it is parsed: one that cannot be parsed is still never
    // seen twice.
    if let Err(error) = fs::remove_file(path) {
        warn(format!("[{tag}] cannot remove {path}: {error}"));
    }
    let Some(text) = text else {
        warn(format!(
            "[{tag}] discarding a marker at {path} larger than {MAX_FILE_BYTES} bytes"
        ));
        return None;
    };
    let parsed = match json::parse_at(&text) {
        Ok(parsed) => parsed,
        Err((line, column)) => {
            warn(format!(
                "[{tag}] discarding an unparseable marker at {path}: it stops at line {line}, \
                 column {column}"
            ));
            return None;
        }
    };
    let declared = match parsed.get("declaredAtMs") {
        Some(Value::Number(n)) if n.is_finite() => *n,
        _ => {
            warn(format!(
                "[{tag}] discarding a marker at {path} with no declaration time"
            ));
            return None;
        }
    };
    let age = (now_ms - declared) / 1000.0;
    if age > max_age_seconds {
        warn(format!(
            "[{tag}] discarding a marker at {path} declared {}s ago (older than the {}s \
             bound){stale_suffix}",
            json::js_number(js_round(age)),
            json::js_number(max_age_seconds),
        ));
        return None;
    }
    Some((parsed, declared))
}

/// A pool label that is a safe file stem (`POOL_LABEL_PATTERN`,
/// `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`): the one rule for the quota-pause
/// marker and the host's spent-credential record.
pub(crate) fn pool_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let rest = |b: &u8| b.is_ascii_alphanumeric() || b"_.-".contains(b);
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..].iter().all(rest)
}

/// Consume the quota-pause marker under `log_dir` (#342).
pub fn consume_quota_pause(
    log_dir: &str,
    now_ms: f64,
    max_age_seconds: f64,
    warn: &mut dyn FnMut(String),
) -> Option<QuotaPause> {
    if log_dir.is_empty() {
        return None;
    }
    let path = format!("{log_dir}/{QUOTA_PAUSE_MARKER_FILENAME}");
    let (marker, declared) = consume("quota-pause", &path, now_ms, max_age_seconds, "", warn)?;
    let finite = |v: Option<&Value>| match v {
        Some(Value::Number(n)) if n.is_finite() => Some(*n),
        _ => None,
    };
    // The log directory is shared with the container, so only a label that
    // is a safe file stem is carried (#5973).
    let spent = marker.get("spentCredential").and_then(|spent| {
        let Some(Value::String(label)) = spent.get("label") else {
            return None;
        };
        let reset = finite(spent.get("resetEpochMs"))?;
        pool_label(label).then(|| (label.clone(), reset))
    });
    Some(QuotaPause {
        declared_at_ms: declared,
        reset_epoch_ms: finite(marker.get("resetEpochMs")),
        reason: match marker.get("reason") {
            Some(Value::String(reason)) if !js_trim(reason).is_empty() => clip(reason),
            _ => "quota exhausted".to_string(),
        },
        spent_credential: spent,
    })
}

/// Consume the termination marker the launcher wrote when signalled (#1072).
pub fn consume_termination(
    path: &str,
    now_ms: f64,
    max_age_seconds: f64,
    warn: &mut dyn FnMut(String),
) -> Option<(String, f64)> {
    let suffix = " — this launcher outcome is judged on its own evidence";
    let (marker, declared) = consume(
        "launch-termination",
        path,
        now_ms,
        max_age_seconds,
        suffix,
        warn,
    )?;
    let signal = match marker.get("signal") {
        Some(Value::String(signal)) if !js_trim(signal).is_empty() => clip(js_trim(signal)),
        _ => "unknown".to_string(),
    };
    Some((signal, declared))
}

fn termination_json((signal, declared): &(String, f64)) -> Value {
    json::object([
        ("signal", Value::from(signal.as_str())),
        ("declaredAtMs", Value::Number(*declared)),
    ])
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

/// A request's number, or `default` when it gives none.
fn number_or(request: &Value, key: &str, default: f64) -> f64 {
    match request.get(key) {
        Some(Value::Number(n)) => *n,
        _ => default,
    }
}

fn text<'a>(request: &'a Value, key: &str) -> Option<&'a str> {
    match request.get(key) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

fn truthy(request: &Value, key: &str) -> bool {
    request.get(key) == Some(&Value::Bool(true))
}

/// Present and not `null`, as the TypeScript's `if (terminated)` read it.
fn present(request: &Value, key: &str) -> bool {
    matches!(request.get(key), Some(Value::Object(_)))
}

fn required_state(request: &Value, key: &str, now: f64) -> Result<State, String> {
    request
        .get(key)
        .and_then(|value| State::from_json(value, now))
        .ok_or_else(|| format!("{key} must be a restart state with a numeric consecutiveFailures"))
}

/// One step: the answer, with what it found unusable passed to `warn`.
fn answer(step: &str, request: &Value, warn: &mut dyn FnMut(String)) -> Result<Value, String> {
    let now_seconds = || number_or(request, "nowSeconds", (now_ms() / 1000.0).floor());
    let config = || Config::from_json(request.get("config"));
    let exit_status = || number_or(request, "exitStatus", f64::NAN);
    Ok(match step {
        "defaults" => json::object([
            ("config", DEFAULTS.to_json()),
            (
                "escalationMaxAttempts",
                Value::Number(ESCALATION_MAX_ATTEMPTS),
            ),
            (
                "supervisorDeadlineExitCodes",
                Value::Array(Vec::from(SUPERVISOR_DEADLINE_EXIT_CODES.map(Value::Number))),
            ),
            (
                "containerStartExitCodes",
                Value::Array(Vec::from(CONTAINER_START_EXIT_CODES.map(Value::Number))),
            ),
            (
                "renotifyScheduleSeconds",
                Value::Array(Vec::from(
                    ESCALATION_RENOTIFY_SCHEDULE_SECONDS.map(Value::Number),
                )),
            ),
        ]),
        "config" => resolve_config(request.get("overrides")).to_json(),
        "classify" => Value::from(
            classify(
                exit_status(),
                present(request, "quotaPause"),
                truthy(request, "networkUnavailable"),
                present(request, "terminated"),
            )
            .name(),
        ),
        "quota-sleep" => Value::Number(quota_pause_sleep(
            QuotaPause::from_request(request.get("quotaPause")).as_ref(),
            &config(),
            number_or(request, "nowMs", now_ms()),
            truthy(request, "anotherTokenHasBudget"),
        )),
        "phase" => Value::from(failure_phase(text(request, "marker"), exit_status())),
        "threshold" => Value::Number(threshold_for(
            text(request, "phase").unwrap_or(""),
            &config(),
        )),
        "backoff" => Value::Number(backoff_seconds(
            number_or(request, "consecutiveFailures", f64::NAN),
            &config(),
        )),
        "renotify" => Value::Number(renotify_interval(number_or(request, "delivered", f64::NAN))),
        "decide" => {
            let now = now_seconds();
            let previous = required_state(request, "previous", now)?;
            let quota_pause = QuotaPause::from_request(request.get("quotaPause"));
            let outcome = Outcome {
                exit_status: exit_status(),
                marker: text(request, "marker"),
                quota_pause: quota_pause.as_ref(),
                network_unavailable: truthy(request, "networkUnavailable"),
                terminated: present(request, "terminated"),
                another_token_has_budget: truthy(request, "anotherTokenHasBudget"),
            };
            decide(&previous, &outcome, &config(), now).to_json()
        }
        "plan-escalation" => {
            let decision = request
                .get("decision")
                .ok_or_else(|| "decision is required".to_string())?;
            let state = required_state(decision, "state", now_seconds())?;
            plan_escalation(
                Escalation::coerce(request.get("previous")).as_ref(),
                decision.get("escalate") == Some(&Value::Bool(true)),
                text(decision, "phase"),
                state.streak_started_at,
                now_seconds(),
            )
            .to_json()
        }
        "load-state" => {
            load_state(text(request, "workDir").unwrap_or(""), now_seconds(), warn).to_json()
        }
        "persist-state" => {
            let state = required_state(request, "state", now_seconds())?;
            match persist_state(text(request, "workDir").unwrap_or(""), &state) {
                Ok(()) => Value::Null,
                Err(error) => json::object([("error", Value::from(error.as_str()))]),
            }
        }
        "read-phase-marker" => read_phase_marker(text(request, "path").unwrap_or(""))
            .map_or(Value::Null, |marker| Value::from(marker.as_str())),
        "consume-quota-pause" => consume_quota_pause(
            text(request, "logDir").unwrap_or(""),
            number_or(request, "nowMs", now_ms()),
            number_or(request, "maxAgeSeconds", QUOTA_PAUSE_MARKER_MAX_AGE_SECONDS),
            warn,
        )
        .map_or(Value::Null, |marker| marker.to_json()),
        "launch-log-tail" => Value::from(
            launch_log_tail(
                text(request, "path").unwrap_or(""),
                number_or(request, "maxLines", LAUNCH_LOG_TAIL_LINES),
            )
            .as_str(),
        ),
        "consume-termination" => consume_termination(
            text(request, "path").unwrap_or(""),
            number_or(request, "nowMs", now_ms()),
            number_or(
                request,
                "maxAgeSeconds",
                LAUNCH_TERMINATION_MARKER_MAX_AGE_SECONDS,
            ),
            warn,
        )
        .as_ref()
        .map_or(Value::Null, termination_json),
        "record-outcome" => {
            let now = now_seconds();
            let previous = required_state(request, "previous", now)?;
            let decision = request
                .get("decision")
                .ok_or_else(|| "decision is required".to_string())?;
            let state = required_state(decision, "state", now)?;
            let terminated = match request.get("terminated") {
                Some(marker @ Value::Object(_)) => Some(text(marker, "signal")),
                _ => None,
            };
            let object = |key: &str| request.get(key).filter(|v| matches!(v, Value::Object(_)));
            let outcome = restart_outcome_events::Outcome {
                work_dir: text(request, "workDir").unwrap_or(""),
                previous: &previous,
                state: &state,
                kind: text(decision, "kind").unwrap_or(""),
                phase: text(decision, "phase"),
                backoff_seconds: number_or(decision, "backoffSeconds", f64::NAN),
                recovered: truthy(decision, "recovered"),
                exit_status: exit_status(),
                now_seconds: now,
                terminated,
                quota_pause: object("quotaPause"),
                host_id: text(request, "hostId"),
                phase_description: text(request, "phaseDescription"),
                parked_capacity: object("parkedCapacity"),
            };
            let (follows, capacity_line) = restart_outcome_events::record(&outcome, warn);
            json::object([
                ("escalationFollows", Value::Bool(follows)),
                (
                    "capacityLine",
                    capacity_line.map_or(Value::Null, Value::from),
                ),
            ])
        }
        "escalation-marker" => Value::from(
            restart_escalation::marker(
                text(request, "phase").unwrap_or(""),
                number_or(request, "streakStartedAt", 0.0),
            )
            .as_str(),
        ),
        "escalation-params" => restart_escalation::params(request),
        "in-flight-issue" => restart_escalation::in_flight_issue(
            text(request, "workDir").unwrap_or(""),
        )
        .map_or(Value::Null, |(repo, issue)| {
            json::object([
                ("repo", Value::from(repo.as_str())),
                ("issueNumber", Value::Number(issue)),
            ])
        }),
        "settle-escalation" => {
            let now = now_seconds();
            let previous = required_state(request, "previous", now)?;
            let decision = request
                .get("decision")
                .ok_or_else(|| "decision is required".to_string())?;
            let state = required_state(decision, "state", now)?;
            let delivery = request.get("delivery").unwrap_or(&Value::Null);
            let delivery = restart_escalation::Delivery {
                hook_kind: text(delivery, "hookKind").unwrap_or("none"),
                hook_error: text(delivery, "hookError"),
                hook_status: text(delivery, "hookStatus"),
                fault: text(delivery, "fault"),
                crash_notified: truthy(delivery, "crashNotified"),
                crash_reason: text(delivery, "crashReason"),
            };
            restart_escalation::settle_step(
                text(request, "workDir").unwrap_or(""),
                &previous,
                decision,
                state,
                &delivery,
                now,
                warn,
            )?
        }
        other => return Err(format!("container-restart-backoff has no step {other}")),
    })
}

const USAGE: &str = "container-restart-backoff requires <step> --request <json>";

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
    let answer = answer(step, &request, &mut |message| eprintln!("{message}"))?;
    Ok(answer.compact())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn warnings() -> (Vec<String>, impl FnMut(String)) {
        (Vec::new(), |_| {})
    }

    fn collect() -> (
        std::rc::Rc<std::cell::RefCell<Vec<String>>>,
        impl FnMut(String),
    ) {
        let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = seen.clone();
        (seen, move |message| sink.borrow_mut().push(message))
    }

    fn scratch(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-restart-{name}-{}-{:x}",
            std::process::id(),
            RandomState::new().build_hasher().finish()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.display().to_string()
    }

    fn failing(exit_status: f64, marker: Option<&str>) -> Outcome<'_> {
        Outcome {
            exit_status,
            marker,
            quota_pause: None,
            network_unavailable: false,
            terminated: false,
            another_token_has_budget: false,
        }
    }

    fn after(previous: &State, outcomes: &[Outcome], start: f64) -> Decision {
        let mut state = previous.clone();
        let mut last = None;
        for (at, outcome) in outcomes.iter().enumerate() {
            let decision = decide(&state, outcome, &DEFAULTS, start + at as f64);
            state = decision.state.clone();
            last = Some(decision);
        }
        last.unwrap()
    }

    #[test]
    fn declarations_beat_the_exit_status_and_a_deadline_kill_is_a_fault() {
        assert_eq!(classify(1.0, true, false, false), Kind::QuotaPause);
        assert_eq!(classify(75.0, false, false, false), Kind::QuotaPause);
        assert_eq!(classify(0.0, false, true, true), Kind::Success);
        assert_eq!(
            classify(4.0, false, false, true),
            Kind::AnotherWorkerRunning
        );
        assert_eq!(classify(74.0, false, true, true), Kind::RootFsFault);
        assert_eq!(classify(255.0, false, true, true), Kind::Terminated);
        assert_eq!(classify(124.0, false, false, true), Kind::Failure);
        assert_eq!(classify(137.0, false, true, true), Kind::NetworkUnavailable);
        assert_eq!(classify(1.0, false, true, false), Kind::NetworkUnavailable);
        assert_eq!(classify(1.0, false, false, false), Kind::Failure);
    }

    #[test]
    fn overrides_that_would_disable_the_protection_are_not_kept() {
        let overrides = json::parse(
            r#"{"baseSleepSeconds": 90.7, "maxBackoffSeconds": 30, "escalationThreshold": 0,
                "imageBuildEscalationThreshold": "-4", "egressEscalationThreshold": "NaN",
                "quotaPauseSleepSeconds": "0x10"}"#,
        )
        .unwrap();
        assert_eq!(
            resolve_config(Some(&overrides)),
            Config {
                base_sleep_seconds: 90.0,
                max_backoff_seconds: 90.0,
                escalation_threshold: 1.0,
                image_build_escalation_threshold: 1.0,
                egress_escalation_threshold: 1.0,
                quota_pause_sleep_seconds: 16.0,
            }
        );
        assert_eq!(resolve_config(None), DEFAULTS);
        let strings = json::parse(r#"{"baseSleepSeconds": " 120 ", "maxBackoffSeconds": "Infinity", "escalationThreshold": null, "quotaPauseSleepSeconds": true}"#).unwrap();
        let resolved = resolve_config(Some(&strings));
        assert_eq!(resolved.base_sleep_seconds, 120.0);
        assert_eq!(resolved.max_backoff_seconds, 1800.0);
        assert_eq!(resolved.escalation_threshold, 1.0);
        assert_eq!(resolved.quota_pause_sleep_seconds, 1.0);
        for (text, expected) in [
            ("", 0.0),
            ("1e3", 1000.0),
            (".5", 0.5),
            ("-2", -2.0),
            ("0b101", 5.0),
        ] {
            assert_eq!(string_to_number(text), expected, "{text}");
        }
        for text in ["abc", "1x", "0x", "--1", "+0x1", "e5", "1 2"] {
            assert!(string_to_number(text).is_nan(), "{text}");
        }
    }

    #[test]
    fn failures_double_from_the_base_to_the_ceiling() {
        let seconds: Vec<f64> = (0..8)
            .map(|n| backoff_seconds(f64::from(n), &DEFAULTS))
            .collect();
        assert_eq!(
            seconds,
            [60.0, 60.0, 120.0, 240.0, 480.0, 960.0, 1800.0, 1800.0]
        );
        assert_eq!(backoff_seconds(2000.0, &DEFAULTS), 1800.0);
    }

    #[test]
    fn phases_come_from_the_marker_and_a_start_code_names_the_container_start() {
        assert_eq!(failure_phase(Some(" image_build\n"), 1.0), "image_build");
        assert_eq!(
            failure_phase(Some("container_egress"), 1.0),
            "container_egress"
        );
        assert_eq!(
            failure_phase(Some("runtime_detection"), 1.0),
            "runtime_detection"
        );
        assert_eq!(failure_phase(Some("volume_init"), 1.0), "volume_init");
        assert_eq!(
            failure_phase(Some("container_run"), 125.0),
            "container_start"
        );
        assert_eq!(
            failure_phase(Some("container_run"), 127.0),
            "container_start"
        );
        assert_eq!(failure_phase(Some("container_run"), 1.0), "worker_run");
        assert_eq!(failure_phase(Some("seatbelt_run"), 125.0), "worker_run");
        assert_eq!(failure_phase(None, 125.0), "worker_run");
        assert_eq!(threshold_for("image_build", &DEFAULTS), 2.0);
        assert_eq!(threshold_for("container_egress", &DEFAULTS), 1.0);
        assert_eq!(threshold_for("worker_run", &DEFAULTS), 3.0);
    }

    #[test]
    fn a_quota_pause_waits_for_the_cadence_or_the_reset_never_less_than_the_base() {
        let now = 1_700_000_000_000.0;
        let pause = |reset: Option<f64>| QuotaPause {
            declared_at_ms: now,
            reset_epoch_ms: reset,
            reason: "out".to_string(),
            spent_credential: None,
        };
        assert_eq!(quota_pause_sleep(None, &DEFAULTS, now, false), 3600.0);
        assert_eq!(
            quota_pause_sleep(Some(&pause(Some(now + 600_500.0))), &DEFAULTS, now, false),
            601.0
        );
        assert_eq!(
            quota_pause_sleep(Some(&pause(Some(now + 5_000.0))), &DEFAULTS, now, false),
            60.0
        );
        assert_eq!(
            quota_pause_sleep(Some(&pause(Some(now - 5_000.0))), &DEFAULTS, now, false),
            3600.0
        );
        assert_eq!(
            quota_pause_sleep(Some(&pause(Some(now + 7_200_000.0))), &DEFAULTS, now, false),
            3600.0
        );
        assert_eq!(
            quota_pause_sleep(Some(&pause(None)), &DEFAULTS, now, true),
            60.0
        );
        let spent = QuotaPause {
            spent_credential: Some(("pool-a".to_string(), now + 3_600_000.0)),
            ..pause(Some(now + 3_000_000.0))
        };
        assert_eq!(quota_pause_sleep(Some(&spent), &DEFAULTS, now, false), 60.0);
    }

    #[test]
    fn a_streak_grows_escalates_at_its_threshold_and_a_clean_run_recovers_it() {
        let empty = State::empty(100.0);
        let third = after(
            &empty,
            &[failing(1.0, None), failing(1.0, None), failing(1.0, None)],
            1000.0,
        );
        assert_eq!(third.state.consecutive_failures, 3.0);
        assert_eq!(third.state.streak_started_at, 1000.0);
        assert_eq!(third.state.last_phase.as_deref(), Some("worker_run"));
        assert_eq!(third.backoff_seconds, 240.0);
        assert!(third.escalate);
        assert_eq!(third.threshold, 3.0);
        let clean = decide(&third.state, &failing(0.0, None), &DEFAULTS, 2000.0);
        assert_eq!(clean.kind, Kind::Success);
        assert!(clean.recovered);
        assert_eq!(clean.state, State::cleared(0.0, 2000.0));
        assert!(!decide(&empty, &failing(0.0, None), &DEFAULTS, 5.0).recovered);
    }

    #[test]
    fn a_stop_carries_the_streak_and_a_pause_or_blip_clears_it() {
        let empty = State::empty(0.0);
        let two = after(
            &empty,
            &[
                failing(1.0, Some("image_build")),
                failing(1.0, Some("image_build")),
            ],
            10.0,
        );
        let stopped = decide(
            &two.state,
            &Outcome {
                terminated: true,
                ..failing(255.0, None)
            },
            &DEFAULTS,
            50.0,
        );
        assert_eq!(stopped.kind, Kind::Terminated);
        assert_eq!(stopped.backoff_seconds, 60.0);
        assert_eq!(stopped.phase, None);
        assert_eq!(
            stopped.state,
            State {
                last_exit_status: Some(255.0),
                last_updated: 50.0,
                ..two.state.clone()
            }
        );
        for outcome in [
            Outcome {
                network_unavailable: true,
                ..failing(1.0, None)
            },
            failing(4.0, None),
        ] {
            let decision = decide(&two.state, &outcome, &DEFAULTS, 60.0);
            assert_eq!(decision.backoff_seconds, 60.0);
            assert_eq!(decision.state, State::cleared(outcome.exit_status, 60.0));
            assert!(!decision.escalate && !decision.recovered);
        }
        let pause = QuotaPause {
            declared_at_ms: 0.0,
            reset_epoch_ms: None,
            reason: "out".to_string(),
            spent_credential: None,
        };
        let paused = decide(
            &two.state,
            &Outcome {
                quota_pause: Some(&pause),
                ..failing(1.0, None)
            },
            &DEFAULTS,
            60.0,
        );
        assert_eq!(
            (paused.kind, paused.backoff_seconds),
            (Kind::QuotaPause, 3600.0)
        );
        assert!(!paused.recovered);
        assert_eq!(paused.state, State::cleared(1.0, 60.0));
    }

    #[test]
    fn egress_parks_at_the_ceiling_and_a_read_only_root_relaunches_at_the_base() {
        let empty = State::empty(0.0);
        let egress = decide(
            &empty,
            &failing(1.0, Some("container_egress")),
            &DEFAULTS,
            5.0,
        );
        assert_eq!((egress.backoff_seconds, egress.threshold), (1800.0, 1.0));
        assert!(egress.escalate);
        let root = after(
            &empty,
            &[
                failing(74.0, None),
                failing(74.0, None),
                failing(74.0, None),
            ],
            5.0,
        );
        assert_eq!(root.kind, Kind::RootFsFault);
        assert_eq!(root.backoff_seconds, 60.0);
        assert!(root.escalate);
        assert_eq!(root.phase, Some("worker_run"));
    }

    fn escalation(delivered: f64, notified: f64, pending: Option<f64>) -> Escalation {
        Escalation {
            phase: "worker_run".to_string(),
            streak_started_at: 1000.0,
            delivered,
            last_notified_at: notified,
            last_attempt_at: notified,
            pending: pending.map(|attempts| Pending {
                attempts,
                last_reason: "rate_limited".to_string(),
                first_attempted_at: 900.0,
                reported: false,
            }),
        }
    }

    #[test]
    fn one_report_per_streak_then_a_decaying_schedule_of_updates() {
        let plan = |previous: Option<&Escalation>, now: f64| {
            plan_escalation(previous, true, Some("worker_run"), 1000.0, now)
        };
        assert_eq!(
            plan_escalation(None, false, Some("worker_run"), 1000.0, 5.0),
            Plan::BelowThreshold
        );
        assert_eq!(
            plan_escalation(None, true, None, 1000.0, 5.0),
            Plan::BelowThreshold
        );
        let crossing = Plan::Send {
            kind: "crossing",
            delivered: 0.0,
            pending: None,
        };
        assert_eq!(plan(None, 5.0), crossing);
        let other = Escalation {
            phase: "image_build".to_string(),
            ..escalation(1.0, 1000.0, None)
        };
        assert_eq!(plan(Some(&other), 5.0), crossing);
        let older = Escalation {
            streak_started_at: 999.0,
            ..escalation(1.0, 1000.0, None)
        };
        assert_eq!(plan(Some(&older), 5.0), crossing);
        let once = escalation(1.0, 1000.0, None);
        assert_eq!(
            plan(Some(&once), 4599.0),
            Plan::Suppressed {
                due_in_seconds: 1.0
            }
        );
        assert_eq!(
            plan(Some(&once), 4600.0),
            Plan::Send {
                kind: "renotify",
                delivered: 1.0,
                pending: None
            }
        );
        let twice = escalation(2.0, 1000.0, None);
        assert_eq!(
            plan(Some(&twice), 4600.0),
            Plan::Suppressed {
                due_in_seconds: 82800.0
            }
        );
        assert_eq!(
            plan(Some(&escalation(7.0, 1000.0, None)), 87400.0),
            Plan::Send {
                kind: "renotify",
                delivered: 7.0,
                pending: None
            }
        );
    }

    #[test]
    fn a_refused_escalation_is_retried_up_to_the_cap_then_waits_for_the_schedule() {
        let plan = |previous: &Escalation, now: f64| {
            plan_escalation(Some(previous), true, Some("worker_run"), 1000.0, now)
        };
        let queued = escalation(0.0, 0.0, Some(4.0));
        assert_eq!(
            plan(&queued, 1001.0),
            Plan::Send {
                kind: "retry",
                delivered: 0.0,
                pending: queued.pending.clone()
            }
        );
        let spent = Escalation {
            last_attempt_at: 2000.0,
            ..escalation(0.0, 0.0, Some(5.0))
        };
        assert_eq!(
            plan(&spent, 2100.0),
            Plan::Suppressed {
                due_in_seconds: 3500.0
            }
        );
        assert_eq!(
            plan(&spent, 5600.0),
            Plan::Send {
                kind: "retry",
                delivered: 0.0,
                pending: spent.pending.clone()
            }
        );
    }

    #[test]
    fn the_state_round_trips_in_the_format_the_typescript_wrote() {
        let dir = scratch("state");
        // A file the TypeScript wrote, mid-streak with a queued escalation.
        let written = r#"{
  "consecutiveFailures": 4,
  "lastPhase": "image_build",
  "lastExitStatus": 1,
  "lastUpdated": 1700000300,
  "streakStartedAt": 1700000000,
  "escalation": {
    "phase": "image_build",
    "streakStartedAt": 1700000000,
    "delivered": 1,
    "lastNotifiedAt": 1700000100,
    "lastAttemptAt": 1700000200,
    "pending": {
      "attempts": 2,
      "lastReason": "hook_timeout",
      "firstAttemptedAt": 1700000150,
      "reported": false
    }
  }
}"#;
        fs::write(state_path(&dir), written).unwrap();
        let (seen, mut warn) = collect();
        let state = load_state(&dir, 5.0, &mut warn);
        assert!(seen.borrow().is_empty());
        assert_eq!(state.consecutive_failures, 4.0);
        assert_eq!(
            state
                .escalation
                .as_ref()
                .unwrap()
                .pending
                .as_ref()
                .unwrap()
                .attempts,
            2.0
        );
        persist_state(&dir, &state).unwrap();
        assert_eq!(fs::read_to_string(state_path(&dir)).unwrap(), written);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(state_path(&dir)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let leftovers: Vec<_> = fs::read_dir(&dir).unwrap().collect();
        assert_eq!(leftovers.len(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_older_state_file_keeps_its_streak_and_gains_an_identity_later() {
        let dir = scratch("old");
        fs::write(
            state_path(&dir),
            r#"{"consecutiveFailures": 2.9, "lastPhase": "worker_run", "lastExitStatus": 1, "lastUpdated": "x"}"#,
        )
        .unwrap();
        let (_, mut warn) = warnings();
        let state = load_state(&dir, 77.0, &mut warn);
        assert_eq!(
            state,
            State {
                consecutive_failures: 2.0,
                last_phase: Some("worker_run".to_string()),
                last_exit_status: Some(1.0),
                last_updated: 77.0,
                streak_started_at: 0.0,
                escalation: None,
            }
        );
        let next = decide(&state, &failing(1.0, None), &DEFAULTS, 90.0);
        assert_eq!(
            (
                next.state.consecutive_failures,
                next.state.streak_started_at
            ),
            (3.0, 90.0)
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_unusable_state_is_reported_and_a_missing_one_is_not() {
        let dir = scratch("corrupt");
        let (seen, mut warn) = collect();
        assert_eq!(load_state(&dir, 5.0, &mut warn), State::empty(5.0));
        assert_eq!(load_state("", 5.0, &mut warn), State::empty(5.0));
        assert!(seen.borrow().is_empty());
        for (text, detail) in [
            ("{ nope", "not valid JSON: it stops at line 1, column 3"),
            (
                r#"{"consecutiveFailures": "3"}"#,
                "malformed state: consecutiveFailures is not a number",
            ),
            (
                r#"{"consecutiveFailures": 1e999}"#,
                "malformed state: consecutiveFailures is not a number",
            ),
        ] {
            fs::write(state_path(&dir), text).unwrap();
            assert_eq!(load_state(&dir, 5.0, &mut warn), State::empty(5.0));
            assert_eq!(
                seen.borrow_mut().pop().unwrap(),
                format!(
                    "[STATE_LOAD_FAILURE] container-restart state at {}/{STATE_FILENAME} could \
                     not be loaded ({detail}) — falling back to empty state, so every recorded \
                     entry has been discarded.",
                    dir
                )
            );
        }
        fs::remove_file(state_path(&dir)).unwrap();
        fs::create_dir(state_path(&dir)).unwrap();
        load_state(&dir, 5.0, &mut warn);
        assert!(seen.borrow()[0].starts_with("[STATE_LOAD_FAILURE] container-restart state at "));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_state_that_cannot_be_written_says_why() {
        assert_eq!(
            persist_state("", &State::empty(0.0)).unwrap_err(),
            "no work directory for state"
        );
        assert_eq!(
            persist_state("/nonexistent-restart-dir", &State::empty(0.0)).unwrap_err(),
            "Failed to persist container restart state: atomicWrite — target directory does not \
             exist: /nonexistent-restart-dir"
        );
        let dir = scratch("blocked");
        fs::create_dir(state_path(&dir)).unwrap();
        let error = persist_state(&dir, &State::empty(0.0)).unwrap_err();
        assert!(
            error.contains("failed to rename temp file to target"),
            "{error}"
        );
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "the temporary file is removed"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_quota_pause_marker_is_read_once_and_only_when_recent() {
        let dir = scratch("quota");
        let path = format!("{dir}/{QUOTA_PAUSE_MARKER_FILENAME}");
        let now = 1_700_000_000_000.0;
        let (seen, mut warn) = collect();
        fs::write(
            &path,
            r#"{"declaredAtMs": 1699999990000, "resetEpochMs": 1700000600000, "reason": "  ",
               "spentCredential": {"label": "pool.b-2", "resetEpochMs": 1700003600000}}"#,
        )
        .unwrap();
        let marker =
            consume_quota_pause(&dir, now, QUOTA_PAUSE_MARKER_MAX_AGE_SECONDS, &mut warn).unwrap();
        assert_eq!(
            marker,
            QuotaPause {
                declared_at_ms: 1_699_999_990_000.0,
                reset_epoch_ms: Some(1_700_000_600_000.0),
                reason: "quota exhausted".to_string(),
                spent_credential: Some(("pool.b-2".to_string(), 1_700_003_600_000.0)),
            }
        );
        assert!(!fs::exists(&path).unwrap());
        assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
        assert!(seen.borrow().is_empty());
        for label in ["../escape", "", ".hidden", &"a".repeat(65)] {
            let body = format!(
                r#"{{"declaredAtMs": {now}, "reason": "r", "spentCredential": {{"label": "{label}", "resetEpochMs": 1}}}}"#
            );
            fs::write(&path, body).unwrap();
            let marker = consume_quota_pause(&dir, now, 21600.0, &mut warn).unwrap();
            assert_eq!(marker.spent_credential, None, "{label}");
            assert_eq!(marker.reason, "r");
        }
        fs::write(&path, r#"{"declaredAtMs": 1678400000000}"#).unwrap();
        assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
        assert_eq!(
            seen.borrow_mut().pop().unwrap(),
            format!(
                "[quota-pause] discarding a marker at {path} declared 21600000s ago (older than the 21600s bound)"
            )
        );
        assert!(
            !fs::exists(&path).unwrap(),
            "a stale marker is still consumed"
        );
        fs::write(&path, "not json").unwrap();
        assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
        assert!(
            seen.borrow_mut()
                .pop()
                .unwrap()
                .contains("discarding an unparseable marker")
        );
        assert!(!fs::exists(&path).unwrap());
        for body in [r#"{"reason": "x"}"#, "null", "7"] {
            fs::write(&path, body).unwrap();
            assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
            assert_eq!(
                seen.borrow_mut().pop().unwrap(),
                format!("[quota-pause] discarding a marker at {path} with no declaration time")
            );
        }
        assert_eq!(consume_quota_pause("", now, 21600.0, &mut warn), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_marker_with_invalid_utf8_is_read_as_deno_reads_it_and_always_removed() {
        let dir = scratch("quota-bytes");
        let path = format!("{dir}/{QUOTA_PAUSE_MARKER_FILENAME}");
        let now = 1_700_000_000_000.0;
        let (seen, mut warn) = collect();
        let mut body = br#"{"declaredAtMs": 1699999990000, "reason": "out of "#.to_vec();
        body.push(0xff);
        body.extend_from_slice(br#"quota"}"#);
        fs::write(&path, &body).unwrap();
        let marker = consume_quota_pause(&dir, now, 21600.0, &mut warn).unwrap();
        assert_eq!(marker.reason, "out of \u{fffd}quota");
        assert!(!fs::exists(&path).unwrap());
        assert!(seen.borrow().is_empty());
        fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
        assert!(
            seen.borrow_mut()
                .pop()
                .unwrap()
                .contains("discarding an unparseable marker")
        );
        assert!(!fs::exists(&path).unwrap());

        let mut state = br#"{"consecutiveFailures": 3, "escalation": {"phase": "run", "pending": {"attempts": 1, "lastReason": "rate"#.to_vec();
        state.push(0xff);
        state.extend_from_slice(br#"limited"}}}"#);
        fs::write(state_path(&dir), &state).unwrap();
        let loaded = load_state(&dir, 5.0, &mut warn);
        assert_eq!(loaded.consecutive_failures, 3.0);
        assert_eq!(
            loaded.escalation.unwrap().pending.unwrap().last_reason,
            "rate\u{fffd}limited"
        );
        assert!(seen.borrow().is_empty());

        let phase = format!("{dir}/last-launch-phase");
        fs::write(&phase, b"image_\xffbuild\n").unwrap();
        assert_eq!(
            read_phase_marker(&phase).as_deref(),
            Some("image_\u{fffd}build")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_oversized_file_is_refused_and_carried_text_is_clipped() {
        let dir = scratch("quota-size");
        let path = format!("{dir}/{QUOTA_PAUSE_MARKER_FILENAME}");
        let now = 1_700_000_000_000.0;
        let (seen, mut warn) = collect();
        let huge = format!(
            r#"{{"declaredAtMs": {now}, "reason": "{}"}}"#,
            "x".repeat(200_000)
        );
        fs::write(&path, &huge).unwrap();
        assert_eq!(consume_quota_pause(&dir, now, 21600.0, &mut warn), None);
        assert_eq!(
            seen.borrow_mut().pop().unwrap(),
            format!("[quota-pause] discarding a marker at {path} larger than 16384 bytes")
        );
        assert!(
            !fs::exists(&path).unwrap(),
            "an oversized marker is still consumed"
        );

        // Within the file bound, the reason is cut to what a request can carry.
        let long = format!(
            r#"{{"declaredAtMs": {now}, "reason": "{}"}}"#,
            "\\u00e9".repeat(2_000)
        );
        fs::write(&path, &long).unwrap();
        let marker = consume_quota_pause(&dir, now, 21600.0, &mut warn).unwrap();
        assert_eq!(marker.reason, "\u{e9}".repeat(MAX_TEXT_CHARS));
        assert!(seen.borrow().is_empty());

        let term = format!("{dir}/last-launch-termination");
        fs::write(
            &term,
            format!(
                r#"{{"signal": "{}", "declaredAtMs": {now}}}"#,
                "S".repeat(1_000)
            ),
        )
        .unwrap();
        assert_eq!(
            consume_termination(&term, now, 3600.0, &mut warn)
                .unwrap()
                .0,
            "S".repeat(MAX_TEXT_CHARS)
        );
        fs::write(&term, " ".repeat(20_000)).unwrap();
        assert_eq!(consume_termination(&term, now, 3600.0, &mut warn), None);
        assert!(
            seen.borrow_mut()
                .pop()
                .unwrap()
                .contains("larger than 16384 bytes")
        );
        assert!(!fs::exists(&term).unwrap());

        let phase = format!("{dir}/last-launch-phase");
        fs::write(&phase, "p".repeat(20_000)).unwrap();
        assert_eq!(read_phase_marker(&phase), None);

        fs::write(
            state_path(&dir),
            format!(
                r#"{{"consecutiveFailures": 2, "lastPhase": "{}"}}"#,
                "q".repeat(20_000)
            ),
        )
        .unwrap();
        assert_eq!(load_state(&dir, 5.0, &mut warn), State::empty(5.0));
        assert!(
            seen.borrow_mut()
                .pop()
                .unwrap()
                .contains("(larger than 16384 bytes)")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_termination_marker_names_its_signal_and_a_stale_one_is_judged_on_evidence() {
        let dir = scratch("term");
        let path = format!("{dir}/last-launch-termination");
        let now = 1_700_000_000_000.0;
        let (seen, mut warn) = collect();
        fs::write(
            &path,
            r#"{"signal": " TERM ", "declaredAtMs": 1699999999000}"#,
        )
        .unwrap();
        assert_eq!(
            consume_termination(&path, now, 3600.0, &mut warn),
            Some(("TERM".to_string(), 1_699_999_999_000.0))
        );
        assert!(!fs::exists(&path).unwrap());
        fs::write(&path, r#"{"signal": 9, "declaredAtMs": 1699999999000}"#).unwrap();
        assert_eq!(
            consume_termination(&path, now, 3600.0, &mut warn)
                .unwrap()
                .0,
            "unknown"
        );
        fs::write(&path, r#"{"signal": "INT", "declaredAtMs": 1699996398500}"#).unwrap();
        assert_eq!(consume_termination(&path, now, 3600.0, &mut warn), None);
        assert_eq!(
            seen.borrow_mut().pop().unwrap(),
            format!(
                "[launch-termination] discarding a marker at {path} declared 3602s ago (older \
                 than the 3600s bound) — this launcher outcome is judged on its own evidence"
            )
        );
        assert!(seen.borrow().is_empty());
        assert_eq!(consume_termination("", now, 3600.0, &mut warn), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_phase_marker_is_read_trimmed_and_a_missing_one_is_none() {
        let dir = scratch("phase");
        let path = format!("{dir}/last-launch-phase");
        assert_eq!(read_phase_marker(&path), None);
        assert_eq!(read_phase_marker(""), None);
        fs::write(&path, "image_build\n").unwrap();
        assert_eq!(read_phase_marker(&path).as_deref(), Some("image_build"));
        assert!(
            fs::exists(&path).unwrap(),
            "the phase marker is read, not consumed"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    fn ask(step: &str, request: &str) -> Result<String, String> {
        run(&[
            step.to_string(),
            "--request".to_string(),
            request.to_string(),
        ])
    }

    #[test]
    fn each_step_answers_in_the_shape_the_typescript_reads() {
        assert_eq!(
            ask("defaults", "{}").unwrap(),
            r#"{"config":{"baseSleepSeconds":60,"maxBackoffSeconds":1800,"escalationThreshold":3,"imageBuildEscalationThreshold":2,"egressEscalationThreshold":1,"quotaPauseSleepSeconds":3600},"escalationMaxAttempts":5,"supervisorDeadlineExitCodes":[124,137],"containerStartExitCodes":[125,126,127],"renotifyScheduleSeconds":[0,3600,86400]}"#
        );
        assert_eq!(
            ask(
                "classify",
                r#"{"exitStatus": 255, "terminated": {"signal": "TERM"}}"#
            )
            .unwrap(),
            r#""terminated""#
        );
        assert_eq!(
            ask("classify", r#"{"exitStatus": 255, "terminated": null}"#).unwrap(),
            r#""failure""#
        );
        assert_eq!(
            ask(
                "decide",
                r#"{"previous": {"consecutiveFailures": 0, "lastPhase": null, "lastExitStatus": null, "lastUpdated": 1, "streakStartedAt": 0, "escalation": null},
                    "exitStatus": 1, "marker": "image_build", "nowSeconds": 1000,
                    "config": {"baseSleepSeconds": 60, "maxBackoffSeconds": 1800, "escalationThreshold": 3, "imageBuildEscalationThreshold": 1, "egressEscalationThreshold": 1, "quotaPauseSleepSeconds": 3600}}"#,
            )
            .unwrap(),
            r#"{"state":{"consecutiveFailures":1,"lastPhase":"image_build","lastExitStatus":1,"lastUpdated":1000,"streakStartedAt":1000,"escalation":null},"kind":"failure","phase":"image_build","backoffSeconds":60,"escalate":true,"recovered":false,"threshold":1}"#
        );
        assert_eq!(
            ask(
                "plan-escalation",
                r#"{"previous": null, "nowSeconds": 5,
                    "decision": {"escalate": true, "phase": "image_build", "state": {"consecutiveFailures": 1, "streakStartedAt": 1000}}}"#,
            )
            .unwrap(),
            r#"{"send":true,"kind":"crossing","delivered":0,"pending":null}"#
        );
        assert_eq!(
            ask("quota-sleep", r#"{"quotaPause": {"declaredAtMs": 0, "reason": "r", "resetEpochMs": 1700000120000}, "nowMs": 1700000000000}"#).unwrap(),
            "120"
        );
        assert_eq!(
            ask(
                "persist-state",
                r#"{"workDir": "", "state": {"consecutiveFailures": 0}}"#
            )
            .unwrap(),
            r#"{"error":"no work directory for state"}"#
        );
        assert_eq!(ask("read-phase-marker", r#"{"path": ""}"#).unwrap(), "null");
    }

    #[test]
    fn a_request_that_cannot_be_read_is_refused() {
        assert_eq!(run(&[]).unwrap_err(), USAGE);
        assert_eq!(
            run(&["decide".to_string(), "--req".to_string(), "{}".to_string()]).unwrap_err(),
            USAGE
        );
        assert_eq!(
            ask("decide", "[]").unwrap_err(),
            "the request must be a JSON object"
        );
        assert_eq!(
            ask("decide", "{").unwrap_err(),
            "the request is not valid JSON (it stops at line 1, column 2)"
        );
        assert_eq!(
            ask("decide", r#"{"exitStatus": 1}"#).unwrap_err(),
            "previous must be a restart state with a numeric consecutiveFailures"
        );
        assert_eq!(
            ask("guess", "{}").unwrap_err(),
            "container-restart-backoff has no step guess"
        );
    }

    #[test]
    fn the_launch_log_tail_quotes_the_end_and_says_how_much_it_left_out() {
        let dir = scratch("log-tail");
        fs::create_dir_all(&dir).unwrap();
        let path = format!("{dir}/launch.log");
        let lines: Vec<String> = (1..=100).map(|i| format!("line {i}")).collect();
        fs::write(&path, lines.join("\n")).unwrap();
        let tail = launch_log_tail(&path, 10.0);
        let expected = format!(
            "Last 10 of 100 lines from {path}:\n```\n{}\n```",
            lines[90..].join("\n")
        );
        assert_eq!(tail, expected);

        fs::write(&path, "one\n\ntwo\n").unwrap();
        assert_eq!(
            launch_log_tail(&path, 40.0),
            format!("All 2 line(s) from {path}:\n```\none\ntwo\n```")
        );

        fs::write(&path, "\n\n").unwrap();
        assert_eq!(
            launch_log_tail(&path, 40.0),
            format!(
                "The log at {path} is empty — the run produced no output at all before it \
                 exited, so it died before reaching anything that logs."
            )
        );

        let missing = format!("{dir}/missing.log");
        let said = launch_log_tail(&missing, 40.0);
        assert!(
            said.starts_with(&format!("No log tail: could not read {missing} (")),
            "{said}"
        );
        assert!(said.ends_with(")."), "{said}");
        fs::remove_dir_all(dir).unwrap();
    }
}
