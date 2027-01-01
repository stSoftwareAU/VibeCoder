//! `vibecoder run-mode` as a launcher runs it (Issues #4146, #6367): stdout is
//! the mode alone, and a refusal prints one line to stderr and nothing a
//! launcher could take for a mode.
//!
//! Each case clears the environment and sets only what it states.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "vibecoder-run-mode-cli-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// Run `vibecoder run-mode <args>` in `cwd` with exactly `vars` set.
fn run_mode(cwd: &Path, args: &[&str], vars: &[(&str, &str)]) -> Output {
    #[expect(
        clippy::disallowed_methods,
        reason = "the test starts the program it tests, with exactly the environment it states"
    )]
    let mut command = Command::new(env!("CARGO_BIN_EXE_vibecoder"));
    command
        .arg("run-mode")
        .args(args)
        .current_dir(cwd)
        .env_clear();
    for (name, value) in vars {
        command.env(name, value);
    }
    command.output().unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[test]
fn with_no_configuration_stdout_is_container_alone() {
    let dir = scratch("none");
    let output = run_mode(&dir, &[], &[]);
    assert!(output.status.success());
    assert_eq!(text(&output.stdout), "container\n");
    assert_eq!(text(&output.stderr), "");
}

#[test]
fn the_checkout_file_is_read_unless_config_path_or_config_names_another() {
    let dir = scratch("files");
    fs::write(dir.join(".config.json"), r#"{"run_mode": "native"}"#).unwrap();
    fs::write(dir.join("other.json"), r#"{"run_mode": "container"}"#).unwrap();
    fs::write(dir.join("third.json"), r#"{"run_mode": "vm"}"#).unwrap();

    let checkout = run_mode(&dir, &[], &[]);
    assert!(!checkout.status.success());
    assert!(text(&checkout.stderr).contains("names the removed run mode \"native\""));

    let named = run_mode(&dir, &[], &[("CONFIG_PATH", "other.json")]);
    assert!(named.status.success(), "{}", text(&named.stderr));
    assert_eq!(text(&named.stdout), "container\n");

    // --config wins over CONFIG_PATH.
    let flag = run_mode(
        &dir,
        &["--config", "third.json"],
        &[("CONFIG_PATH", "other.json")],
    );
    assert!(!flag.status.success());
    assert!(text(&flag.stderr).contains("is not a run mode: \"vm\""));
}

#[test]
fn a_refusal_prints_one_line_to_stderr_and_nothing_to_stdout() {
    let dir = scratch("refusal");
    let output = run_mode(&dir, &[], &[("VIBE_RUN_MODE", "seatbelt")]);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stdout), "");
    assert_eq!(
        text(&output.stderr),
        "vibecoder: VIBE_RUN_MODE names the removed run mode \"seatbelt\": containment is \
         mandatory (Issue #4) — the worker runs only inside the container. Remove \"run_mode\" \
         from .config.json (or unset VIBE_RUN_MODE); ./setup.sh installs the container \
         runtime.\n"
    );
}

#[test]
fn the_variable_wins_over_the_file_the_program_reads() {
    // The file names a removed mode, so only the variable can make this pass:
    // `run` has to read VIBE_RUN_MODE and put it before the file.
    let dir = scratch("override");
    fs::write(dir.join(".config.json"), r#"{"run_mode": "native"}"#).unwrap();
    let output = run_mode(&dir, &[], &[("VIBE_RUN_MODE", "container")]);
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert_eq!(text(&output.stdout), "container\n");
    // A blank variable is no selection, so the file's removed mode is refused.
    let blank = run_mode(&dir, &[], &[("VIBE_RUN_MODE", "  ")]);
    assert_eq!(blank.status.code(), Some(1));
    assert!(
        text(&blank.stderr).starts_with(
            "vibecoder: Configuration key \"run_mode\" names the removed run mode \"native\""
        ),
        "{}",
        text(&blank.stderr)
    );
}

#[test]
fn no_reachable_container_runtime_never_changes_the_mode() {
    // No PATH, no DOCKER_HOST, no CONTAINER_HOST: nothing a runtime could be
    // found by. The mode stays container, so a missing runtime stays the
    // launcher's fatal error and is never a reason to run on the host.
    let dir = scratch("no-runtime");
    for file in [None, Some(r#"{"run_mode": "container"}"#)] {
        if let Some(body) = file {
            fs::write(dir.join(".config.json"), body).unwrap();
        }
        let output = run_mode(&dir, &[], &[("PATH", ""), ("HOME", "/tmp")]);
        assert!(output.status.success(), "{}", text(&output.stderr));
        assert_eq!(text(&output.stdout), "container\n");
    }
}

#[test]
fn a_file_that_is_not_json_is_refused_naming_it() {
    let dir = scratch("broken");
    fs::write(dir.join("broken.json"), "{ not json").unwrap();
    let output = run_mode(&dir, &["--config", "broken.json"], &[]);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stdout), "");
    assert_eq!(
        text(&output.stderr),
        "vibecoder: Cannot resolve the run mode: broken.json is not readable JSON (it stops \
         at line 1, column 3). Fix it, or re-run ./setup.sh.\n"
    );
}
