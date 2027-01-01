//! `vibecoder release-notice` as a launcher runs it (Issues #690, #6369), with
//! `git` and `gh` stand-ins first on PATH: stdout is the notice or empty, and
//! a failed check is one line on stderr with a non-zero exit.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// A checkout with `config` as its `.config.json`, and a `bin` directory of
/// stand-ins: `git` names the origin, `gh` runs `gh_script`.
fn checkout(name: &str, config: &str, gh_script: Option<&str>) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "vibecoder-release-notice-cli-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("bin")).unwrap();
    fs::write(dir.join(".config.json"), config).unwrap();
    let script = |name: &str, body: &str| {
        let path = dir.join("bin").join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    };
    script(
        "git",
        "printf '%s\\n' \"$*\" >> \"$PWD/git.args\"
if [ -f \"$PWD/origin\" ]; then IFS= read -r url < \"$PWD/origin\"; echo \"$url\"
else echo git@github.com:owner/repo.git; fi",
    );
    if let Some(body) = gh_script {
        script("gh", body);
    }
    dir
}

/// Run `vibecoder <args…> --base-dir <dir>` with only the stand-ins on
/// PATH, so a host's own `git` or `gh` (GitHub runners have both in
/// `/usr/bin`) is never what answers. The stand-ins use shell builtins alone.
fn release_notice(dir: &Path) -> Output {
    vibecoder(&["release-notice"], dir)
}

fn vibecoder(args: &[&str], dir: &Path) -> Output {
    #[expect(
        clippy::disallowed_methods,
        reason = "the test starts the program it tests, with exactly the environment it states"
    )]
    let mut command = Command::new(env!("CARGO_BIN_EXE_vibecoder"));
    command
        .args(args)
        .arg("--base-dir")
        .arg(dir)
        .env_clear()
        .env("PATH", dir.join("bin"))
        .env("ANTHROPIC_API_KEY", "must-not-reach-gh");
    command.output().unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

const FROZEN: &str = r#"{"update_mode": "frozen", "pinned_ref": "1.0.4"}"#;

#[test]
fn a_host_behind_the_newest_release_gets_the_notice_alone_on_stdout() {
    let gh = r#"printf '%s\n' "$*" > "$PWD/gh.args"
export -p > "$PWD/gh.env"
echo '[{"tagName":"1.0.5","isDraft":false,"isPrerelease":false},{"tagName":"1.0.4","isDraft":false,"isPrerelease":false}]'"#;
    let dir = checkout("behind", FROZEN, Some(gh));
    let output = release_notice(&dir);
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert_eq!(
        text(&output.stdout),
        "A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to \
         install it.\n"
    );
    assert_eq!(text(&output.stderr), "");
    // Both ran in the checkout, asking about its own repository.
    assert_eq!(
        fs::read_to_string(dir.join("git.args")).unwrap(),
        "remote get-url origin\n"
    );
    assert_eq!(
        fs::read_to_string(dir.join("gh.args")).unwrap(),
        "release list --repo owner/repo --limit 100 --json tagName,isDraft,isPrerelease\n"
    );
    // gh got the starter's environment, not this process's secrets.
    let env = fs::read_to_string(dir.join("gh.env")).unwrap();
    assert!(!env.contains("ANTHROPIC_API_KEY"), "{env}");
}

#[test]
fn nothing_to_say_is_an_empty_line_and_success() {
    let gh = r#"echo '[{"tagName":"1.0.4","isDraft":false,"isPrerelease":false}]'"#;
    let dir = checkout("newest", FROZEN, Some(gh));
    let output = release_notice(&dir);
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert_eq!(text(&output.stdout), "\n");
    assert_eq!(text(&output.stderr), "");
}

#[test]
fn a_failed_check_is_one_line_on_stderr_and_a_non_zero_exit() {
    let dir = checkout(
        "failed",
        FROZEN,
        Some("echo 'HTTP 503: Service Unavailable' >&2; exit 1"),
    );
    let output = release_notice(&dir);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stdout), "");
    assert_eq!(
        text(&output.stderr),
        "vibecoder: gh release list failed with exit code 1: HTTP 503: Service Unavailable\n"
    );
}

#[test]
fn no_gh_on_path_is_named_as_the_reason() {
    let dir = checkout("no-gh", FROZEN, None);
    let output = release_notice(&dir);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stdout), "");
    let stderr = text(&output.stderr);
    assert!(
        stderr.starts_with("vibecoder: gh release list failed: "),
        "{stderr}"
    );
}

/// `release-check repo` is what TypeScript's `resolveRepo` asks (upgrade and
/// setup's update-mode step): the origin's `owner/repo` alone on stdout.
#[test]
fn release_check_repo_prints_the_origins_owner_and_repository() {
    let dir = checkout("repo", FROZEN, None);
    let output = vibecoder(&["release-check", "repo"], &dir);
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert_eq!(text(&output.stdout), "owner/repo\n");
    assert_eq!(text(&output.stderr), "");
}

/// Its refusal is the bare reason: the caller adds what could not be
/// resolved, so the prefix is not said twice.
#[test]
fn release_check_repo_refuses_an_origin_outside_github_with_the_reason() {
    let dir = checkout("gitlab", FROZEN, None);
    fs::write(dir.join("origin"), "https://gitlab.com/org/repo.git\n").unwrap();
    let output = vibecoder(&["release-check", "repo"], &dir);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stdout), "");
    assert_eq!(
        text(&output.stderr),
        "vibecoder: origin is not a GitHub repository: https://gitlab.com/org/repo.git\n"
    );
}
