//! Removal that is safe around links.

use std::fs;
use std::io;
use std::path::Path;

/// Remove whatever is at `path`, without following a link at `path` itself.
pub fn remove(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}
