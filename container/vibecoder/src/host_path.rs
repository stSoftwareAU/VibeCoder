//! How a launcher spells host paths, and which configuration file it reads.
//!
//! The rules of `worker/deno/lib/host_path_style.ts` and
//! `worker/deno/lib/host_config_path.ts`: a path is Windows-style when it
//! starts with a drive letter, and `CONFIG_FILE` (or its alias `CONFIG_PATH`)
//! moves `.config.json`, resolved against the checkout.

/// How a host spells its paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Style {
    Posix,
    Windows,
}

/// The environment variable that moves the configuration file.
pub const CONFIG_PATH_ENV: &str = "CONFIG_FILE";
/// Its older spelling, still honoured.
pub const CONFIG_PATH_ENV_ALIAS: &str = "CONFIG_PATH";
/// The configuration file's name in the checkout.
pub const DEFAULT_CONFIG_FILENAME: &str = ".config.json";

/// Trim as JavaScript's `String.prototype.trim` does, so a value means the
/// same here as in the TypeScript that also reads it.
pub fn js_trim(value: &str) -> &str {
    let space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    value.trim_matches(space)
}

/// `C:\` or `C:/` at the start.
fn has_drive_root(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && is_separator(bytes[2])
}

/// `C:`, `C:\` or `C:/`, and nothing more.
fn is_drive_root(path: &str) -> bool {
    let bytes = path.as_bytes();
    match bytes.len() {
        2 => bytes[0].is_ascii_alphabetic() && bytes[1] == b':',
        3 => has_drive_root(path),
        _ => false,
    }
}

fn is_separator(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

/// Windows when the path starts with a drive letter, else POSIX.
pub fn style_for(path: &str) -> Style {
    if has_drive_root(js_trim(path)) {
        Style::Windows
    } else {
        Style::Posix
    }
}

/// Trimmed, with trailing separators removed, except from a root.
pub fn normalise(path: &str, style: Style) -> String {
    let trimmed = js_trim(path);
    match style {
        Style::Windows if is_drive_root(trimmed) => trimmed.to_string(),
        Style::Windows => trimmed.trim_end_matches(['\\', '/']).to_string(),
        Style::Posix if trimmed.len() > 1 && trimmed.ends_with('/') => {
            trimmed.trim_end_matches('/').to_string()
        }
        Style::Posix => trimmed.to_string(),
    }
}

/// Whether the path is absolute in this style.
pub fn is_absolute(path: &str, style: Style) -> bool {
    match style {
        Style::Windows => has_drive_root(path),
        Style::Posix => path.starts_with('/'),
    }
}

/// `base`, the style's separator, then `relative` without a leading `./`.
/// On Windows every `/` in `relative` becomes `\`.
pub fn join(base: &str, relative: &str, style: Style) -> String {
    let relative = match relative.as_bytes() {
        [b'.', separator, ..] if is_separator(*separator) => &relative[2..],
        _ => relative,
    };
    match style {
        Style::Windows => format!("{base}\\{}", relative.replace('/', "\\")),
        Style::Posix => format!("{base}/{relative}"),
    }
}

/// A set, non-blank value, trimmed.
fn stated(value: Option<String>) -> Option<String> {
    value
        .map(|v| js_trim(&v).to_string())
        .filter(|v| !v.is_empty())
}

/// The configuration file a launcher in `base_dir` reads.
///
/// # Errors
/// When `CONFIG_FILE` and `CONFIG_PATH` name different files.
pub fn config_file(base_dir: &str, env: &dyn Fn(&str) -> Option<String>) -> Result<String, String> {
    let style = style_for(base_dir);
    let base = normalise(base_dir, style);
    let resolve = |value: &str| {
        let path = if is_absolute(value, style) {
            value.to_string()
        } else {
            join(&base, value, style)
        };
        normalise(&path, style)
    };
    let canonical = stated(env(CONFIG_PATH_ENV)).map(|v| resolve(&v));
    let alias = stated(env(CONFIG_PATH_ENV_ALIAS)).map(|v| resolve(&v));
    match (canonical, alias) {
        (Some(canonical), Some(alias)) if canonical != alias => Err(format!(
            "{CONFIG_PATH_ENV} and {CONFIG_PATH_ENV_ALIAS} are both set and name \
             different files: {CONFIG_PATH_ENV}={canonical}, \
             {CONFIG_PATH_ENV_ALIAS}={alias}. Setup would read one and the launcher \
             stage the other — set one, or set both to the same file."
        )),
        (Some(path), _) | (None, Some(path)) => Ok(path),
        (None, None) => Ok(resolve(DEFAULT_CONFIG_FILENAME)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    }

    #[test]
    fn a_drive_letter_makes_a_windows_path() {
        assert_eq!(style_for("C:\\Users\\op"), Style::Windows);
        assert_eq!(style_for(" d:/srv "), Style::Windows);
        assert_eq!(style_for("C:"), Style::Posix);
        assert_eq!(style_for("/home/op"), Style::Posix);
        assert_eq!(style_for("\\\\server\\share"), Style::Posix);
    }

    #[test]
    fn normalising_keeps_a_root() {
        assert_eq!(normalise(" /home/op/// ", Style::Posix), "/home/op");
        assert_eq!(normalise("/", Style::Posix), "/");
        assert_eq!(normalise("C:\\", Style::Windows), "C:\\");
        assert_eq!(normalise("C:", Style::Windows), "C:");
        assert_eq!(normalise("C:\\logs\\/", Style::Windows), "C:\\logs");
    }

    #[test]
    fn joining_uses_the_style_separator() {
        assert_eq!(join("/home/op", "./a/b", Style::Posix), "/home/op/a/b");
        assert_eq!(join("C:\\op", "a/b", Style::Windows), "C:\\op\\a\\b");
        assert_eq!(join("C:\\op", ".\\a", Style::Windows), "C:\\op\\a");
    }

    #[test]
    fn trims_what_javascript_trims() {
        assert_eq!(js_trim("\u{feff}\u{a0} x \u{2028}"), "x");
        assert_eq!(js_trim("\u{85}x"), "\u{85}x");
    }

    #[test]
    fn the_config_file_defaults_to_the_checkout() {
        assert_eq!(
            config_file("/opt/vibe/", &env_of(&[])).unwrap(),
            "/opt/vibe/.config.json"
        );
        assert_eq!(
            config_file("C:\\vibe", &env_of(&[])).unwrap(),
            "C:\\vibe\\.config.json"
        );
    }

    #[test]
    fn config_file_and_its_alias_move_it() {
        let env = env_of(&[("CONFIG_FILE", " conf/a.json ")]);
        assert_eq!(
            config_file("/opt/vibe", &env).unwrap(),
            "/opt/vibe/conf/a.json"
        );
        let env = env_of(&[("CONFIG_PATH", "/etc/vibe.json"), ("CONFIG_FILE", "  ")]);
        assert_eq!(config_file("/opt/vibe", &env).unwrap(), "/etc/vibe.json");
        let env = env_of(&[
            ("CONFIG_PATH", "/opt/vibe/x.json"),
            ("CONFIG_FILE", "x.json"),
        ]);
        assert_eq!(config_file("/opt/vibe", &env).unwrap(), "/opt/vibe/x.json");
    }

    #[test]
    fn two_different_config_files_are_refused() {
        let env = env_of(&[("CONFIG_FILE", "/a.json"), ("CONFIG_PATH", "/b.json")]);
        let error = config_file("/opt/vibe", &env).unwrap_err();
        assert!(
            error.contains("CONFIG_FILE=/a.json, CONFIG_PATH=/b.json"),
            "{error}"
        );
    }
}
