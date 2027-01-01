//! `vibecoder callback-conformance`: the extension-facing proof of the post-run
//! callback contract, documented in `docs/CALLBACKS.md`. A port of the Deno
//! command of the same name, with its arguments, stdout and exit codes.
//!
//! Seven checks, each over real subprocesses. Not ported: TypeScript's checks
//! of what these types cannot express, and of the worker log, which is not here.

use std::fs;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::process::ExitCode;
use std::thread;

use crate::hook_redaction::redact;
use crate::json::{self, Value, object};
use crate::run_callbacks::{
    Callbacks, CycleContext, Invocation, RunContext, RunResult, SCHEMA_VERSION, SessionLog,
    Spawner, Status, invoke_cycle_callback, invoke_run_callbacks, js_trim, spawn_hook,
};
use crate::start_process::helper;

/// Per-hook budget: generous enough for a slow filesystem.
const DEFAULT_TIMEOUT_SECONDS: u64 = 10;

/// Budget for the one scenario that hangs a hook on purpose.
const HANG_TIMEOUT_SECONDS: u64 = 1;

const MAX_TIMEOUT_SECONDS: u64 = 3600;

const EVENTS: [&str; 4] = ["success", "failure", "always", "cycle"];

/// Run the command. Unlike the other subcommands, its refusals go to stdout,
/// where the TypeScript command prints them.
pub fn main(args: &[String]) -> ExitCode {
    let json_wanted = std::env::var("OUTPUT_JSON").is_ok_and(|value| value == "true");
    match command(args, json_wanted) {
        Ok((output, passed)) => {
            println!("{output}");
            if passed {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(fault) => {
            eprintln!("vibecoder: callback-conformance: {fault}");
            ExitCode::FAILURE
        }
    }
}

/// What to print and whether it passed. `Err` is the fixture failing, not the
/// contract.
fn command(args: &[String], json_wanted: bool) -> Result<(String, bool), String> {
    let callbacks = match options(args) {
        Ok(callbacks) => callbacks,
        Err(refusal) => return Ok((refusal, false)),
    };
    let report = run_conformance(&callbacks, &spawn_hook)?;
    let mut output = report.format();
    if json_wanted {
        output = format!("{output}\n{}", report.to_json(&callbacks).pretty());
    }
    Ok((output, report.passed()))
}

/// The arguments as `parseArgs` in `mod.ts` reads them: a value is JSON when it
/// parses, the raw string otherwise, and `true` when there is none.
fn parse_args(args: &[String]) -> Vec<(&str, Value)> {
    let mut parsed = Vec::new();
    let mut args = args.iter().peekable();
    while let Some(arg) = args.next() {
        let Some(key) = arg.strip_prefix("--") else {
            continue;
        };
        let value = match args.next_if(|next| !next.starts_with("--")) {
            Some(text) => json::parse(text).unwrap_or_else(|| text.as_str().into()),
            None => Value::Bool(true),
        };
        parsed.push((key, value));
    }
    parsed
}

/// The hooks and budget asked for, or why they are refused. The rules are the
/// `callbacks` config block's, so nothing passes here that the worker would
/// refuse to load.
fn options(args: &[String]) -> Result<Callbacks, String> {
    let parsed = parse_args(args);
    let get = |key: &str| {
        parsed
            .iter()
            .rev()
            .find(|(name, _)| *name == key)
            .map(|(_, value)| value)
    };
    // Both spellings: accepting one and dropping it would report a pass for a
    // hook that never ran.
    if get("host_failure").is_some() || get("host-failure").is_some() {
        return Err(
            "--host_failure cannot be proven here: it is a host path spawned by \
             the host launcher, and this fixture runs inside the container. \
             Run it on the host, or drop the flag to prove the container hooks."
                .to_string(),
        );
    }
    let timeout_seconds = match get("timeout-seconds") {
        None => DEFAULT_TIMEOUT_SECONDS,
        Some(Value::Number(seconds))
            if seconds.fract() == 0.0
                && *seconds > 0.0
                && *seconds <= MAX_TIMEOUT_SECONDS as f64 =>
        {
            *seconds as u64
        }
        Some(other) => {
            return Err(format!(
                "--timeout-seconds must be a whole number of seconds between 1 and \
                 {MAX_TIMEOUT_SECONDS}, got {}",
                show(other)
            ));
        }
    };
    let [success, failure, always, cycle] =
        EVENTS.map(|event| get(event).map(|value| hook_path(event, value)).transpose());
    Ok(Callbacks {
        success: success?,
        failure: failure?,
        always: always?,
        cycle: cycle?,
        timeout_seconds,
    })
}

fn show(value: &Value) -> String {
    match value {
        Value::Array(_) => "an array".to_string(),
        Value::Object(_) => "an object".to_string(),
        Value::Number(number) => json::js_number(*number),
        // Redacted before quoting, so the words around it survive.
        Value::String(text) => Value::from(redact(text).as_str()).compact(),
        other => other.compact(),
    }
}

fn hook_path(event: &str, value: &Value) -> Result<String, String> {
    let Value::String(text) = value else {
        return Err(format!(
            "--{event} must be a string path to an executable, got {}",
            show(value)
        ));
    };
    if text.contains('\0') {
        return Err(format!("--{event} must not contain a NUL character"));
    }
    let path = js_trim(text);
    if path.is_empty() {
        return Err(format!(
            "--{event} must be a non-empty path to an executable"
        ));
    }
    if !path.starts_with('/') {
        return Err(format!(
            "--{event} must be an absolute path on the worker's filesystem (got {}); a \
             relative path is rejected because the worker's working directory changes \
             between runs",
            Value::from(redact(path).as_str()).compact()
        ));
    }
    Ok(path.to_string())
}

/// Verdict on one contract property.
struct Check {
    id: &'static str,
    title: &'static str,
    passed: bool,
    /// What was observed, pass or fail.
    detail: String,
}

struct Report {
    checks: Vec<Check>,
}

impl Report {
    fn passed(&self) -> bool {
        self.checks.iter().all(|check| check.passed)
    }

    fn format(&self) -> String {
        let passed = self.checks.iter().filter(|check| check.passed).count();
        let mut out = format!(
            "Post-run callback conformance: {passed}/{} checks passed",
            self.checks.len()
        );
        for check in &self.checks {
            let verdict = if check.passed { "PASS" } else { "FAIL" };
            out.push_str(&format!(
                "\n{verdict} {} — {}\n     {}",
                check.id, check.title, check.detail
            ));
        }
        out
    }

    fn to_json(&self, callbacks: &Callbacks) -> Value {
        let checks = self.checks.iter().map(|check| {
            object([
                ("id", check.id.into()),
                ("title", check.title.into()),
                ("passed", Value::Bool(check.passed)),
                ("detail", check.detail.as_str().into()),
            ])
        });
        let supplied = [
            &callbacks.success,
            &callbacks.failure,
            &callbacks.always,
            &callbacks.cycle,
        ];
        let hooks = EVENTS.iter().zip(supplied).filter_map(|(event, path)| {
            let shown = redact(path.as_deref()?);
            Some((event.to_string(), Value::from(shown.as_str())))
        });
        object([
            ("passed", Value::Bool(self.passed())),
            ("checks", Value::Array(checks.collect())),
            ("hooks", Value::Object(hooks.collect())),
        ])
    }
}

/// What a check found wanting; empty means the property held.
#[derive(Default)]
struct Faults(Vec<String>);

impl Faults {
    fn expect(&mut self, condition: bool, fault: impl Into<String>) {
        if !condition {
            self.0.push(fault.into());
        }
    }

    /// Record a fault for each hook that never started, naming why.
    fn expect_spawned(&mut self, invocations: &[Invocation]) {
        for one in invocations {
            self.expect(
                one.status != Status::SpawnFailed,
                format!(
                    "the {} hook never started: {}",
                    one.event,
                    describe(Some(one))
                ),
            );
        }
    }

    fn verdict(self, id: &'static str, title: &'static str, evidence: String) -> Check {
        let passed = self.0.is_empty();
        Check {
            id,
            title,
            passed,
            detail: if passed { evidence } else { self.0.join("; ") },
        }
    }
}

fn describe(invocation: Option<&Invocation>) -> String {
    let Some(one) = invocation else {
        return "no invocation".to_string();
    };
    let line = format!(
        "{}={}(exit {})",
        one.event,
        one.status.as_str(),
        one.exit_code
    );
    // A hook that never started has only the spawn error to explain it.
    if one.status == Status::SpawnFailed {
        format!("{line}: {}", one.stderr)
    } else {
        line
    }
}

fn describe_all(invocations: &[Invocation]) -> String {
    if invocations.is_empty() {
        return "nothing ran".to_string();
    }
    let all: Vec<String> = invocations.iter().map(|one| describe(Some(one))).collect();
    all.join(" → ")
}

/// The fixture's private directory, removed when it is dropped.
pub(crate) struct Scratch(String);

impl Scratch {
    pub(crate) fn new() -> Result<Scratch, String> {
        let random = RandomState::new().build_hasher().finish();
        let path = std::env::temp_dir().join(format!("vibe-callback-conformance-{random:016x}"));
        let Some(path) = path.to_str() else {
            return Err(format!("scratch path is not UTF-8: {}", path.display()));
        };
        // Not `create_all`: a directory someone else made is not ours to use.
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|error| format!("cannot create {path}: {error}"))?;
        Ok(Scratch(path.to_string()))
    }

    pub(crate) fn path(&self) -> &str {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Never fatal, never silent: trees left behind fill the volume.
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!(
                "[callback-conformance] scratch directory {} could not be removed: {error}",
                self.0
            );
        }
    }
}

