//! `vibecoder crash-notification`: the crash channel's own state and its
//! webhook (Issues #634, #6591).
//!
//! The worker's crash notification (`worker/deno/lib/crash_notification.ts`)
//! asks this program for the parts that touch the host: the rate limit that
//! keeps a crash loop from flooding the channel, the record that starts it,
//! and the POST to `CRASH_WEBHOOK_URL`. The message itself, which must be
//! redacted, and the comment on the in-flight issue, which goes through the
//! worker's `gh` chokepoint (its write allowlist, its App identity and its
//! quota latch), stay in TypeScript.
//!
//! Usage: `vibecoder crash-notification <step> --request -`, one JSON object
//! on stdin (the webhook URL is often a secret, and argv can be read by other
//! local users) and one JSON value out on stdout.
//!
//! | step | request | answer |
//! | --- | --- | --- |
//! | `rate-limited` | `{stateDir, cooldownSeconds, nowSeconds}` | `true` when a notification went out within the cooldown |
//! | `record-sent` | `{stateDir, nowSeconds}` | `{ok: true}`, or `{ok: false, error}` |
//! | `webhook` | `{url, body, timeoutSeconds}` | `{delivered: true}`, or `{delivered: false, error}` |
//!
//! The webhook is sent with `curl` (from the `webhook` group of
//! `start_process.rs`), which every host already has, so no HTTP or TLS crate
//! is compiled on every host. The URL and the body go in a 0600 config file,
//! never in curl's arguments. Only `http` and `https` are allowed. Any answer
//! counts as delivered, as `fetch` counted it; a webhook that cannot be
//! reached is an error the caller reports.

use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::time::Duration;

use crate::hook_redaction::redact;
use crate::json::{self, Value};
use crate::start_process::{self, Finished, StartError};

/// The file the last notification's time is kept in, under `stateDir`.
const STATE_FILE: &str = "last_crash_notification";

/// The largest state file read: it holds one number.
const MAX_STATE_BYTES: u64 = 4096;

/// The largest request read from stdin.
const MAX_REQUEST_BYTES: u64 = 1024 * 1024;

/// How long the webhook may take when the caller does not say.
const DEFAULT_WEBHOOK_SECONDS: f64 = 5.0;

/// The longest a webhook may be given.
const MAX_WEBHOOK_SECONDS: f64 = 60.0;

const USAGE: &str =
    "usage: vibecoder crash-notification <rate-limited|record-sent|webhook> --request -";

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

fn state_file(state_dir: &str) -> PathBuf {
    PathBuf::from(state_dir).join(STATE_FILE)
}

