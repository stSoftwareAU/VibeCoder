//! `vibecoder host-failure-hook`: the host's `callbacks.host_failure` hook
//! (Issues #2107, #6591).
//!
//! A host-level failure (the launcher crash-looping, the checkout update
//! failing run after run) happens before any issue is claimed and before a
//! container exists, so none of the post-run hooks can report it. This is that
//! report, on the contract the post-run callbacks use (`run_callbacks.rs`): a
//! versioned JSON document at `VIBECODER_CALLBACK_CONTEXT`, scalar
//! `VIBECODER_*` facts, a cleared environment and a bounded start. The restart
//! recorder (`worker/deno/lib/container_restart_backoff.ts`) and the checkout
//! update (`worker/deno/lib/checkout_update.ts`) both fire it through here.
//!
//! Usage: `vibecoder host-failure-hook <step> --request <json|->`, one JSON
//! object in (`-` reads it from stdin, as the worker sends it, since the
//! payload carries the log tail) and one JSON value out on stdout.
//!
//! | step | request | answer |
//! | --- | --- | --- |
//! | `read` | `{configPath}` | `{kind: "none"}`, `{kind: "hook", path, timeoutSeconds}` or `{kind: "invalid", error}` |
//! | `invoke` | `{payload, hook: {path, timeoutSeconds}, facts: {version, commit}, inheritedFromPrefix?}` | `{event, path, status, exitCode, stdout, stderr, durationMs}` |
//!
//! Neither step fails on what it is asked about. A missing, unreadable or
//! malformed configuration is `none` or `invalid`, never repaired; a hook that
//! cannot start is `spawn_failed`. The failure being escalated is not made
//! worse by the escalation.
//!
//! The read is targeted: only `callbacks.host_failure` and
//! `callbacks.timeout_seconds` are validated, so a container-only hook path
//! elsewhere in the block cannot stop the host hook from firing. The log tail
//! in the payload is redacted by the caller before it reaches this program.

use std::fs::File;
use std::io::{self, Read};
use std::time::Instant;

use crate::host_path::js_trim;
use crate::json::{self, Value};
use crate::run_callbacks::{self, Env, SCHEMA_VERSION, inherited_env, run_hook};

/// The event name the hook fires under.
const EVENT: &str = "host_failure";

/// `callbacks.timeout_seconds` when it is not set.
const DEFAULT_TIMEOUT_SECONDS: f64 = 60.0;

/// The longest budget a hook may be given.
const MAX_TIMEOUT_SECONDS: f64 = 3600.0;

/// The largest configuration file read. An operator's `.config.json` is a
/// few kilobytes; anything near this is not one.
const MAX_CONFIG_BYTES: u64 = 4 * 1024 * 1024;

/// The largest request read from stdin: the log tail is 40 lines, so a
/// request near this is not one.
const MAX_REQUEST_BYTES: u64 = 16 * 1024 * 1024;

const USAGE: &str = "usage: vibecoder host-failure-hook <read|invoke> --request <json|->";

fn invalid(error: String) -> Value {
    json::object([("kind", "invalid".into()), ("error", Value::String(error))])
}

fn none() -> Value {
    json::object([("kind", "none".into())])
}

/// How the TypeScript validation quoted a value it refused.
fn show(value: &Value) -> String {
    match value {
        Value::String(_) => value.compact(),
        Value::Array(_) => "an array".to_string(),
        Value::Null => "null".to_string(),
        Value::Object(_) => "an object".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(n) => json::js_number(*n),
    }
}

/// Read the file, refusing one too large to be a configuration.
fn read_config(path: &str) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(io::Error::other(format!(
            "it is larger than {MAX_CONFIG_BYTES} bytes"
        )));
    }
    Ok(bytes)
}

/// `callbacks.timeout_seconds`: a whole number of seconds from 1 to 3600.
fn timeout_seconds(value: Option<&Value>) -> Result<f64, String> {
    match value {
        None => Ok(DEFAULT_TIMEOUT_SECONDS),
        Some(Value::Number(n)) if n.fract() == 0.0 && *n > 0.0 && *n <= MAX_TIMEOUT_SECONDS => {
            Ok(*n)
        }
        Some(other) => Err(format!(
            "callbacks.timeout_seconds must be a whole number of seconds between 1 and {}, got {}",
            json::js_number(MAX_TIMEOUT_SECONDS),
            show(other)
        )),
    }
}