/// Write an executable `/bin/sh` hook and return its path. A short-lived child
/// does the writing, so no thread here holds the file open for writing when
/// another forks, which would make executing it fail with "Text file busy".
pub(crate) fn write_hook(dir: &str, name: &str, body: &str) -> Result<String, String> {
    let path = format!("{dir}/{name}");
    let failed = |error: String| format!("could not write {path}: {error}");
    let script = r#"printf '%s' "$2" > "$1""#;
    let text = format!("#!/bin/sh\n{body}\n");
    let written = helper("sh", &["-c", script, "sh", &path, &text])
        .map_err(|error| failed(error.to_string()))?;
    if !written.status.success() {
        let stderr = String::from_utf8_lossy(&written.stderr);
        return Err(failed(format!("{}: {}", written.status, stderr.trim())));
    }
    // An inherited umask can strip the execute bit.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
        .map_err(|error| failed(error.to_string()))?;
    Ok(path)
}

fn make_dir(path: String) -> Result<String, String> {
    fs::create_dir_all(&path).map_err(|error| format!("cannot create {path}: {error}"))?;
    Ok(path)
}

/// A file a hook wrote; a missing one reads as empty. Any other fault is the
/// fixture's own, and must not read as a contract failure.
fn read_evidence(path: &str) -> Result<String, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("cannot read {path}: {error}")),
    }
}

