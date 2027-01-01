//! The newest release, and how a pin compares to it (Issues #689, #6369).
//!
//! A release is what `.github/scripts/next-release-tag.sh` calls one: a bare
//! `MAJOR.MINOR.PATCH`, optionally `v`-prefixed. Pre-releases, build metadata
//! and moving names such as `latest` are not in the series. Ordering is by
//! numeric segment, so `1.0.10` beats `1.0.9`.
//!
//! The lookup asks `git` for the checkout's `origin` and `gh` for its
//! releases, each through `start_process` with a one-minute limit, so an
//! unreachable GitHub costs a failure message, never a hung launch. Nothing is
//! cached: one lookup per call.
//!
//! `vibecoder release-check latest --base-dir <checkout>` prints the newest
//! release tag, or nothing when the repository has none. `repo --base-dir
//! <checkout>` prints the `owner/repo` the checkout was cloned from.
//! `vibecoder release-check compare --pinned-ref <ref> --latest <tag>` prints
//! the comparison as one JSON object.

use crate::host_path::{self, js_trim};
use crate::json::{self, Value};
use crate::start_process::{self, Finished, StartError};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

/// How long one `gh` or `git` call may take.
pub const CALL_LIMIT: Duration = Duration::from_secs(60);

/// How many releases are listed when looking for the newest one.
const LIST_LIMIT: &str = "100";

/// How one `gh` or `git` call ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Ran {
    /// It exited with `code`, having printed these.
    Exited {
        code: i32,
        stdout: String,
        stderr: String,
    },
    /// It ran past [`CALL_LIMIT`] and was stopped.
    TimedOut,
    /// It never ran; the reason.
    NotStarted(String),
}

/// Runs `gh` and `git`. The real one starts them; tests answer for them.
pub trait Runner {
    fn run(&self, program: &str, args: &[&str], cwd: &Path) -> Ran;
}

/// The variable a TypeScript caller hands a GitHub App installation token in,
/// minted as `spawnGh` mints one; `gh` gets it as `GH_TOKEN` (Issue #6369).
pub const APP_TOKEN_ENV: &str = "VIBECODER_GH_APP_TOKEN";

/// `gh` and `git` through the process starter, `gh` with the GitHub identity
/// the host configured, or the reason it has none it may use.
pub struct Started {
    gh_env: Result<Vec<(String, String)>, String>,
}

impl Started {
    /// For calls that never reach `gh`.
    pub fn plain() -> Self {
        Self {
            gh_env: Ok(Vec::new()),
        }
    }

    /// For the checkout at `dir`, with the identity its configuration names.
    pub fn for_checkout(dir: &str) -> Self {
        let env = |name: &str| std::env::var(name).ok();
        Self {
            gh_env: gh_identity(dir, &env),
        }
    }
}

impl Runner for Started {
    fn run(&self, program: &str, args: &[&str], cwd: &Path) -> Ran {
        let overrides: &[(String, String)] = match (program, &self.gh_env) {
            ("gh", Ok(env)) => env,
            ("gh", Err(why)) => return Ran::NotStarted(why.clone()),
            _ => &[],
        };
        match start_process::capture(program, program, args, CALL_LIMIT, cwd, overrides) {
            Ok(captured) => match captured.finished {
                Finished::Exited(code) => Ran::Exited {
                    code,
                    stdout: String::from_utf8_lossy(&captured.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&captured.stderr).into_owned(),
                },
                Finished::TimedOut => Ran::TimedOut,
            },
            Err(error @ StartError::Refused { .. }) => Ran::NotStarted(error.to_string()),
            Err(error @ StartError::NotStarted { .. }) => Ran::NotStarted(error.to_string()),
        }
    }
}

