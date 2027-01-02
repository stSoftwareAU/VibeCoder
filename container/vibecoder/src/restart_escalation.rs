//! The restart recorder's escalation bookkeeping (Issue #6590, part of
//! #6581): the report the crash channel carries, the in-flight issue it
//! names, and the settlement once the channels have answered. Steps of
//! `vibecoder container-restart-backoff`.
//!
//! The recorder (`recordContainerRestartOutcome` in
//! `worker/deno/lib/container_restart_backoff.ts`) delivers between these
//! steps: it sends through the crash channel and invokes the host's
//! `callbacks.host_failure` hook, both of which ask this program for their
//! host side (#6591). Everything it decides around a delivery is here.

use crate::container_restart_backoff::{
    ESCALATION_MAX_ATTEMPTS, Escalation, Pending, Plan, State, persist_state, plan_escalation,
};
use crate::json::{self, Value};
use crate::restart_outcome_events::MODULE;
use crate::self_heal_events::{self, Event};
use std::fs;
use std::time::UNIX_EPOCH;

/// Body-marker prefix that identifies a container escalation report.
pub const MARKER_PREFIX: &str = "VIBE_CONTAINER_ESCALATION";

fn num(n: f64) -> String {
    json::js_number(n)
}

fn number(value: &Value, key: &str) -> Option<f64> {
    match value.get(key) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

/// The dedup marker for one streak's report (#343): keyed by phase and
/// streak start, so a re-notification edits that condition's report only.
pub fn marker(phase: &str, streak_started_at: f64) -> String {
    // `Math.max(0, Math.floor(x))`: NaN stays NaN, as the TypeScript wrote it.
    let start = if streak_started_at.is_nan() {
        f64::NAN
    } else {
        streak_started_at.floor().max(0.0)
    };
    format!("<!-- {MARKER_PREFIX}:{phase}:{} -->", num(start))
}

/// The crash-notification parameters for a container failure: the phase in
/// the stage and the body, the host, the exit status explained, the streak's
/// update count, what earlier attempts failed to deliver, and for a parked
/// host the capacity it lost (#997). The caller appends the log tail.
pub fn params(input: &Value) -> Value {
    let phase = text(input, "phase").unwrap_or("");
    let description = text(input, "phaseDescription").unwrap_or(phase);
    let exit_status = number(input, "exitStatus").unwrap_or(f64::NAN);
    let backoff = num(number(input, "backoffSeconds").unwrap_or(f64::NAN));
    let prior = number(input, "priorEscalations").unwrap_or(0.0).max(0.0);
    let mut lines = vec!["Vibe Coder container self-heal escalation".to_string()];
    if let Some(host) = text(input, "hostId").filter(|host| !host.is_empty()) {
        lines.push(format!("Host: {host}"));
    }
    lines.push(format!("Failure phase: {phase} ({description})"));
    lines.push(format!(
        "Consecutive launcher failures: {} (escalation threshold {})",
        num(number(input, "consecutiveFailures").unwrap_or(f64::NAN)),
        num(number(input, "threshold").unwrap_or(f64::NAN)),
    ));
    lines.push(format!("Last launcher exit status: {}", num(exit_status)));
    lines.push(text(input, "exitExplanation").unwrap_or("").to_string());
    lines.push(format!("Next attempt after a {backoff}s backoff"));
    if prior > 0.0 {
        lines.push(format!(
            "This is update {} for the same ongoing streak — the streak is reported once and \
             updated on a decaying schedule (crossing, then hourly, then daily), not once per \
             failure.",
            num(prior + 1.0)
        ));
    }
    if let Some(undelivered) = input.get("undelivered")
        && let Some(attempts) = number(undelivered, "attempts").filter(|n| *n > 0.0)
    {
        lines.push(format!(
            "{} earlier escalation attempt(s) for this streak were never delivered ({}). This \
             report carries them — nobody was told at the time.",
            num(attempts),
            text(undelivered, "reason").unwrap_or("")
        ));
    }
    if phase == "image_build" {
        lines.push(
            "The container image could not be built, so the known-good environment cannot be \
             reconstructed on this host — a retry alone will not fix it."
                .to_string(),
        );
    }
    if phase == "container_egress" {
        // #997: the same fault used to arrive as `image_build`, and the
        // reader went looking at an image that was fine.
        lines.push(
            "A container on this host cannot reach the network, while the host itself reaches \
             the same address — so this is the host's own networking, not the image build and \
             not the link. The hop table below shows which hop failed; a reject route on the \
             container bridge, or a tunnel interface holding a default route, is the usual \
             cause."
                .to_string(),
        );
        lines.push(format!(
            "The worker cannot repair this itself: the routing is host state a non-root process \
             cannot change. The host is parked for {backoff}s at a time and will keep \
             re-probing, but it claims nothing until a person clears the route."
        ));
        lines.push(format!(
            "Fleet capacity: this host is unavailable — reason: {}.",
            text(input, "unavailableReason").unwrap_or("container_egress_blocked")
        ));
        if let Some(line) = text(input, "capacityLine").filter(|line| !line.is_empty()) {
            lines.push(line.to_string());
        }
    }
    // The launcher's log tail is the report's last section, appended by the
    // caller: it is unbounded and unredacted, so it never travels in a
    // request, which is one command-line argument.
    json::object([
        ("exitCode", Value::Number(exit_status)),
        ("repo", Value::from(text(input, "repo").unwrap_or(""))),
        (
            "issueNumber",
            Value::Number(number(input, "issueNumber").unwrap_or(0.0)),
        ),
        ("logTail", Value::from(lines.join("\n").as_str())),
        ("claudeOutput", Value::from("")),
        (
            "workStage",
            Value::from(format!("container launch — {description}").as_str()),
        ),
        ("workStartTime", Value::Number(0.0)),
        ("plannedShutdown", Value::Bool(false)),
        (
            "dedupMarker",
            Value::from(marker(phase, number(input, "streakStartedAt").unwrap_or(0.0)).as_str()),
        ),
    ])
}

/// The issue the container was working on when it died: the most recently
/// touched `.heartbeat_<owner>_<repo>_<issue>` in the work directory. GitHub
/// owners cannot contain `_`, so the first separator splits owner from repo
/// and the last splits repo from the issue. An unreadable directory is no
/// target, never a failure.
pub fn in_flight_issue(work_dir: &str) -> Option<(String, f64)> {
    if work_dir.is_empty() {
        return None;
    }
    let mut newest: Option<((String, f64), u128)> = None;
    for entry in fs::read_dir(work_dir).ok()?.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let Some(body) = name.to_str().and_then(|n| n.strip_prefix(".heartbeat_")) else {
            continue;
        };
        if !kind.is_file() {
            continue;
        }
        let (Some(first), Some(last)) = (body.find('_'), body.rfind('_')) else {
            continue;
        };
        if last <= first || first == 0 {
            continue;
        }
        let digits = &body[last + 1..];
        let Some(issue) = js_positive_integer(digits) else {
            continue;
        };
        let (owner, repo) = (&body[..first], &body[first + 1..last]);
        if owner.is_empty() || repo.is_empty() {
            continue;
        }
        // `Deno.stat` follows a link, as `metadata` does.
        let Ok(modified) = fs::metadata(entry.path()).and_then(|info| info.modified()) else {
            continue;
        };
        let modified = modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis());
        if newest.as_ref().is_none_or(|(_, seen)| modified > *seen) {
            newest = Some(((format!("{owner}/{repo}"), issue), modified));
        }
    }
    newest.map(|(issue, _)| issue)
}