/// `callbacks.host_failure`: a trimmed absolute path.
fn hook_path(value: &Value) -> Result<String, String> {
    let field = "callbacks.host_failure";
    let Value::String(text) = value else {
        return Err(format!(
            "{field} must be a string path to an executable, got {}",
            show(value)
        ));
    };
    if text.contains('\0') {
        return Err(format!("{field} must not contain a NUL character"));
    }
    let path = js_trim(text);
    if path.is_empty() {
        return Err(format!("{field} must be a non-empty path to an executable"));
    }
    if !path.starts_with('/') {
        return Err(format!(
            "{field} must be an absolute path on the worker's filesystem (got {}); a relative \
             path is rejected because the worker's working directory changes between runs",
            show(&Value::String(path.to_string()))
        ));
    }
    Ok(path.to_string())
}

/// The `read` step. A missing file, a configuration with no `callbacks`
/// block, and a block without `host_failure` all mean no hook. Everything
/// else the operator must see is `invalid`, with the message.
pub fn read(config_path: &str) -> Value {
    let bytes = match read_config(config_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return none(),
        Err(error) => return invalid(format!("{config_path} could not be read: {error}")),
    };
    let Ok(text) = String::from_utf8(bytes) else {
        return invalid(format!("{config_path} is not valid JSON: it is not UTF-8"));
    };
    let parsed = match json::parse_at(&text) {
        Ok(parsed) => parsed,
        Err((line, column)) => {
            return invalid(format!(
                "{config_path} is not valid JSON: it stops at line {line}, column {column}"
            ));
        }
    };
    if !matches!(parsed, Value::Object(_)) {
        return invalid(format!("{config_path} must contain a JSON object"));
    }
    let block = match parsed.get("callbacks") {
        None | Some(Value::Null) => return none(),
        Some(block @ Value::Object(_)) => block,
        Some(other) => {
            return invalid(format!(
                "callbacks must be an object of hook paths, got {}",
                show(other)
            ));
        }
    };
    let timeout = match timeout_seconds(block.get("timeout_seconds")) {
        Ok(timeout) => timeout,
        Err(error) => return invalid(error),
    };
    let Some(raw) = block.get("host_failure") else {
        return none();
    };
    match hook_path(raw) {
        Ok(path) => json::object([
            ("kind", "hook".into()),
            ("path", Value::String(path)),
            ("timeoutSeconds", Value::Number(timeout)),
        ]),
        Err(error) => invalid(error),
    }
}

/// A copy of a request value, which the JSON type does not clone.
fn copy(value: &Value) -> Value {
    json::parse(&value.compact()).unwrap_or(Value::Null)
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Value::String(text)) => Some(text),
        _ => None,
    }
}

