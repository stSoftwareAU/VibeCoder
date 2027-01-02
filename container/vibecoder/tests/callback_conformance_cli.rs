//! `vibecoder callback-conformance` as run in the worker's container (Issue
//! #6574): a hook past its limit is stopped with every process it left.
//!
//! Each case runs the built program, which starts each hook under a process of
//! its own; a test thread must never adopt orphans.
#![cfg(target_os = "linux")]

mod common;

use common::{Scratch, alive, bystander};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Output};

/// `daemon <name> <seconds>` leaves a sleep in another session, with no parent,
/// environment or held output, and writes its pid to `<name>` beside the hook.
const DAEMON: &str = r#"dir=$(dirname "$0")
daemon() {
    setsid env -i /bin/sh -c '/bin/sleep "$1" >/dev/null 2>&1 & echo $! > "$0"' "$dir/$1" "$2"
}"#;

/// Write an executable hook and return its path. A short-lived child does the
/// writing, so no thread holds the file open for writing when another forks.
fn hook(scratch: &Scratch, name: &str, body: &str) -> String {
    let path = scratch.0.join(name).to_str().unwrap().to_string();
    let text = format!("#!/bin/sh\n{DAEMON}\n{body}\n");
    #[expect(
        clippy::disallowed_methods,
        reason = "the test writes its hook through a child of its own"
    )]
    let mut command = Command::new("/bin/sh");
    command.args(["-c", r#"printf '%s' "$2" > "$1""#, "sh", &path, &text]);
    assert!(command.status().unwrap().success());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    path
}

/// The built program, with nothing in its environment but `PATH`.
fn vibecoder() -> Command {
    #[expect(
        clippy::disallowed_methods,
        reason = "the test starts the program it tests, with exactly the environment it states"
    )]
    let mut command = Command::new(env!("CARGO_BIN_EXE_vibecoder"));
    command.env_clear().env("PATH", "/usr/bin:/bin");
    command
}

fn conformance(timeout_seconds: &str, hooks: &[(&str, &str)]) -> Output {
    let mut command = vibecoder();
    command.args(["callback-conformance", "--timeout-seconds", timeout_seconds]);
    for (event, path) in hooks {
        command.args([&format!("--{event}"), *path]);
    }
    command.output().unwrap()
}

/// Assert the exit code and that stdout holds `expected`.
fn assert_reported(output: &Output, code: i32, expected: &str) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let all = format!("{}\nstdout: {stdout}\nstderr: {stderr}", output.status);
    assert_eq!(output.status.code(), Some(code), "{all}");
    assert!(stdout.contains(expected), "no {expected:?} in {all}");
}

#[test]
fn a_hook_past_its_limit_is_stopped_with_its_daemon() {
    let scratch = Scratch::new("callback-cli-limit");
    let cycle = hook(
        &scratch,
        "cycle.sh",
        "daemon daemon 60\nsleep 60 >/dev/null 2>&1",
    );
    let mut bystander = bystander();
    let output = conformance("2", &[("cycle", &cycle)]);
    assert_reported(&output, 1, "cycle=timed_out(exit 124)");
    assert!(
        !alive(&scratch.pid("daemon")),
        "the daemon is still running"
    );
    assert!(alive(&bystander.id().to_string()));
    bystander.kill().unwrap();
    bystander.wait().unwrap();
}

#[test]
fn a_process_holding_an_exited_hooks_output_is_stopped() {
    let scratch = Scratch::new("callback-cli-holder");
    let cycle = hook(
        &scratch,
        "cycle.sh",
        "setsid sleep 60 &\necho $! > \"$dir/holder\"\nexit 0",
    );
    let output = conformance("2", &[("cycle", &cycle)]);
    assert_reported(&output, 1, "cycle=timed_out(exit 124)");
    assert!(
        !alive(&scratch.pid("holder")),
        "the holder is still running"
    );
}

#[test]
fn a_daemon_an_earlier_hook_left_keeps_running() {
    let scratch = Scratch::new("callback-cli-earlier");
    // It ends by itself: nothing here stops it.
    let success = hook(&scratch, "success.sh", "daemon earlier 20");
    let cycle = hook(
        &scratch,
        "cycle.sh",
        "daemon later 60\nsleep 60 >/dev/null 2>&1",
    );
    let output = conformance("2", &[("success", &success), ("cycle", &cycle)]);
    assert_reported(&output, 1, "cycle=timed_out(exit 124)");
    assert_reported(&output, 1, "success=ok");
    assert!(
        alive(&scratch.pid("earlier")),
        "the earlier daemon was stopped"
    );
    assert!(!alive(&scratch.pid("later")), "the daemon is still running");
}

#[test]
fn a_hook_that_waits_for_its_stopped_daemon_to_go_finishes() {
    let scratch = Scratch::new("callback-cli-wait");
    let cycle = hook(
        &scratch,
        "cycle.sh",
        "daemon gone 60\npid=$(cat \"$dir/gone\")\nkill \"$pid\"\n\
         while kill -0 \"$pid\" 2>/dev/null; do sleep 0.05; done",
    );
    let output = conformance("10", &[("cycle", &cycle)]);
    assert_reported(&output, 0, "7/7 checks passed");
}

#[test]
fn a_hook_that_kills_its_runner_is_reported_as_failed() {
    let scratch = Scratch::new("callback-cli-killed");
    let success = hook(&scratch, "success.sh", "kill -KILL $PPID");
    let output = conformance("10", &[("success", &success)]);
    assert_reported(&output, 1, "success=failed(exit 137)");
    assert_reported(&output, 1, "the process that ran the hook ended early");
}

#[test]
fn the_hook_runner_refuses_arguments_it_cannot_use() {
    let run = |args: &[&str]| {
        vibecoder()
            .arg("run-callback-hook")
            .args(args)
            .output()
            .unwrap()
    };
    let refused: [&[&str]; 3] = [&[], &["soon", "/bin/true"], &["1000", "/bin/true", "extra"]];
    for args in refused {
        let output = run(args);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        assert_eq!(String::from_utf8_lossy(&output.stdout), "", "{args:?}");
        assert_eq!(
            String::from_utf8_lossy(&output.stderr),
            "vibecoder: run-callback-hook takes <timeout-ms> <path>\n",
            "{args:?}"
        );
    }
    let output = run(&["1000", "/bin/true"]);
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&output.stdout), "ok 0 \"\"\n");
}

#[test]
fn the_hook_runner_preserves_both_output_streams() {
    let scratch = Scratch::new("callback-cli-output");
    let path = hook(
        &scratch,
        "output.sh",
        r#"printf 'first "quoted"\nsecond\n'
printf 'error one\nerror two\n' >&2
exit 7"#,
    );
    let output = vibecoder()
        .args(["run-callback-hook", "1000", &path])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        concat!(
            r#"failed 7 "first \"quoted\"\nsecond""#,
            "\nerror one\nerror two"
        )
    );
    assert_eq!(String::from_utf8_lossy(&output.stderr), "");
}
