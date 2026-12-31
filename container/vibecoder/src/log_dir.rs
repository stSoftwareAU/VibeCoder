//! `log-dir`: print the host log directory (Issues #872, #873, #1388).
//!
//! The `.config.json` `log_dir` key, else the platform's own location:
//!
//! | Platform | Default                                                        |
//! | -------- | -------------------------------------------------------------- |
//! | Linux    | `$XDG_STATE_HOME/vibe-coder`, else `~/.local/state/vibe-coder`  |
//! | macOS    | `~/Library/Logs/vibe-coder`                                     |
//! | Windows  | `%LOCALAPPDATA%\vibe-coder\logs`                                |
//!
//! `LAUNCH_LOG_DIR` and `LOG_DIR` are ignored, and a host that still exports
//! one is told so. A host that still has the old default, `$HOME/logs`, and
//! not the new one is told once where its logs went; nothing is moved.
//!
//! Stdout is the directory alone, so a launcher can capture it. Both notices
//! go to stderr.
//!
//! Usage: `vibecoder log-dir [--config <file>]`. Without `--config` the file is
//! the checkout's `.config.json` in the current directory, or the one
//! `CONFIG_FILE` or `CONFIG_PATH` names.

use crate::host_path::{self, Style, js_trim};
use crate::json::{self, Value};

/// A string as `JSON.stringify` quotes it.
fn quote(text: &str) -> String {
    Value::from(text).compact()
}
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

/// The `.config.json` key that pins the directory.
pub const CONFIG_KEY: &str = "log_dir";
/// The variables that used to move the directory and no longer do.
const IGNORED_ENV_NAMES: [&str; 2] = ["LAUNCH_LOG_DIR", "LOG_DIR"];
const APP_NAME: &str = "vibe-coder";
/// The default before Issue #873.
const LEGACY_NAME: &str = "logs";

/// Whose convention the default follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Darwin,
    Windows,
}

impl Platform {
    /// The platform this program was built for. Anything other than macOS and
    /// Windows follows XDG.
    fn host() -> Platform {
        if cfg!(target_os = "macos") {
            Platform::Darwin
        } else if cfg!(target_os = "windows") {
            Platform::Windows
        } else {
            Platform::Linux
        }
    }
}

/// What the command needs from the host, so tests can supply it.
pub struct Host<'a> {
    pub env: &'a dyn Fn(&str) -> Option<String>,
    pub platform: Platform,
    pub is_dir: &'a dyn Fn(&str) -> bool,
}

/// The directory and the lines for stderr.
#[derive(Debug, PartialEq)]
pub struct Resolved {
    pub log_dir: String,
    pub notices: Vec<String>,
}

pub fn run(args: &[String]) -> Result<String, String> {
    let config = match args {
        [] => None,
        [flag, file] if flag == "--config" => Some(file.clone()),
        [flag] if flag == "--config" => {
            return Err("log-dir: --config needs a file".to_string());
        }
        [arg, ..] => return Err(format!("log-dir: unknown argument: {arg}")),
    };
    let env = |name: &str| std::env::var(name).ok();
    let is_dir = |path: &str| Path::new(path).is_dir();
    let host = Host {
        env: &env,
        platform: Platform::host(),
        is_dir: &is_dir,
    };
    let config = match config {
        Some(file) => file,
        None => {
            let cwd = std::env::current_dir()
                .map_err(|error| format!("cannot read the current directory: {error}"))?;
            let cwd = cwd
                .to_str()
                .ok_or("the current directory is not UTF-8")?
                .to_string();
            host_path::config_file(&cwd, &env)?
        }
    };
    let resolved = resolve(&config, &read_config(&config), &host)?;
    for notice in &resolved.notices {
        eprintln!("{notice}");
    }
    Ok(resolved.log_dir)
}

/// The configuration file's text: `None` when it does not exist, an error when
/// it cannot be read. Invalid UTF-8 is replaced, as `Deno.readTextFile` does.
pub fn read_config(file: &str) -> Result<Option<String>, String> {
    match fs::read(file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "Cannot resolve the log directory: {file} is unreadable ({error})."
        )),
    }
}

