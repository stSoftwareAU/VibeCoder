//! `release-notice`: one line at launch for a host pinned behind the newest
//! release (Issues #690, #6369).
//!
//! ```text
//! A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to install it.
//! ```
//!
//! Stdout is that line or empty, so a launcher captures it and prints it as a
//! warning only when there is one. A `dynamic` host, a repository with no
//! releases, a pin that is already the newest and a commit-SHA pin all print
//! nothing. A failed check exits non-zero with its reason on stderr; the
//! launcher warns and the launch goes on.
//!
//! `update_mode` and `pinned_ref` are read from `.config.json` under
//! `--base-dir` with the rules `worker-checkout-update` applies (Issue #624):
//! a missing file is `dynamic`, and anything that stops the file meaning what
//! it says is refused rather than read as `dynamic`.
//!
//! Notifying only: nothing here changes a pin, installs anything or moves the
//! checkout. `./run.sh upgrade` (Issue #691) does that.
//!
//! Usage: `vibecoder release-notice --base-dir <checkout>`.

use crate::host_path::js_trim;
use crate::json::{self, Value};
use crate::release_check::{self, Comparison, Runner};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

/// The command the notice names; `lib/upgrade_command.ts` spells the same.
const UPGRADE_INVOCATION: &str = "./run.sh upgrade";

/// The accepted `update_mode` values, as `lib/config_defaults.ts` lists them.
const UPDATE_MODES: [&str; 2] = ["dynamic", "frozen"];

pub fn run(args: &[String]) -> Result<String, String> {
    let dir = match args {
        [flag, dir] if flag == "--base-dir" && !js_trim(dir).is_empty() => js_trim(dir),
        _ => return Err("release-notice requires --base-dir <checkout>".to_string()),
    };
    notice(&release_check::Started::for_checkout(dir), dir)
}

/// The notice for the checkout at `dir`, or "" when there is nothing to say.
pub fn notice(runner: &impl Runner, dir: &str) -> Result<String, String> {
    let Some(pinned) = pinned_ref(dir)? else {
        return Ok(String::new());
    };
    let Some(newest) = release_check::latest(runner, Path::new(dir))? else {
        return Ok(String::new());
    };
    match release_check::compare(&pinned, &newest)? {
        Comparison::Ordered {
            current,
            latest,
            newer: true,
        } => Ok(line(&current, &latest)),
        _ => Ok(String::new()),
    }
}

/// The notice line for a host on `current` when `latest` is out.
pub fn line(current: &str, latest: &str) -> String {
    format!(
        "A new release of Vibe Coder is available: {current} → {latest}. Run \
         {UPGRADE_INVOCATION} to install it."
    )
}

/// The `pinned_ref` of a `frozen` host; `None` for a `dynamic` one.
fn pinned_ref(dir: &str) -> Result<Option<String>, String> {
    let config = format!("{dir}/.config.json");
    let text = match fs::read_to_string(&config) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "cannot read {config} to resolve update_mode: {error}"
            ));
        }
    };
    let guess = |what: &str| {
        format!(
            "{config} {what}, so update_mode cannot be resolved — refusing to update {dir} on a guess"
        )
    };
    let parsed = json::parse(&text).ok_or_else(|| guess("contains invalid JSON"))?;
    if !matches!(parsed, Value::Object(_)) {
        return Err(guess("is not a JSON object"));
    }
    let mode = match parsed.get("update_mode") {
        None => return Ok(None),
        Some(Value::String(mode)) if UPDATE_MODES.contains(&mode.as_str()) => mode,
        Some(other) => {
            return Err(format!(
                "Invalid update_mode {} in {config}. Accepted values: {}.",
                other.compact(),
                UPDATE_MODES.join(", ")
            ));
        }
    };
    if mode != "frozen" {
        return Ok(None);
    }
    let pinned = match parsed.get("pinned_ref") {
        Some(Value::String(pinned)) if !js_trim(pinned).is_empty() => js_trim(pinned),
        _ => {
            return Err(format!(
                "update_mode \"frozen\" requires pinned_ref in {config} — the commit SHA or \
                 tag {dir} is held at"
            ));
        }
    };
    if !pin_value(pinned) {
        return Err(format!(
            "Invalid pinned_ref {}. It is passed to git and to tool installers, so it must \
             start with a letter or digit and contain only letters, digits and . _ + - / @ — \
             no whitespace or shell metacharacters.",
            Value::from(pinned).compact()
        ));
    }
    Ok(Some(pinned.to_string()))
}