/// A scalar as `String(value)` wrote it into the environment.
fn scalar(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(n) => Some(json::js_number(*n)),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// The versioned document handed to the hook. Additive against the post-run
/// contract, so `schemaVersion` is the same: a new event breaks no field an
/// existing hook reads. Optional facts are omitted rather than guessed.
pub fn document(payload: &Value, facts: &Value) -> Value {
    let mut entries = vec![
        (
            "schemaVersion".to_string(),
            Value::Number(SCHEMA_VERSION.into()),
        ),
        ("event".to_string(), EVENT.into()),
    ];
    let present = |key: &str| payload.get(key).map(copy);
    for key in [
        "host",
        "condition",
        "phase",
        "consecutiveFailures",
        "streakStartedAt",
        "delivery",
        "attempt",
    ] {
        entries.push((key.to_string(), present(key).unwrap_or(Value::Null)));
    }
    for key in [
        "lastExitStatus",
        "backoffSeconds",
        "logTail",
        "detail",
        "checkout",
    ] {
        if let Some(value) = present(key) {
            entries.push((key.to_string(), value));
        }
    }
    for (key, fact) in [("workerVersion", "version"), ("workerCommit", "commit")] {
        if let Some(value) = text(facts, fact) {
            entries.push((key.to_string(), value.into()));
        }
    }
    Value::Object(entries)
}

/// The inherited minimum plus the `VIBECODER_*` scalars. Multi-line facts
/// (`logTail`, `detail`) stay in the document, where no environment-size
/// limit can turn them into a start failure.
pub fn env(payload: &Value, facts: &Value, read: &dyn Fn(&str) -> Option<String>) -> Env {
    let mut env = inherited_env(read);
    let delivery = payload.get("delivery");
    let scalars = [
        ("CALLBACK_SCHEMA_VERSION", Some(SCHEMA_VERSION.to_string())),
        ("CALLBACK_EVENT", Some(EVENT.to_string())),
        ("HOST", scalar(payload.get("host"))),
        ("HOST_FAILURE_CONDITION", scalar(payload.get("condition"))),
        ("HOST_FAILURE_PHASE", scalar(payload.get("phase"))),
        (
            "CONSECUTIVE_FAILURES",
            scalar(payload.get("consecutiveFailures")),
        ),
        ("LAST_EXIT_STATUS", scalar(payload.get("lastExitStatus"))),
        ("BACKOFF_SECONDS", scalar(payload.get("backoffSeconds"))),
        ("STREAK_STARTED_AT", scalar(payload.get("streakStartedAt"))),
        (
            "DELIVERY_KIND",
            scalar(delivery.and_then(|d| d.get("kind"))),
        ),
        (
            "DELIVERY_COUNT",
            scalar(delivery.and_then(|d| d.get("count"))),
        ),
        ("ATTEMPT", scalar(payload.get("attempt"))),
        ("WORKER_VERSION", scalar(facts.get("version"))),
        ("WORKER_COMMIT", scalar(facts.get("commit"))),
    ];
    for (name, value) in scalars {
        if let Some(value) = value {
            env.push((format!("VIBECODER_{name}"), value));
        }
    }
    env
}

/// The `invoke` step: run the hook once. Never fails: the hook's own fault
/// comes back as `failed`, `timed_out` or `spawn_failed`.
pub fn invoke(request: &Value) -> Value {
    let empty = Value::Object(Vec::new());
    let payload = request.get("payload").unwrap_or(&empty);
    let facts = request.get("facts").unwrap_or(&empty);
    let hook = request.get("hook").unwrap_or(&empty);
    let path = text(hook, "path").unwrap_or("");
    // The read step bounded it; a caller that did not is held to the same.
    let timeout = match hook.get("timeoutSeconds") {
        Some(Value::Number(n)) if *n >= 1.0 => n.min(MAX_TIMEOUT_SECONDS).floor(),
        _ => DEFAULT_TIMEOUT_SECONDS,
    };
    let started = Instant::now();
    let invocation = run_callbacks::invoke(
        "host_failure",
        path,
        &document(payload, facts),
        env(payload, facts, &|name| inherited(request, name)),
        timeout as u64,
        &|path, env, timeout| run_hook(path, env.clone(), timeout, false),
    );
    let duration = started.elapsed().as_millis() as f64;
    json::object([
        ("event", EVENT.into()),
        ("path", path.into()),
        ("status", invocation.status.as_str().into()),
        ("exitCode", Value::Number(invocation.exit_code.into())),
        ("stdout", Value::String(invocation.stdout)),
        ("stderr", Value::String(invocation.stderr)),
        ("durationMs", Value::Number(duration)),
    ])
}

/// Where a caller describing another host (a test) puts the values the hook
/// inherits: `<prefix><NAME>` in this program's environment, never argv,
/// which other processes can read.
const INHERITED_PREFIX: &str = "VIBECODER_HOST_HOOK_INHERITED_";

/// An inherited variable: from the prefixed copies when the request says the
/// caller set them, otherwise this process's own.
fn inherited(request: &Value, name: &str) -> Option<String> {
    if matches!(request.get("inheritedFromPrefix"), Some(Value::Bool(true))) {
        std::env::var(format!("{INHERITED_PREFIX}{name}")).ok()
    } else {
        std::env::var(name).ok()
    }
}

fn answer(step: &str, request: &Value) -> Result<Value, String> {
    match step {
        "read" => match request.get("configPath") {
            Some(Value::String(path)) if !path.is_empty() => Ok(read(path)),
            _ => Err("host-failure-hook read: configPath must be a non-empty string".to_string()),
        },
        "invoke" => Ok(invoke(request)),
        other => Err(format!("unknown host-failure-hook step: {other}")),
    }
}

pub fn run(args: &[String]) -> Result<String, String> {
    let [step, flag, request] = args else {
        return Err(USAGE.to_string());
    };
    if flag != "--request" {
        return Err(USAGE.to_string());
    }
    // `-` reads it from stdin, where a payload's log tail is neither cut by
    // an argument's size limit nor readable by other local users.
    let read;
    let request = if request == "-" {
        let mut text = String::new();
        io::stdin()
            .take(MAX_REQUEST_BYTES + 1)
            .read_to_string(&mut text)
            .map_err(|error| format!("the request could not be read from stdin: {error}"))?;
        if text.len() as u64 > MAX_REQUEST_BYTES {
            return Err(format!(
                "the request is larger than {MAX_REQUEST_BYTES} bytes"
            ));
        }
        read = text;
        read.as_str()
    } else {
        request.as_str()
    };
    let request = match json::parse_at(request) {
        Ok(request @ Value::Object(_)) => request,
        Ok(_) => return Err("the request must be a JSON object".to_string()),
        Err((line, column)) => {
            return Err(format!(
                "the request is not valid JSON (it stops at line {line}, column {column})"
            ));
        }
    };
    answer(step, &request).map(|answer| answer.compact())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::callback_conformance::{Scratch, write_hook};
    use std::fs;

    fn config(scratch: &Scratch, body: &str) -> String {
        let path = format!("{}/config.json", scratch.path());
        fs::write(&path, body).unwrap();
        path
    }

    fn kind(value: &Value) -> &str {
        text(value, "kind").unwrap_or("")
    }

    fn error(value: &Value) -> &str {
        text(value, "error").unwrap_or("")
    }

    #[test]
    fn absent_configuration_is_no_hook() {
        let scratch = Scratch::new().unwrap();
        assert_eq!(
            kind(&read(&format!("{}/missing.json", scratch.path()))),
            "none"
        );
        assert_eq!(kind(&read(&config(&scratch, "{}"))), "none");
        assert_eq!(
            kind(&read(&config(&scratch, r#"{"callbacks":null}"#))),
            "none"
        );
        assert_eq!(
            kind(&read(&config(
                &scratch,
                r#"{"callbacks":{"success":"/c.sh"}}"#
            ))),
            "none"
        );
    }

    #[test]
    fn a_valid_hook_comes_back_with_its_timeout() {
        let scratch = Scratch::new().unwrap();
        let hook = read(&config(
            &scratch,
            r#"{"callbacks":{"host_failure":"  /opt/h.sh ","timeout_seconds":30,"success":7}}"#,
        ));
        assert_eq!(
            hook.compact(),
            r#"{"kind":"hook","path":"/opt/h.sh","timeoutSeconds":30}"#
        );
        let default = read(&config(&scratch, r#"{"callbacks":{"host_failure":"/h"}}"#));
        assert_eq!(
            default.get("timeoutSeconds").map(Value::compact).as_deref(),
            Some("60")
        );
    }

    #[test]
    fn faults_are_reported_not_repaired() {
        let scratch = Scratch::new().unwrap();
        let cases = [
            ("{ not json", "not valid JSON"),
            (r#"["callbacks"]"#, "must contain a JSON object"),
            (
                r#"{"callbacks":["/h"]}"#,
                "callbacks must be an object of hook paths, got an array",
            ),
            (
                r#"{"callbacks":{"host_failure":"hooks/h.sh"}}"#,
                "absolute path",
            ),
            (r#"{"callbacks":{"host_failure":7}}"#, "got 7"),
            (r#"{"callbacks":{"host_failure":"   "}}"#, "non-empty"),
            (r#"{"callbacks":{"host_failure":"/h\u0000x"}}"#, "NUL"),
            (
                r#"{"callbacks":{"host_failure":"/h","timeout_seconds":99999}}"#,
                "callbacks.timeout_seconds must be a whole number of seconds between 1 and 3600, got 99999",
            ),
            (
                r#"{"callbacks":{"host_failure":"/h","timeout_seconds":0}}"#,
                "callbacks.timeout_seconds must be a whole number of seconds between 1 and 3600, got 0",
            ),
            (
                r#"{"callbacks":{"host_failure":"/h","timeout_seconds":-1}}"#,
                "callbacks.timeout_seconds must be a whole number of seconds between 1 and 3600, got -1",
            ),
            (
                r#"{"callbacks":{"host_failure":"/h","timeout_seconds":1.5}}"#,
                "got 1.5",
            ),
        ];
        for (body, expected) in cases {
            let answer = read(&config(&scratch, body));
            assert_eq!(kind(&answer), "invalid", "{body}");
            assert!(
                error(&answer).contains(expected),
                "{body}: {}",
                error(&answer)
            );
        }
        let unreadable = read(scratch.path());
        assert_eq!(kind(&unreadable), "invalid");
        assert!(error(&unreadable).contains("could not be read"));
    }

    #[test]
    fn an_oversized_configuration_is_refused() {
        let scratch = Scratch::new().unwrap();
        let body = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_CONFIG_BYTES as usize));
        let answer = read(&config(&scratch, &body));
        assert!(error(&answer).contains("larger than"), "{}", error(&answer));
    }

    fn payload() -> Value {
        json::parse(
            r#"{"host":"GRQ-1","condition":"launcher","phase":"worker_run",
            "consecutiveFailures":4,"lastExitStatus":17,"backoffSeconds":120,
            "streakStartedAt":"2026-12-31T00:00:00.000Z",
            "delivery":{"kind":"first","count":1},"attempt":1,
            "logTail":"line one\nline two"}"#,
        )
        .unwrap()
    }

    #[test]
    fn the_hook_gets_the_document_and_scalars_only() {
        let scratch = Scratch::new().unwrap();
        let out = format!("{}/seen", scratch.path());
        let hook = write_hook(
            scratch.path(),
            "hook.sh",
            &format!("env > '{out}.env'\ncat \"$VIBECODER_CALLBACK_CONTEXT\" > '{out}.json'"),
        )
        .unwrap();
        let request = json::object([
            ("payload", payload()),
            (
                "hook",
                json::object([
                    ("path", Value::String(hook)),
                    ("timeoutSeconds", Value::Number(5.0)),
                ]),
            ),
            ("facts", json::object([("version", "1.2.3".into())])),
        ]);
        let answer = invoke(&request);
        assert_eq!(text(&answer, "status"), Some("ok"), "{}", answer.compact());

        let document = json::parse(&fs::read_to_string(format!("{out}.json")).unwrap()).unwrap();
        assert_eq!(text(&document, "event"), Some("host_failure"));
        assert_eq!(text(&document, "logTail"), Some("line one\nline two"));
        assert_eq!(text(&document, "workerVersion"), Some("1.2.3"));
        assert!(document.get("workerCommit").is_none());
        assert!(document.get("detail").is_none());

        let seen = fs::read_to_string(format!("{out}.env")).unwrap();
        for line in [
            "VIBECODER_CALLBACK_EVENT=host_failure",
            "VIBECODER_HOST=GRQ-1",
            "VIBECODER_HOST_FAILURE_PHASE=worker_run",
            "VIBECODER_CONSECUTIVE_FAILURES=4",
            "VIBECODER_LAST_EXIT_STATUS=17",
            "VIBECODER_DELIVERY_KIND=first",
            "VIBECODER_DELIVERY_COUNT=1",
            "VIBECODER_WORKER_VERSION=1.2.3",
        ] {
            assert!(
                seen.lines().any(|l| l == line),
                "{line} missing from {seen}"
            );
        }
        assert!(!seen.contains("line one"), "{seen}");
        assert!(!seen.contains("VIBECODER_WORKER_COMMIT"), "{seen}");
    }

    #[test]
    fn a_hook_that_cannot_start_is_spawn_failed() {
        let request = json::object([
            ("payload", payload()),
            (
                "hook",
                json::object([
                    ("path", "/nonexistent/vc-hook".into()),
                    ("timeoutSeconds", Value::Number(5.0)),
                ]),
            ),
        ]);
        let answer = invoke(&request);
        assert_eq!(text(&answer, "status"), Some("spawn_failed"));
        assert_eq!(
            answer.get("exitCode").map(Value::compact).as_deref(),
            Some("-1")
        );
    }

    #[test]
    fn the_steps_refuse_what_they_cannot_use() {
        assert!(run(&["read".into(), "--request".into(), "{}".into()]).is_err());
        assert!(run(&["nope".into(), "--request".into(), "{}".into()]).is_err());
        assert!(run(&["read".into()]).is_err());
    }
}
