//! `vibecoder log-dir` as a launcher runs it (Issues #873, #6366): stdout is
//! the directory alone, notices go to stderr, and a refusal prints nothing a
//! launcher could take for a directory.
//!
//! Each case clears the environment and sets only what it states, so no
//! answer comes from the host running the tests.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// A fresh directory of this case's own.
fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "vibecoder-log-dir-cli-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap()
}

/// Run `vibecoder log-dir <args>` in `cwd` with exactly `vars` set.
fn log_dir(cwd: &Path, args: &[&str], vars: &[(&str, &str)]) -> Output {
    #[expect(
        clippy::disallowed_methods,
        reason = "the test starts the program it tests, with exactly the environment it states"
    )]
    let mut command = Command::new(env!("CARGO_BIN_EXE_vibecoder"));
    command
        .arg("log-dir")
        .args(args)
        .current_dir(cwd)
        .env_clear();
    for (name, value) in vars {
        command.env(name, value);
    }
    command.output().unwrap()
}

fn stdout(output: &Output) -> String {
    String::from_utf8(output.stdout.clone()).unwrap()
}

fn stderr(output: &Output) -> String {
    String::from_utf8(output.stderr.clone()).unwrap()
}

#[test]
fn a_pinned_directory_is_the_whole_of_stdout() {
    let dir = scratch("pinned");
    let config = dir.join("vibe.json");
    fs::write(&config, r#"{"log_dir": "~/fleet-logs", "repos": ["a/b"]}"#).unwrap();
    let output = log_dir(
        &dir,
        &["--config", text(&config)],
        &[("HOME", "/home/vibe")],
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "/home/vibe/fleet-logs\n");
    assert_eq!(stderr(&output), "");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn notices_go_to_stderr_and_the_directory_alone_to_stdout() {
    let home = scratch("notices");
    fs::create_dir(home.join("logs")).unwrap();
    let home_text = text(&home);
    let output = log_dir(
        &home,
        &["--config", &format!("{home_text}/no-such.json")],
        &[("HOME", home_text), ("LOG_DIR", "/var/log/vibe")],
    );
    assert!(output.status.success(), "{}", stderr(&output));
    let expected = if cfg!(target_os = "macos") {
        format!("{home_text}/Library/Logs/vibe-coder")
    } else {
        format!("{home_text}/.local/state/vibe-coder")
    };
    if !cfg!(target_os = "windows") {
        assert_eq!(stdout(&output), format!("{expected}\n"));
    }
    let lines: Vec<String> = stderr(&output).lines().map(str::to_string).collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(
        lines[0].starts_with("[log-dir] LOG_DIR=\"/var/log/vibe\" is set but ignored"),
        "{}",
        lines[0]
    );
    assert!(
        lines[1].starts_with("[log-dir] Logs now default to "),
        "{}",
        lines[1]
    );
    fs::remove_dir_all(&home).unwrap();
}

#[test]
fn without_config_the_checkout_file_is_read_unless_config_file_names_another() {
    let dir = scratch("default-config");
    fs::write(
        dir.join(".config.json"),
        r#"{"log_dir": "/srv/checkout-logs"}"#,
    )
    .unwrap();
    let output = log_dir(&dir, &[], &[("HOME", "/home/vibe")]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "/srv/checkout-logs\n");

    let other = dir.join("other.json");
    fs::write(&other, r#"{"log_dir": "/srv/named-logs"}"#).unwrap();
    let output = log_dir(
        &dir,
        &[],
        &[("HOME", "/home/vibe"), ("CONFIG_FILE", text(&other))],
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "/srv/named-logs\n");
    fs::remove_dir_all(&dir).unwrap();
}

/// A configuration file's text, the environment, and the start of the refusal.
type Refusal<'a> = (&'a str, &'a [(&'a str, &'a str)], String);

#[test]
fn a_refusal_prints_one_line_to_stderr_and_nothing_to_stdout() {
    let dir = scratch("refusal");
    let config = dir.join(".config.json");
    let config_text = text(&config).to_string();
    let cases: [Refusal; 3] = [
        (
            "{ not json",
            &[("HOME", "/home/vibe")],
            format!("vibecoder: Cannot resolve the log directory: {config_text} is not readable JSON ("),
        ),
        (
            r#"{"log_dir": "logs"}"#,
            &[("HOME", "/home/vibe")],
            "vibecoder: .config.json \"log_dir\" must be an absolute path or start with \"~/\", but names \"logs\".".to_string(),
        ),
        (
            "{}",
            &[],
            "vibecoder: Cannot resolve the log directory: neither HOME nor USERPROFILE is set.".to_string(),
        ),
    ];
    for (body, vars, expected) in cases {
        fs::write(&config, body).unwrap();
        let output = log_dir(&dir, &["--config", &config_text], vars);
        assert!(!output.status.success(), "{body}");
        assert_eq!(stdout(&output), "", "{body}");
        let message = stderr(&output);
        assert_eq!(message.lines().count(), 1, "{body}: {message}");
        assert!(message.starts_with(&expected), "{body}: {message}");
    }
    fs::remove_dir_all(&dir).unwrap();
}