/// `parseInt(text, 10)`: an optional sign and the leading digits, after
/// leading whitespace; `None` where JavaScript answers `NaN`.
fn parse_int(text: &str) -> Option<f64> {
    let trimmed = crate::host_path::js_trim(text);
    let (sign, rest) = match trimmed.as_bytes().first() {
        Some(b'-') => (-1.0, &trimmed[1..]),
        Some(b'+') => (1.0, &trimmed[1..]),
        _ => (1.0, trimmed),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<f64>().ok().map(|n| sign * n)
}

/// The `rate-limited` step: whether a notification went out within the
/// cooldown. A missing or unreadable state file is no limit, and is said on
/// stderr, as the TypeScript said it.
pub fn rate_limited(
    state_dir: &str,
    cooldown: f64,
    now: f64,
    warn: &mut dyn FnMut(String),
) -> bool {
    let path = state_file(state_dir);
    let mut content = String::new();
    let read = fs::File::open(&path).and_then(|file| {
        file.take(MAX_STATE_BYTES)
            .read_to_string(&mut content)
            .map(|_| ())
    });
    if let Err(error) = read {
        warn(format!(
            "[crash-notification] Failed to read rate-limit state: {error}: {}",
            path.display()
        ));
        return false;
    }
    match parse_int(&content) {
        Some(last_sent) => now - last_sent < cooldown,
        None => false,
    }
}

/// The `record-sent` step: write the time, creating the directory.
pub fn record_sent(state_dir: &str, now: f64) -> Value {
    let path = state_file(state_dir);
    // A failed create shows up as the failed write below.
    let _ = fs::create_dir_all(state_dir);
    match fs::write(&path, json::js_number(now)) {
        Ok(()) => json::object([("ok", Value::Bool(true))]),
        Err(error) => json::object([
            ("ok", Value::Bool(false)),
            (
                "error",
                Value::String(format!("Failed to record notification: {error}")),
            ),
        ]),
    }
}

/// A curl config value: double-quoted, with the escapes curl reads.
fn config_string(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for c in value.chars() {
        match c {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

/// The 0600 config file that carries the URL and the body, removed on drop.
struct ConfigFile(PathBuf);

impl ConfigFile {
    fn write(contents: &str) -> io::Result<ConfigFile> {
        loop {
            let random = RandomState::new().build_hasher().finish();
            let path = std::env::temp_dir().join(format!("vibecoder-webhook-{random:016x}.curlrc"));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            match options.open(&path) {
                Ok(mut file) => {
                    let written = ConfigFile(path);
                    file.write_all(contents.as_bytes())?;
                    return Ok(written);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for ConfigFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn not_delivered(error: String) -> Value {
    json::object([
        ("delivered", Value::Bool(false)),
        ("error", Value::String(redact(&error))),
    ])
}

/// The URL's host, for a message: the rest of a webhook URL is often its
/// secret.
fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    authority.rsplit('@').next().unwrap_or("")
}

/// The `webhook` step: POST `body` as JSON to `url` once.
pub fn webhook(url: &str, body: &str, timeout_seconds: f64) -> Value {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return not_delivered(format!(
            "the crash webhook URL must be http or https (host {:?})",
            host_of(url)
        ));
    }
    let seconds = if timeout_seconds.is_finite() && timeout_seconds >= 1.0 {
        timeout_seconds.min(MAX_WEBHOOK_SECONDS)
    } else {
        DEFAULT_WEBHOOK_SECONDS
    };
    let config = format!(
        "url = {}\ndata-binary = {}\n",
        config_string(url),
        config_string(body)
    );
    let file = match ConfigFile::write(&config) {
        Ok(file) => file,
        Err(error) => return not_delivered(format!("the request could not be written: {error}")),
    };
    let max_time = format!("{}", seconds.ceil());
    let args = [
        "--silent",
        "--show-error",
        "--proto",
        "=http,https",
        "--max-time",
        max_time.as_str(),
        "--request",
        "POST",
        "--header",
        "Content-Type: application/json",
        "--output",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
        "--config",
        &file.0.to_string_lossy(),
    ];
    let limit = Duration::from_secs_f64(seconds + 5.0);
    let cwd = std::env::temp_dir();
    // curl leaves no daemon, and this runs beside other starts in tests.
    let started = start_process::capture_stopped(
        "webhook",
        "curl",
        &args,
        limit,
        &cwd,
        start_process::CLIENT,
    );
    match started {
        Ok(captured) => match captured.finished {
            Finished::Exited(0) => json::object([("delivered", Value::Bool(true))]),
            Finished::Exited(code) => {
                // Whatever curl says, the URL's secret part is not repeated.
                let said = String::from_utf8_lossy(&captured.stderr).replace(url, host_of(url));
                not_delivered(format!(
                    "the crash webhook at {} could not be reached (curl exit {code}): {}",
                    host_of(url),
                    crate::host_path::js_trim(&said)
                ))
            }
            Finished::TimedOut => not_delivered(format!(
                "the crash webhook at {} did not answer in {}s",
                host_of(url),
                json::js_number(seconds)
            )),
        },
        Err(error @ (StartError::Refused { .. } | StartError::NotStarted { .. })) => {
            not_delivered(format!("curl could not be started: {error}"))
        }
    }
}

fn answer(step: &str, request: &Value, warn: &mut dyn FnMut(String)) -> Result<Value, String> {
    let state_dir = || match text(request, "stateDir") {
        Some(dir) if !dir.is_empty() => Ok(dir),
        _ => Err(format!(
            "crash-notification {step}: stateDir must be a non-empty string"
        )),
    };
    let now = number(request, "nowSeconds").unwrap_or(f64::NAN);
    match step {
        "rate-limited" => {
            let cooldown = number(request, "cooldownSeconds").unwrap_or(0.0);
            Ok(Value::Bool(rate_limited(state_dir()?, cooldown, now, warn)))
        }
        "record-sent" => Ok(record_sent(state_dir()?, now)),
        "webhook" => {
            let url = text(request, "url").unwrap_or("");
            let body = text(request, "body").unwrap_or("");
            let timeout = number(request, "timeoutSeconds").unwrap_or(DEFAULT_WEBHOOK_SECONDS);
            Ok(webhook(url, body, timeout))
        }
        other => Err(format!("unknown crash-notification step: {other}")),
    }
}

pub fn run(args: &[String]) -> Result<String, String> {
    let [step, flag, source] = args else {
        return Err(USAGE.to_string());
    };
    if flag != "--request" || source != "-" {
        return Err(USAGE.to_string());
    }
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
    let request = match json::parse_at(&text) {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-crash-{name}-{}-{:x}",
            std::process::id(),
            RandomState::new().build_hasher().finish()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_cooldown_starts_when_a_notification_is_recorded() {
        let dir = scratch("cooldown");
        let state = dir.join("state");
        let state = state.to_str().unwrap();
        let mut warnings = Vec::new();
        assert!(!rate_limited(state, 600.0, 1000.0, &mut |w| warnings.push(w)));
        assert_eq!(warnings.len(), 1, "a first read says it found nothing");
        assert_eq!(record_sent(state, 1_000_000.0).compact(), r#"{"ok":true}"#);
        assert!(rate_limited(state, 600.0, 1_000_100.0, &mut |_| {}));
        assert!(!rate_limited(state, 600.0, 1_000_601.0, &mut |_| {}));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_state_file_that_is_not_a_number_is_no_limit() {
        let dir = scratch("garbage");
        fs::write(dir.join(STATE_FILE), "never").unwrap();
        assert!(!rate_limited(
            dir.to_str().unwrap(),
            600.0,
            1.0,
            &mut |_| {}
        ));
        fs::write(dir.join(STATE_FILE), " 990 trailing").unwrap();
        assert!(rate_limited(
            dir.to_str().unwrap(),
            600.0,
            1000.0,
            &mut |_| {}
        ));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_state_directory_that_cannot_be_made_is_reported() {
        let dir = scratch("blocked");
        let blocked = dir.join("blocked");
        fs::write(&blocked, "").unwrap();
        let answer = record_sent(blocked.to_str().unwrap(), 1.0);
        assert_eq!(
            answer.get("ok").map(Value::compact).as_deref(),
            Some("false")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn js_parse_int_reads_the_leading_number() {
        assert_eq!(parse_int("42"), Some(42.0));
        assert_eq!(parse_int("  -7x"), Some(-7.0));
        assert_eq!(parse_int("x7"), None);
        assert_eq!(parse_int(""), None);
    }

    #[test]
    fn config_values_are_quoted_for_curl() {
        assert_eq!(config_string(r#"a"b\c"#), r#""a\"b\\c""#);
        assert_eq!(config_string("l1\nl2"), r#""l1\nl2""#);
    }

    #[test]
    fn only_http_and_https_are_sent_and_the_host_alone_is_named() {
        let answer = webhook("file:///etc/passwd", "{}", 5.0);
        assert_eq!(
            answer.get("delivered").map(Value::compact).as_deref(),
            Some("false")
        );
        assert_eq!(
            host_of("https://user:pw@hooks.example.com/T0/secret?x=1"),
            "hooks.example.com"
        );
        assert_eq!(host_of("hooks.example.com/abc"), "hooks.example.com");
    }

    #[test]
    fn a_webhook_gets_the_body_as_json_in_one_post() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = Vec::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.push(line);
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            stream
                .write_all(b"HTTP/1.1 500 Oops\r\ncontent-length: 0\r\n\r\n")
                .unwrap();
            (head, String::from_utf8(body).unwrap())
        });
        let body = r#"{"worker_id":"w \"1\"","exit_code":143}"#;
        let answer = webhook(&format!("http://127.0.0.1:{port}/hook"), body, 5.0);
        // Any answer is delivered, as `fetch` counted it.
        assert_eq!(answer.compact(), r#"{"delivered":true}"#);
        let (head, received) = server.join().unwrap();
        assert!(head[0].starts_with("POST /hook "), "{head:?}");
        assert!(
            head.iter()
                .any(|l| l.eq_ignore_ascii_case("content-type: application/json\r\n")),
            "{head:?}"
        );
        assert_eq!(received, body);
    }

    #[test]
    fn an_unreachable_webhook_is_an_error_naming_only_its_host() {
        // Port 9 on loopback: nothing listens there.
        let answer = webhook("http://127.0.0.1:9/T0/very-secret-path", "{}", 2.0);
        assert_eq!(
            answer.get("delivered").map(Value::compact).as_deref(),
            Some("false")
        );
        let error = text(&answer, "error").unwrap_or("");
        assert!(error.contains("127.0.0.1:9"), "{error}");
        assert!(!error.contains("very-secret-path"), "{error}");
    }
}