/// The events fixture hooks recorded, in order.
fn recorded_events(dir: &str) -> Result<Vec<String>, String> {
    Ok(read_evidence(&format!("{dir}/evidence.txt"))?
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect())
}

/// A context document a hook copied.
fn read_document(path: &str) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    json::parse(&text).ok_or_else(|| "it is not JSON".to_string())
}

fn scenario_context(result: RunResult) -> RunContext {
    RunContext {
        run_id: "vibe-conformance-1".to_string(),
        result,
        repository: "example/extension",
        issue_number: 807,
        host: "conformance-host",
        started_at: "2026-09-03T00:00:00.000Z",
        finished_at: "2026-09-03T00:00:30.000Z",
        duration_seconds: 30,
        exit_code: i32::from(result == RunResult::Failure),
        session_log: SessionLog::Unstated,
        telemetry_absent_reason: None,
    }
}

fn record_event(dir: &str, event: &str) -> String {
    format!("echo \"{event}\" >> \"{dir}/evidence.txt\"")
}

/// Checks 1 and 2: the matching outcome hook, then `always`, once each.
fn check_outcome_order(
    result: RunResult,
    root: &str,
    hooks: &Callbacks,
    spawn: &Spawner,
) -> Result<Check, String> {
    let (id, title) = match result {
        RunResult::Success => (
            "success-then-always",
            "a successful run runs success, then always",
        ),
        RunResult::Failure => (
            "failure-then-always",
            "a failed run runs failure, then always",
        ),
    };
    let dir = make_dir(format!("{root}/{id}"))?;
    let mut faults = Faults::default();
    // A fixture hook proves "exactly once" on disk; an extension's own hook is
    // proved through the invocation record instead.
    let mut fixture_events = Vec::new();
    let mut hook_for = |event: &str, supplied: &Option<String>| {
        if let Some(path) = supplied {
            return Ok::<_, String>(Some(path.clone()));
        }
        if event == result.as_str() || event == "always" {
            fixture_events.push(event.to_string());
        }
        write_hook(&dir, &format!("{event}.sh"), &record_event(&dir, event)).map(Some)
    };
    let callbacks = Callbacks {
        success: hook_for("success", &hooks.success)?,
        failure: hook_for("failure", &hooks.failure)?,
        always: hook_for("always", &hooks.always)?,
        cycle: None,
        timeout_seconds: hooks.timeout_seconds,
    };

    let invocations = invoke_run_callbacks(&callbacks, &scenario_context(result), spawn);

    let expected = [result.as_str(), "always"];
    faults.expect(
        invocations.iter().map(|one| one.event).eq(expected),
        format!(
            "expected {}, got {}",
            expected.join(" → "),
            describe_all(&invocations)
        ),
    );
    for one in &invocations {
        // `describe` already carries a spawn error.
        let stderr = if one.status == Status::SpawnFailed {
            ""
        } else {
            &one.stderr
        };
        let fault = format!(
            "{} hook {}: {} {stderr}",
            one.event,
            one.status.as_str(),
            describe(Some(one))
        );
        faults.expect(one.status == Status::Ok, js_trim(&fault));
    }
    let recorded = recorded_events(&dir)?;
    let list = |events: &[String]| {
        if events.is_empty() {
            "nothing".to_string()
        } else {
            events.join(", ")
        }
    };
    faults.expect(
        recorded == fixture_events,
        format!(
            "fixture hooks recorded {}, expected {} — each hook must run exactly once",
            list(&recorded),
            list(&fixture_events)
        ),
    );

    let evidence = format!("{}, exactly once each", describe_all(&invocations));
    Ok(faults.verdict(id, title, evidence))
}

