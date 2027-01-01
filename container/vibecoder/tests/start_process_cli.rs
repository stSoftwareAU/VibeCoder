//! `vibecoder start-process` as the worker runs it (Issue #6242): at the limit
//! it stops the program with all its children, daemons included, and a normal
//! exit leaves them running.
//!
//! Each case runs the built program in a process of its own, which is what
//! lets it adopt orphans; a test thread must never do that.
#![cfg(target_os = "linux")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output};

/// A fresh directory of this case's own, where `git` and `gh` are links to
/// `sh`. Removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-start-process-cli-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for program in ["git", "gh"] {
            std::os::unix::fs::symlink("/bin/sh", dir.join(program)).unwrap();
        }
        Self(dir)
    }

    /// Run `script` as `git` for at most two seconds, with this directory as
    /// `$0` and the built program as `$1`.
    fn start(&self, script: &str) -> Output {
        #[expect(
            clippy::disallowed_methods,
            reason = "the test starts the program it tests, with exactly the environment it states"
        )]
        let mut command = Command::new(env!("CARGO_BIN_EXE_vibecoder"));
        command
            .args(["start-process", "--group", "git", "--timeout-ms", "2000"])
            .args(["--", "git", "-c", script])
            .arg(&self.0)
            .arg(env!("CARGO_BIN_EXE_vibecoder"))
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", self.0.display()));
        command.output().unwrap()
    }

    fn pid(&self, name: &str) -> String {
        let text = fs::read_to_string(self.0.join(name)).unwrap();
        text.trim().to_string()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "the test looks at the processes the program left"
)]
fn alive(pid: &str) -> bool {
    let mut command = Command::new("ps");
    let output = command.args(["-o", "stat=", "-p", pid]).output().unwrap();
    let stat = String::from_utf8_lossy(&output.stdout);
    !stat.trim().is_empty() && !stat.trim().starts_with('Z')
}

/// A process no start has anything to do with.
#[expect(
    clippy::disallowed_methods,
    reason = "the test needs a process the program must leave alone"
)]
fn bystander() -> Child {
    Command::new("sleep").arg("60").spawn().unwrap()
}

fn stderr(output: &Output) -> &str {
    std::str::from_utf8(&output.stderr).unwrap()
}

fn assert_present(path: &Path) {
    assert!(path.exists(), "{} was not written", path.display());
}

#[test]
fn a_timeout_stops_daemons_that_left_every_trace() {
    // Each daemon is in another session, its parent has exited and its
    // environment is empty. The second one is left by a nested start.
    const SCRIPT: &str = r#"
        setsid env -i /bin/sh -c '/bin/sleep 60 >/dev/null 2>&1 & echo $! > "$0"' "$0/daemon"
        "$1" start-process --group gh --timeout-ms 60000 -- gh -c '
            setsid env -i /bin/sh -c "/bin/sleep 60 >/dev/null 2>&1 & echo \$! > \"\$0\"" "$0/nested"
            sleep 60 >/dev/null 2>&1
        ' "$0" &
        sleep 60 >/dev/null 2>&1
    "#;
    let scratch = Scratch::new("timeout");
    let mut bystander = bystander();
    let output = scratch.start(SCRIPT);
    assert_eq!(output.status.code(), Some(124), "{}", stderr(&output));
    assert_eq!(
        stderr(&output).lines().last(),
        Some("vibecoder start-process: timeout: git ran longer than 2000 ms and was stopped")
    );
    for name in ["daemon", "nested"] {
        assert_present(&scratch.0.join(name));
        assert!(!alive(&scratch.pid(name)), "{name} is still running");
    }
    assert!(alive(&bystander.id().to_string()));
    bystander.kill().unwrap();
    bystander.wait().unwrap();
}

#[test]
fn a_normal_exit_leaves_a_daemon_running() {
    // It ends by itself: its pid is not ours to signal once adopted.
    const SCRIPT: &str = r#"
        setsid env -i /bin/sh -c '/bin/sleep 10 >/dev/null 2>&1 & echo $! > "$0"' "$0/daemon"
    "#;
    let scratch = Scratch::new("normal");
    let output = scratch.start(SCRIPT);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    assert!(alive(&scratch.pid("daemon")));
}

#[test]
fn an_adopted_process_that_exits_is_reaped_while_the_program_runs() {
    // The orphan ends by itself; `kill -0` succeeds for as long as it is not
    // reaped.
    const SCRIPT: &str = r#"
        /bin/sh -c '/bin/sleep 0.2 >/dev/null 2>&1 & echo $! > "$0"' "$0/short"
        pid=$(cat "$0/short")
        while kill -0 "$pid" 2>/dev/null; do sleep 0.05; done
        exit 7
    "#;
    let scratch = Scratch::new("reap");
    let output = scratch.start(SCRIPT);
    assert_eq!(output.status.code(), Some(7), "{}", stderr(&output));
}