/// `Number(text)` when it is a positive integer, as the TypeScript read the
/// issue number: surrounding whitespace is ignored, an empty string is 0.
fn js_positive_integer(text: &str) -> Option<f64> {
    let trimmed = crate::host_path::js_trim(text);
    let n = if trimmed.is_empty() {
        0.0
    } else if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        trimmed.parse::<f64>().ok()?
    } else {
        return None;
    };
    (n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0).then_some(n)
}

/// What the channels answered for one attempt.
pub struct Delivery<'a> {
    /// `hook`, `none` or `invalid`: what `callbacks.host_failure` held.
    pub hook_kind: &'a str,
    pub hook_error: Option<&'a str>,
    /// The hook's status, when one was configured and asked.
    pub hook_status: Option<&'a str>,
    /// Why the hook seam itself failed, when it did.
    pub fault: Option<&'a str>,
    pub crash_notified: bool,
    pub crash_reason: Option<&'a str>,
}

/// The settled attempt: the outcome fields the supervisor is told, the
/// streak's escalation state, and the events that record it.
pub struct Settled {
    pub escalated: bool,
    pub reason: Option<String>,
    pub escalation: Escalation,
    pub events: Vec<Event>,
}

/// One attempt the plan sent: the streak's previous escalation, the plan's
/// kind, what it had delivered and carried, and the failure it reports.
#[derive(Clone, Copy)]
pub struct Attempt<'a> {
    pub previous: Option<&'a Escalation>,
    pub plan_kind: &'a str,
    pub delivered: f64,
    pub carried: Option<&'a Pending>,
    pub phase: &'a str,
    pub decision: &'a State,
    pub threshold: f64,
}