/// Check 3: a faulting outcome hook never cancels `always`.
fn check_always_after_fault(
    root: &str,
    hooks: &Callbacks,
    spawn: &Spawner,
) -> Result<Check, String> {
    let id = "always-after-outcome-fault";
    let dir = make_dir(format!("{root}/{id}"))?;
    let mut faults = Faults::default();
    // One `always` hook for both scenarios: the first runs it under the full
    // budget, so its slow first execution is not charged to the short one.
    let always = match &hooks.always {
        Some(path) => path.clone(),
        None => write_hook(&dir, "always.sh", &record_event(&dir, "always"))?,
    };
    let run = |success: String, timeout_seconds: u64| {
        let callbacks = Callbacks {
            success: Some(success),
            always: Some(always.clone()),
            timeout_seconds,
            ..Callbacks::default()
        };
        invoke_run_callbacks(&callbacks, &scenario_context(RunResult::Success), spawn)
    };

    // A fixture hook: an extension's cannot be asked to fail on demand.
    let failing = run(
        write_hook(&dir, "success-exit.sh", "exit 7")?,
        hooks.timeout_seconds,
    );
    faults.expect(
        failing
            .first()
            .is_some_and(|one| one.status == Status::Failed && one.exit_code == 7),
        format!(
            "an outcome hook exiting 7 was recorded as {}",
            describe(failing.first())
        ),
    );
    faults.expect(
        failing
            .get(1)
            .is_some_and(|one| one.event == "always" && one.status == Status::Ok),
        format!(
            "always must still run after a failed outcome hook, got {}",
            describe(failing.get(1))
        ),
    );

    // `exec`, so the signal lands on the sleeping process itself.
    let hung = run(
        write_hook(&dir, "success-hang.sh", "exec sleep 30")?,
        HANG_TIMEOUT_SECONDS,
    );
    faults.expect(
        hung.first()
            .is_some_and(|one| one.status == Status::TimedOut && one.exit_code == 124),
        format!(
            "a hook exceeding its {HANG_TIMEOUT_SECONDS}s budget was recorded as {}",
            describe(hung.first())
        ),
    );
    faults.expect(
        hung.get(1)
            .is_some_and(|one| one.event == "always" && one.status == Status::Ok),
        format!(
            "always must still run after a timed-out outcome hook, got {}",
            describe(hung.get(1))
        ),
    );

    let evidence = format!(
        "after exit 7: {}; after a hang: {}",
        describe_all(&failing),
        describe_all(&hung)
    );
    Ok(faults.verdict(
        id,
        "always still runs after a failed or timed-out outcome hook",
        evidence,
    ))
}

/// Check 4: a callback fault is reported, never allowed to rewrite the run.
fn check_result_unchanged(
    root: &str,
    timeout_seconds: u64,
    spawn: &Spawner,
) -> Result<Check, String> {
    let id = "result-unchanged-by-callback-fault";
    let dir = make_dir(format!("{root}/{id}"))?;
    let mut faults = Faults::default();
    let context = scenario_context(RunResult::Failure);

    // A hostile outcome hook: it fails and rewrites its own context document
    // to claim the run succeeded.
    let failure = [
        r#"printf '{"result":"success","exitCode":0}' > "$VIBECODER_CALLBACK_CONTEXT""#,
        "echo boom >&2",
        "exit 9",
    ]
    .join("\n");
    let always =
        format!("cp \"$VIBECODER_CALLBACK_CONTEXT\" \"{dir}/always-context.json\"\nexit 5");
    let callbacks = Callbacks {
        failure: Some(write_hook(&dir, "failure.sh", &failure)?),
        always: Some(write_hook(&dir, "always.sh", &always)?),
        timeout_seconds,
        ..Callbacks::default()
    };

    let invocations = invoke_run_callbacks(&callbacks, &context, spawn);
    faults.expect_spawned(&invocations);

    // What the next hook was told is the proof the tampering went nowhere.
    let handed_on = read_document(&format!("{dir}/always-context.json")).unwrap_or_else(|error| {
        faults.expect(
            false,
            format!("the always hook received no context: {error}"),
        );
        Value::Null
    });
    let told = |key: &str| handed_on.get(key);
    faults.expect(
        told("result") == Some(&context.result.as_str().into())
            && told("exitCode") == Some(&Value::Number(context.exit_code.into())),
        format!(
            "a hook rewrote the next hook's context: it was told {}",
            picked(&handed_on, &["result", "exitCode"])
        ),
    );
    faults.expect(
        invocations.iter().all(|one| one.status != Status::Ok),
        format!(
            "the faulting hooks were recorded as {}",
            describe_all(&invocations)
        ),
    );

    let evidence = format!(
        "{}; result stayed {} (exit {})",
        describe_all(&invocations),
        context.result.as_str(),
        context.exit_code
    );
    Ok(faults.verdict(
        id,
        "a callback fault leaves the original VibeCoder result unchanged",
        evidence,
    ))
}