/// The `log_dir` value the file states, if any.
fn configured(file: &str, text: &str) -> Result<Option<String>, String> {
    let parsed = json::parse_at(text).map_err(|(line, column)| {
        format!(
            "Cannot resolve the log directory: {file} is not readable JSON \
             (it stops at line {line}, column {column}). Fix it, or re-run \
             ./setup.sh."
        )
    })?;
    if !matches!(parsed, Value::Object(_)) {
        return Err(format!(
            "Cannot resolve the log directory: {file} does not hold a JSON object."
        ));
    }
    match parsed.get(CONFIG_KEY) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!(
            "Cannot resolve the log directory: {file} key \"{CONFIG_KEY}\" must be a string."
        )),
    }
}

/// Resolve the directory and the notices for one host.
///
/// # Errors
/// When the configuration is broken, `log_dir` is relative, or neither `HOME`
/// nor `USERPROFILE` is set.
pub fn resolve(
    config_file: &str,
    config_text: &Result<Option<String>, String>,
    host: &Host,
) -> Result<Resolved, String> {
    let stated = match config_text {
        Ok(Some(text)) => configured(config_file, text)?,
        Ok(None) => None,
        Err(error) => return Err(error.clone()),
    };
    let env = host.env;
    // HOME first, as the TypeScript reads it: a set but blank HOME does not
    // fall through to USERPROFILE.
    let home = env("HOME")
        .or_else(|| env("USERPROFILE"))
        .map(|home| js_trim(&home).to_string())
        .unwrap_or_default();
    if home.is_empty() {
        return Err(
            "Cannot resolve the log directory: neither HOME nor USERPROFILE is set.".to_string(),
        );
    }
    let style = host_path::style_for(&home);
    let pinned = pinned(stated.as_deref(), &home, style)?;
    let default = default_dir(&home, env, style, host.platform);
    let mut notices = Vec::new();
    if let Some(notice) = ignored_env_notice(env) {
        notices.push(notice);
    }
    if pinned.is_none()
        && let Some(notice) = legacy_notice(&home, &default, style, host.is_dir)
    {
        notices.push(notice);
    }
    Ok(Resolved {
        log_dir: pinned.unwrap_or(default),
        notices,
    })
}

/// The stated directory, expanded: absolute, or anchored at `~`. A blank
/// value means nothing was stated.
fn pinned(value: Option<&str>, home: &str, style: Style) -> Result<Option<String>, String> {
    let stated = js_trim(value.unwrap_or_default());
    if stated.is_empty() {
        return Ok(None);
    }
    let base = host_path::normalise(home, style);
    if stated == "~" {
        return Ok(Some(base));
    }
    if let Some(rest) = stated
        .strip_prefix("~/")
        .or_else(|| stated.strip_prefix("~\\"))
    {
        let rest = host_path::normalise(rest, style);
        return Ok(Some(host_path::join(&base, &rest, style)));
    }
    if !host_path::is_absolute(stated, style) {
        return Err(format!(
            ".config.json \"{CONFIG_KEY}\" must be an absolute path or start with \
             \"~/\", but names {}. A relative directory resolves differently for each \
             launcher, which splits the logs across directories (Issue #873).",
            quote(stated)
        ));
    }
    Ok(Some(host_path::normalise(stated, style)))
}

/// An absolute, non-blank path from the environment.
fn env_path(env: &dyn Fn(&str) -> Option<String>, name: &str, style: Style) -> Option<String> {
    let value = env(name)?;
    let value = js_trim(&value);
    (!value.is_empty() && host_path::is_absolute(value, style))
        .then(|| host_path::normalise(value, style))
}

/// The platform's own location.
fn default_dir(
    home: &str,
    env: &dyn Fn(&str) -> Option<String>,
    style: Style,
    platform: Platform,
) -> String {
    let base = host_path::normalise(home, style);
    match platform {
        Platform::Darwin => host_path::join(&base, &format!("Library/Logs/{APP_NAME}"), style),
        Platform::Windows => {
            let root = env_path(env, "LOCALAPPDATA", style)
                .unwrap_or_else(|| host_path::join(&base, "AppData/Local", style));
            host_path::join(&root, &format!("{APP_NAME}/logs"), style)
        }
        Platform::Linux => {
            // XDG: a relative value "must be ignored", and a blank one is unset.
            let root = env_path(env, "XDG_STATE_HOME", style)
                .unwrap_or_else(|| host_path::join(&base, ".local/state", style));
            host_path::join(&root, APP_NAME, style)
        }
    }
}

