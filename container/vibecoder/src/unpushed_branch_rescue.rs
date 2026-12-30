//! Rescue decisions live here; the adapter supplies shared ownership policy,
//! protected-branch policy and timed, audited git effects. Replaying prior
//! replies computes the next effect without re-running any git command.
use crate::stale_workdir::{array, decode, json};
use std::io::{self, Read};

struct Git {
    code: i32,
    stdout: String,
    stderr: String,
}
struct Effects<'a> {
    replies: std::str::Lines<'a>,
    repo: &'a str,
}
// Err carries the next effect. Ok carries a reply already supplied by the adapter.
impl Effects<'_> {
    fn git(&mut self, args: &[&str]) -> Result<Git, String> {
        let Some(line) = self.replies.next() else {
            let args = [
                vec!["-C".to_string(), self.repo.into()],
                args.iter().map(|s| s.to_string()).collect(),
            ]
            .concat();
            return Err(format!("{{\"kind\":\"git\",\"args\":{}}}", array(&args)));
        };
        let fields: Vec<_> = line.split('\t').collect();
        let ["git", code, stdout, stderr] = fields.as_slice() else {
            return Err("invalid git reply".into());
        };
        Ok(Git {
            code: code.parse().map_err(|_| "invalid git exit code")?,
            stdout: decode(stdout)?,
            stderr: decode(stderr)?,
        })
    }
    fn protected(&mut self, branch: &str) -> Result<bool, String> {
        match self.replies.next() {
            Some("protected\t1") => Ok(true),
            Some("protected\t0") => Ok(false),
            Some(_) => Err("invalid protected-branch reply".into()),
            None => Err(format!(
                "{{\"kind\":\"protected\",\"branch\":{}}}",
                json(branch)
            )),
        }
    }
}
fn done(ok: bool, pushed: &[String], detail: &str, untrusted: bool) -> String {
    format!(
        "{{\"kind\":\"done\",\"result\":{{\"ok\":{ok},\"pushedBranches\":{},\"detail\":{},\"untrusted\":{untrusted}}}}}",
        array(pushed),
        json(detail)
    )
}
fn rescue(effects: &mut Effects<'_>) -> Result<String, String> {
    let log = effects.git(&["log", "--branches", "--not", "--remotes", "--oneline", "-1"])?;
    if log.code != 0 {
        // Preserve the broken-clone contract: no repository has no rescuable commits.
        if log.stderr.to_lowercase().contains("not a git repository") {
            return Ok(done(true, &[], "", false));
        }
        return Ok(done(
            false,
            &[],
            &format!(
                "git log failed: {}",
                if log.stderr.trim().is_empty() {
                    "unknown"
                } else {
                    log.stderr.trim()
                }
            ),
            false,
        ));
    }
    if log.stdout.trim().is_empty() {
        return Ok(done(true, &[], "", false));
    }
    let branches = effects.git(&["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
    if branches.code != 0 {
        return Ok(done(
            false,
            &[],
            &format!("git for-each-ref failed: {}", branches.stderr.trim()),
            false,
        ));
    }
    let mut pushed = Vec::new();
    for branch in branches
        .stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let ahead = effects.git(&["rev-list", "--count", &format!("origin/{branch}..{branch}")])?;
        if ahead.code == 0 {
            match ahead.stdout.trim().parse::<u64>() {
                Ok(0) => continue,
                Ok(_) => {}
                // Never read as "nothing unpushed": the clone would be deleted.
                Err(_) => {
                    return Ok(done(
                        false,
                        &pushed,
                        &format!(
                            "git rev-list for '{branch}' gave an unreadable count: {:?}",
                            ahead.stdout.trim()
                        ),
                        false,
                    ));
                }
            }
        }
        if effects.protected(branch)? {
            return Ok(done(
                false,
                &pushed,
                &format!(
                    "branch '{branch}' has unpushed commits but is protected — not pushing, not deleting"
                ),
                false,
            ));
        }
        let push = effects.git(&["push", "origin", &format!("{branch}:{branch}")])?;
        if push.code != 0 {
            return Ok(done(
                false,
                &pushed,
                &format!(
                    "push of '{branch}' failed: {}",
                    if push.stderr.trim().is_empty() {
                        "unknown"
                    } else {
                        push.stderr.trim()
                    }
                ),
                false,
            ));
        }
        pushed.push(branch.into());
    }
    Ok(done(true, &pushed, "", false))
}
pub fn run(args: &[String]) -> Result<String, String> {
    let [repo] = args else {
        return Err("unpushed-branch-rescue: repository path required".into());
    };
    let mut body = String::new();
    io::stdin()
        .read_to_string(&mut body)
        .map_err(|e| format!("reading rescue replies: {e}"))?;
    let mut replies = body.lines();
    let ownership = replies
        .next()
        .and_then(|s| s.strip_prefix("ownership\t"))
        .ok_or("ownership reply required")?;
    let ownership = decode(ownership)?;
    if !ownership.is_empty() {
        return Ok(done(false, &[], &ownership, true));
    }
    match rescue(&mut Effects { replies, repo }) {
        Ok(result) => Ok(result),
        Err(effect) if effect.starts_with('{') => Ok(effect),
        Err(error) => Err(format!("unpushed-branch-rescue: {error}")),
    }
}