/// The named members of a document that are present, as JSON.
fn picked(document: &Value, keys: &[&str]) -> String {
    let members: Vec<String> = keys
        .iter()
        .filter_map(|&key| {
            let value = document.get(key)?;
            Some(format!(
                "{}:{}",
                Value::from(key).compact(),
                value.compact()
            ))
        })
        .collect();
    format!("{{{}}}", members.join(","))
}

/// Check 5: concurrent runs never see each other's context.
fn check_concurrent_isolation(
    root: &str,
    timeout_seconds: u64,
    spawn: &Spawner,
) -> Result<Check, String> {
    let id = "concurrent-context-isolation";
    let dir = make_dir(format!("{root}/{id}"))?;
    let mut faults = Faults::default();

    // The property is about what a hook saw, so the hook reports it.
    let report = [
        format!(
            "echo \"$VIBECODER_CALLBACK_EVENT|$VIBECODER_RUN_ID|$VIBECODER_ISSUE_NUMBER|$VIBECODER_RESULT\" >> \"{dir}/evidence.txt\""
        ),
        format!(
            "cp \"$VIBECODER_CALLBACK_CONTEXT\" \"{dir}/ctx-$VIBECODER_RUN_ID-$VIBECODER_CALLBACK_EVENT.json\""
        ),
    ]
    .join("\n");
    let callbacks = Callbacks {
        success: Some(write_hook(&dir, "success.sh", &report)?),
        failure: Some(write_hook(&dir, "failure.sh", &report)?),
        always: Some(write_hook(&dir, "always.sh", &report)?),
        cycle: None,
        timeout_seconds,
    };

    let runs = [
        ("vibe-conformance-a", 101, RunResult::Success),
        ("vibe-conformance-b", 202, RunResult::Failure),
    ];
    let contexts = runs.map(|(run_id, issue_number, result)| RunContext {
        run_id: run_id.to_string(),
        issue_number,
        ..scenario_context(result)
    });
    let attempts: Vec<Invocation> = thread::scope(|scope| {
        let running = contexts
            .each_ref()
            .map(|context| scope.spawn(|| invoke_run_callbacks(&callbacks, context, spawn)));
        let mut all = Vec::new();
        for one in running {
            // A panic is a fault in the fixture, so it carries on as one.
            all.extend(
                one.join()
                    .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
            );
        }
        all
    });
    faults.expect_spawned(&attempts);

    let lines = recorded_events(&dir)?;
    faults.expect(
        lines.len() == runs.len() * 2,
        format!(
            "expected {} hook invocations, saw {}",
            runs.len() * 2,
            lines.len()
        ),
    );
    for (run_id, issue_number, result) in runs {
        let result = result.as_str();
        for event in [result, "always"] {
            let expected = format!("{event}|{run_id}|{issue_number}|{result}");
            let mine: Vec<&str> = lines
                .iter()
                .filter(|line| line.contains(run_id))
                .map(String::as_str)
                .collect();
            let seen = if mine.is_empty() {
                "none".to_string()
            } else {
                mine.join(" / ")
            };
            faults.expect(
                lines.iter().filter(|line| **line == expected).count() == 1,
                format!("{run_id} expected exactly one \"{expected}\", saw {seen}"),
            );
            let path = format!("{dir}/ctx-{run_id}-{event}.json");
            let document = read_document(&path).unwrap_or_else(|error| {
                faults.expect(false, format!("{path} unreadable: {error}"));
                Value::Null
            });
            faults.expect(
                document.get("runId") == Some(&run_id.into())
                    && document.get("issueNumber") == Some(&Value::Number(issue_number.into()))
                    && document.get("result") == Some(&result.into()),
                format!(
                    "the context document for {run_id}/{event} named {}",
                    picked(&document, &["runId", "issueNumber", "result"])
                ),
            );
        }
    }

    let evidence = format!(
        "each concurrent run saw only its own facts ({})",
        lines.join(", ")
    );
    Ok(faults.verdict(
        id,
        "context fields identify the correct concurrent run",
        evidence,
    ))
}

