//! `run-mode`: print where the worker runs (Issues #4146, #4, #3234).
//!
//! Containment is mandatory, so `container` is the only run mode. The
//! setting is still resolved, so that a configuration naming a removed mode
//! (`native`, `seatbelt`) or a misspelt one fails loud instead of quietly
//! becoming a container run the operator did not ask for.
//!
//! `VIBE_RUN_MODE` wins, then the `.config.json` `run_mode` key, then the
//! default. A blank value is not a selection.
//!
//! Stdout is the mode alone, so a launcher can capture it. A refusal is one
//! line on stderr and an empty stdout.
//!
//! Usage: `vibecoder run-mode [--config <file>]`. Without `--config` the file
//! is the one `CONFIG_PATH` names, else `.config.json` in the current
//! directory. A missing file selects nothing.

use crate::host_path::js_trim;
use crate::json::{self, Value};
use std::fs;
use std::io::ErrorKind;

/// The only run mode.
pub const CONTAINER: &str = "container";
/// Modes that existed once and were removed (Issue #4).
const REMOVED: [&str; 2] = ["native", "seatbelt"];
/// The `.config.json` key that selects the mode.
const CONFIG_KEY: &str = "run_mode";
/// The variable that overrides the file for one run.
const ENV_NAME: &str = "VIBE_RUN_MODE";

pub fn run(args: &[String]) -> Result<String, String> {
    let config = match args {
        [] => std::env::var("CONFIG_PATH").unwrap_or_else(|_| ".config.json".to_string()),
        [flag, file] if flag == "--config" => file.clone(),
        [flag] if flag == "--config" => return Err("run-mode: --config needs a file".to_string()),
        [arg, ..] => return Err(format!("run-mode: unknown argument: {arg}")),
    };
    let configured = configured(&config, read(&config)?.as_deref())?;
    resolve(
        std::env::var(ENV_NAME).ok().as_deref(),
        configured.as_deref(),
    )
}

/// The file's text, or `None` when there is no file yet.
fn read(file: &str) -> Result<Option<String>, String> {
    match fs::read(file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "Cannot resolve the run mode: {file} is unreadable ({error})."
        )),
    }
}

/// The `run_mode` value the file states, if any.
fn configured(file: &str, text: Option<&str>) -> Result<Option<String>, String> {
    let Some(text) = text else { return Ok(None) };
    let parsed = json::parse_at(text).map_err(|(line, column)| {
        format!(
            "Cannot resolve the run mode: {file} is not readable JSON (it stops at \
             line {line}, column {column}). Fix it, or re-run ./setup.sh."
        )
    })?;
    if !matches!(parsed, Value::Object(_)) {
        return Err(format!(
            "Cannot resolve the run mode: {file} does not hold a JSON object."
        ));
    }
    match parsed.get(CONFIG_KEY) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!(
            "Cannot resolve the run mode: {file} key \"{CONFIG_KEY}\" must be a string."
        )),
    }
}

/// The mode: the override, else the configured value, else the default.
fn resolve(override_value: Option<&str>, configured: Option<&str>) -> Result<String, String> {
    if let Some(value) = selected(override_value) {
        return parse(value, ENV_NAME);
    }
    if let Some(value) = selected(configured) {
        return parse(value, &format!("Configuration key \"{CONFIG_KEY}\""));
    }
    Ok(CONTAINER.to_string())
}

/// A trimmed value, or `None` when it is unset or blank.
fn selected(value: Option<&str>) -> Option<&str> {
    value.map(js_trim).filter(|value| !value.is_empty())
}

