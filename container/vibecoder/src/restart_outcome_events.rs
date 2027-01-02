//! The events the restart recorder writes for an outcome before it escalates
//! (Issue #6589, part of #6581): the `record-outcome` step of
//! `vibecoder container-restart-backoff`.
//!
//! The recorder (`recordContainerRestartOutcome` in
//! `worker/deno/lib/container_restart_backoff.ts`) has the decision from the
//! `decide` step. This step writes what an operator reading
//! `self-heal-summary` needs to see about it, and answers whether the
//! escalation half still has a failure to consider. The escalation's books
//! are `restart_escalation.rs` (#6590); its channels are
//! `crash_notification.rs` and `host_failure_hook.rs` (#6591).

use crate::container_restart_backoff::State;
use crate::json::{self, Value};
use crate::self_heal_events::{self, Event};

/// The module every recorder event is filed under.
pub const MODULE: &str = "container_restart";

/// What the recorder knows about one outcome.
pub struct Outcome<'a> {
    pub work_dir: &'a str,
    pub previous: &'a State,
    pub state: &'a State,
    pub kind: &'a str,
    pub phase: Option<&'a str>,
    pub backoff_seconds: f64,
    pub recovered: bool,
    pub exit_status: f64,
    pub now_seconds: f64,
    /// The stop the launcher declared (#1072): its signal, if it named one.
    pub terminated: Option<Option<&'a str>>,
    pub quota_pause: Option<&'a Value>,
    pub host_id: Option<&'a str>,
    /// The failing phase as the escalation names it.
    pub phase_description: Option<&'a str>,
    /// The parked host's capacity, as slot accounting reports it (#997).
    pub parked_capacity: Option<&'a Value>,
}

fn num(n: f64) -> String {
    json::js_number(n)
}

fn or_null(value: Option<&str>) -> Value {
    value.map_or(Value::Null, Value::from)
}

fn number_in(value: Option<&Value>, key: &str) -> Option<f64> {
    match value.and_then(|v| v.get(key)) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    }
}

