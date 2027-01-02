//! One launcher outcome, recorded (Issue #6675, the first half of #6592): the
//! `record` step of `vibecoder container-restart-backoff`.
//!
//! The steps were already this program's: the classification, the decision
//! and its state file (#6580), the outcome's events (#6589), the escalation's
//! books (#6590) and its channels' host sides (#6591). This is the flow that
//! joins them, which `recordContainerRestartOutcome` in
//! `worker/deno/lib/container_restart_backoff.ts` used to run one step at a
//! time.
//!
//! Two answers are still TypeScript's, because they go through the worker's
//! own code: the crash report's comment on the issue in flight, which goes
//! through the worker's `gh` chokepoint (#6677), and whether another pool
//! token has budget (#6678). They are asked of `mod.ts
//! container-restart-helper`, one JSON request on its stdin and one JSON
//! answer on its last stdout line. A helper that cannot answer never fails
//! the outcome: the pool answers "no other token" and the comment "not
//! posted". The rest of the crash channel (its cooldown and the webhook) and
//! slot accounting's line for a parked host are this program's.
//!
//! Telemetry and escalation failures never change the returned backoff: the
//! supervisor must keep supervising even when it cannot report.

use std::time::Duration;

use crate::container_restart_backoff::{
    self as backoff, Kind, LAUNCH_LOG_TAIL_LINES, Outcome, Plan, QuotaPause,
};
use crate::json::{self, Value};
use crate::{
    crash_notification, hook_redaction, host_failure_hook, restart_escalation,
    restart_outcome_events, self_heal_events, start_process,
};

/// What the run prints when every attempt at its first GitHub call failed on
/// the network (#949): `NETWORK_UNAVAILABLE_MARKER` in
/// `worker/deno/lib/github_user_resolution.ts`, which the run prints. A test
/// holds the two equal.
pub const NETWORK_UNAVAILABLE_MARKER: &str = "VIBE-NETWORK-UNAVAILABLE";

/// Why a parked host cannot run (#997): `HOST_EGRESS_BLOCKED_REASON` in
/// `worker/deno/lib/container_egress_probe.ts`. A test holds the two equal.
pub const HOST_EGRESS_BLOCKED_REASON: &str = "container_egress_blocked";

/// The statuses the worker and its launchers exit with deliberately, and what
/// each means (#633). Each is a TypeScript constant the worker exits with; a
/// test holds the two equal.
pub const KNOWN_WORKER_STATUSES: &[(f64, &str)] = &[
    (0.0, "a clean run"),
    (
        1.0,
        "a bootstrap, config or loop failure the worker reported itself",
    ),
    // QUOTA_PAUSE_EXIT_STATUS
    (75.0, "a deliberate quota pause"),
    // BUILD_NOT_HEALABLE_STATUS
    (3.0, "an image build the heal path could not repair"),
    // ANOTHER_WORKER_RUNNING_STATUS
    (4.0, "another worker already running"),
    // EXTENSION_START_ABORT_EXIT_STATUS (#981): the container's entrypoint
    // aborted the sandbox start rather than hand over half an environment.
    (
        76.0,
        "the deployment's extension start script aborting the sandbox start",
    ),
    // HOST_EGRESS_BLOCKED_EXIT_STATUS (#997): the launcher parks itself.
    (
        88.0,
        "a host parked because its containers cannot reach the network",
    ),
    // TOOLCHAIN_SELFCHECK_EXIT_STATUS (#1956)
    (
        89.0,
        "an image that failed its own toolchain self-check before claiming",
    ),
    // ROOT_FS_FAULT_EXIT_STATUS (#3179)
    (
        74.0,
        "a container root filesystem that went read-only or I/O-faulted (a host fault; the next \
         launch gets a fresh container)",
    ),
    // EGRESS_SELFCHECK_EXIT_STATUS (#4048)
    (
        90.0,
        "an egress self-check that did not prove the network policy before claiming",
    ),
];

/// Whether the launch died because GitHub was unreachable (#949): not a host
/// fault, so the outcome does not climb the failure ladder.
pub fn network_unavailable(log_tail: Option<&str>) -> bool {
    log_tail.is_some_and(|tail| tail.contains(NETWORK_UNAVAILABLE_MARKER))
}

/// The human name of a failure phase, as the escalation names it.
pub fn describe_failure_phase(phase: &str) -> &'static str {
    match phase {
        "runtime_detection" => "container runtime detection",
        "container_egress" => "container egress (host networking)",
        "image_build" => "container image build",
        "volume_init" => "work volume preparation",
        "container_start" => "container start",
        _ => "worker run",
    }
}

/// One line naming where an exit status must have come from (#633). The
/// point is to rule things out: a status the worker never produces did not
/// come from worker code.
pub fn explain_exit_status(status: f64) -> String {
    let show = |n: f64| {
        if n.is_finite() && n.fract() == 0.0 {
            format!("{n:.0}")
        } else {
            format!("{n}")
        }
    };
    if let Some((_, described)) = KNOWN_WORKER_STATUSES
        .iter()
        .find(|(known, _)| *known == status)
    {
        return format!(
            "Exit status {} is one the worker produces deliberately: {described}.",
            show(status)
        );
    }
    let mut statuses: Vec<f64> = KNOWN_WORKER_STATUSES.iter().map(|(n, _)| *n).collect();
    statuses.sort_by(f64::total_cmp);
    let list: Vec<String> = statuses.into_iter().map(show).collect();
    format!(
        "Exit status {} is NOT one the worker produces (it returns {}), so it came from the \
         container runtime client or the container itself — not from worker code. Look at the \
         runtime and the launch, not at the worker's error handling.",
        show(status),
        list.join(", ")
    )
}

/// The crash report for an escalation (#633, #6590): the program's report
/// with the phase named, the exit status explained, and the launcher's log
/// tail as its last section.
pub fn escalation_report(facts: &Value, log_tail: Option<&str>) -> Value {
    let phase = text(facts, "phase").unwrap_or("");
    let exit_status = match facts.get("exitStatus") {
        Some(Value::Number(n)) => *n,
        _ => f64::NAN,
    };
    let Value::Object(entries) = facts else {
        return restart_escalation::params(facts);
    };
    let mut input = entries.clone();
    input.extend([
        (
            "phaseDescription".to_string(),
            Value::from(describe_failure_phase(phase)),
        ),
        (
            "exitExplanation".to_string(),
            Value::from(explain_exit_status(exit_status).as_str()),
        ),
        (
            "unavailableReason".to_string(),
            Value::from(HOST_EGRESS_BLOCKED_REASON),
        ),
    ]);
    let mut params = restart_escalation::params(&Value::Object(input));
    if let Some(tail) = log_tail.filter(|tail| !tail.is_empty())
        && let Value::Object(entries) = &mut params
        && let Some((_, Value::String(report))) = entries.iter_mut().find(|(k, _)| k == "logTail")
    {
        report.push_str("\n\n");
        report.push_str(tail);
    }
    params
}