/// One stated value, which must be the only mode.
fn parse(value: &str, source: &str) -> Result<String, String> {
    let quoted = Value::from(value).compact();
    if value == CONTAINER {
        Ok(CONTAINER.to_string())
    } else if REMOVED.contains(&value) {
        Err(format!(
            "{source} names the removed run mode {quoted}: containment is mandatory \
             (Issue #4) — the worker runs only inside the container. Remove \
             \"{CONFIG_KEY}\" from .config.json (or unset {ENV_NAME}); ./setup.sh \
             installs the container runtime."
        ))
    } else {
        Err(format!(
            "{source} is not a run mode: {quoted}. The only run mode is {CONTAINER}; \
             leave it unset."
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "Configuration key \"run_mode\"";

    fn removed(source: &str, mode: &str) -> String {
        format!(
            "{source} names the removed run mode \"{mode}\": containment is mandatory \
             (Issue #4) — the worker runs only inside the container. Remove \"run_mode\" \
             from .config.json (or unset VIBE_RUN_MODE); ./setup.sh installs the \
             container runtime."
        )
    }

    fn not_a_mode(source: &str, quoted: &str) -> String {
        format!(
            "{source} is not a run mode: {quoted}. The only run mode is container; leave \
             it unset."
        )
    }

    #[test]
    fn nothing_selected_is_container() {
        assert_eq!(resolve(None, None).unwrap(), "container");
        assert_eq!(resolve(Some(""), Some("")).unwrap(), "container");
        assert_eq!(resolve(Some(" \t\n"), Some("  ")).unwrap(), "container");
    }

    #[test]
    fn container_may_be_named_in_either_place_with_surrounding_space() {
        assert_eq!(resolve(None, Some("container")).unwrap(), "container");
        assert_eq!(resolve(Some("container"), None).unwrap(), "container");
        assert_eq!(resolve(Some("  container\n"), None).unwrap(), "container");
        assert_eq!(resolve(None, Some("\tcontainer ")).unwrap(), "container");
    }

    #[test]
    fn the_variable_wins_over_the_file() {
        // A valid override rescues a removed configured mode.
        assert_eq!(
            resolve(Some("container"), Some("native")).unwrap(),
            "container"
        );
        // And an invalid one is refused even when the file is fine.
        assert_eq!(
            resolve(Some("native"), Some("container")).unwrap_err(),
            removed("VIBE_RUN_MODE", "native")
        );
        // A blank override falls through to the file.
        assert_eq!(
            resolve(Some("   "), Some("seatbelt")).unwrap_err(),
            removed(KEY, "seatbelt")
        );
    }

    #[test]
    fn the_removed_modes_are_refused_with_the_removal_explained_wherever_set() {
        for mode in ["native", "seatbelt"] {
            assert_eq!(resolve(None, Some(mode)).unwrap_err(), removed(KEY, mode));
            assert_eq!(
                resolve(Some(mode), None).unwrap_err(),
                removed("VIBE_RUN_MODE", mode)
            );
        }
    }

    #[test]
    fn anything_else_is_not_a_run_mode_and_names_where_it_came_from() {
        assert_eq!(
            resolve(None, Some("vm")).unwrap_err(),
            not_a_mode(KEY, "\"vm\"")
        );
        assert_eq!(
            resolve(Some("docker"), None).unwrap_err(),
            not_a_mode("VIBE_RUN_MODE", "\"docker\"")
        );
        // Case variants are refused, not normalised.
        for value in ["Container", "CONTAINER", "Native"] {
            assert_eq!(
                resolve(None, Some(value)).unwrap_err(),
                not_a_mode(KEY, &format!("\"{value}\""))
            );
        }
        // The value is quoted as JSON, so a quote in it cannot break the line.
        assert_eq!(
            resolve(None, Some("a\"b")).unwrap_err(),
            not_a_mode(KEY, "\"a\\\"b\"")
        );
    }

    #[test]
    fn the_file_states_run_mode_or_nothing() {
        let file = "/etc/vibe/.config.json";
        assert_eq!(configured(file, None).unwrap(), None);
        assert_eq!(configured(file, Some("{}")).unwrap(), None);
        assert_eq!(
            configured(file, Some(r#"{"repos": [], "run_mode": "container"}"#)).unwrap(),
            Some("container".to_string())
        );
    }

    #[test]
    fn a_broken_file_is_refused_rather_than_read_as_nothing() {
        let file = "/etc/vibe/.config.json";
        assert_eq!(
            configured(file, Some("{not json")).unwrap_err(),
            "Cannot resolve the run mode: /etc/vibe/.config.json is not readable JSON \
             (it stops at line 1, column 2). Fix it, or re-run ./setup.sh."
        );
        for text in ["[]", "\"container\"", "null", "3"] {
            assert_eq!(
                configured(file, Some(text)).unwrap_err(),
                "Cannot resolve the run mode: /etc/vibe/.config.json does not hold a JSON \
                 object.",
                "{text}"
            );
        }
        for text in [
            r#"{"run_mode": 1}"#,
            r#"{"run_mode": null}"#,
            r#"{"run_mode": ["container"]}"#,
        ] {
            assert_eq!(
                configured(file, Some(text)).unwrap_err(),
                "Cannot resolve the run mode: /etc/vibe/.config.json key \"run_mode\" must \
                 be a string.",
                "{text}"
            );
        }
    }

    #[test]
    fn a_missing_file_is_nothing_selected_and_an_unreadable_one_is_refused() {
        let dir = std::env::temp_dir().join(format!("vibecoder-run-mode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("absent.json");
        assert_eq!(read(missing.to_str().unwrap()).unwrap(), None);
        // A directory cannot be read as a file.
        let error = read(dir.to_str().unwrap()).unwrap_err();
        assert!(
            error.starts_with(&format!(
                "Cannot resolve the run mode: {} is unreadable (",
                dir.display()
            )),
            "{error}"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn arguments_are_checked() {
        assert_eq!(
            run(&["--config".to_string()]).unwrap_err(),
            "run-mode: --config needs a file"
        );
        assert_eq!(
            run(&["--mode".to_string(), "x".to_string()]).unwrap_err(),
            "run-mode: unknown argument: --mode"
        );
    }
}