/// Settle one attempt of `plan`. The hook's status alone decides whether
/// anyone was told when a hook is configured (#2108); without one the crash
/// channel's answer stands. A delivery that did not land is queued for the
/// next cycle, except `no_channel` with no hook, where nothing is left to
/// try. An attempt that runs out of retries is recorded once as lost.
pub fn settle(attempt: &Attempt, delivery: &Delivery, now: f64) -> Settled {
    let Attempt {
        previous,
        plan_kind,
        delivered,
        carried,
        phase,
        decision,
        threshold,
    } = *attempt;
    let crash_channel = if delivery.crash_notified {
        "delivered".to_string()
    } else {
        delivery.crash_reason.unwrap_or("unknown").to_string()
    };
    let hooked = delivery.hook_kind == "hook";
    let (hook_status, notified, reason) = if hooked {
        let status = delivery.hook_status.unwrap_or("spawn_failed");
        let notified = status == "ok";
        let reason = (!notified).then(|| match delivery.fault {
            Some(fault) => format!("hook_{status}: {fault}"),
            None => format!("hook_{status}"),
        });
        (status.to_string(), notified, reason)
    } else {
        let status = if delivery.hook_kind == "invalid" {
            "config_invalid"
        } else {
            "no_hook_configured"
        };
        let notified = delivery.crash_notified;
        let reason = (!notified)
            .then(|| delivery.crash_reason.map(str::to_string))
            .flatten();
        (status.to_string(), notified, reason)
    };
    let nothing_left_to_try = !hooked && !notified && reason.as_deref() == Some("no_channel");
    let carried_attempts = carried.map_or(0.0, |p| p.attempts);
    let mut pending = (!notified && !nothing_left_to_try).then(|| Pending {
        attempts: carried_attempts + 1.0,
        last_reason: reason.clone().unwrap_or_else(|| "unknown".to_string()),
        first_attempted_at: carried.map_or(now, |p| p.first_attempted_at),
        reported: carried.is_some_and(|p| p.reported),
    });
    let delivered_now = delivered + if notified { 1.0 } else { 0.0 };
    let last_notified_at = if notified {
        now
    } else if plan_kind == "crossing" {
        0.0
    } else {
        previous.map_or(0.0, |p| p.last_notified_at)
    };

    let channel = if hooked {
        "callbacks.host_failure"
    } else {
        "the crash channel"
    };
    let failures = num(decision.consecutive_failures);
    let attempts = pending.as_ref().map_or(0.0, |p| p.attempts);
    let event_reason = if notified {
        if plan_kind == "crossing" {
            format!(
                "reported the {phase} failure through {channel} after {failures} consecutive \
                 failures"
            )
        } else {
            format!(
                "updated the {phase} report through {channel} (update {}) at {failures} \
                 consecutive failures",
                num(delivered_now)
            )
        }
    } else if nothing_left_to_try {
        format!(
            "no channel for the {phase} failure ({hook_status}, crash channel {crash_channel}) — \
             recorded here and re-notified on the streak's own schedule"
        )
    } else {
        format!(
            "escalation for {phase} not sent ({}) — queued for retry (attempt {} of {})",
            reason.as_deref().unwrap_or("unknown"),
            num(attempts),
            num(ESCALATION_MAX_ATTEMPTS)
        )
    };
    let mut details = vec![
        ("phase".to_string(), Value::from(phase)),
        (
            "consecutiveFailures".to_string(),
            Value::Number(decision.consecutive_failures),
        ),
        ("threshold".to_string(), Value::Number(threshold)),
        ("hookStatus".to_string(), Value::from(hook_status.as_str())),
    ];
    // A malformed `callbacks` block is never repaired here, so the message an
    // operator needs is carried rather than swallowed.
    if delivery.hook_kind == "invalid" {
        details.push((
            "hookError".to_string(),
            delivery.hook_error.map_or(Value::Null, Value::from),
        ));
    }
    details.extend([
        (
            "crashChannel".to_string(),
            Value::from(crash_channel.as_str()),
        ),
        (
            "reason".to_string(),
            reason.as_deref().map_or(Value::Null, Value::from),
        ),
        (
            "streakStartedAt".to_string(),
            Value::Number(decision.streak_started_at),
        ),
        ("escalationKind".to_string(), Value::from(plan_kind)),
        ("delivered".to_string(), Value::Number(delivered_now)),
        ("pendingAttempts".to_string(), Value::Number(attempts)),
    ]);
    let mut events = vec![Event {
        module: MODULE,
        action: "escalated",
        reason: event_reason,
        result: if notified { "ok" } else { "skipped" },
        details: Value::Object(details),
    }];

    if let Some(lost) = pending
        .as_mut()
        .filter(|p| p.attempts >= ESCALATION_MAX_ATTEMPTS && !p.reported)
    {
        lost.reported = true;
        events.push(Event {
            module: MODULE,
            action: "escalation_lost",
            reason: format!(
                "{phase} escalation undeliverable after {} attempts ({}) — the operator has not \
                 been told about this outage",
                num(lost.attempts),
                lost.last_reason
            ),
            result: "failed",
            details: json::object([
                ("phase", Value::from(phase)),
                ("streakStartedAt", Value::Number(decision.streak_started_at)),
                ("attempts", Value::Number(lost.attempts)),
                ("reason", Value::from(lost.last_reason.as_str())),
                (
                    "consecutiveFailures",
                    Value::Number(decision.consecutive_failures),
                ),
            ]),
        });
    }

    Settled {
        escalated: notified,
        reason,
        escalation: Escalation {
            phase: phase.to_string(),
            streak_started_at: decision.streak_started_at,
            delivered: delivered_now,
            last_notified_at,
            last_attempt_at: now,
            pending,
        },
        events,
    }
}