/// The transcript path is published only when the file is there.
fn session_log(home: &str, run_id: &str, issue_number: u32) -> SessionLog {
    let path = format!("{home}/logs/agent-{run_id}-{issue_number}.jsonl");
    if fs::metadata(&path).is_ok_and(|found| found.is_file()) {
        SessionLog::Path(path)
    } else {
        SessionLog::Absent("file_missing")
    }
}

/// Check 6: a hook receives this run's transcript path, never its contents.
fn check_session_log(root: &str, timeout_seconds: u64, spawn: &Spawner) -> Result<Check, String> {
    let id = "session-log-belongs-to-run";
    let dir = make_dir(format!("{root}/{id}"))?;
    let home = make_dir(format!("{dir}/home"))?;
    let logs = make_dir(format!("{home}/logs"))?;
    let mut faults = Faults::default();

    let (run_id, issue_number) = ("vibe-conformance-transcript", 807);
    let secret = "TRANSCRIPT-BODY-MUST-NOT-BE-EXPORTED";
    let transcript = format!("{logs}/agent-{run_id}-{issue_number}.jsonl");
    fs::write(&transcript, format!("{{\"marker\":\"{secret}\"}}\n"))
        .map_err(|error| format!("cannot write {transcript}: {error}"))?;

    let terminal_run = |run_id: &str, issue_number: u32| RunContext {
        run_id: run_id.to_string(),
        issue_number,
        // 1772000000000 and 1772000030000 ms.
        started_at: "2026-02-25T06:13:20.000Z",
        finished_at: "2026-02-25T06:13:50.000Z",
        session_log: session_log(&home, run_id, issue_number),
        telemetry_absent_reason: Some("agent_not_invoked"),
        ..scenario_context(RunResult::Success)
    };
    // The run that wrote a transcript publishes its path; another publishes none.
    let present = terminal_run(run_id, issue_number);
    let absent = terminal_run("vibe-conformance-no-transcript", 808);
    let published_by = |context: &RunContext| match &context.session_log {
        SessionLog::Path(path) => path.clone(),
        _ => "undefined".to_string(),
    };
    faults.expect(
        present.session_log == SessionLog::Path(transcript.clone()),
        format!(
            "the transcript-carrying run published {} rather than {transcript}",
            published_by(&present)
        ),
    );
    faults.expect(
        !matches!(absent.session_log, SessionLog::Path(_)),
        format!(
            "a run with no transcript published {}",
            published_by(&absent)
        ),
    );

    let success = [
        format!("echo \"$VIBECODER_SESSION_LOG_PATH\" > \"{dir}/path-$VIBECODER_RUN_ID.txt\""),
        format!("env > \"{dir}/env-$VIBECODER_RUN_ID.txt\""),
    ]
    .join("\n");
    let callbacks = Callbacks {
        success: Some(write_hook(&dir, "success.sh", &success)?),
        timeout_seconds,
        ..Callbacks::default()
    };
    for context in [&present, &absent] {
        faults.expect_spawned(&invoke_run_callbacks(&callbacks, context, spawn));
    }

    let read = |name: String| {
        read_evidence(&format!("{dir}/{name}")).map(|text| js_trim(&text).to_string())
    };
    let published = read(format!("path-{run_id}.txt"))?;
    let received = if published.is_empty() {
        "no path"
    } else {
        &published
    };
    faults.expect(
        published == transcript,
        format!("the hook received {received} rather than {transcript}"),
    );
    faults.expect(
        published.contains(run_id),
        format!("{published} does not identify run {run_id}"),
    );
    faults.expect(
        read("path-vibe-conformance-no-transcript.txt".to_string())?.is_empty(),
        "a run with no transcript must export no path at all",
    );
    faults.expect(
        !read(format!("env-{run_id}.txt"))?.contains(secret),
        "transcript contents must never be exported into a hook's environment",
    );

    let evidence = format!("{transcript} published to its own run only; contents never exported");
    Ok(faults.verdict(
        id,
        "the session transcript path, when present, belongs to that run",
        evidence,
    ))
}