pub fn run(args: &[String]) -> Result<String, String> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["latest", "--base-dir", dir] => {
            Ok(latest(&Started::for_checkout(dir), Path::new(dir))?.unwrap_or_default())
        }
        ["repo", "--base-dir", dir] => origin(&Started::plain(), Path::new(dir)),
        ["compare", "--pinned-ref", pinned, "--latest", newest] => {
            Ok(comparison_json(&compare(pinned, newest)?))
        }
        _ => Err(
            "release-check: expected latest --base-dir <checkout>, repo --base-dir \
             <checkout>, or compare --pinned-ref <ref> --latest <tag>"
                .to_string(),
        ),
    }
}

/// What `gh` is started with for the checkout at `dir`: the identity that
/// `mod.ts` gave it before any command (`applyServiceAccountEnv` on a host),
/// read from the configuration file a launcher there reads.
///
/// `gh_config_dir` becomes `GH_CONFIG_DIR`, a leading `~` read as `HOME`, over
/// any ambient value. A token in [`APP_TOKEN_ENV`] becomes `GH_TOKEN` and
/// `GITHUB_TOKEN`. With `github_app_required` and no token there, `gh` is not
/// started at all: the ambient login never stands in for the App (Issue
/// #5861). The program cannot mint one; `mod.ts` callers with network access
/// do.
fn gh_identity(
    dir: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<(String, String)>, String> {
    let config = host_path::config_file(dir, env)?;
    let text = match fs::read_to_string(&config) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => String::from("{}"),
        Err(error) => {
            return Err(format!(
                "cannot read {config} for the GitHub identity gh uses: {error}"
            ));
        }
    };
    let parsed = json::parse(&text).ok_or_else(|| {
        format!("{config} contains invalid JSON, so the GitHub identity gh uses is unknown")
    })?;
    let mut set = Vec::new();
    match parsed.get("gh_config_dir") {
        None | Some(Value::Null) => {}
        Some(Value::String(dir)) if dir.is_empty() => {}
        Some(Value::String(dir)) => {
            let expanded = match dir.strip_prefix('~') {
                Some(rest) => format!("{}{rest}", env("HOME").unwrap_or_default()),
                None => dir.clone(),
            };
            set.push(("GH_CONFIG_DIR".to_string(), expanded));
        }
        Some(other) => {
            return Err(format!(
                "gh_config_dir in {config} is {}, not a directory path",
                other.compact()
            ));
        }
    }
    let required = match parsed.get("github_app_required") {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(other) => {
            return Err(format!(
                "github_app_required in {config} is {}, not true or false",
                other.compact()
            ));
        }
    };
    match env(APP_TOKEN_ENV).filter(|token| !js_trim(token).is_empty()) {
        Some(token) => {
            let token = js_trim(&token).to_string();
            set.push(("GH_TOKEN".to_string(), token.clone()));
            set.push(("GITHUB_TOKEN".to_string(), token));
        }
        None if required => {
            return Err(format!(
                "github_app_required is set in {config}, so gh never runs with the ambient \
                 login, and no GitHub App token was given in {APP_TOKEN_ENV}: this check cannot \
                 mint one. Move such a host's pin by hand (docs/CONFIGURATION.md, \"Moving a \
                 pin by hand\")."
            ));
        }
        None => {}
    }
    Ok(set)
}

/// The three numeric segments of a release tag, as their digits; `None` for
/// a tag outside the series (`v?` then three runs of ASCII digits joined by
/// dots).
fn segments(tag: &str) -> Option<[&str; 3]> {
    let bare = tag.strip_prefix('v').unwrap_or(tag);
    let mut parts = bare.split('.');
    let mut found = [""; 3];
    for slot in &mut found {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = part;
    }
    parts.next().is_none().then_some(found)
}