/// The `settle-escalation` step: settle, write the events, and persist the
/// streak's escalation with the state, so the dedup keeps its memory.
pub fn settle_step(
    work_dir: &str,
    previous: &State,
    decision: &Value,
    mut state: State,
    delivery: &Delivery,
    now: f64,
    warn: &mut dyn FnMut(String),
) -> Result<Value, String> {
    let phase = text(decision, "phase").ok_or("decision.phase is required for an escalation")?;
    let threshold = number(decision, "threshold").unwrap_or(f64::NAN);
    let plan = plan_escalation(
        previous.escalation.as_ref(),
        decision.get("escalate") == Some(&Value::Bool(true)),
        Some(phase),
        state.streak_started_at,
        now,
    );
    let Plan::Send {
        kind,
        delivered,
        pending,
    } = plan
    else {
        return Err("settle-escalation needs a plan that sends".to_string());
    };
    let attempt = Attempt {
        previous: previous.escalation.as_ref(),
        plan_kind: kind,
        delivered,
        carried: pending.as_ref(),
        phase,
        decision: &state,
        threshold,
    };
    let settled = settle(&attempt, delivery, now);
    for event in &settled.events {
        self_heal_events::emit(work_dir, event, warn);
    }
    let answer = json::object([
        ("escalated", Value::Bool(settled.escalated)),
        (
            "escalationReason",
            settled.reason.as_deref().map_or(Value::Null, Value::from),
        ),
        (
            "escalationsDelivered",
            Value::Number(settled.escalation.delivered),
        ),
        (
            "escalationPendingAttempts",
            Value::Number(
                settled
                    .escalation
                    .pending
                    .as_ref()
                    .map_or(0.0, |p| p.attempts),
            ),
        ),
    ]);
    state.escalation = Some(settled.escalation);
    if let Err(error) = persist_state(work_dir, &state) {
        warn(format!("[container-restart] {error}"));
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(failures: f64, started: f64) -> State {
        State {
            consecutive_failures: failures,
            streak_started_at: started,
            ..State::empty(started)
        }
    }

    fn delivery<'a>(hook_kind: &'a str, hook_status: Option<&'a str>) -> Delivery<'a> {
        Delivery {
            hook_kind,
            hook_error: None,
            hook_status,
            fault: None,
            crash_notified: false,
            crash_reason: Some("no_channel"),
        }
    }

    fn attempt<'a>(decision: &'a State, carried: Option<&'a Pending>) -> Attempt<'a> {
        Attempt {
            previous: None,
            plan_kind: "crossing",
            delivered: 0.0,
            carried,
            phase: "worker_run",
            decision,
            threshold: 3.0,
        }
    }

    #[test]
    fn the_marker_names_the_phase_and_the_floored_start() {
        assert_eq!(
            marker("worker_run", 1000.7),
            "<!-- VIBE_CONTAINER_ESCALATION:worker_run:1000 -->"
        );
        assert_eq!(
            marker("image_build", -5.0),
            "<!-- VIBE_CONTAINER_ESCALATION:image_build:0 -->"
        );
        assert_eq!(
            marker("worker_run", f64::NAN),
            "<!-- VIBE_CONTAINER_ESCALATION:worker_run:NaN -->"
        );
    }

    #[test]
    fn a_hook_that_answers_ok_is_a_delivery() {
        let decision = state(3.0, 100.0);
        let settled = settle(
            &attempt(&decision, None),
            &delivery("hook", Some("ok")),
            200.0,
        );
        assert!(settled.escalated);
        assert_eq!(settled.reason, None);
        assert_eq!(settled.escalation.delivered, 1.0);
        assert_eq!(settled.escalation.last_notified_at, 200.0);
        assert_eq!(settled.escalation.pending, None);
        assert_eq!(settled.events.len(), 1);
        assert_eq!(settled.events[0].result, "ok");
        assert!(settled.events[0].reason.contains("callbacks.host_failure"));
    }

    #[test]
    fn a_hook_seam_fault_is_queued_with_its_message() {
        let decision = state(3.0, 100.0);
        let mut failed = delivery("hook", Some("spawn_failed"));
        failed.fault = Some("boom");
        let settled = settle(&attempt(&decision, None), &failed, 200.0);
        assert!(!settled.escalated);
        assert_eq!(settled.reason.as_deref(), Some("hook_spawn_failed: boom"));
        let pending = settled.escalation.pending.expect("queued for retry");
        assert_eq!(pending.attempts, 1.0);
        assert_eq!(pending.first_attempted_at, 200.0);
        assert_eq!(settled.events[0].result, "skipped");
    }

    #[test]
    fn no_channel_without_a_hook_is_not_retried() {
        let decision = state(3.0, 100.0);
        let settled = settle(&attempt(&decision, None), &delivery("none", None), 200.0);
        assert!(!settled.escalated);
        assert_eq!(settled.reason.as_deref(), Some("no_channel"));
        assert_eq!(settled.escalation.pending, None);
        assert!(settled.events[0].reason.starts_with("no channel"));
    }

    #[test]
    fn the_last_retry_is_recorded_once_as_lost() {
        let decision = state(9.0, 100.0);
        let carried = Pending {
            attempts: ESCALATION_MAX_ATTEMPTS - 1.0,
            last_reason: "hook_timeout".to_string(),
            first_attempted_at: 150.0,
            reported: false,
        };
        let settled = settle(
            &attempt(&decision, Some(&carried)),
            &delivery("hook", Some("timeout")),
            300.0,
        );
        let pending = settled.escalation.pending.expect("still pending");
        assert_eq!(pending.attempts, ESCALATION_MAX_ATTEMPTS);
        assert!(pending.reported);
        assert_eq!(pending.first_attempted_at, 150.0);
        assert_eq!(settled.events.len(), 2);
        assert_eq!(settled.events[1].action, "escalation_lost");

        // Already reported: no second lost event.
        let again = settle(
            &attempt(&decision, Some(&pending)),
            &delivery("hook", Some("timeout")),
            400.0,
        );
        assert_eq!(again.events.len(), 1);
    }

    #[test]
    fn the_newest_heartbeat_names_the_in_flight_issue() {
        let dir =
            std::env::temp_dir().join(format!("vc-escalation-{}-{}", std::process::id(), line!()));
        fs::create_dir_all(&dir).unwrap();
        let old = dir.join(".heartbeat_acme_old_repo_7");
        fs::write(&old, "").unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(past)
            .unwrap();
        fs::write(dir.join(".heartbeat_acme_new_repo_42"), "").unwrap();
        fs::write(dir.join(".heartbeat_acme_bad_x"), "").unwrap();
        let found = in_flight_issue(dir.to_str().unwrap());
        assert_eq!(found, Some(("acme/new_repo".to_string(), 42.0)));
        assert_eq!(in_flight_issue(""), None);
        assert_eq!(in_flight_issue("/nonexistent/vc-escalation"), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_params_carry_the_marker_and_the_undelivered_note() {
        let input = json::parse(
            r#"{"phase":"worker_run","phaseDescription":"the worker run","exitStatus":17,
            "consecutiveFailures":54,"backoffSeconds":1800,"threshold":3,
            "streakStartedAt":1000,"priorEscalations":2,
            "undelivered":{"attempts":3,"reason":"rate_limited"}}"#,
        )
        .unwrap();
        let out = params(&input).compact();
        assert!(out.contains("VIBE_CONTAINER_ESCALATION:worker_run:1000"));
        assert!(out.contains("rate_limited"));
        assert!(out.contains("54"));
    }
}
