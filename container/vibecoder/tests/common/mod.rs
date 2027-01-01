//! Shared by the tests that run the built program and look at what it left.

use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command};

/// A fresh directory of this case's own. Removed on drop.
pub struct Scratch(pub PathBuf);

impl Scratch {
    pub fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("vibecoder-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub fn pid(&self, name: &str) -> String {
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
pub fn alive(pid: &str) -> bool {
    let mut command = Command::new("ps");
    let output = command.args(["-o", "stat=", "-p", pid]).output().unwrap();
    let stat = String::from_utf8_lossy(&output.stdout);
    !stat.trim().is_empty() && !stat.trim().starts_with('Z')
}

/// A process the program under test has nothing to do with.
#[expect(
    clippy::disallowed_methods,
    reason = "the test needs a process the program must leave alone"
)]
pub fn bystander() -> Child {
    Command::new("sleep").arg("60").spawn().unwrap()
}