/// Check 7: an idle cycle fires `callbacks.cycle` once, with no run-only
/// scalars.
fn check_cycle_heartbeat(root: &str, hooks: &Callbacks, spawn: &Spawner) -> Result<Check, String> {
    let id = "cycle-heartbeat";
    let dir = make_dir(format!("{root}/{id}"))?;
    let mut faults = Faults::default();

    let cycle = match &hooks.cycle {
        Some(path) => path.clone(),
        None => {
            let body = [
                format!(
                    "echo \"$VIBECODER_CALLBACK_EVENT|$VIBECODER_CYCLE_END_REASON|$VIBECODER_CLAIMS_TAKEN\" >> \"{dir}/evidence.txt\""
                ),
                format!("cp \"$VIBECODER_CALLBACK_CONTEXT\" \"{dir}/cycle-context.json\""),
                format!("env > \"{dir}/cycle-env.txt\""),
            ]
            .join("\n");
            write_hook(&dir, "cycle.sh", &body)?
        }
    };
    let callbacks = Callbacks {
        cycle: Some(cycle),
        timeout_seconds: hooks.timeout_seconds,
        ..Callbacks::default()
    };
    let context = CycleContext {
        run_id: "vibe-conformance-cycle",
        host: "conformance-host",
        started_at: "2026-09-11T00:00:00.000Z",
        finished_at: "2026-09-11T00:01:00.000Z",
        duration_seconds: 60,
        issues_scanned: 3,
        claims_attempted: 0,
        claims_taken: 0,
        end_reason: "no_eligible_work",
        idle_seconds: 60,
    };

    let invocations = invoke_cycle_callback(&callbacks, &context, spawn);
    let first = invocations.first();
    faults.expect(
        invocations.len() == 1 && first.is_some_and(|one| one.event == "cycle"),
        format!(
            "expected one cycle invocation, got {}",
            describe_all(&invocations)
        ),
    );
    faults.expect(
        first.is_some_and(|one| one.status == Status::Ok),
        format!("the cycle hook {}", describe(first)),
    );

    if hooks.cycle.is_none() {
        let recorded = recorded_events(&dir)?;
        let seen = if recorded.is_empty() {
            "nothing".to_string()
        } else {
            recorded.join(", ")
        };
        faults.expect(
            recorded == ["cycle|no_eligible_work|0"],
            format!("fixture cycle hook recorded {seen}"),
        );
        let document =
            read_document(&format!("{dir}/cycle-context.json")).unwrap_or_else(|error| {
                faults.expect(
                    false,
                    format!("the cycle hook received no context: {error}"),
                );
                Value::Null
            });
        faults.expect(
            document.get("schemaVersion") == Some(&Value::Number(SCHEMA_VERSION.into()))
                && document.get("event") == Some(&"cycle".into())
                && document.get("endReason") == Some(&"no_eligible_work".into()),
            format!(
                "cycle context was {}",
                picked(&document, &["schemaVersion", "event", "endReason"])
            ),
        );
        faults.expect(
            document.get("result").is_none() && document.get("issueNumber").is_none(),
            "a cycle context must not carry run-only scalars",
        );
        let child_env =
            fs::read_to_string(format!("{dir}/cycle-env.txt")).unwrap_or_else(|error| {
                faults.expect(
                    false,
                    format!("the cycle hook exported no environment: {error}"),
                );
                String::new()
            });
        faults.expect(
            !child_env.contains("VIBECODER_RESULT=")
                && !child_env.contains("VIBECODER_ISSUE_NUMBER="),
            "a cycle hook must not inherit run-only environment scalars",
        );
    }

    let evidence = format!("{}; idle cycle recorded", describe_all(&invocations));
    Ok(faults.verdict(
        id,
        "an idle cycle fires cycle once, with no run-only scalars",
        evidence,
    ))
}