/// One line naming each ignored variable that is set, or nothing.
fn ignored_env_notice(env: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    let set: Vec<(&str, String)> = IGNORED_ENV_NAMES
        .iter()
        .filter_map(|name| {
            let value = js_trim(&env(name)?).to_string();
            (!value.is_empty()).then_some((*name, value))
        })
        .collect();
    let (_, example) = set.first()?;
    let named: Vec<String> = set
        .iter()
        .map(|(name, value)| format!("{name}={}", quote(value)))
        .collect();
    Some(format!(
        "[log-dir] {} {} set but ignored (Issue #1388): on the host only .config.json \
         configures the worker. To keep that directory, state \"{CONFIG_KEY}\": {} in \
         .config.json and unset the variable.",
        named.join(" and "),
        if set.len() == 1 { "is" } else { "are" },
        quote(example)
    ))
}

/// Where the old default's logs went, when the host has them and the new
/// directory does not exist yet.
fn legacy_notice(
    home: &str,
    resolved: &str,
    style: Style,
    is_dir: &dyn Fn(&str) -> bool,
) -> Option<String> {
    let legacy = host_path::join(&host_path::normalise(home, style), LEGACY_NAME, style);
    if resolved == legacy || !is_dir(&legacy) || is_dir(resolved) {
        return None;
    }
    // The destination does not exist, so the move has to create it.
    let move_command = match style {
        Style::Windows => format!("mkdir \"{resolved}\" && move \"{legacy}\\*\" \"{resolved}\""),
        Style::Posix => format!("mkdir -p {resolved} && mv {legacy}/* {resolved}/"),
    };
    Some(format!(
        "[log-dir] Logs now default to {resolved} (Issue #873). The previous default \
         {legacy} was left untouched — nothing has been moved or deleted. To bring its \
         history across: {move_command}. To keep the old location, state \
         \"{CONFIG_KEY}\": {} in .config.json.",
        quote(&legacy)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = "/opt/vibe/.config.json";

    fn env_of(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    }

    fn resolve_with(
        vars: &[(&str, &str)],
        platform: Platform,
        config: Option<&str>,
        dirs: &[&str],
    ) -> Result<Resolved, String> {
        let env = env_of(vars);
        let dirs: Vec<String> = dirs.iter().map(|d| d.to_string()).collect();
        let is_dir = move |path: &str| dirs.iter().any(|d| d == path);
        let host = Host {
            env: &env,
            platform,
            is_dir: &is_dir,
        };
        resolve(CONFIG, &Ok(config.map(str::to_string)), &host)
    }

    fn dir(vars: &[(&str, &str)], platform: Platform) -> String {
        resolve_with(vars, platform, None, &[]).unwrap().log_dir
    }

    #[test]
    fn linux_follows_xdg_state() {
        assert_eq!(
            dir(&[("HOME", "/home/vibe")], Platform::Linux),
            "/home/vibe/.local/state/vibe-coder"
        );
        assert_eq!(
            dir(
                &[("HOME", "/home/vibe"), ("XDG_STATE_HOME", "/srv/state/")],
                Platform::Linux
            ),
            "/srv/state/vibe-coder"
        );
        for ignored in ["", "   ", "state", "./state"] {
            assert_eq!(
                dir(
                    &[("HOME", "/home/vibe"), ("XDG_STATE_HOME", ignored)],
                    Platform::Linux
                ),
                "/home/vibe/.local/state/vibe-coder",
                "XDG_STATE_HOME={ignored:?}"
            );
        }
    }

    #[test]
    fn macos_uses_library_logs_and_ignores_xdg() {
        assert_eq!(
            dir(
                &[("HOME", "/Users/vibe"), ("XDG_STATE_HOME", "/srv/state")],
                Platform::Darwin
            ),
            "/Users/vibe/Library/Logs/vibe-coder"
        );
    }

    #[test]
    fn windows_uses_local_app_data() {
        assert_eq!(
            dir(
                &[
                    ("USERPROFILE", "C:\\Users\\vibe"),
                    ("LOCALAPPDATA", "D:\\Local\\")
                ],
                Platform::Windows
            ),
            "D:\\Local\\vibe-coder\\logs"
        );
        assert_eq!(
            dir(&[("USERPROFILE", "C:\\Users\\vibe")], Platform::Windows),
            "C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs"
        );
        // A relative LOCALAPPDATA is not a place.
        assert_eq!(
            dir(
                &[
                    ("USERPROFILE", "C:\\Users\\vibe"),
                    ("LOCALAPPDATA", "Local")
                ],
                Platform::Windows
            ),
            "C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs"
        );
    }

    #[test]
    fn the_old_variables_are_ignored_and_named() {
        let resolved = resolve_with(
            &[
                ("HOME", "/home/vibe"),
                ("LAUNCH_LOG_DIR", " /var/log/launch "),
                ("LOG_DIR", "/var/log/vibe"),
            ],
            Platform::Linux,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(resolved.log_dir, "/home/vibe/.local/state/vibe-coder");
        assert_eq!(
            resolved.notices,
            vec![
                "[log-dir] LAUNCH_LOG_DIR=\"/var/log/launch\" and LOG_DIR=\"/var/log/vibe\" \
                 are set but ignored (Issue #1388): on the host only .config.json configures \
                 the worker. To keep that directory, state \"log_dir\": \"/var/log/launch\" in \
                 .config.json and unset the variable."
            ]
        );
        let blank = resolve_with(
            &[("HOME", "/home/vibe"), ("LOG_DIR", "  ")],
            Platform::Linux,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(blank.notices, Vec::<String>::new());
    }

    #[test]
    fn log_dir_in_the_config_wins() {
        let home = [("HOME", "/home/vibe"), ("LOG_DIR", "/elsewhere")];
        let cases = [
            (
                r#"{"log_dir": "/var/log/vibe-coder/"}"#,
                "/var/log/vibe-coder",
            ),
            (r#"{"log_dir": "~"}"#, "/home/vibe"),
            (r#"{"log_dir": "~/fleet/logs"}"#, "/home/vibe/fleet/logs"),
            (
                r#"{"log_dir": "   "}"#,
                "/home/vibe/.local/state/vibe-coder",
            ),
            (r#"{"repos": []}"#, "/home/vibe/.local/state/vibe-coder"),
        ];
        for (config, expected) in cases {
            let resolved = resolve_with(&home, Platform::Linux, Some(config), &[]).unwrap();
            assert_eq!(resolved.log_dir, expected, "{config}");
        }
        let windows = resolve_with(
            &[("USERPROFILE", "C:\\Users\\vibe")],
            Platform::Windows,
            Some(r#"{"log_dir": "~\\fleet/logs"}"#),
            &[],
        )
        .unwrap();
        assert_eq!(windows.log_dir, "C:\\Users\\vibe\\fleet\\logs");
    }

    #[test]
    fn a_relative_log_dir_is_refused() {
        let error = resolve_with(
            &[("HOME", "/home/vibe")],
            Platform::Linux,
            Some(r#"{"log_dir": "logs"}"#),
            &[],
        )
        .unwrap_err();
        assert_eq!(
            error,
            ".config.json \"log_dir\" must be an absolute path or start with \"~/\", but \
             names \"logs\". A relative directory resolves differently for each launcher, \
             which splits the logs across directories (Issue #873)."
        );
    }

    #[test]
    fn a_broken_config_names_the_file() {
        let home = [("HOME", "/home/vibe")];
        let cases = [
            (
                "{not json",
                "/opt/vibe/.config.json is not readable JSON (it stops at line 1, column 2)",
            ),
            (
                "[1, 2]",
                "/opt/vibe/.config.json does not hold a JSON object.",
            ),
            (
                "null",
                "/opt/vibe/.config.json does not hold a JSON object.",
            ),
            (
                r#"{"log_dir": 7}"#,
                "/opt/vibe/.config.json key \"log_dir\" must be a string.",
            ),
            (
                r#"{"log_dir": null}"#,
                "/opt/vibe/.config.json key \"log_dir\" must be a string.",
            ),
        ];
        for (config, expected) in cases {
            let error = resolve_with(&home, Platform::Linux, Some(config), &[]).unwrap_err();
            assert!(
                error.starts_with("Cannot resolve the log directory: ") && error.contains(expected),
                "{config}: {error}"
            );
        }
        let env = env_of(&home);
        let host = Host {
            env: &env,
            platform: Platform::Linux,
            is_dir: &|_| false,
        };
        assert_eq!(
            resolve(CONFIG, &Err("unreadable".to_string()), &host).unwrap_err(),
            "unreadable"
        );
    }

    #[test]
    fn a_broken_config_fails_before_a_missing_home() {
        let error = resolve_with(&[], Platform::Linux, Some("[]"), &[]).unwrap_err();
        assert!(error.contains("does not hold a JSON object"), "{error}");
    }

    #[test]
    fn no_home_is_an_error_and_a_blank_home_does_not_fall_through() {
        let expected = "Cannot resolve the log directory: neither HOME nor USERPROFILE is set.";
        assert_eq!(
            resolve_with(&[], Platform::Linux, None, &[]).unwrap_err(),
            expected
        );
        assert_eq!(
            resolve_with(
                &[("HOME", " "), ("USERPROFILE", "/home/vibe")],
                Platform::Linux,
                None,
                &[]
            )
            .unwrap_err(),
            expected
        );
        assert_eq!(
            dir(&[("USERPROFILE", "/home/vibe")], Platform::Linux),
            "/home/vibe/.local/state/vibe-coder"
        );
    }

    #[test]
    fn the_legacy_notice_speaks_once_and_moves_nothing() {
        let home = [("HOME", "/home/vibe")];
        let resolved = resolve_with(&home, Platform::Linux, None, &["/home/vibe/logs"]).unwrap();
        assert_eq!(
            resolved.notices,
            vec![
                "[log-dir] Logs now default to /home/vibe/.local/state/vibe-coder (Issue #873). \
                 The previous default /home/vibe/logs was left untouched — nothing has been \
                 moved or deleted. To bring its history across: mkdir -p \
                 /home/vibe/.local/state/vibe-coder && mv /home/vibe/logs/* \
                 /home/vibe/.local/state/vibe-coder/. To keep the old location, state \
                 \"log_dir\": \"/home/vibe/logs\" in .config.json."
            ]
        );
        // Silent once the new directory exists, without the old one, and when
        // the config states a directory.
        for (config, dirs) in [
            (
                None,
                &["/home/vibe/logs", "/home/vibe/.local/state/vibe-coder"][..],
            ),
            (None, &[][..]),
            (
                Some(r#"{"log_dir": "/var/log/v"}"#),
                &["/home/vibe/logs"][..],
            ),
        ] {
            let resolved = resolve_with(&home, Platform::Linux, config, dirs).unwrap();
            assert_eq!(
                resolved.notices,
                Vec::<String>::new(),
                "{config:?} {dirs:?}"
            );
        }
        // A pinned directory that is the old default needs no notice either.
        let windows = resolve_with(
            &[("USERPROFILE", "C:\\Users\\vibe")],
            Platform::Windows,
            None,
            &["C:\\Users\\vibe\\logs"],
        )
        .unwrap();
        assert_eq!(
            windows.notices,
            vec![
                "[log-dir] Logs now default to C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs \
                 (Issue #873). The previous default C:\\Users\\vibe\\logs was left untouched — \
                 nothing has been moved or deleted. To bring its history across: mkdir \
                 \"C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs\" && move \
                 \"C:\\Users\\vibe\\logs\\*\" \"C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs\". \
                 To keep the old location, state \"log_dir\": \"C:\\\\Users\\\\vibe\\\\logs\" in \
                 .config.json."
            ]
        );
    }

    #[test]
    fn the_config_key_outranks_both_old_variables_and_a_blank_one_lets_neither_through() {
        let vars = [
            ("HOME", "/home/vibe"),
            ("LAUNCH_LOG_DIR", "/var/launch-logs"),
            ("LOG_DIR", "/var/log/vibe-coder"),
        ];
        let pinned = resolve_with(
            &vars,
            Platform::Linux,
            Some(r#"{"log_dir": "/srv/vibe-logs"}"#),
            &[],
        )
        .unwrap();
        assert_eq!(pinned.log_dir, "/srv/vibe-logs");
        let blank = resolve_with(&vars, Platform::Linux, Some(r#"{"log_dir": ""}"#), &[]).unwrap();
        assert_eq!(blank.log_dir, "/home/vibe/.local/state/vibe-coder");
    }

    #[test]
    fn one_old_variable_is_named_alone() {
        let resolved = resolve_with(
            &[("HOME", "/home/vibe"), ("LOG_DIR", "/var/log/vibe-coder")],
            Platform::Linux,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(resolved.log_dir, "/home/vibe/.local/state/vibe-coder");
        assert_eq!(
            resolved.notices,
            vec![
                "[log-dir] LOG_DIR=\"/var/log/vibe-coder\" is set but ignored (Issue #1388): \
                 on the host only .config.json configures the worker. To keep that directory, \
                 state \"log_dir\": \"/var/log/vibe-coder\" in .config.json and unset the \
                 variable."
            ]
        );
        let none = resolve_with(&[("HOME", "/home/vibe")], Platform::Linux, None, &[]).unwrap();
        assert_eq!(none.notices, Vec::<String>::new());
    }

    #[test]
    fn nothing_an_old_variable_carries_becomes_the_path() {
        // An exported but empty variable once meant the empty string, which
        // would have mounted the wrong host path into the container (#872).
        let cases: [&[(&str, &str)]; 4] = [
            &[("LOG_DIR", "")],
            &[("LOG_DIR", "   ")],
            &[("LAUNCH_LOG_DIR", ""), ("LOG_DIR", "/var/log/vibe")],
            &[("LAUNCH_LOG_DIR", "relative/dir")],
        ];
        for extra in cases {
            let mut vars = vec![("HOME", "/home/vibe")];
            vars.extend_from_slice(extra);
            assert_eq!(
                dir(&vars, Platform::Linux),
                "/home/vibe/.local/state/vibe-coder",
                "{extra:?}"
            );
        }
    }

    #[test]
    fn an_ignored_variable_does_not_silence_the_legacy_notice() {
        let legacy = "[log-dir] Logs now default to /home/vibe/.local/state/vibe-coder \
                      (Issue #873). The previous default /home/vibe/logs was left untouched — \
                      nothing has been moved or deleted. To bring its history across: mkdir -p \
                      /home/vibe/.local/state/vibe-coder && mv /home/vibe/logs/* \
                      /home/vibe/.local/state/vibe-coder/. To keep the old location, state \
                      \"log_dir\": \"/home/vibe/logs\" in .config.json.";
        for (name, value) in [
            ("LOG_DIR", "/var/log/vibe-coder"),
            ("LAUNCH_LOG_DIR", "/var/log/vibe-coder"),
            ("LOG_DIR", "/home/vibe/logs"),
        ] {
            let resolved = resolve_with(
                &[("HOME", "/home/vibe"), (name, value)],
                Platform::Linux,
                None,
                &["/home/vibe/logs"],
            )
            .unwrap();
            assert_eq!(resolved.log_dir, "/home/vibe/.local/state/vibe-coder");
            assert_eq!(resolved.notices.len(), 2, "{name}={value}");
            assert_eq!(resolved.notices[1], legacy, "{name}={value}");
        }
    }

    #[test]
    fn keeping_the_old_location_in_the_file_is_not_nagged() {
        let resolved = resolve_with(
            &[("HOME", "/home/vibe")],
            Platform::Linux,
            Some(r#"{"log_dir": "~/logs"}"#),
            &["/home/vibe/logs"],
        )
        .unwrap();
        assert_eq!(resolved.log_dir, "/home/vibe/logs");
        assert_eq!(resolved.notices, Vec::<String>::new());
    }

    /// A directory of this test's own under the system temporary directory.
    fn scratch(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("vibecoder-log-dir-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_config_tells_a_missing_file_from_an_unreadable_one() {
        let dir = scratch("read");
        let missing = dir.join(".config.json");
        assert_eq!(read_config(missing.to_str().unwrap()), Ok(None));

        fs::write(&missing, b"{\"log_dir\": \"/srv/\xff\"}").unwrap();
        // Invalid UTF-8 is replaced, as Deno's readTextFile replaces it.
        assert_eq!(
            read_config(missing.to_str().unwrap()),
            Ok(Some("{\"log_dir\": \"/srv/\u{fffd}\"}".to_string()))
        );

        let directory = dir.to_str().unwrap();
        let error = read_config(directory).unwrap_err();
        assert!(
            error.starts_with(&format!(
                "Cannot resolve the log directory: {directory} is unreadable ("
            )),
            "{error}"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn arguments_are_checked() {
        assert_eq!(
            run(&["--config".to_string()]).unwrap_err(),
            "log-dir: --config needs a file"
        );
        assert_eq!(
            run(&["--verbose".to_string()]).unwrap_err(),
            "log-dir: unknown argument: --verbose"
        );
    }
}
