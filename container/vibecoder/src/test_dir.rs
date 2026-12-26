//! A directory for one test.

use std::fs;
use std::path::PathBuf;

/// An empty directory that is removed when the test ends. `test` names it, so
/// it has to be unique within the crate.
pub struct TestDir(pub PathBuf);

impl TestDir {
    pub fn new(test: &str) -> Self {
        let name = format!("vibecoder-{test}-{}", std::process::id());
        let path = std::env::temp_dir().join(name);
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