/// `/^[A-Za-z0-9][A-Za-z0-9._+@/-]*$/`, the pin rule of `config_validator.ts`.
fn pin_value(value: &str) -> bool {
    let mut bytes = value.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || b"._+@/-".contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::release_check::Ran;
    use crate::release_check::tests::{Canned, exited, releases};

    /// A checkout holding `config` as its `.config.json` (none when `None`).
    fn checkout(name: &str, config: Option<&str>) -> String {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-release-notice-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        if let Some(config) = config {
            fs::write(dir.join(".config.json"), config).unwrap();
        }
        dir.to_str().unwrap().to_string()
    }

    const FROZEN_104: &str = r#"{"update_mode": "frozen", "pinned_ref": "1.0.4"}"#;

    #[test]
    fn a_frozen_host_behind_the_newest_release_is_told_in_the_documented_wording() {
        let dir = checkout("behind", Some(FROZEN_104));
        let canned = Canned::new(releases(&["1.0.3", "1.0.5", "1.0.4"]));
        assert_eq!(
            notice(&canned, &dir).unwrap(),
            "A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade \
             to install it."
        );
        // The lookup runs in the checkout it was pointed at.
        assert_eq!(canned.calls.borrow()[0][1], dir);
    }

    #[test]
    fn there_is_nothing_to_say_on_the_newest_release_or_a_commit_sha_pin() {
        let dir = checkout("newest", Some(FROZEN_104));
        let canned = Canned::new(releases(&["1.0.4", "1.0.3"]));
        assert_eq!(notice(&canned, &dir).unwrap(), "");
        let ahead = checkout(
            "ahead",
            Some(r#"{"update_mode":"frozen","pinned_ref":"2.0.0"}"#),
        );
        assert_eq!(notice(&canned, &ahead).unwrap(), "");
        let sha = checkout(
            "sha",
            Some(
                r#"{"update_mode":"frozen","pinned_ref":"0123456789abcdef0123456789abcdef01234567"}"#,
            ),
        );
        assert_eq!(
            notice(&Canned::new(releases(&["9.9.9"])), &sha).unwrap(),
            ""
        );
    }

    #[test]
    fn a_repository_with_no_releases_or_only_pre_releases_says_nothing() {
        let dir = checkout("none", Some(FROZEN_104));
        assert_eq!(notice(&Canned::new(exited(0, "[]", "")), &dir).unwrap(), "");
        let newer_pre = releases(&["1.0.4", "1.0.5-rc1", "2.0.0-beta"]);
        assert_eq!(notice(&Canned::new(newer_pre), &dir).unwrap(), "");
    }

    #[test]
    fn a_dynamic_host_says_nothing_and_asks_nobody() {
        for (name, config) in [
            ("missing", None),
            ("unset", Some(r#"{"repos": []}"#)),
            (
                "dynamic",
                Some(r#"{"update_mode": "dynamic", "pinned_ref": "not checked"}"#),
            ),
        ] {
            let dir = checkout(name, config);
            let canned = Canned::new(Ran::NotStarted("must not run".to_string()));
            assert_eq!(notice(&canned, &dir).unwrap(), "", "{name}");
            assert!(canned.calls.borrow().is_empty(), "{name}");
        }
    }

    #[test]
    fn a_failed_release_check_is_its_reason_never_a_silent_pass() {
        let dir = checkout("failed", Some(FROZEN_104));
        let canned = Canned::new(exited(1, "", "error connecting to api.github.com"));
        assert_eq!(
            notice(&canned, &dir).unwrap_err(),
            "gh release list failed with exit code 1: error connecting to api.github.com"
        );
        assert_eq!(
            notice(&Canned::new(Ran::TimedOut), &dir).unwrap_err(),
            "gh release list timed out after 60000ms — GitHub was not reachable in time."
        );
    }

    #[test]
    fn a_configuration_that_does_not_say_what_it_means_is_refused() {
        let cases = [
            ("broken", "{ not json", "contains invalid JSON"),
            ("array", "[]", "is not a JSON object"),
        ];
        for (name, text, what) in cases {
            let dir = checkout(name, Some(text));
            assert_eq!(
                notice(&Canned::new(releases(&[])), &dir).unwrap_err(),
                format!(
                    "{dir}/.config.json {what}, so update_mode cannot be resolved — refusing \
                     to update {dir} on a guess"
                )
            );
        }
        let dir = checkout("mode", Some(r#"{"update_mode": "Frozen"}"#));
        assert_eq!(
            notice(&Canned::new(releases(&[])), &dir).unwrap_err(),
            format!(
                "Invalid update_mode \"Frozen\" in {dir}/.config.json. Accepted values: dynamic, \
                 frozen."
            )
        );
        let dir = checkout("mode-type", Some(r#"{"update_mode": true}"#));
        assert!(
            notice(&Canned::new(releases(&[])), &dir)
                .unwrap_err()
                .starts_with("Invalid update_mode true in ")
        );
        for (name, config) in [
            ("no-pin", r#"{"update_mode": "frozen"}"#),
            (
                "blank-pin",
                r#"{"update_mode": "frozen", "pinned_ref": "  "}"#,
            ),
            (
                "number-pin",
                r#"{"update_mode": "frozen", "pinned_ref": 104}"#,
            ),
        ] {
            let dir = checkout(name, Some(config));
            assert_eq!(
                notice(&Canned::new(releases(&[])), &dir).unwrap_err(),
                format!(
                    "update_mode \"frozen\" requires pinned_ref in {dir}/.config.json — the \
                     commit SHA or tag {dir} is held at"
                ),
                "{name}"
            );
        }
        let dir = checkout(
            "bad-pin",
            Some(r#"{"update_mode": "frozen", "pinned_ref": "-x;rm"}"#),
        );
        assert_eq!(
            notice(&Canned::new(releases(&[])), &dir).unwrap_err(),
            "Invalid pinned_ref \"-x;rm\". It is passed to git and to tool installers, so it \
             must start with a letter or digit and contain only letters, digits and . _ + - / @ \
             — no whitespace or shell metacharacters."
        );
    }

    #[test]
    fn an_unreadable_configuration_is_refused() {
        let dir = checkout("unreadable", None);
        fs::create_dir(format!("{dir}/.config.json")).unwrap();
        let error = notice(&Canned::new(releases(&[])), &dir).unwrap_err();
        assert!(
            error.starts_with(&format!(
                "cannot read {dir}/.config.json to resolve update_mode: "
            )),
            "{error}"
        );
    }

    #[test]
    fn the_pin_rule_is_the_validators() {
        for pin in ["1.0.4", "v1.0.4", "a", "feature/x_y+z@2-3", "0abc"] {
            assert!(pin_value(pin), "{pin}");
        }
        for pin in ["", "-x", ".x", "/x", "a b", "a;b", "a$b", "é", "a\nb"] {
            assert!(!pin_value(pin), "{pin}");
        }
    }

    #[test]
    fn the_base_dir_is_required() {
        for args in [
            vec![],
            vec!["--base-dir"],
            vec!["--base-dir", "  "],
            vec!["--dir", "/x"],
        ] {
            let args: Vec<String> = args.into_iter().map(String::from).collect();
            assert_eq!(
                run(&args).unwrap_err(),
                "release-notice requires --base-dir <checkout>"
            );
        }
    }
}