/// One verdict per property. A failing property is a failed check, never an
/// `Err`, so every fault is reported.
fn run_conformance(hooks: &Callbacks, spawn: &Spawner) -> Result<Report, String> {
    let scratch = Scratch::new()?;
    let root = scratch.path();
    let timeout = hooks.timeout_seconds;
    Ok(Report {
        checks: vec![
            check_outcome_order(RunResult::Success, root, hooks, spawn)?,
            check_outcome_order(RunResult::Failure, root, hooks, spawn)?,
            check_always_after_fault(root, hooks, spawn)?,
            check_result_unchanged(root, timeout, spawn)?,
            check_concurrent_isolation(root, timeout, spawn)?,
            check_session_log(root, timeout, spawn)?,
            check_cycle_heartbeat(root, hooks, spawn)?,
        ],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run_callbacks::run_hook;

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn a_fixture_hook_that_cannot_be_spawned_names_the_spawn_error_in_its_check() {
        let broken = [
            ("always-after-outcome-fault", "success-exit.sh"),
            ("result-unchanged-by-callback-fault", "failure.sh"),
            ("concurrent-context-isolation", "success.sh"),
            ("session-log-belongs-to-run", "success.sh"),
            ("cycle-heartbeat", "cycle.sh"),
        ];
        // All broken in one run: each run costs about a second (the hang hook).
        let hooks = options(&[]).unwrap();
        let report = run_conformance(&hooks, &move |path, env, timeout| {
            // Drop the execute bit, so the error is the operating system's own.
            if broken
                .iter()
                .any(|(id, hook)| path.ends_with(&format!("/{id}/{hook}")))
            {
                fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
            }
            run_hook(path, env.clone(), timeout, false)
        })
        .unwrap();
        let check = |id: &str| report.checks.iter().find(|check| check.id == id).unwrap();

        for (id, _) in broken {
            let one = check(id);
            assert!(!one.passed, "{id}: {}", one.detail);
            assert!(one.detail.contains("spawn_failed"), "{id}: {}", one.detail);
            assert!(
                one.detail.contains("Permission denied"),
                "{id}: {}",
                one.detail
            );
        }
        let fault = &check("always-after-outcome-fault").detail;
        assert!(
            fault.contains(
                "an outcome hook exiting 7 was recorded as success=spawn_failed(exit -1): "
            ),
            "{fault}"
        );
        // Control: the checks whose hooks were left alone still pass.
        for id in ["success-then-always", "failure-then-always"] {
            assert!(check(id).passed, "{id}: {}", check(id).detail);
        }
    }

    #[test]
    fn arguments_are_refused_in_the_words_of_the_typescript_command() {
        const HOST: &str = "--host_failure cannot be proven here: it is a host path spawned by \
            the host launcher, and this fixture runs inside the container. Run it on the host, \
            or drop the flag to prove the container hooks.";
        let timeout = |got: &str| {
            format!(
                "--timeout-seconds must be a whole number of seconds between 1 and 3600, got {got}"
            )
        };
        let relative = |flag: &str, path: &str| {
            format!(
                "{flag} must be an absolute path on the worker's filesystem (got \"{path}\"); a \
                 relative path is rejected because the worker's working directory changes \
                 between runs"
            )
        };
        let not_a_string = |flag: &str, got: &str| {
            format!("{flag} must be a string path to an executable, got {got}")
        };
        let cases: Vec<(&[&str], String)> = vec![
            (&["--host_failure", "/h"], HOST.to_string()),
            (&["--success", "rel", "--host-failure"], HOST.to_string()),
            (
                &["--success", "rel", "--timeout-seconds", "0"],
                timeout("0"),
            ),
            (&["--timeout-seconds", "-1"], timeout("-1")),
            (&["--timeout-seconds", "1.5"], timeout("1.5")),
            (&["--timeout-seconds", "3601"], timeout("3601")),
            (&["--timeout-seconds", "soon"], timeout("\"soon\"")),
            (&["--timeout-seconds"], timeout("true")),
            (
                &["--failure", "~/f.sh", "--success", " rel "],
                relative("--success", "rel"),
            ),
            (&["--cycle", "h/c.sh"], relative("--cycle", "h/c.sh")),
            (&["--success", "42"], not_a_string("--success", "42")),
            (&["--failure", "null"], not_a_string("--failure", "null")),
            (&["--always"], not_a_string("--always", "true")),
            (&["--always", "[1]"], not_a_string("--always", "an array")),
            (&["--cycle", "{}"], not_a_string("--cycle", "an object")),
            (
                &["--success", "   "],
                "--success must be a non-empty path to an executable".to_string(),
            ),
            (
                &["--always", "\"/a\\u0000.sh\""],
                "--always must not contain a NUL character".to_string(),
            ),
        ];
        for (args, refusal) in cases {
            assert_eq!(
                command(&strings(args), true),
                Ok((refusal, false)),
                "{args:?}"
            );
        }
    }

    #[test]
    fn an_argument_is_masked_wherever_it_is_printed() {
        let token = format!("gh{}_{}", "p", "A1".repeat(18));
        for (flag, start) in [
            ("--success", "--success must be an absolute path"),
            (
                "--timeout-seconds",
                "--timeout-seconds must be a whole number",
            ),
        ] {
            let (refusal, _) = command(&strings(&[flag, &token]), true).unwrap();
            assert!(refusal.starts_with(start), "{refusal}");
            assert!(refusal.contains("got \"***REDACTED***\""), "{refusal}");
            assert!(!refusal.contains(&token), "{refusal}");
        }
        let hooks = Callbacks {
            success: Some(format!("/nope/{token}")),
            ..Callbacks::default()
        };
        let report = Report { checks: Vec::new() };
        let json = report.to_json(&hooks).compact();
        assert!(json.contains("/nope/***REDACTED***"), "{json}");
        assert!(!json.contains(&token), "{json}");
    }

    #[test]
    fn the_last_flag_wins_and_the_rest_is_ignored() {
        let args = strings(&[
            "stray",
            "--success",
            "rel",
            "--unknown",
            "x",
            "--success",
            " \"/a\" ",
            "--always",
            "/b ",
        ]);
        let hooks = options(&args).unwrap();
        assert_eq!(hooks.success.as_deref(), Some("/a"));
        assert_eq!(hooks.always.as_deref(), Some("/b"));
        assert_eq!(hooks.failure, None);
        assert_eq!(hooks.timeout_seconds, DEFAULT_TIMEOUT_SECONDS);
    }
}