fn text_in<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a str> {
    match value.and_then(|v| v.get(key)) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

/// `(failure streak of N cleared — <why>)`, when there was a streak to clear.
fn cleared(previous_failures: f64, why: &str) -> String {
    if previous_failures > 0.0 {
        format!(
            " (failure streak of {} cleared — {why})",
            num(previous_failures)
        )
    } else {
        String::new()
    }
}

/// The events for `outcome`, in the order the recorder writes them, and
/// whether the escalation half still has a failure to consider.
pub fn events(outcome: &Outcome) -> (Vec<Event>, bool) {
    let mut events = Vec::new();
    let previous = outcome.previous;
    let state = outcome.state;
    let backoff = num(outcome.backoff_seconds);

    // #343: the streak a queued escalation belonged to is over while it was
    // still undelivered. A stop carries the streak through (#1072).
    if let Some(escalation) = &previous.escalation
        && let Some(lost) = &escalation.pending
        && !lost.reported
        && outcome.kind != "terminated"
        && (outcome.phase.is_none()
            || Some(escalation.phase.as_str()) != outcome.phase
            || escalation.streak_started_at != state.streak_started_at)
    {
        events.push(Event {
            module: MODULE,
            action: "escalation_lost",
            reason: format!(
                "{} escalation attempt(s) for the {} streak were never delivered ({}) — the \
                 streak ended before the operator was told",
                num(lost.attempts),
                escalation.phase,
                lost.last_reason
            ),
            result: "failed",
            details: json::object([
                ("phase", Value::from(escalation.phase.as_str())),
                (
                    "streakStartedAt",
                    Value::Number(escalation.streak_started_at),
                ),
                ("attempts", Value::Number(lost.attempts)),
                ("reason", Value::from(lost.last_reason.as_str())),
                (
                    "previousFailures",
                    Value::Number(previous.consecutive_failures),
                ),
                (
                    "endedBy",
                    Value::from(if outcome.phase.is_some() {
                        "phase_change"
                    } else {
                        "streak_end"
                    }),
                ),
            ]),
        });
    }

    match outcome.kind {
        "terminated" => {
            let signal = outcome.terminated.flatten();
            events.push(Event {
                module: MODULE,
                action: "terminated",
                reason: format!(
                    "launcher stopped by SIG{} — not counted as a failure (Issue #1072); next \
                     attempt in {backoff}s",
                    signal.unwrap_or("unknown")
                ),
                result: "ok",
                details: json::object([
                    ("signal", or_null(signal)),
                    ("exitStatus", Value::Number(outcome.exit_status)),
                    ("sleepSeconds", Value::Number(outcome.backoff_seconds)),
                    ("carriedFailures", Value::Number(state.consecutive_failures)),
                ]),
            });
            return (events, false);
        }
        "another_worker_running" => {
            events.push(Event {
                module: MODULE,
                action: "another_worker_running",
                reason: format!(
                    "another worker is already running on this host — one worker per host \
                     (Issue #26), so this launch stopped before it built or launched anything \
                     and re-attempts in {backoff}s{}",
                    cleared(
                        previous.consecutive_failures,
                        "the design invariant holding is not a failure"
                    )
                ),
                result: "ok",
                details: json::object([
                    ("exitStatus", Value::Number(outcome.exit_status)),
                    ("sleepSeconds", Value::Number(outcome.backoff_seconds)),
                    (
                        "previousFailures",
                        Value::Number(previous.consecutive_failures),
                    ),
                ]),
            });
            return (events, false);
        }
        "quota_pause" => {
            let reset = number_in(outcome.quota_pause, "resetEpochMs");
            events.push(Event {
                module: MODULE,
                action: "quota_pause",
                reason: format!(
                    "worker paused: out of quota — re-probing in {backoff}s{}",
                    cleared(
                        previous.consecutive_failures,
                        "a scheduled pause is not a failure"
                    )
                ),
                result: "ok",
                details: json::object([
                    ("exitStatus", Value::Number(outcome.exit_status)),
                    ("sleepSeconds", Value::Number(outcome.backoff_seconds)),
                    (
                        "previousFailures",
                        Value::Number(previous.consecutive_failures),
                    ),
                    ("reason", or_null(text_in(outcome.quota_pause, "reason"))),
                    ("resetEpochMs", reset.map_or(Value::Null, Value::Number)),
                    (
                        "remainingSeconds",
                        reset.map_or(Value::Null, |reset| {
                            Value::Number(
                                ((reset - outcome.now_seconds * 1000.0) / 1000.0)
                                    .ceil()
                                    .max(0.0),
                            )
                        }),
                    ),
                ]),
            });
            return (events, false);
        }
        _ => {}
    }

    if outcome.recovered {
        events.push(Event {
            module: MODULE,
            action: "recovered",
            reason: format!(
                "launcher succeeded after {} consecutive failures — container environment \
                 reconstructed",
                num(previous.consecutive_failures)
            ),
            result: "ok",
            details: json::object([
                (
                    "previousFailures",
                    Value::Number(previous.consecutive_failures),
                ),
                ("previousPhase", or_null(previous.last_phase.as_deref())),
            ]),
        });
    }

    let Some(phase) = outcome.phase else {
        return (events, false);
    };

    // #997: a host that cannot run containers is unavailable capacity, with
    // the reason attached, every cycle it is parked.
    if phase == "container_egress" {
        let capacity = outcome.parked_capacity;
        let reason = text_in(capacity, "reason").unwrap_or("container_egress_blocked");
        events.push(Event {
            module: MODULE,
            action: "host_parked",
            reason: format!(
                "this host is unavailable capacity: {reason} — a container cannot reach the \
                 network while the host can, so it claims nothing and re-probes in {backoff}s"
            ),
            result: "failed",
            details: json::object([
                ("availability", Value::from("unavailable")),
                ("reason", Value::from(reason)),
                ("hostId", or_null(outcome.host_id)),
                ("phase", Value::from(phase)),
                ("exitStatus", Value::Number(outcome.exit_status)),
                (
                    "consecutiveFailures",
                    Value::Number(state.consecutive_failures),
                ),
                ("parkedSeconds", Value::Number(outcome.backoff_seconds)),
                (
                    "unavailableSlotSeconds",
                    Value::Number(number_in(capacity, "unavailableSlotSeconds").unwrap_or(0.0)),
                ),
                (
                    "slots",
                    number_in(capacity, "slots").map_or(Value::Null, Value::Number),
                ),
                ("slotUtilisation", or_null(text_in(capacity, "line"))),
            ]),
        });
    }

    // #3179: named as what it is, not as a generic crash.
    if outcome.kind == "root_fs_fault" {
        events.push(Event {
            module: MODULE,
            action: "root_fs_fault",
            reason: format!(
                "the container's root filesystem went read-only or I/O-faulted — relaunching \
                 into a fresh container in {backoff}s ({} consecutive host fault(s); Issue #3179)",
                num(state.consecutive_failures)
            ),
            result: "failed",
            details: json::object([
                ("phase", Value::from(phase)),
                ("exitStatus", Value::Number(outcome.exit_status)),
                (
                    "consecutiveFailures",
                    Value::Number(state.consecutive_failures),
                ),
                ("backoffSeconds", Value::Number(outcome.backoff_seconds)),
            ]),
        });
    }

    events.push(Event {
        module: MODULE,
        action: "restart_backoff",
        reason: format!(
            "{} failed ({} consecutive) — retrying in {backoff}s",
            outcome.phase_description.unwrap_or(phase),
            num(state.consecutive_failures)
        ),
        result: "ok",
        details: json::object([
            ("phase", Value::from(phase)),
            ("exitStatus", Value::Number(outcome.exit_status)),
            (
                "consecutiveFailures",
                Value::Number(state.consecutive_failures),
            ),
            ("backoffSeconds", Value::Number(outcome.backoff_seconds)),
        ]),
    });
    (events, true)
}

/// Write the events for `outcome`. Answers whether the escalation half still
/// has a failure to consider, and the parked host's capacity line when the
/// host was recorded as parked, so the escalation quotes the same line.
pub fn record<'a>(outcome: &Outcome<'a>, warn: &mut dyn FnMut(String)) -> (bool, Option<&'a str>) {
    let (events, escalation_follows) = events(outcome);
    for event in &events {
        self_heal_events::emit(outcome.work_dir, event, warn);
    }
    let parked = events.iter().any(|event| event.action == "host_parked");
    let line = if parked {
        text_in(outcome.parked_capacity, "line")
    } else {
        None
    };
    (escalation_follows, line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::container_restart_backoff::{Escalation, Pending};

    fn state(failures: f64, streak: f64) -> State {
        State {
            consecutive_failures: failures,
            last_phase: Some("image_build".to_string()),
            last_exit_status: Some(1.0),
            last_updated: 100.0,
            streak_started_at: streak,
            escalation: None,
        }
    }

    fn outcome<'a>(previous: &'a State, now: &'a State, kind: &'a str) -> Outcome<'a> {
        Outcome {
            work_dir: "",
            previous,
            state: now,
            kind,
            phase: None,
            backoff_seconds: 60.0,
            recovered: false,
            exit_status: 1.0,
            now_seconds: 1_700_000_000.0,
            terminated: None,
            quota_pause: None,
            host_id: None,
            phase_description: None,
            parked_capacity: None,
        }
    }

    fn actions(events: &[Event]) -> Vec<&str> {
        events.iter().map(|event| event.action).collect()
    }

    #[test]
    fn a_streak_that_ends_with_an_undelivered_escalation_is_recorded_lost() {
        let mut previous = state(4.0, 50.0);
        previous.escalation = Some(Escalation {
            phase: "image_build".to_string(),
            streak_started_at: 50.0,
            delivered: 0.0,
            last_notified_at: 0.0,
            last_attempt_at: 90.0,
            pending: Some(Pending {
                attempts: 2.0,
                last_reason: "hook_timeout".to_string(),
                first_attempted_at: 80.0,
                reported: false,
            }),
        });
        let now = state(0.0, 0.0);
        let mut ended = outcome(&previous, &now, "success");
        ended.recovered = true;
        let (events, follows) = events(&ended);
        assert_eq!(actions(&events), ["escalation_lost", "recovered"]);
        assert!(!follows);
        assert_eq!(
            events[0].reason,
            "2 escalation attempt(s) for the image_build streak were never delivered \
             (hook_timeout) — the streak ended before the operator was told"
        );
        assert!(
            events[0]
                .details
                .compact()
                .ends_with("\"endedBy\":\"streak_end\"}")
        );

        // A stop carries the streak through, so its escalation is not lost.
        let stopped = outcome(&previous, &previous, "terminated");
        assert_eq!(actions(&events_of(&stopped)), ["terminated"]);

        // The same streak failing on is not an ending either.
        let mut on = outcome(&previous, &previous, "failure");
        on.phase = Some("image_build");
        assert_eq!(actions(&events_of(&on)), ["restart_backoff"]);
    }

    fn events_of(outcome: &Outcome) -> Vec<Event> {
        events(outcome).0
    }

    #[test]
    fn a_quota_pause_says_how_long_until_its_reset_and_clears_the_streak() {
        let previous = state(3.0, 50.0);
        let now = state(0.0, 0.0);
        let marker = json::parse(r#"{"reason": "out", "resetEpochMs": 1700000090500}"#).unwrap();
        let mut paused = outcome(&previous, &now, "quota_pause");
        paused.quota_pause = Some(&marker);
        let (events, follows) = events(&paused);
        assert!(!follows);
        assert_eq!(
            events[0].reason,
            "worker paused: out of quota — re-probing in 60s (failure streak of 3 cleared — a \
             scheduled pause is not a failure)"
        );
        assert!(events[0].details.compact().ends_with(
            "\"reason\":\"out\",\"resetEpochMs\":1700000090500,\"remainingSeconds\":91}"
        ));
    }

    #[test]
    fn a_parked_host_quotes_the_capacity_line_it_was_given() {
        let previous = state(1.0, 50.0);
        let now = state(2.0, 50.0);
        let capacity = json::parse(
            r#"{"line": "slot-utilisation: slots=2", "slots": 2, "unavailableSlotSeconds": 120,
                "reason": "container_egress_blocked"}"#,
        )
        .unwrap();
        let mut parked = outcome(&previous, &now, "failure");
        parked.phase = Some("container_egress");
        parked.phase_description = Some("container egress (host networking)");
        parked.parked_capacity = Some(&capacity);
        let mut warn = |_| {};
        assert_eq!(
            record(&parked, &mut warn),
            (true, Some("slot-utilisation: slots=2"))
        );
        let events = events_of(&parked);
        assert_eq!(actions(&events), ["host_parked", "restart_backoff"]);
        assert_eq!(
            events[1].reason,
            "container egress (host networking) failed (2 consecutive) — retrying in 60s"
        );
        let mut elsewhere = outcome(&previous, &now, "failure");
        elsewhere.phase = Some("image_build");
        elsewhere.parked_capacity = Some(&capacity);
        assert_eq!(record(&elsewhere, &mut warn), (true, None));
    }
}