/// Order two runs of digits by the number they spell.
fn numeric(a: &str, b: &str) -> std::cmp::Ordering {
    let a = a.trim_start_matches('0');
    let b = b.trim_start_matches('0');
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// Order two release tags; both must be releases.
fn order(a: [&str; 3], b: [&str; 3]) -> std::cmp::Ordering {
    (0..3)
        .map(|i| numeric(a[i], b[i]))
        .find(|o| o.is_ne())
        .unwrap_or(std::cmp::Ordering::Equal)
}

/// `owner/repo` out of an `origin` URL on github.com, as
/// `/github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?$/` finds it.
pub fn origin_repo(url: &str) -> Option<String> {
    let url = js_trim(url);
    let host = "github.com";
    let mut from = 0;
    while let Some(at) = url[from..].find(host) {
        let start = from + at;
        from = start + 1;
        let rest = &url[start + host.len()..];
        let Some(rest) = rest.strip_prefix(['/', ':']) else {
            continue;
        };
        if rest.chars().any(char::is_whitespace) {
            continue;
        }
        let Some((owner, name)) = rest.split_once('/') else {
            continue;
        };
        if owner.is_empty() || name.contains('/') {
            continue;
        }
        // The `+?` is lazy, so `.git` comes off whenever a name is left.
        let name = match name.strip_suffix(".git") {
            Some(stem) if !stem.is_empty() => stem,
            _ => name,
        };
        if name.is_empty() {
            continue;
        }
        return Some(format!("{owner}/{name}"));
    }
    None
}

/// The repository the checkout at `dir` was cloned from.
fn repository(runner: &impl Runner, dir: &Path) -> Result<String, String> {
    origin(runner, dir).map_err(|why| {
        format!("cannot resolve the repository this checkout was cloned from: {why}")
    })
}

/// The `owner/repo` of the checkout's origin, or why it has none; the bare
/// reason is what `release-check repo` refuses with, since its TypeScript
/// caller names what could not be resolved (Issue #6369).
fn origin(runner: &impl Runner, dir: &Path) -> Result<String, String> {
    let shown = dir.display();
    match runner.run("git", &["remote", "get-url", "origin"], dir) {
        Ran::NotStarted(why) => Err(why),
        Ran::TimedOut => Err(format!("git remote get-url origin timed out in {shown}.")),
        Ran::Exited {
            code: 0, stdout, ..
        } => origin_repo(&stdout)
            .ok_or_else(|| format!("origin is not a GitHub repository: {}", js_trim(&stdout))),
        Ran::Exited { stderr, .. } => {
            let detail = match js_trim(&stderr) {
                "" => "no output",
                text => text,
            };
            Err(format!(
                "git remote get-url origin failed in {shown}: {detail}"
            ))
        }
    }
}

/// `gh`'s stdout, or why there is none.
fn gh(runner: &impl Runner, args: &[&str], dir: &Path, what: &str) -> Result<String, String> {
    match runner.run("gh", args, dir) {
        Ran::NotStarted(why) => Err(format!("{what} failed: {why}")),
        Ran::TimedOut => Err(format!(
            "{what} timed out after {}ms — GitHub was not reachable in time.",
            CALL_LIMIT.as_millis()
        )),
        Ran::Exited {
            code: 0, stdout, ..
        } => Ok(stdout),
        Ran::Exited {
            code,
            stdout,
            stderr,
        } => {
            let detail = [js_trim(&stderr), js_trim(&stdout)]
                .into_iter()
                .find(|text| !text.is_empty())
                .unwrap_or("no output");
            Err(format!("{what} failed with exit code {code}: {detail}"))
        }
    }
}

/// The newest release of the repository the checkout at `dir` was cloned
/// from; `None` when it has none yet. Drafts, releases marked as
/// pre-releases and tags outside the series are skipped.
pub fn latest(runner: &impl Runner, dir: &Path) -> Result<Option<String>, String> {
    let repo = repository(runner, dir)?;
    let what = "gh release list";
    let args = [
        "release",
        "list",
        "--repo",
        &repo,
        "--limit",
        LIST_LIMIT,
        "--json",
        "tagName,isDraft,isPrerelease",
    ];
    let output = gh(runner, &args, dir, what)?;
    let parsed = json::parse_at(&output).map_err(|(line, column)| {
        format!("{what} returned unreadable JSON (it stops at line {line}, column {column}).")
    })?;
    let Value::Array(entries) = parsed else {
        return Err(format!("{what} did not return a JSON array of releases."));
    };
    let mut newest: Option<(&str, [&str; 3])> = None;
    for entry in &entries {
        let marked = |key| entry.get(key) == Some(&Value::Bool(true));
        if !matches!(entry, Value::Object(_)) || marked("isDraft") || marked("isPrerelease") {
            continue;
        }
        let Some(Value::String(tag)) = entry.get("tagName") else {
            continue;
        };
        let Some(version) = segments(tag) else {
            continue;
        };
        if newest.is_none_or(|(_, best)| order(version, best).is_gt()) {
            newest = Some((tag, version));
        }
    }
    Ok(newest.map(|(tag, _)| tag.to_string()))
}

/// How a pin relates to the newest release.
#[derive(Debug, PartialEq)]
pub enum Comparison {
    /// Both are releases; `newer` when the newest is strictly greater.
    Ordered {
        current: String,
        latest: String,
        newer: bool,
    },
    /// The pin cannot be ordered against a tag, and why.
    Unordered {
        current: String,
        latest: String,
        reason: String,
    },
}

/// Compare a host's `pinned_ref` against the newest release tag. A commit SHA
/// or any other ref that is not a release cannot be ordered, and says why.
pub fn compare(pinned: &str, newest: &str) -> Result<Comparison, String> {
    let current = js_trim(pinned);
    let latest = js_trim(newest);
    if current.is_empty() {
        return Err("cannot compare an empty pinned_ref against a release.".to_string());
    }
    let Some(latest_version) = segments(latest) else {
        return Err(format!(
            "{} is not a MAJOR.MINOR.PATCH release tag, so there is nothing to compare \
             pinned_ref against.",
            Value::from(newest).compact()
        ));
    };
    if let Some(pinned_version) = segments(current) {
        return Ok(Comparison::Ordered {
            current: current.to_string(),
            latest: latest.to_string(),
            newer: order(latest_version, pinned_version).is_gt(),
        });
    }
    let sha = (7..=40).contains(&current.len()) && current.bytes().all(|b| b.is_ascii_hexdigit());
    let reason = if sha {
        format!(
            "pinned_ref {current} is a commit SHA, which cannot be ordered against release \
             tag {latest} — only a release tag compares."
        )
    } else {
        format!(
            "pinned_ref {} is not a release tag, so it cannot be ordered against {latest}.",
            Value::from(current).compact()
        )
    };
    Ok(Comparison::Unordered {
        current: current.to_string(),
        latest: latest.to_string(),
        reason,
    })
}

/// The comparison as the TypeScript callers read it.
fn comparison_json(comparison: &Comparison) -> String {
    match comparison {
        Comparison::Ordered {
            current,
            latest,
            newer,
        } => json::object([
            ("comparable", Value::Bool(true)),
            ("current", Value::from(current.as_str())),
            ("latest", Value::from(latest.as_str())),
            ("newer", Value::Bool(*newer)),
        ]),
        Comparison::Unordered {
            current,
            latest,
            reason,
        } => json::object([
            ("comparable", Value::Bool(false)),
            ("current", Value::from(current.as_str())),
            ("latest", Value::from(latest.as_str())),
            ("reason", Value::from(reason.as_str())),
        ]),
    }
    .compact()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Answers each program with what the test gave it, recording each call.
    pub struct Canned {
        pub git: Ran,
        pub gh: Ran,
        pub calls: RefCell<Vec<Vec<String>>>,
    }

    impl Canned {
        pub fn new(gh: Ran) -> Self {
            Self {
                git: exited(0, "https://github.com/stSoftwareAU/Vc.git\n", ""),
                gh,
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl Runner for Canned {
        fn run(&self, program: &str, args: &[&str], cwd: &Path) -> Ran {
            let mut call = vec![program.to_string(), cwd.display().to_string()];
            call.extend(args.iter().map(|a| a.to_string()));
            self.calls.borrow_mut().push(call);
            match program {
                "git" => self.git.clone(),
                "gh" => self.gh.clone(),
                other => panic!("nothing was canned for {other}"),
            }
        }
    }

    pub fn exited(code: i32, stdout: &str, stderr: &str) -> Ran {
        Ran::Exited {
            code,
            stdout: stdout.to_string(),
            stderr: stderr.to_string(),
        }
    }

    /// `gh release list --json` output for plain releases with these tags.
    pub fn releases(tags: &[&str]) -> Ran {
        let entries: Vec<String> = tags
            .iter()
            .map(|tag| format!(r#"{{"tagName":"{tag}","isDraft":false,"isPrerelease":false}}"#))
            .collect();
        exited(0, &format!("[{}]", entries.join(",")), "")
    }

    fn newest(gh: Ran) -> Result<Option<String>, String> {
        latest(&Canned::new(gh), Path::new("/checkout"))
    }

    #[test]
    fn the_newest_is_by_numeric_segment_not_by_text() {
        let tags = ["1.0.9", "1.0.10", "0.9.99", "1.0.2"];
        assert_eq!(newest(releases(&tags)).unwrap().as_deref(), Some("1.0.10"));
        let tags = ["v2.0.0", "10.0.0", "9.99.99", "010.0.1"];
        assert_eq!(newest(releases(&tags)).unwrap().as_deref(), Some("010.0.1"));
    }

    #[test]
    fn pre_releases_build_metadata_and_moving_names_are_not_releases() {
        let tags = [
            "1.0.4",
            "1.0.5-rc1",
            "1.0.6+build",
            "latest",
            "nightly",
            "1.1",
            "1.2.3.4",
            "V1.9.0",
            "1.0.x",
            " 1.5.0",
            "1.5.0 ",
            "١.٢.٣",
        ];
        assert_eq!(newest(releases(&tags)).unwrap().as_deref(), Some("1.0.4"));
        // A v-prefixed newest release comes back as GitHub carries it.
        let tags = ["1.0.7", "2.0.0-rc1", "2.0.0+build.5", "nightly", "v1.0.8"];
        assert_eq!(newest(releases(&tags)).unwrap().as_deref(), Some("v1.0.8"));
        for tag in ["1.0.0", "v1.0.0", "0.0.0", "12.34.56"] {
            assert!(segments(tag).is_some(), "{tag}");
        }
        for tag in ["", "v", "1.0", "vv1.0.0", "1.0.0-rc1", "1..0", "a.b.c"] {
            assert!(segments(tag).is_none(), "{tag}");
        }
    }

    #[test]
    fn drafts_and_releases_marked_as_pre_releases_are_skipped() {
        let list = r#"[
            {"tagName":"2.0.0","isDraft":true,"isPrerelease":false},
            {"tagName":"1.9.0","isDraft":false,"isPrerelease":true},
            {"tagName":"1.5.0","isDraft":"true","isPrerelease":1},
            {"tagName":1.8},
            "1.7.0",
            null,
            {"tagName":"1.4.0"}
        ]"#;
        assert_eq!(
            newest(exited(0, list, "")).unwrap().as_deref(),
            Some("1.5.0")
        );
    }

    #[test]
    fn no_releases_yet_is_nothing_rather_than_a_failure() {
        assert_eq!(newest(exited(0, "[]", "")).unwrap(), None);
        assert_eq!(newest(releases(&["latest", "1.0.0-rc1"])).unwrap(), None);
    }

    #[test]
    fn gh_is_asked_for_the_checkouts_own_repository() {
        let canned = Canned::new(releases(&["1.0.0"]));
        latest(&canned, Path::new("/srv/checkout")).unwrap();
        let calls = canned.calls.borrow();
        assert_eq!(
            *calls,
            [
                vec!["git", "/srv/checkout", "remote", "get-url", "origin"],
                vec![
                    "gh",
                    "/srv/checkout",
                    "release",
                    "list",
                    "--repo",
                    "stSoftwareAU/Vc",
                    "--limit",
                    "100",
                    "--json",
                    "tagName,isDraft,isPrerelease"
                ],
            ]
        );
    }

    #[test]
    fn an_origin_that_cannot_be_resolved_is_refused_and_gh_is_not_asked() {
        let cases = [
            (
                exited(0, "https://gitlab.com/o/r.git\n", ""),
                "origin is not a GitHub repository: https://gitlab.com/o/r.git",
            ),
            (
                exited(2, "", "  error: No such remote 'origin'\n"),
                "git remote get-url origin failed in /checkout: error: No such remote 'origin'",
            ),
            (
                exited(128, "", ""),
                "git remote get-url origin failed in /checkout: no output",
            ),
            (
                Ran::TimedOut,
                "git remote get-url origin timed out in /checkout.",
            ),
            (
                Ran::NotStarted("program \"git\" was not found".to_string()),
                "program \"git\" was not found",
            ),
        ];
        for (git, why) in cases {
            let mut canned = Canned::new(releases(&["1.0.0"]));
            canned.git = git;
            assert_eq!(
                latest(&canned, Path::new("/checkout")).unwrap_err(),
                format!("cannot resolve the repository this checkout was cloned from: {why}")
            );
            assert_eq!(canned.calls.borrow().len(), 1, "{why}");
        }
    }

    #[test]
    fn a_failed_gh_says_how_with_its_own_words() {
        assert_eq!(
            newest(exited(1, "ignored", "  HTTP 404: Not Found\n")).unwrap_err(),
            "gh release list failed with exit code 1: HTTP 404: Not Found"
        );
        assert_eq!(
            newest(exited(4, "  stdout only\n", " \n")).unwrap_err(),
            "gh release list failed with exit code 4: stdout only"
        );
        assert_eq!(
            newest(exited(1, "", "")).unwrap_err(),
            "gh release list failed with exit code 1: no output"
        );
        assert_eq!(
            newest(Ran::TimedOut).unwrap_err(),
            "gh release list timed out after 60000ms — GitHub was not reachable in time."
        );
        assert_eq!(
            newest(Ran::NotStarted(
                "No such file or directory (os error 2)".to_string()
            ))
            .unwrap_err(),
            "gh release list failed: No such file or directory (os error 2)"
        );
    }

    #[test]
    fn output_that_is_not_a_json_array_is_refused() {
        assert_eq!(
            newest(exited(0, "not json", "")).unwrap_err(),
            "gh release list returned unreadable JSON (it stops at line 1, column 1)."
        );
        for text in ["{}", "null", "\"1.0.0\""] {
            assert_eq!(
                newest(exited(0, text, "")).unwrap_err(),
                "gh release list did not return a JSON array of releases.",
                "{text}"
            );
        }
    }

    #[test]
    fn origin_urls_name_owner_and_repository() {
        let cases = [
            (
                "https://github.com/stSoftwareAU/VibeCoder.git",
                Some("stSoftwareAU/VibeCoder"),
            ),
            (
                "https://github.com/stSoftwareAU/VibeCoder",
                Some("stSoftwareAU/VibeCoder"),
            ),
            ("git@github.com:o/r.git\n", Some("o/r")),
            ("ssh://git@github.com/o/r.git", Some("o/r")),
            ("https://x@github.com/o/r.js.git", Some("o/r.js")),
            ("https://github.com/o/.git", Some("o/.git")),
            ("https://github.com/o/r/extra", None),
            ("https://github.com/o", None),
            ("https://github.com//r", None),
            ("https://github.com/o/r x", None),
            ("https://gitlab.com/o/r", None),
            ("github.com-o/r", None),
            ("", None),
        ];
        for (url, repo) in cases {
            assert_eq!(origin_repo(url).as_deref(), repo, "{url}");
        }
    }

    #[test]
    fn a_pin_behind_equal_to_or_ahead_of_the_newest_release() {
        let ordered = |current: &str, latest: &str, newer| Comparison::Ordered {
            current: current.to_string(),
            latest: latest.to_string(),
            newer,
        };
        assert_eq!(
            compare("1.0.4", "1.0.5").unwrap(),
            ordered("1.0.4", "1.0.5", true)
        );
        assert_eq!(
            compare("1.0.9", "1.0.10").unwrap(),
            ordered("1.0.9", "1.0.10", true)
        );
        assert_eq!(
            compare(" v1.0.5 ", "1.0.5").unwrap(),
            ordered("v1.0.5", "1.0.5", false)
        );
        assert_eq!(
            compare("1.0.5", "v1.0.5\n").unwrap(),
            ordered("1.0.5", "v1.0.5", false)
        );
        assert_eq!(
            compare("2.0.0", "1.9.9").unwrap(),
            ordered("2.0.0", "1.9.9", false)
        );
        assert_eq!(
            compare("1.10.0", "1.9.0").unwrap(),
            ordered("1.10.0", "1.9.0", false)
        );
    }

    #[test]
    fn a_pin_that_is_not_a_release_cannot_be_ordered_and_says_why() {
        let unordered = |current: &str, reason: &str| Comparison::Unordered {
            current: current.to_string(),
            latest: "1.0.5".to_string(),
            reason: reason.to_string(),
        };
        let sha = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            compare(sha, "1.0.5").unwrap(),
            unordered(
                sha,
                &format!(
                    "pinned_ref {sha} is a commit SHA, which cannot be ordered against release \
                     tag 1.0.5 — only a release tag compares."
                )
            )
        );
        assert_eq!(
            compare("ABCDEF1", "1.0.5").unwrap(),
            unordered(
                "ABCDEF1",
                "pinned_ref ABCDEF1 is a commit SHA, which cannot be ordered against release \
                 tag 1.0.5 — only a release tag compares."
            )
        );
        for pin in [
            "main",
            "abcdef",
            "1.0.5-rc1",
            "0123456789abcdef0123456789abcdef012345678",
        ] {
            assert_eq!(
                compare(pin, "1.0.5").unwrap(),
                unordered(
                    pin,
                    &format!(
                        "pinned_ref \"{pin}\" is not a release tag, so it cannot be ordered \
                         against 1.0.5."
                    )
                ),
                "{pin}"
            );
        }
    }

    #[test]
    fn a_blank_pin_or_a_latest_that_is_not_a_release_is_refused() {
        for pin in ["", "  \t"] {
            assert_eq!(
                compare(pin, "1.0.5").unwrap_err(),
                "cannot compare an empty pinned_ref against a release."
            );
        }
        assert_eq!(
            compare("1.0.4", " latest").unwrap_err(),
            "\" latest\" is not a MAJOR.MINOR.PATCH release tag, so there is nothing to \
             compare pinned_ref against."
        );
    }

    #[test]
    fn the_comparison_is_printed_as_the_typescript_callers_read_it() {
        let args = |pin: &str, latest: &str| {
            ["compare", "--pinned-ref", pin, "--latest", latest].map(String::from)
        };
        assert_eq!(
            run(&args("1.0.4", "1.0.5")).unwrap(),
            r#"{"comparable":true,"current":"1.0.4","latest":"1.0.5","newer":true}"#
        );
        assert_eq!(
            run(&args("main", "1.0.5")).unwrap(),
            r#"{"comparable":false,"current":"main","latest":"1.0.5","reason":"pinned_ref \"main\" is not a release tag, so it cannot be ordered against 1.0.5."}"#
        );
        assert_eq!(
            run(&args("", "1.0.5")).unwrap_err(),
            "cannot compare an empty pinned_ref against a release."
        );
        assert_eq!(
            run(&["latest".to_string()]).unwrap_err(),
            "release-check: expected latest --base-dir <checkout>, repo --base-dir \
             <checkout>, or compare --pinned-ref <ref> --latest <tag>"
        );
    }

    /// A checkout holding `config` as its `.config.json`.
    fn identity_checkout(name: &str, config: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "vibecoder-release-identity-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(".config.json"), config).unwrap();
        dir.to_str().unwrap().to_string()
    }

    fn identity(dir: &str, vars: &[(&str, &str)]) -> Result<Vec<(String, String)>, String> {
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let env = move |name: &str| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
        gh_identity(dir, &env)
    }

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn gh_config_dir_is_gh_s_config_dir_with_a_leading_tilde_as_home() {
        let dir = identity_checkout("tilde", r#"{"gh_config_dir": "~/.vibe/gh"}"#);
        assert_eq!(
            identity(&dir, &[("HOME", "/home/op"), ("GH_CONFIG_DIR", "/ambient")]),
            Ok(pairs(&[("GH_CONFIG_DIR", "/home/op/.vibe/gh")]))
        );
        let dir = identity_checkout("plain", r#"{"gh_config_dir": "/srv/gh"}"#);
        assert_eq!(
            identity(&dir, &[("HOME", "/home/op")]),
            Ok(pairs(&[("GH_CONFIG_DIR", "/srv/gh")]))
        );
    }

    #[test]
    fn no_configured_identity_leaves_gh_as_it_was() {
        for config in [
            r#"{}"#,
            r#"{"gh_config_dir": ""}"#,
            r#"{"github_app_required": false}"#,
        ] {
            let dir = identity_checkout("none", config);
            assert_eq!(
                identity(&dir, &[("HOME", "/home/op")]),
                Ok(Vec::new()),
                "{config}"
            );
        }
    }

    #[test]
    fn config_file_moves_where_the_identity_is_read() {
        let dir = identity_checkout("moved", r#"{}"#);
        fs::write(
            Path::new(&dir).join("other.json"),
            r#"{"gh_config_dir": "/moved/gh"}"#,
        )
        .unwrap();
        assert_eq!(
            identity(&dir, &[("CONFIG_FILE", "other.json")]),
            Ok(pairs(&[("GH_CONFIG_DIR", "/moved/gh")]))
        );
    }

    #[test]
    fn an_app_token_is_gh_s_token_over_any_ambient_one() {
        let dir = identity_checkout("token", r#"{"github_app_required": true}"#);
        assert_eq!(
            identity(
                &dir,
                &[(APP_TOKEN_ENV, "ghs_minted"), ("GH_TOKEN", "ambient")]
            ),
            Ok(pairs(&[
                ("GH_TOKEN", "ghs_minted"),
                ("GITHUB_TOKEN", "ghs_minted")
            ]))
        );
    }

    #[test]
    fn an_app_required_host_without_a_token_never_starts_gh() {
        let dir = identity_checkout("required", r#"{"github_app_required": true}"#);
        let refused = identity(&dir, &[("GH_TOKEN", "ambient")]).unwrap_err();
        assert!(
            refused.contains("github_app_required is set in"),
            "{refused}"
        );
        assert!(refused.contains(APP_TOKEN_ENV), "{refused}");
        let started = Started {
            gh_env: Err(refused.clone()),
        };
        // The real runner refuses gh before starting anything.
        assert_eq!(
            started.run("gh", &["--version"], Path::new(&dir)),
            Ran::NotStarted(refused)
        );
    }

    #[test]
    fn an_identity_setting_of_the_wrong_kind_is_refused() {
        for (config, says) in [
            (r#"{"gh_config_dir": 3}"#, "gh_config_dir in"),
            (
                r#"{"github_app_required": "yes"}"#,
                "github_app_required in",
            ),
            ("{not json", "contains invalid JSON"),
        ] {
            let dir = identity_checkout("kind", config);
            let refused = identity(&dir, &[]).unwrap_err();
            assert!(refused.contains(says), "{config}: {refused}");
        }
    }
}