/// How the helper is started: `<deno> run <permissions> <entry> <args...>
/// --step <step>`, with Deno's own directory first on PATH.
struct Helper<'a> {
    deno: &'a str,
    lock: &'a str,
    entry: &'a str,
    args: Vec<&'a str>,
    /// How long one answer may take: the caller's, since the caller's budget
    /// for the whole record has to cover it.
    limit: Duration,
}

impl<'a> Helper<'a> {
    fn from_request(value: Option<&'a Value>) -> Option<Helper<'a>> {
        let value = value.filter(|v| matches!(v, Value::Object(_)))?;
        let deno = text(value, "deno")?;
        let args = match value.get("args") {
            Some(Value::Array(args)) => args
                .iter()
                .filter_map(|arg| match arg {
                    Value::String(arg) => Some(arg.as_str()),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        let limit = number(value, "timeoutSeconds").filter(|s| s.is_finite() && *s >= 1.0)?;
        Some(Helper {
            deno,
            lock: text(value, "lock")?,
            entry: text(value, "entry")?,
            args,
            limit: Duration::from_secs(limit as u64),
        })
    }

    /// One answer, or why there is none.
    fn ask(&self, step: &str, request: &Value) -> Result<Value, String> {
        let path = std::path::Path::new(self.deno);
        let dir = path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .ok_or_else(|| format!("the helper's Deno {:?} is not a path", self.deno))?;
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        let joined = std::env::join_paths(paths).map_err(|error| error.to_string())?;
        let overrides = [("PATH".to_string(), joined.to_string_lossy().into_owned())];
        let lock = format!("--lock={}", self.lock);
        let mut args = vec![
            "run",
            "--quiet",
            "--frozen",
            lock.as_str(),
            "--allow-env",
            "--allow-read",
            "--allow-write",
            "--allow-run",
            "--allow-net",
            "--allow-sys=hostname",
            self.entry,
        ];
        args.extend(&self.args);
        args.extend(["--step", step]);
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        let captured = start_process::capture_input(
            "deno-helper",
            "deno",
            &args,
            self.limit,
            &cwd,
            &overrides,
            start_process::CLIENT,
            request.compact().into_bytes(),
        )
        .map_err(|error| error.to_string())?;
        let stderr = String::from_utf8_lossy(&captured.stderr);
        let said = stderr.trim();
        match captured.finished {
            start_process::Finished::Exited(0) => {}
            start_process::Finished::Exited(code) => {
                return Err(format!("the helper's {step} exited {code}: {said}"));
            }
            start_process::Finished::TimedOut => {
                return Err(format!(
                    "the helper's {step} did not answer within {}s",
                    self.limit.as_secs()
                ));
            }
        }
        let stdout = String::from_utf8_lossy(&captured.stdout);
        let last = stdout.lines().rev().find(|line| !line.trim().is_empty());
        last.and_then(|line| json::parse_at(line).ok())
            .ok_or_else(|| format!("the helper's {step} printed no JSON answer"))
    }
}

/// Slot accounting's line for a host that cannot run containers at all
/// (#997): `parkedHostCapacity` and `formatSlotUtilisation` in
/// `worker/deno/lib/slot_idle_accounting.ts`, which write the run's own line.
/// The whole of the host's capacity is unavailable for the park, with the
/// reason. A TypeScript test pins the two lines together.
pub fn parked_capacity(host: Option<&str>, slots: f64, parked_seconds: f64, reason: &str) -> Value {
    let slots = if slots.is_nan() {
        1.0
    } else {
        slots.floor().max(1.0)
    };
    let wall = if parked_seconds.is_nan() {
        0.0
    } else {
        parked_seconds.floor().max(0.0)
    };
    let available = slots * wall;
    let n = json::js_number;
    // `(part / whole * 100).toFixed(1)`, or "0.0" with nothing available.
    let pct = |part: f64| {
        if available > 0.0 {
            format!("{:.1}", part / available * 100.0)
        } else {
            "0.0".to_string()
        }
    };
    let mut fields = vec!["slot-utilisation:".to_string()];
    if let Some(host) = host.filter(|host| !host.is_empty()) {
        fields.push(format!("host={host}"));
    }
    fields.extend([
        format!("slots={}", n(slots)),
        format!("wall={}s", n(wall)),
        format!("available={}s", n(available)),
        "occupied=0s".to_string(),
        format!("occupied_pct={}", pct(0.0)),
        "idle=0s".to_string(),
        format!("idle_pct={}", pct(0.0)),
        "blocked=0s".to_string(),
        "unstaffed=0s".to_string(),
        "occupied_by_slot=none".to_string(),
        "idle_by_slot=none".to_string(),
        "blocked_by_reason=none".to_string(),
        "blocked_stops=none".to_string(),
        format!("unavailable={}s", n(available)),
        format!("unavailable_pct={}", pct(available)),
        format!("unavailable_reason={reason}"),
    ]);
    json::object([
        ("line", Value::String(fields.join(" "))),
        ("slots", Value::Number(slots)),
        ("unavailableSlotSeconds", Value::Number(available)),
        ("reason", Value::from(reason)),
    ])
}

/// `signalNameFromExitCode`: the signal a `128 + n` exit names, or
/// `signal <n>` for one without a common name.
fn signal_name(exit_code: f64) -> String {
    if exit_code <= 128.0 {
        return String::new();
    }
    let signal = exit_code - 128.0;
    let name = match signal {
        1.0 => "SIGHUP",
        2.0 => "SIGINT",
        3.0 => "SIGQUIT",
        6.0 => "SIGABRT",
        9.0 => "SIGKILL",
        11.0 => "SIGSEGV",
        13.0 => "SIGPIPE",
        14.0 => "SIGALRM",
        15.0 => "SIGTERM",
        _ => return format!("signal {}", json::js_number(signal)),
    };
    name.to_string()
}

/// The webhook's body, as `notifyCrashViaWebhook` wrote it.
fn webhook_body(config: &Value, params: &Value, now: f64) -> String {
    let exit_code = number(params, "exitCode").unwrap_or(f64::NAN);
    let repo = text(params, "repo").filter(|repo| !repo.is_empty());
    let issue = number(params, "issueNumber").filter(|n| *n != 0.0 && !n.is_nan());
    let mut body = vec![
        (
            "worker_id",
            Value::from(
                text(config, "workerName")
                    .filter(|w| !w.is_empty())
                    .unwrap_or("unknown"),
            ),
        ),
        ("exit_code", Value::Number(exit_code)),
        ("signal", Value::String(signal_name(exit_code))),
        (
            "timestamp",
            Value::from(self_heal_events::iso_timestamp((now * 1000.0) as i64).as_str()),
        ),
        (
            "last_activity",
            Value::String(match (repo, issue) {
                (Some(repo), Some(issue)) => {
                    format!("issue #{} in {repo}", json::js_number(issue))
                }
                _ => "none".to_string(),
            }),
        ),
    ];
    // As `JSON.stringify` left an absent repo out.
    if let Some(repo) = text(params, "repo") {
        body.push(("repo", Value::from(repo)));
    }
    body.push((
        "issue",
        Value::String(issue.map(json::js_number).unwrap_or_default()),
    ));
    json::object_of(body).compact()
}

/// What the crash channel is given for one report.
struct CrashChannel<'a> {
    work_dir: &'a str,
    /// The command's `CrashNotificationConfig`.
    config: &'a Value,
    /// The report: `CrashNotificationParams`.
    params: &'a Value,
    helper: Option<&'a Helper<'a>>,
    /// `WEBHOOK_TIMEOUT_SECONDS` in `crash_notification.ts`, which owns it.
    webhook_timeout: Option<f64>,
    now: f64,
}

/// The crash channel (`sendCrashNotification` in
/// `worker/deno/lib/crash_notification.ts`, which the worker's own crash
/// path still sends through): the rate limit, a comment on the issue in
/// flight, the webhook, and the cooldown record. The comment goes through the
/// worker's `gh` chokepoint, so it is asked of the helper (#6677). Answers
/// whether anything reached a person, and why not when nothing did.
fn crash_channel(channel: &CrashChannel, warn: &mut dyn FnMut(String)) -> (bool, Option<String>) {
    let CrashChannel {
        config,
        params,
        now,
        ..
    } = *channel;
    let exit_code = number(params, "exitCode").unwrap_or(f64::NAN);
    if exit_code == 0.0 || params.get("plannedShutdown") == Some(&Value::Bool(true)) {
        return (false, Some("clean_exit".to_string()));
    }
    let state_dir = text(config, "stateDir").unwrap_or("");
    let cooldown = number(config, "cooldownSeconds").unwrap_or(f64::NAN);
    if crash_notification::rate_limited(state_dir, cooldown, now, warn) {
        return (false, Some("rate_limited".to_string()));
    }

    let repo = text(params, "repo").filter(|repo| !repo.is_empty());
    let issue = number(params, "issueNumber").filter(|n| *n != 0.0 && !n.is_nan());
    // Nothing is posted without an issue in flight, and the caller is told
    // so (#556).
    let commented = match (repo, issue, channel.helper) {
        (Some(_), Some(_), Some(helper)) => {
            let question = json::object([
                ("workDir", Value::from(channel.work_dir)),
                ("config", config.clone()),
                ("params", params.clone()),
            ]);
            match helper.ask("issue-comment", &question) {
                Ok(answer) => answer.get("delivered") == Some(&Value::Bool(true)),
                Err(error) => {
                    warn(format!(
                        "[container-restart] the crash report's issue comment went unanswered: \
                         {error}"
                    ));
                    false
                }
            }
        }
        _ => false,
    };

    let mut unreachable = None;
    let mut hooked = false;
    if let Some(url) = text(config, "webhookUrl").filter(|url| !url.is_empty()) {
        let sent = match channel
            .webhook_timeout
            .filter(|s| s.is_finite() && *s > 0.0)
        {
            Some(timeout) => {
                crash_notification::webhook(url, &webhook_body(config, params, now), timeout)
            }
            None => json::object([
                ("delivered", Value::Bool(false)),
                (
                    "error",
                    Value::from("no time limit was given for the webhook"),
                ),
            ]),
        };
        hooked = sent.get("delivered") == Some(&Value::Bool(true));
        if !hooked {
            let reason = text(&sent, "error").unwrap_or("unknown").to_string();
            warn(format!("[crash-notification] {reason}"));
            unreachable = Some(reason);
        }
    }

    if !commented && !hooked {
        // No cooldown either: nothing was said, so the next attempt must not
        // be rate-limited against a report that never happened. A configured
        // webhook that could not be reached is somewhere to say it (#6591).
        return (
            false,
            Some(match unreachable {
                Some(reason) => format!("webhook_unreachable: {reason}"),
                None => "no_channel".to_string(),
            }),
        );
    }
    // A record that fails means the next crash is NOT rate-limited, so it is
    // said rather than discarded (#515).
    let recorded = crash_notification::record_sent(state_dir, now);
    if recorded.get("ok") != Some(&Value::Bool(true)) {
        warn(format!(
            "[crash-notification] Could not record the rate-limit state in {state_dir}: {} — \
             the next crash notification will not be rate-limited",
            text(&recorded, "error").unwrap_or("unknown")
        ));
    }
    (true, None)
}

/// The `record` step: the outcome the supervisor is told, as
/// `ContainerRestartOutcome` reads it.
pub fn record(request: &Value, warn: &mut dyn FnMut(String)) -> Result<Value, String> {
    let now = match request.get("nowSeconds") {
        Some(Value::Number(n)) if n.is_finite() => *n,
        _ => (now_ms() / 1000.0).floor(),
    };
    let exit_status = match request.get("exitStatus") {
        Some(Value::Number(n)) if n.is_finite() => *n,
        _ => return Err("record requires a numeric exitStatus".to_string()),
    };
    let work_dir = text(request, "workDir").unwrap_or("");
    let config = backoff::resolve_config(request.get("config"));
    let helper = Helper::from_request(request.get("helper"));
    let host_id = text(request, "hostId").filter(|host| !host.is_empty());
    let object = |key: &str| request.get(key).filter(|v| matches!(v, Value::Object(_)));
    let quota_json = object("quotaPause");
    let quota_pause = QuotaPause::from_request(quota_json);
    let terminated = object("terminated");

    // The launcher's own log (#633), read here: it is unbounded and
    // unredacted, so it never travels in a request.
    let log_tail = text(request, "launchLog")
        .filter(|path| !path.is_empty())
        .map(|path| backoff::launch_log_tail(path, LAUNCH_LOG_TAIL_LINES));
    let network_unavailable = network_unavailable(log_tail.as_deref());

    let previous = backoff::load_state(work_dir, now, warn);

    // Only a quota pause can be shortened by another token, so nothing else
    // pays for the question (#919). A reselection pause (#5973) already takes
    // the base cadence, and the next launch plan re-probes the pool live.
    let kind = backoff::classify(
        exit_status,
        quota_pause.is_some(),
        network_unavailable,
        terminated.is_some(),
    );
    let mut another_token_has_budget = false;
    // A pause that names its spent label ends only so the next plan reselects;
    // any other — a marker naming none, or the bare status — asks the pool.
    if kind == Kind::QuotaPause
        && quota_pause
            .as_ref()
            .is_none_or(|pause| pause.spent_credential.is_none())
        && let Some(helper) = &helper
    {
        let question = json::object([(
            "credentialDir",
            Value::from(text(request, "credentialDir").unwrap_or("")),
        )]);
        another_token_has_budget = match helper.ask("pool-budget", &question) {
            Ok(answer) => answer.get("anotherTokenHasBudget") == Some(&Value::Bool(true)),
            Err(error) => {
                // An unshortened pause is what this host has always done.
                warn(format!(
                    "[container-restart] the pool-budget question went unanswered: {error}"
                ));
                false
            }
        };
    }

    let decision = backoff::decide(
        &previous,
        &Outcome {
            exit_status,
            marker: text(request, "phaseMarker"),
            quota_pause: quota_pause.as_ref(),
            network_unavailable,
            terminated: terminated.is_some(),
            another_token_has_budget,
        },
        &config,
        now,
    );
    if let Err(error) = backoff::persist_state(work_dir, &decision.state) {
        // Without the state file the backoff silently resets to the base
        // sleep on every failure: the restart storm this guards against.
        warn(format!("[container-restart] {error}"));
    }

    let mut outcome = vec![
        ("kind".to_string(), Value::from(decision.kind.name())),
        (
            "phase".to_string(),
            decision.phase.map_or(Value::Null, Value::from),
        ),
        (
            "consecutiveFailures".to_string(),
            Value::Number(decision.state.consecutive_failures),
        ),
        (
            "backoffSeconds".to_string(),
            Value::Number(decision.backoff_seconds),
        ),
        ("recovered".to_string(), Value::Bool(decision.recovered)),
        ("escalated".to_string(), Value::Bool(false)),
        ("escalationReason".to_string(), Value::Null),
        (
            "escalationsDelivered".to_string(),
            Value::Number(
                decision
                    .state
                    .escalation
                    .as_ref()
                    .map_or(0.0, |e| e.delivered),
            ),
        ),
        (
            "escalationPendingAttempts".to_string(),
            Value::Number(
                decision
                    .state
                    .escalation
                    .as_ref()
                    .and_then(|e| e.pending.as_ref())
                    .map_or(0.0, |p| p.attempts),
            ),
        ),
    ];
    let set = |outcome: &mut Vec<(String, Value)>, key: &str, value: Value| {
        if let Some(entry) = outcome.iter_mut().find(|(name, _)| name == key) {
            entry.1 = value;
        }
    };

    // A parked host's lost capacity is slot accounting's line (#997), so the
    // event and the report quote the line the run's own is written as.
    let parked_capacity = (decision.phase == Some("container_egress")).then(|| {
        parked_capacity(
            host_id,
            match request.get("slots") {
                Some(Value::Number(n)) if n.is_finite() => *n,
                _ => 1.0,
            },
            decision.backoff_seconds,
            HOST_EGRESS_BLOCKED_REASON,
        )
    });

    let phase_description = decision.phase.map(describe_failure_phase);
    let (escalation_follows, capacity_line) = restart_outcome_events::record(
        &restart_outcome_events::Outcome {
            work_dir,
            previous: &previous,
            state: &decision.state,
            kind: decision.kind.name(),
            phase: decision.phase,
            backoff_seconds: decision.backoff_seconds,
            recovered: decision.recovered,
            exit_status,
            now_seconds: now,
            terminated: terminated.map(|marker| text(marker, "signal")),
            quota_pause: quota_json,
            host_id,
            phase_description,
            parked_capacity: parked_capacity.as_ref(),
        },
        warn,
    );
    let capacity_line = capacity_line.map(str::to_string);
    let Some(phase) = decision.phase.filter(|_| escalation_follows) else {
        return Ok(Value::Object(outcome));
    };

    // #343: an ongoing streak is one incident. The plan decides whether this
    // failure is its first report, a scheduled update, a retry of one the
    // channel refused, or the 51st cycle of something already reported.
    let plan = backoff::plan_escalation(
        previous.escalation.as_ref(),
        decision.escalate,
        Some(phase),
        decision.state.streak_started_at,
        now,
    );
    let Plan::Send {
        kind: plan_kind,
        delivered,
        pending,
    } = plan
    else {
        if matches!(plan, Plan::Suppressed { .. }) {
            // No event: one per cycle would be the same flood in another log.
            set(
                &mut outcome,
                "escalationReason",
                Value::from("suppressed_same_streak"),
            );
        }
        return Ok(Value::Object(outcome));
    };

    let target = match text(request, "repo").filter(|repo| !repo.is_empty()) {
        Some(repo) => Some((
            repo.to_string(),
            match request.get("issueNumber") {
                Some(Value::Number(n)) if n.is_finite() => *n,
                _ => 0.0,
            },
        )),
        None => restart_escalation::in_flight_issue(work_dir),
    };
    let mut facts = vec![
        ("phase", Value::from(phase)),
        ("exitStatus", Value::Number(exit_status)),
        (
            "consecutiveFailures",
            Value::Number(decision.state.consecutive_failures),
        ),
        ("backoffSeconds", Value::Number(decision.backoff_seconds)),
        ("threshold", Value::Number(decision.threshold)),
        (
            "streakStartedAt",
            Value::Number(decision.state.streak_started_at),
        ),
        ("priorEscalations", Value::Number(delivered)),
    ];
    if let Some((repo, issue)) = &target {
        facts.push(("repo", Value::from(repo.as_str())));
        facts.push(("issueNumber", Value::Number(*issue)));
    }
    if let Some(host) = host_id {
        facts.push(("hostId", Value::from(host)));
    }
    if let Some(line) = &capacity_line {
        facts.push(("capacityLine", Value::from(line.as_str())));
    }
    if let Some(carried) = &pending {
        facts.push((
            "undelivered",
            json::object([
                ("attempts", Value::Number(carried.attempts)),
                ("reason", Value::from(carried.last_reason.as_str())),
            ]),
        ));
    }
    let params = escalation_report(&json::object_of(facts), log_tail.as_deref());

    // The crash channel runs as it always has: a comment on whatever issue
    // was in flight, plus the webhook. Since #2108 it no longer decides
    // whether anyone was told when a hook is configured.
    let empty = Value::Object(Vec::new());
    let (crash_notified, crash_reason) = crash_channel(
        &CrashChannel {
            work_dir,
            config: object("crashConfig").unwrap_or(&empty),
            params: &params,
            helper: helper.as_ref(),
            webhook_timeout: number(request, "webhookTimeoutSeconds"),
            now,
        },
        warn,
    );

    // #2108: the host's own `callbacks.host_failure` hook is the escalation
    // channel. Nothing here reaches GitHub.
    let hook = object("hostFailureHook");
    let hook_kind = hook.and_then(|hook| text(hook, "kind")).unwrap_or("none");
    let mut hook_status = None;
    if hook_kind == "hook"
        && let Some(hook) = hook
    {
        let mut payload = vec![
            ("host", Value::from(host_id.unwrap_or("unknown-host"))),
            ("condition", Value::from("launcher")),
            ("phase", Value::from(phase)),
            (
                "consecutiveFailures",
                Value::Number(decision.state.consecutive_failures),
            ),
            ("lastExitStatus", Value::Number(exit_status)),
            ("backoffSeconds", Value::Number(decision.backoff_seconds)),
            (
                "streakStartedAt",
                Value::from(
                    self_heal_events::iso_timestamp(
                        (decision.state.streak_started_at * 1000.0) as i64,
                    )
                    .as_str(),
                ),
            ),
            (
                "delivery",
                json::object([
                    (
                        "kind",
                        Value::from(if plan_kind == "crossing" {
                            "first"
                        } else {
                            "repeat"
                        }),
                    ),
                    ("count", Value::Number(delivered + 1.0)),
                ]),
            ),
            (
                "attempt",
                Value::Number(pending.as_ref().map_or(0.0, |p| p.attempts) + 1.0),
            ),
        ];
        // Masked before it leaves this process: a hook is an operator's
        // channel, not a trusted vault.
        if let Some(tail) = log_tail.as_deref().filter(|tail| !tail.is_empty()) {
            payload.push((
                "logTail",
                Value::from(hook_redaction::redact(tail).as_str()),
            ));
        }
        let invocation = host_failure_hook::invoke(&json::object([
            ("payload", json::object_of(payload)),
            ("hook", hook.clone()),
            (
                "facts",
                request
                    .get("facts")
                    .cloned()
                    .unwrap_or(Value::Object(Vec::new())),
            ),
        ]));
        hook_status = text(&invocation, "status").map(str::to_string);
        // A hook that could not start says why on its stderr. The reason
        // recorded stays `hook_spawn_failed`, as it always was; the why goes
        // to the operator's stderr.
        if hook_status.as_deref() == Some("spawn_failed")
            && let Some(why) = text(&invocation, "stderr")
                .map(str::trim)
                .filter(|why| !why.is_empty())
        {
            warn(format!(
                "[container-restart] the host failure hook could not start: {why}"
            ));
        }
    }

    // The settlement (#6590): whether anyone was told, the retry queued for
    // one that did not land, and the streak's books, persisted with the state.
    let delivery = restart_escalation::Delivery {
        hook_kind,
        hook_error: hook.and_then(|hook| text(hook, "error")),
        hook_status: hook_status.as_deref(),
        crash_notified,
        crash_reason: crash_reason.as_deref(),
    };
    let settled = restart_escalation::settle_step(
        work_dir,
        &previous,
        &decision.to_json(),
        decision.state.clone(),
        &delivery,
        now,
        warn,
    )?;
    for key in [
        "escalated",
        "escalationReason",
        "escalationsDelivered",
        "escalationPendingAttempts",
    ] {
        if let Some(value) = settled.get(key) {
            set(&mut outcome, key, value.clone());
        }
    }
    Ok(Value::Object(outcome))
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

fn number(value: &Value, key: &str) -> Option<f64> {
    match value.get(key) {
        Some(Value::Number(number)) => Some(*number),
        _ => None,
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "vc-record-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A `deno` that records each request as `request-<step>.json` and
    /// answers with `answer-<step>.json`, exiting with `exit-<step>` if given.
    fn fake_deno(dir: &Path) -> String {
        let deno = dir.join("deno");
        std::fs::write(
            &deno,
            "#!/bin/sh\nd=$(dirname \"$0\")\nfor a; do s=$a; done\n\
             echo \"$*\" > \"$d/args-$s\"\ncat > \"$d/request-$s.json\"\n\
             echo 'a log line first'\ncat \"$d/answer-$s.json\" 2>/dev/null\n\
             if [ -f \"$d/exit-$s\" ]; then exit \"$(cat \"$d/exit-$s\")\"; fi\n",
        )
        .unwrap();
        std::fs::set_permissions(&deno, std::fs::Permissions::from_mode(0o755)).unwrap();
        deno.to_string_lossy().into_owned()
    }

    fn request(dir: &Path, deno: &str, exit_status: f64, extra: Vec<(&str, Value)>) -> Value {
        let mut entries = vec![
            ("workDir", Value::from(dir.to_string_lossy().as_ref())),
            ("exitStatus", Value::Number(exit_status)),
            ("nowSeconds", Value::Number(1_700_000_000.0)),
            ("phaseMarker", Value::from("container_run")),
            ("hostId", Value::from("host-a")),
            (
                "helper",
                json::object([
                    ("deno", Value::from(deno)),
                    ("lock", Value::from("/dev/null")),
                    ("entry", Value::from("/mod.ts")),
                    (
                        "args",
                        Value::Array(vec![Value::from("container-restart-helper")]),
                    ),
                    ("timeoutSeconds", Value::Number(60.0)),
                ]),
            ),
        ];
        // The crash channel keeps its state in the scratch directory.
        entries.push((
            "crashConfig",
            json::object([
                ("workerName", Value::from("w")),
                ("cooldownSeconds", Value::Number(600.0)),
                (
                    "stateDir",
                    Value::from(dir.join("state").to_string_lossy().as_ref()),
                ),
            ]),
        ));
        entries.retain(|(key, _)| extra.iter().all(|(name, _)| name != key));
        entries.extend(extra);
        json::object_of(entries)
    }

    fn quiet() -> (Vec<String>, impl FnMut(String)) {
        (Vec::new(), |_: String| {})
    }

    fn read(path: PathBuf) -> Option<Value> {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| json::parse_at(&text).ok())
    }

    #[test]
    fn a_success_asks_no_helper_and_sleeps_the_base_cadence() {
        let dir = scratch("success");
        let deno = fake_deno(&dir);
        let (_, mut warn) = quiet();
        let outcome = record(&request(&dir, &deno, 0.0, vec![]), &mut warn).unwrap();
        assert_eq!(outcome.get("kind"), Some(&Value::from("success")));
        assert_eq!(outcome.get("backoffSeconds"), Some(&Value::Number(60.0)));
        assert_eq!(outcome.get("escalated"), Some(&Value::Bool(false)));
        assert!(!dir.join("request-issue-comment.json").exists());
        assert!(!dir.join("request-pool-budget.json").exists());
    }

    #[test]
    fn the_crossing_reports_through_the_crash_channel_with_the_log_tail_and_settles() {
        let dir = scratch("crossing");
        let deno = fake_deno(&dir);
        std::fs::write(
            dir.join("answer-issue-comment.json"),
            "{\"delivered\":true}",
        )
        .unwrap();
        let log = dir.join("launch.log");
        std::fs::write(&log, "booting\nthe worker stopped: boom\n").unwrap();
        let extra = || {
            vec![
                ("launchLog", Value::from(log.to_string_lossy().as_ref())),
                ("repo", Value::from("acme/app")),
                ("issueNumber", Value::Number(12.0)),
                (
                    "crashConfig",
                    json::object([
                        ("workerName", Value::from("w")),
                        ("cooldownSeconds", Value::Number(600.0)),
                        (
                            "stateDir",
                            Value::from(dir.join("state").to_string_lossy().as_ref()),
                        ),
                    ]),
                ),
            ]
        };
        let (_, mut warn) = quiet();
        for _ in 0..2 {
            let outcome = record(&request(&dir, &deno, 17.0, extra()), &mut warn).unwrap();
            assert_eq!(outcome.get("escalated"), Some(&Value::Bool(false)));
        }
        assert!(!dir.join("request-issue-comment.json").exists());
        let outcome = record(&request(&dir, &deno, 17.0, extra()), &mut warn).unwrap();
        assert_eq!(outcome.get("escalated"), Some(&Value::Bool(true)));
        assert_eq!(
            outcome.get("escalationsDelivered"),
            Some(&Value::Number(1.0))
        );
        let asked = read(dir.join("request-issue-comment.json")).unwrap();
        assert_eq!(asked.get("config"), Some(&extra()[3].1));
        let params = asked.get("params").unwrap();
        assert_eq!(params.get("repo"), Some(&Value::from("acme/app")));
        assert_eq!(params.get("issueNumber"), Some(&Value::Number(12.0)));
        let Some(Value::String(report)) = params.get("logTail") else {
            panic!("no report: {params:?}")
        };
        assert!(report.contains("Host: host-a"), "{report}");
        assert!(
            report.contains("Failure phase: worker_run (worker run)"),
            "{report}"
        );
        assert!(
            report.contains("Exit status 17 is NOT one the worker produces"),
            "{report}"
        );
        assert!(
            report.ends_with("the worker stopped: boom\n```"),
            "{report}"
        );
        let args = std::fs::read_to_string(dir.join("args-issue-comment")).unwrap();
        assert!(
            args.starts_with("run --quiet --frozen --lock=/dev/null --allow-env"),
            "{args}"
        );
        assert!(
            args.trim_end()
                .ends_with("/mod.ts container-restart-helper --step issue-comment"),
            "{args}"
        );
    }

    #[test]
    fn a_quota_pause_asks_whether_another_token_has_budget_unless_one_was_named_spent() {
        let dir = scratch("quota");
        let deno = fake_deno(&dir);
        std::fs::write(
            dir.join("answer-pool-budget.json"),
            "{\"anotherTokenHasBudget\":true}",
        )
        .unwrap();
        let pause = |spent: bool| {
            let mut marker = vec![
                ("declaredAtMs", Value::Number(1_700_000_000_000.0)),
                ("resetEpochMs", Value::Number(1_700_090_000_000.0)),
                ("reason", Value::from("usage limit")),
            ];
            if spent {
                marker.push((
                    "spentCredential",
                    json::object([
                        ("label", Value::from("b")),
                        ("resetEpochMs", Value::Number(1_700_090_000_000.0)),
                    ]),
                ));
            }
            vec![
                ("quotaPause", json::object_of(marker)),
                ("credentialDir", Value::from("/creds")),
            ]
        };
        let (_, mut warn) = quiet();
        let outcome = record(&request(&dir, &deno, 75.0, pause(false)), &mut warn).unwrap();
        assert_eq!(outcome.get("kind"), Some(&Value::from("quota_pause")));
        assert_eq!(outcome.get("backoffSeconds"), Some(&Value::Number(60.0)));
        let asked = read(dir.join("request-pool-budget.json")).unwrap();
        assert_eq!(asked.get("credentialDir"), Some(&Value::from("/creds")));

        std::fs::remove_file(dir.join("request-pool-budget.json")).unwrap();
        let outcome = record(&request(&dir, &deno, 75.0, pause(true)), &mut warn).unwrap();
        assert_eq!(outcome.get("kind"), Some(&Value::from("quota_pause")));
        assert!(!dir.join("request-pool-budget.json").exists());

        // The bare pause status, with no marker at all, names no spent label
        // either, so the pool is asked and can shorten it too.
        let bare = vec![("credentialDir", Value::from("/creds"))];
        let outcome = record(&request(&dir, &deno, 75.0, bare), &mut warn).unwrap();
        assert_eq!(outcome.get("kind"), Some(&Value::from("quota_pause")));
        assert_eq!(outcome.get("backoffSeconds"), Some(&Value::Number(60.0)));
        assert!(dir.join("request-pool-budget.json").exists());
    }

    #[test]
    fn a_helper_that_fails_never_fails_the_outcome() {
        let dir = scratch("failing");
        let deno = fake_deno(&dir);
        for step in ["pool-budget", "issue-comment"] {
            std::fs::write(dir.join(format!("exit-{step}")), "3").unwrap();
        }
        let warnings = std::cell::RefCell::new(Vec::new());
        let mut warn = |line: String| warnings.borrow_mut().push(line);
        let marker = json::object([
            ("declaredAtMs", Value::Number(1_700_000_000_000.0)),
            ("resetEpochMs", Value::Number(1_700_090_000_000.0)),
            ("reason", Value::from("usage limit")),
        ]);
        let outcome = record(
            &request(&dir, &deno, 75.0, vec![("quotaPause", marker)]),
            &mut warn,
        )
        .unwrap();
        // The quota cadence, not the base one: "no other token".
        assert_eq!(outcome.get("backoffSeconds"), Some(&Value::Number(3600.0)));
        assert!(
            warnings
                .borrow()
                .iter()
                .any(|w| w.contains("pool-budget exited 3")),
            "{warnings:?}"
        );

        let mut last = Value::Null;
        let in_flight = || {
            vec![
                ("repo", Value::from("acme/app")),
                ("issueNumber", Value::Number(12.0)),
            ]
        };
        for _ in 0..3 {
            last = record(&request(&dir, &deno, 17.0, in_flight()), &mut warn).unwrap();
        }
        assert!(dir.join("request-issue-comment.json").exists());
        assert!(
            warnings
                .borrow()
                .iter()
                .any(|w| w.contains("issue-comment exited 3")),
            "{warnings:?}"
        );
        // Never delivered. A comment that was not posted leaves the crash
        // channel with nobody told, as a failed `gh` comment always did.
        assert_eq!(last.get("escalated"), Some(&Value::Bool(false)));
        assert_eq!(
            last.get("escalationReason"),
            Some(&Value::from("no_channel"))
        );
    }

    #[test]
    fn the_hook_is_given_the_streak_and_a_masked_log_tail() {
        let dir = scratch("hook");
        let deno = fake_deno(&dir);
        // No issue in flight and no webhook: the crash channel has nobody to
        // tell, so the hook alone decides.
        let hook = dir.join("hook.sh");
        std::fs::write(
            &hook,
            format!(
                "#!/bin/sh\ncat \"$VIBECODER_CALLBACK_CONTEXT\" > {}/payload.json\n",
                dir.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let log = dir.join("launch.log");
        // Built at run time, so no scanner reads the fixture as a real token.
        let token = format!("ghp_{}", "a".repeat(36));
        std::fs::write(&log, format!("GITHUB_TOKEN={token}\n")).unwrap();
        let extra = || {
            vec![
                ("launchLog", Value::from(log.to_string_lossy().as_ref())),
                (
                    "hostFailureHook",
                    json::object([
                        ("kind", Value::from("hook")),
                        ("path", Value::from(hook.to_string_lossy().as_ref())),
                        ("timeoutSeconds", Value::Number(10.0)),
                    ]),
                ),
            ]
        };
        let (_, mut warn) = quiet();
        let mut last = Value::Null;
        for _ in 0..3 {
            last = record(&request(&dir, &deno, 17.0, extra()), &mut warn).unwrap();
        }
        assert_eq!(last.get("escalated"), Some(&Value::Bool(true)));
        let document = read(dir.join("payload.json")).unwrap();
        let payload = document.get("payload").unwrap_or(&document);
        assert_eq!(payload.get("host"), Some(&Value::from("host-a")));
        assert_eq!(payload.get("phase"), Some(&Value::from("worker_run")));
        assert_eq!(
            payload.get("consecutiveFailures"),
            Some(&Value::Number(3.0))
        );
        assert_eq!(
            payload.get("streakStartedAt"),
            Some(&Value::from("2023-11-14T22:13:20.000Z"))
        );
        let Some(Value::String(tail)) = payload.get("logTail") else {
            panic!("no tail: {document:?}")
        };
        assert!(!tail.contains(&token), "{tail}");
        assert!(tail.contains("***REDACTED***"), "{tail}");
    }

    #[test]
    fn a_parked_host_quotes_its_lost_capacity_in_the_report() {
        let dir = scratch("parked");
        let deno = fake_deno(&dir);
        std::fs::write(
            dir.join("answer-issue-comment.json"),
            "{\"delivered\":true}",
        )
        .unwrap();
        let extra = vec![
            ("slots", Value::Number(2.0)),
            ("phaseMarker", Value::from("container_egress")),
            ("repo", Value::from("acme/app")),
            ("issueNumber", Value::Number(12.0)),
        ];
        let (_, mut warn) = quiet();
        let outcome = record(&request(&dir, &deno, 88.0, extra), &mut warn).unwrap();
        assert_eq!(outcome.get("backoffSeconds"), Some(&Value::Number(1800.0)));
        let asked = read(dir.join("request-issue-comment.json")).unwrap();
        let Some(Value::String(report)) = asked.get("params").and_then(|p| p.get("logTail")) else {
            panic!("no report")
        };
        assert!(
            report.contains(
                "slot-utilisation: host=host-a slots=2 wall=1800s available=3600s occupied=0s"
            ),
            "{report}"
        );
        assert!(
            report.contains(
                "unavailable=3600s unavailable_pct=100.0 unavailable_reason=container_egress_blocked"
            ),
            "{report}"
        );
    }

    #[test]
    fn the_parked_capacity_line_is_slot_accountings() {
        let line = |host, slots, parked| {
            let answer = parked_capacity(host, slots, parked, HOST_EGRESS_BLOCKED_REASON);
            text(&answer, "line").unwrap().to_string()
        };
        assert_eq!(
            line(Some("GRQ-23"), 2.0, 1800.0),
            "slot-utilisation: host=GRQ-23 slots=2 wall=1800s available=3600s occupied=0s \
             occupied_pct=0.0 idle=0s idle_pct=0.0 blocked=0s unstaffed=0s \
             occupied_by_slot=none idle_by_slot=none blocked_by_reason=none \
             blocked_stops=none unavailable=3600s unavailable_pct=100.0 \
             unavailable_reason=container_egress_blocked"
        );
        // No host named, no slots worth counting, nothing parked: at least one
        // slot, no time, and the percentages of nothing are 0.0.
        assert_eq!(
            line(None, 0.4, -5.0),
            "slot-utilisation: slots=1 wall=0s available=0s occupied=0s \
             occupied_pct=0.0 idle=0s idle_pct=0.0 blocked=0s unstaffed=0s \
             occupied_by_slot=none idle_by_slot=none blocked_by_reason=none \
             blocked_stops=none unavailable=0s unavailable_pct=0.0 \
             unavailable_reason=container_egress_blocked"
        );
    }

    #[test]
    fn the_crash_channel_needs_someone_to_tell_and_keeps_its_cooldown() {
        let dir = scratch("channel");
        let deno = fake_deno(&dir);
        let helper_request = request(&dir, &deno, 17.0, vec![]);
        let helper = Helper::from_request(helper_request.get("helper")).unwrap();
        let state = dir.join("state");
        let config = |webhook: Option<&str>| {
            let mut entries = vec![
                ("workerName", Value::from("w")),
                ("cooldownSeconds", Value::Number(600.0)),
                ("stateDir", Value::from(state.to_string_lossy().as_ref())),
            ];
            if let Some(url) = webhook {
                entries.push(("webhookUrl", Value::from(url)));
            }
            json::object_of(entries)
        };
        let params = |exit: f64, in_flight: bool| {
            let mut entries = vec![("exitCode", Value::Number(exit))];
            if in_flight {
                entries.push(("repo", Value::from("acme/app")));
                entries.push(("issueNumber", Value::Number(12.0)));
            }
            json::object_of(entries)
        };
        let send = |config: &Value, params: &Value, now: f64| {
            let (_, mut warn) = quiet();
            crash_channel(
                &CrashChannel {
                    work_dir: &dir.to_string_lossy(),
                    config,
                    params,
                    helper: Some(&helper),
                    webhook_timeout: Some(5.0),
                    now,
                },
                &mut warn,
            )
        };

        // A clean exit is not a crash.
        assert_eq!(
            send(&config(None), &params(0.0, true), 1000.0),
            (false, Some("clean_exit".to_string()))
        );
        // Nobody to tell: no issue in flight and no webhook. The helper is
        // not asked, and no cooldown starts.
        assert_eq!(
            send(&config(None), &params(17.0, false), 1000.0),
            (false, Some("no_channel".to_string()))
        );
        assert!(!dir.join("request-issue-comment.json").exists());
        assert!(!state.exists());
        // A comment the helper says was not posted is not delivered either.
        std::fs::write(
            dir.join("answer-issue-comment.json"),
            "{\"delivered\":false}",
        )
        .unwrap();
        assert_eq!(
            send(&config(None), &params(17.0, true), 1000.0),
            (false, Some("no_channel".to_string()))
        );
        // A webhook that cannot be reached is somewhere to say it, and says why.
        let (notified, reason) = send(
            &config(Some("http://127.0.0.1:9/hook/secret-path")),
            &params(17.0, false),
            1000.0,
        );
        assert!(!notified);
        let reason = reason.unwrap();
        assert!(reason.starts_with("webhook_unreachable: "), "{reason}");
        assert!(!reason.contains("secret-path"), "{reason}");
        // A posted comment is delivered and starts the cooldown ...
        std::fs::write(
            dir.join("answer-issue-comment.json"),
            "{\"delivered\":true}",
        )
        .unwrap();
        assert_eq!(
            send(&config(None), &params(17.0, true), 1000.0),
            (true, None)
        );
        assert!(state.exists());
        // ... inside which the next report is held back, and after which it
        // goes out again.
        assert_eq!(
            send(&config(None), &params(17.0, true), 1300.0),
            (false, Some("rate_limited".to_string()))
        );
        assert_eq!(
            send(&config(None), &params(17.0, true), 1700.0),
            (true, None)
        );
    }

    #[test]
    fn the_webhook_body_is_the_one_the_worker_sent() {
        let config = json::object([("workerName", Value::from("host-a-worker"))]);
        let body = |exit: f64, in_flight: bool| {
            let mut entries = vec![("exitCode", Value::Number(exit))];
            if in_flight {
                entries.push(("repo", Value::from("acme/app")));
                entries.push(("issueNumber", Value::Number(12.0)));
            }
            webhook_body(&config, &json::object_of(entries), 1_700_000_000.0)
        };
        assert_eq!(
            body(137.0, true),
            "{\"worker_id\":\"host-a-worker\",\"exit_code\":137,\"signal\":\"SIGKILL\",\
             \"timestamp\":\"2023-11-14T22:13:20.000Z\",\
             \"last_activity\":\"issue #12 in acme/app\",\"repo\":\"acme/app\",\"issue\":\"12\"}"
        );
        // A signal without a common name is named by its number.
        assert_eq!(
            body(255.0, false),
            "{\"worker_id\":\"host-a-worker\",\"exit_code\":255,\"signal\":\"signal 127\",\
             \"timestamp\":\"2023-11-14T22:13:20.000Z\",\"last_activity\":\"none\",\
             \"issue\":\"\"}"
        );
        // A plain exit names no signal; a worker with no name is `unknown`.
        let unnamed = webhook_body(
            &json::object([]),
            &json::object([("exitCode", Value::Number(17.0))]),
            1_700_000_000.0,
        );
        assert!(unnamed.contains("\"worker_id\":\"unknown\""), "{unnamed}");
        assert!(unnamed.contains("\"signal\":\"\""), "{unnamed}");
    }

    #[test]
    fn a_helper_without_a_time_limit_is_not_started() {
        let deno = json::object([
            ("deno", Value::from("/usr/bin/deno")),
            ("lock", Value::from("/dev/null")),
            ("entry", Value::from("/mod.ts")),
        ]);
        assert!(Helper::from_request(Some(&deno)).is_none());
    }

    #[test]
    fn exit_statuses_are_explained_and_phases_named() {
        assert_eq!(
            explain_exit_status(75.0),
            "Exit status 75 is one the worker produces deliberately: a deliberate quota pause."
        );
        let foreign = explain_exit_status(255.0);
        assert!(
            foreign.starts_with(
                "Exit status 255 is NOT one the worker produces (it returns 0, 1, 3, 4, 74, 75, \
                 76, 88, 89, 90), so it came from"
            ),
            "{foreign}"
        );
        assert_eq!(
            describe_failure_phase("image_build"),
            "container image build"
        );
        assert_eq!(describe_failure_phase("worker_run"), "worker run");
        assert!(network_unavailable(Some("x VIBE-NETWORK-UNAVAILABLE y")));
        assert!(!network_unavailable(Some("fatal")));
        assert!(!network_unavailable(None));
    }
}
