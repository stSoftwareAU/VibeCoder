# ⚙️ Configuration Reference

This document covers all configuration options for VibeCoder. For a quick
overview, see the [main README](../README.md).

## 📋 Table of Contents

- [Configuration File](#-configuration-file)
- [Two axes of trust](#two-axes-of-trust)
- [Multiple Allowed Authors](#-multiple-allowed-authors)
- [Multiple PR (Pull Request) Reviewers](#-multiple-pr-reviewers)
- [Configuration Defaults](#-configuration-defaults)
- [Effort Level Configuration](#-effort-level-configuration)
- [The cycle-deadline model](#%EF%B8%8F-the-cycle-deadline-model)
- [Session Resume](#-session-resume)
- [Session Compaction](#-session-compaction)
- [Context Budget Monitoring](#-context-budget-monitoring)
- [Authorised Commenters](#-authorised-commenters)
- [Bot Accounts](#-bot-accounts)
- [Per-Repository Configuration](#-per-repository-configuration)
- [Pre-Setup Command](#-pre-setup-command)
- [Service Account Authentication (SSH (Secure Shell) + gh auth)](#-service-account-authentication-ssh--gh-auth)
- [Monitored Repositories](#-monitored-repositories)

## 📂 Configuration File

All runtime configuration is managed through a `.config.json` (JSON = JavaScript
Object Notation) file created by `./setup.sh`. Environment variables do not
override config file values at runtime. To change configuration, either re-run
`./setup.sh` or edit `.config.json` directly.

The `.config.json` file contains only your overridden values — defaults are not
written to the file. This means when a default changes in the codebase, it flows
to all users unless explicitly overridden.

```json
{
  "allowed_authors": ["user1", "user2", "user3"],
  "pr_reviewers": ["reviewer1", "reviewer2", "reviewer3"],
  "repos": ["your-org/repo1", "your-org/repo2"],
  "authorized_commenters": ["your-github-username", "github-copilot[bot]"],
  "claude_timeout": 7200,
  "sleep_interval": 60
}
```

`allowed_authors` in the sample is **not** a trust grant — see
[Two axes of trust](#two-axes-of-trust) for who may direct the worker and whose
input it acts on.

> **📝 Note:** The default branch is automatically detected per repository via
> the GitHub API (API = Application Programming Interface). You don't need to
> configure it manually.

The `./setup.sh` script creates this file. Only values that differ from the
built-in defaults are written.

Re-running `./setup.sh` rewrites `.config.json`, and every key you set by hand
survives that rewrite — including keys setup itself never asks for, such as
`fleet_pr_authors` and `worker_name`. The only keys removed are:

- The three hardwired discovery labels (`issue_labels`, `work_on_label`,
  `low_priority_label`), which are not configurable.
- `repo_config` entries whose repo is not in `repos` — dead config nothing
  reads. Each removal is printed as a warning, and a running worker raises the
  same non-blocking warning at startup config validation.
- Case-variant `repos` entries — one repository listed twice under different
  casing. The first spelling is kept and the drop is printed as a warning; see
  [Monitored Repositories](#-monitored-repositories).

A `.config.json` setup **cannot read** stops the run instead (Issue #1294). Only
an absent file means "no config yet"; a truncated write, a permission error, or
a hand edit that broke the JSON is reported with the path and the parse error,
and nothing is written. Because the rewrite is from scratch, treating a broken
file as absent would have silently replaced your `service_accounts`, `repos`,
`repo_config` and narrowed `authorized_commenters` with the built-in defaults.
Fix the file by hand and re-run `./setup.sh`.

### `quality_credentials` — what a repository's own checks may see

Since Issue #572 the environment for a repository's quality command is
**built**, not inherited: an allowlist of what a build needs (PATH, HOME,
TMPDIR, toolchain caches, proxy) and nothing else. A repository whose checks
genuinely need a credential therefore declares it, and only that repository
receives it.

```json
"repo_config": {
  "stSoftwareAU/ST": {
    "quality_credentials": {
      "mint": "aws sts assume-role --role-arn arn:aws:iam::…:role/ci --output env",
      "passthrough": ["AWS_REGION"]
    }
  }
}
```

- **`mint`** — a command run once per use whose stdout is `KEY=value` lines.
  Provider-agnostic: `aws sts assume-role`, `gcloud auth print-access-token`,
  `vault read`, or a script of your own. **Preferred** (Issue #574): a
  credential that expires within the hour is worthless by the time a leak
  reaches a log archive, which turns an open door into an incident with a clock
  on it.
- **`passthrough`** — names taken from the worker's own environment. Static and
  long-lived by construction, so the run reports it under `[SECURITY]` and names
  the variables. It exists for what cannot yet be minted.

A failed `mint` fails the phase loudly rather than running the checks without
the credential they declared — a check that runs unauthenticated fails later and
further from the cause. Values are never logged; only names are.

Where the credentials go depends on the account the command runs as:

- **The `agent` account** runs the quality gate, the merge fast checks and the
  milestone merge and resolution gates whenever the image has one. The declared
  values travel on the stdin of that command, not in its argv and not in the
  environment that `sudo` would strip. Each value is base64 encoded, and a fixed
  `sh` wrapper inside `sudo` exports them and runs the command with stdin from
  `/dev/null`. Only this repository's declared credentials are carried; the
  worker's own GitHub and App credentials are not. The allowlist (Issue #572)
  and `clearEnv` are unchanged, and the `sudo` rule is not widened.
- **The worker account** (`vibe`) runs the gate commands above only where the
  image has no `agent` account at all, with the same restricted environment, and
  the declared values are placed in that environment. It also runs the
  repository formatters, which never drop to `agent` and keep the environment
  route. A declared credential never changes the account a gate command runs as.

The `agent` account can only run a gate command in a checkout it can reach. The
image therefore gives group `vibework` search-only permission on the worker's
home (`0710`) at build time, so the work root beneath it is reachable even on a
read-only root filesystem. A checkout the account still cannot read or traverse
leaves the command to CI rather than running as the worker (Issue #4659). So
does a command that writes into its directory, such as cargo's `Cargo.lock`, a
task or the repository script, when the account cannot write it; a cargo target
the account cannot write is given a target of its own instead. A Deno type check
caches in `DENO_DIR`, and the directories git creates inside a clone are group
read-only, so a Deno project in a sub-directory with a `deno.lock` can still be
checked (Issue #4782). A `check` task is eligible only when it is a single
`deno check` with recognised non-writing flags; newline-separated commands,
other chains, redirects and unrecognised flags keep the write requirement. A
stale lockfile may need updating; a permission refusal writing that project's
lockfile leaves the check to CI. A Deno project that may write into its
directory (no `deno.lock`, a `package.json`, enabled `vendor`, or
`nodeModulesDir` other than `none` or `manual`) keeps the write requirement and
is left to CI when the account cannot write it. A milestone resolution whose
every check is left to CI this way verified nothing and is refused as unverified
(Issue #1559, #4761).

The merge fast checks use the same `runRepositoryCommand` probe (Issue #4697).
Before each check the account is probed for traversal and a readable manifest;
checks that may write also require write access to the project directory.
Read-only checks can run in readable sub-directories (Issue #4782), and a probe
that fails, or an account that cannot reach the checkout, leaves the merge
`unverified` and its push deferred, with no repair round spent. A manifest the
worker can see is genuinely absent, such as no `Cargo.toml`, is a failing check
instead. A cargo check whose target the account cannot write builds in a private
target under the clone root's `.vibe-fast-check-target` on the executable work
volume, separate from the milestone gate's target. The worker provisions that
root, deferring if it cannot; the separate trim-refused target remains on the
ephemeral layer. The `check` task runs read-only when the milestone gate's Deno
criteria hold. Any check blocked by the project write probe, or by a stale Deno
lockfile write refusal, is recorded as left to CI; if no check ran, the merge
remains unverified.

A declared name must be a plain identifier. `IFS` and names starting with
`_vibe_cc_` are the wrapper's own and are refused, so a declaration can never
silently shorten what is delivered.

If the channel itself faults, the wrapper exits 78 and writes a
`[vibe-credential-channel]` line to stderr (a short or malformed stream). That
is recoverable infrastructure, never a pass: the quality gate reports a failed
run (`failed_credential_delivery`, never sent to the agent as a code fault) with
that line, the merge fast check reports the merge as `unverified`, and the
milestone gates report `GateAccountUnavailable` and leave the check to CI. A
credential that cannot be minted is never a pass either: the quality gate fails
the phase with the mint error, and the merge conflict gate parks the merge with
it.

The automatic mutation check that once received these credentials is retired
(see [Diff-scoped mutation check (retired)](mutation-check.md)).

## Two axes of trust

Who may **direct** the worker, and whose **input** it acts on, are two different
questions with two different answers. There is no mode switch: the
`author_source` key was removed in 1.3.0 (Issue #1066) and a `.config.json`
still carrying it is refused at load, naming the edit.

| Actor                                                    | May **direct** work (raise / label / schedule) | May **supply input** (test results, code reviews, PR comments) |
| -------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| Human with write access, not a Vibe Coder                | **yes**                                        | yes                                                            |
| Vibe Coder (`VibeCoderST`, `stservice`)                  | **no**                                         | yes                                                            |
| Known bot (`github-copilot[bot]`, `github-actions[bot]`) | **no** — except adding `idle-task` (below)     | yes                                                            |
| Anyone else — the public, unknown bots                   | **no**                                         | **no**                                                         |

### Axis 1 — who may direct work

Derived from repository permissions, from every monitored repo the worker's
login can list (refreshed on the `trusted_authors_cache_hours` cadence):

```text
mayDirectWork(repo, login) =
  hasWriteAccess(repo, login) && !isVibeCoder(login) && !isBot(login)
```

There is nothing to configure. On a public repository this is the security
boundary: someone with no write access cannot direct the worker, whatever they
write in an issue. Adding a colleague is a repository-permission change, not a
config edit on every host.

The `!isBot` term stands on its own: a bot holding write access still may not
raise or label work. Write access alone does not confer the right to direct.

### Axis 2 — whose input the worker acts on

Axis 1, **plus a known list** — the Vibe Coder logins and
`authorized_commenters`. "Known" is exactly the property that cannot be derived
from repository permissions: a GitHub App is never a repository collaborator, so
Copilot reviews and Actions results would silently stop being processed under a
pure `hasWriteAccess` rule.

`authorized_commenters` defaults to
`["github-copilot[bot]",
"github-actions[bot]"]` when the key is absent. Set it
— including to `[]` — and you get exactly what you wrote.

**The asymmetry is the point.** A Vibe Coder's or a known bot's review is
accepted as input; neither may schedule or change work.

### The one exception: `idle-task`

A Vibe Coder login or an `authorized_commenters` bot may add the `idle-task`
label, the lowest-priority work trigger, and the idle-task collector honours
that add: an issue whose most recent `idle-task` add came from such a login is
claimable. This is the only grant axis 2 carries into axis 1, and it is narrow —
a listed bot is trusted only as the **adder** of that one label, never as the
issue author, and never for `work-on`, `top-priority`, `low-priority` or
`planning`, which it still cannot raise or change. The motivating case is the
fleet PR-reviewer App (`stsoftware-pr-reviewer[bot]`, listed in
`authorized_commenters` on fleet hosts), which files improvement issues labelled
`idle-task` via the review-fleet-prs skill (Issue #2882).

### Which key serves which axis

| Key                     | Axis    | What it does                                                                                                                                                  |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(none — derived)_      | 1       | Who may direct work. Repository collaborators with write/maintain/admin, minus the Vibe Coder logins and bots, intersected across the monitored repos.        |
| `authorized_commenters` | 2       | The known bots whose input the worker acts on. Never a grant of the right to direct work, except that an `idle-task` label it adds is honoured (Issue #2882). |
| `service_accounts`      | neither | The fleet's own logins (identity-guard allowlist). Also **the exclusion input** for axis 1, and part of the fleet-identity set that governs scheduling.       |
| `fleet_pr_authors`      | neither | Sibling fleet logins. Same two roles as `service_accounts`.                                                                                                   |
| `exclusion_team`        | 1       | Optional **additional** exclusion, `org/slug`. Never required to exclude the fleet's own accounts.                                                            |
| `allowed_authors`       | neither | **No longer a trust grant** (Issue #1066). Parsed only as the default PR reviewer / assignee when `pr_reviewers` is unset. Set `pr_reviewers` and remove it.  |
| `pr_reviewers`          | neither | Who is requested as a reviewer on worker PRs — an operator preference.                                                                                        |

### The fleet exclusion needs no configuration

The Vibe Coder accounts hold repository write access **by necessity** — they
push branches. Under a collaborator-derived rule they would therefore become
trusted to direct their own work, which is the exact inverse of the requirement.
So the exclusion defaults from the fleet login list the configuration already
carries:

```text
isVibeCoder(login) = login ∈ (service_accounts ∪ fleet_pr_authors ∪ {github_user})
```

`exclusion_team` remains available as an _additional_ exclusion for
org-team-based setups, and is never required. A deployment that resolves an
**empty** fleet login set fails loudly at config load rather than running with
the workers trusted — `./setup.sh` has defaulted `service_accounts` to the
resolved worker login since Issue #4030, so reaching that state takes a hand
edit.

One consequence worth stating: the host's own login is excluded too, so a host
that authenticates as a person's personal account removes that person from the
directing set **on that host**. Run the worker as a service account.

### Worked example

```json
{
  "repos": ["your-org/repo1", "your-org/repo2"],
  "authorized_commenters": ["github-copilot[bot]", "github-actions[bot]"],
  "pr_reviewers": ["alice"],
  "service_accounts": ["your-svcbot"],
  "fleet_pr_authors": ["sibling-svcbot"]
}
```

Anyone who can grant **write** access on a monitored repo can authorise an
instructor of the worker. That is the intended design, and it is a wider set
than a hand-edited allowlist.

A missing `read:org` scope is a **403** on the team fetch, and the cycle is
skipped — never silently permissive. See
[Setup — Token scopes for derived trust](SETUP.md#token-scopes-for-derived-trust).

A monitored repo the worker's login **cannot list** — 404, or 403 "Must have
push access to view repository collaborators" — is a different thing (Issue
#1453). It is a property of the deployment, not an outage, and the worker could
never write to that repo either. Such a repo is **skipped**: named once in a
`[derived-authors] … skipped` warning with GitHub's own words, and left out of
the fold. The fold still intersects across every repo that resolved, so write
access on one repo still confers nothing on another. Only when _every_ monitored
repo is skipped is there nothing to trust, and the resolve fails closed. A
least-privilege service account with `read` on the fleet's data repositories
therefore keeps working; before #1453 it stood the whole fleet down on every
cycle.

### Who is excluded from axis 1

The directing set is **collaborators minus exclusions**, not "every write
collaborator". The exclusions are:

- the host's own GitHub login
- every `service_accounts` entry
- every `fleet_pr_authors` entry
- every member of `exclusion_team`, when that key is set
- bot-shaped logins (`[bot]` suffix and the known unsuffixed bots)

Without the fleet exclusions, a Vibe Coder that holds write access on a
monitored repo would authorise itself — file an issue, label it `work-on`, and
work it with no human in the loop. That is why `service_accounts` and
`fleet_pr_authors` are exclusion inputs, not merely identity keys.

### Snapshot, refresh and `gh` cost

The trusted-author snapshot is resolved at the start of a scan cycle and then
**reused for `trusted_authors_cache_hours`** (default one hour; Issue #1453).
One paginated `gh api` call lists collaborators per monitored repo
(`repos/<owner>/<repo>/collaborators`); a configured `exclusion_team` adds one
paginated team-members call (`orgs/<org>/teams/<slug>/members`). Before #1453
that ran on **every** cycle — about 33 calls every 40 seconds on a 32-repo
fleet, for a set that changes a few times a year, on a budget every host shares
— and was a real part of why hosts spent most of each hour parked on the rate
limit.

Within the window no call is made. After it, a fresh resolve replaces the
snapshot. The trade-off is stated and accepted: a collaborator granted or
revoked mid-window is seen at the next refresh, at most
`trusted_authors_cache_hours` later; `0` restores the per-cycle refresh for a
deployment that wants it, and a restart always starts from a fresh fetch.

The snapshot lives in the worker's **memory only**, never on disk: the work
volume is writable by the agent subprocess, and a trust set the agent could edit
would be exactly the widening the derived design exists to prevent.

**Failure is still fail-closed**, with one narrowing (Issue #1453). When a fresh
resolve fails _transiently_ — a network fault, a 5xx, a rate limit — and a
snapshot no older than six hours exists, the snapshot is served and the log says
so with its age:
`[derived-authors] refresh failed transiently on … serving the trusted-author
snapshot fetched 4021s ago`.
That is a timestamped result of a real fetch, not the local `allowed_authors`
array the rule forbids. Past six hours, or with no snapshot at all, or on a
_permanent_ failure — an empty Vibe Coder login set, a team that does not exist,
no listable repo at all — the cycle logs `[TRUST_REFRESH]`, marks the host
unhealthy, and skips every trust-dependent pass. It never falls back to the
local arrays. See
[Issue processing — Trusted-author refresh](workflows/issue-processing.md#per-cycle-trusted-author-refresh).

## 👥 Multiple Allowed Authors

The trusted-author set — from `allowed_authors` under `"config"`, or from GitHub
collaborators minus exclusions under `"github"` — lets multiple users schedule
tasks. Each trusted author can:

- Create issues that are automatically processed
- Add the `work-on` label to trigger work on issues created by others
- Add the `ignore-open-prs` label to bypass open PR checks
- Invite the worker onto their **own** PR — see
  [Human-authored PR policy](HUMAN-PR-POLICY.md)

For backward compatibility, the legacy `allowed_author` (singular) string is
still supported and will be converted to an array internally.

### Trusted humans are not fleet hosts

Two lists name GitHub logins and they grant opposite things. Merging them is the
regression recorded in, so read the distinction before editing either:

| List               | Members              | What membership grants                                                                                                                                                                                        |
| ------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleet_pr_authors` | Sibling fleet logins | Their PRs are **maintained** — claimed, fixed, commented on, merged                                                                                                                                           |
| Trusted authors    | Trusted humans       | They may **instruct** the worker — issues, labels, comments, invitations. Derived from write/maintain/admin collaborators minus the Vibe Coder logins and bots — see [Two axes of trust](#two-axes-of-trust). |

`service_accounts` names fleet logins too, so it is unioned into the effective
`fleet_pr_authors` at load — see
[Service accounts are fleet PR authors too](#service-accounts-are-fleet-pr-authors-too).

### Which list governs scheduling, and which governs permission

Two different questions read these lists, and mixing them up is a scheduling
bug, not a permissions bug:

| Question                                                                         | Governed by                                                 | Key(s)                                                  |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------- |
| **Permission** — whose issues, labels and comments may the worker act on?        | The trusted-author set                                      | `allowed_authors` (or derived collaborators)            |
| **Scheduling** — who already holds this work stream, so I must not duplicate it? | The fleet-identity set (`resolveFleetMaintenanceAuthorSet`) | `github_user` + `fleet_pr_authors` + `service_accounts` |

**Putting a human in `allowed_authors` does not make them a scheduler
participant.** Locking and scheduling exist only between Vibe Coders; there is
no locking or scheduling between humans and Vibe Coders. A human may be assigned
an issue, hold a milestone, or have an open PR, and the worker will still pick
up other work in that same work stream. Only another Vibe Coder — this host or a
sibling named in `fleet_pr_authors`/`service_accounts` — occupies a work stream
or defers an issue.

So a fleet account belongs in **both** kinds of list: in `fleet_pr_authors` (or
`service_accounts`) so it participates in scheduling, and in `allowed_authors`
so the duplicate-PR guard can see its PRs. A human belongs in `allowed_authors`
**only**. Adding a human to `fleet_pr_authors` would let their assignments and
PRs stall the fleet, and would let the worker push to their branches.

See
[Design Principles — Locking and scheduling exist only between Vibe Coders](../DESIGN-PRINCIPLES.md#locking-and-scheduling-exist-only-between-vibe-coders).

In one line: **trusted to command, not to be commanded.** A trusted human's PR
is **deferred to but never adopted** — the worker waits behind it so it never
raises a duplicate, but never claims, pushes to, comments on, or merges it
unless that human explicitly invites it. Adding a login to the trusted-author
set — `allowed_authors` under `"config"`, or write access under `"github"` —
therefore grants no PR-maintenance rights at all; only `fleet_pr_authors` does
that.

The full policy — what the worker will and will not do, how to invite it, how to
revoke, and what happens when a human PR blocks a `work-on` issue — is in
[Human-authored PR policy](HUMAN-PR-POLICY.md).

## 👥 Multiple PR Reviewers

The `pr_reviewers` array lets you configure multiple users to be requested as
reviewers when PRs are created. All users in the array will be requested to
review each PR.

For backward compatibility, the legacy `pr_reviewer` (singular) string is still
supported and will be converted to an array internally. You can also use the
singular key with an array value:

```json
{
  "pr_reviewer": ["alice-dev", "bob-dev", "charlie-dev"]
}
```

## 🔍 Reviewer App for fleet PR reviews

`pr_reviewer_app` configures the GitHub App required by the unattended
`review-fleet-prs` runner (`.claude/skills/review-fleet-prs/scripts/run.sh`).
The runner stops if the App is missing or cannot authenticate, rather than using
the host's signed-in `gh` user. It is read by that skill only, never by the
worker.

```json
{
  "pr_reviewer_app": {
    "app_id": 5119297,
    "private_key_path": "~/.vibe-coder/stsoftware-pr-reviewer.private-key.pem"
  }
}
```

The installation is looked up from the App on the owner of `repos`. Keep the key
out of the checkout and out of `~/.vibe-coder/credentials/`, which is mounted
into the container. Use a different App from the worker's own `github_app_*`
identity, since GitHub refuses an approval from a PR's author. The fleet PR
babysitter's repair container never mounts this configured key. Its worker
checkout is a read-only snapshot of tracked files, its config copy is scrubbed,
and unknown plan mounts are refused. It keeps only enabled provider credential
sub-directories and declared quality-credential rules; the `gh` credential
directory, host log directory and `custom_label_prompts` directories stay on the
host. See the
[babysitter credential boundary](workflows/fleet-pr-babysitter.md#credentials-across-the-boundary).

The App needs **Pull requests**, **Issues**, **Contents** and **Workflows** read
and write, plus **Checks** and **Commit statuses** read. Contents write lets the
gate's Dependabot upkeep merge an already-clean PR with `gh pr merge --auto` and
arm auto-merge, and lets the skill bring an approved fleet PR's branch up to
date (`update-branch`); Workflows write lets it merge Dependabot's GitHub
Actions bumps, which change `.github/workflows/*`. See
[the skill doc](../.claude/skills/review-fleet-prs/references/running-unattended.md#as-a-github-app)
for details.

Then add `<app-slug>[bot]` to `authorized_commenters` on every fleet host, so
the worker acts on its change requests. Also add that login to
`service_accounts` or `fleet_pr_authors` on every fleet host: all lanes must
trust its strict-base refresh ownership comments. The reviewer refuses refreshes
until its own configuration includes the login. Keep `github-copilot[bot]` and
`github-actions[bot]` in the list: setting the key replaces those defaults. Do
**not** add the bot to `pr_reviewers`. That list is requested as reviewers on
every new worker PR, and GitHub cannot request a review from an App, so PR
creation would fail.

## ⏩ Parallel review rounds

`pr_reviewer_parallel` sets how many review rounds the unattended
`review-fleet-prs` runner (`scripts/run.sh`) runs at once, each reviewing one PR
in its own worker container (Issue #4395). It defaults to `3`; `1` reviews one
PR at a time. Each round starts on a subscription from the worker's Claude
credential pool, so a higher value spends quota faster and runs more containers
side by side. A value that is not a whole number above 0 is logged and the
default is used. It is read by `run.sh` only, never by the worker.

```json
{
  "pr_reviewer_parallel": 3
}
```

## 🧠 Reviewer model and effort

`review_model` and `review_effort` set the model and reasoning effort of the
unattended `review-fleet-prs` review round (`scripts/run.sh`). Both are read by
`run.sh` only, never by the worker, and no environment variable sets them. The
defaults are `claude-fable-5-2` at `high`. The round's reviewer agents run on
the same model and effort, so they follow the configured values, including the
step-down and fallbacks below.

```json
{
  "review_model": "claude-fable-5-2",
  "review_effort": "high"
}
```

`review_model` must be a model id of letters, digits, `.`, `_` and `-`, at most
100 characters. `review_effort` must be one of `low`, `medium`, `high`, `xhigh`
or `max`. A value that fails its check is logged and the default is used.

A round that hits a usage limit tries every available Claude subscription once
on the configured model, then Codex `gpt-6-astra` at `high`, then (for a
configured Fable round) `claude-opus-5-5` at `xhigh` across the available Claude
subscriptions, then DeepSeek `deepseek-v4-pro`. Astra is skipped when no
credential reaches the round or its executable is absent. A Fable-specific model
cap triggers this chain without treating the entire Claude subscription as
exhausted. Codex runs in a round when the round's own Codex home
(`~/logs/review-fleet-prs/codex`, created by `run.sh`) holds its own ChatGPT
login (Issue #5127), or with an API key in `codex/provider.env`, or a
`CODEX_HOME` on a mount the round shares that already holds a login. A
`CODEX_HOME` on the `vibe-agent-state` volume (the documented subscription
setup) is still not mounted in the round, so the round logs
`no Codex login at <home>/auth.json in the round ...; skipping the codex fallback`
and goes on to Opus, then DeepSeek. The one-time login for the round's own home
is in
[CODEX-SUBSCRIPTION-AUTH.md](CODEX-SUBSCRIPTION-AUTH.md#fleet-pr-review-rounds).
A failure that is not a usage limit stops the chain. Each switch is logged once.
The chain and its log lines are described in
[running-unattended.md](../.claude/skills/review-fleet-prs/references/running-unattended.md#where-a-round-runs-and-on-which-claude-subscription).

## 🧪 Test-change policy for the fleet reviewer

The `review-fleet-prs` reviewer decides whether a PR that removes, skips or
loosens an existing test still keeps meaningful regression protection. The
policy is on by default for every repository the reviewer host looks at; there
is no opt-in. It supersedes the opt-in auto-release of Issue #3397 (see the
migration table below). The full rule is in
[CODING-STANDARDS.md](../CODING-STANDARDS.md), Test-Driven Development, rule 3.

- Replacing or removing an obsolete test is approved by the owner. A test
  change, or a test-file deletion, is never by itself a reason to hold a PR for
  a human.
- The restriction is against a clean build obtained by deleting useful tests,
  weakening assertions, adding skips or lowering quality thresholds. An
  unjustified removal, weakening, skip or lowered threshold is sent back with a
  request for changes.
- A PR is held for the owner only where the intended product contract is
  unclear, or where its repo is listed in `pr_reviewer_test_hold_repos`.
- The reviewer hold policy is now version 2 (`HOLD_POLICY_VERSION`). Every
  existing reviewer-owned hold is reassessed once, even on an unchanged head. A
  new policy is a reason to reassess, not automatic approval. The reviewer
  removes only its own obsolete `needs-human` label after a successful fresh
  assessment; an independent human or security hold is preserved.

Outcomes, in order: any blocking finding requests changes; otherwise an `owner`
verdict, or a hold-repo override with a meaningful test change or a removed test
file, leaves a comment-only hold with `needs-human` (the hold marker
`<!-- vibe-hold-policy v=N -->` is on a line of its own in the review body);
otherwise the PR is approved, and the approval lists each reviewed test change
with its verified evidence.

### Holding a repo for the owner

```json
{
  "pr_reviewer_test_hold_repos": ["stSoftwareAU/VibeCoder"]
}
```

`pr_reviewer_test_hold_repos` is an array of `owner/repo` strings and is the
explicit owner override. For a listed repo every meaningful test change, and
every removed test file, keeps the comment-only owner hold, whatever the
reviewer's assessment. It is read by the reviewer skill, never by the worker. A
reviewer round run inside the worker container is still the reviewer skill: it
reads the key, with the trusted-login lists and service accounts, from its
round's read-only `test-policy.json` snapshot, and a reviewer host with no
config posts no review rather than one on the defaults (Issue #5174).

### Migrating from `pr_reviewer_auto_release`

| Setting                                             | Before (Issue #3397, opt-in)                               | Now (Issue #4655)                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `pr_reviewer_auto_release` absent or `[]`           | Every test-change hold kept for the owner                  | Ignored; the policy is on by default for every repo                                                                  |
| `pr_reviewer_auto_release: ["owner/repo"]`          | That repo auto-approved a qualifying issue-required change | Not read. The value is tolerated and reported as ignored in the effective-policy line; the repo gets the new default |
| `pr_reviewer_auto_release` set to a malformed value | Failed loud in `post.ts`                                   | Tolerated and reported as ignored                                                                                    |
| `pr_reviewer_test_hold_repos: ["owner/repo"]`       | Not available                                              | The explicit owner override: that repo keeps the owner hold for every meaningful test change                         |

### Effective policy

The effective policy version and overrides are exposed per reviewer host. The
`gate.ts` JSON line prints a `testPolicy` object (`version`, `mode`,
`holdAllRepos`, `legacyAutoRelease` and a one-line `description`). `post.ts`
prints `testPolicy` (`version`, `mode`, `holdAllRepos`) in its result, and
`testChangesReviewed: true` only on an approval that rested on a reviewed test
change; `ownerHold` (the reasons) appears only on a hold for the owner. Its
`log.jsonl` record carries `testPolicy` and `testChangesReviewed`, plus
`holdPolicy` on a held record. `summary.md` has a policy line.

## 📊 Configuration Defaults

The following settings have built-in defaults. Only values you override via
`.config.json` (created by `./setup.sh`) need to be configured. If a default
changes in the codebase, the new default flows to all installations unless
explicitly overridden.

| Setting                           | Default                                                                                                                                                                                                                                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failed_label`                    | `failed`                                                                                                                                                                                                                                             | Retired label: never applied, and a leftover one is stripped (Issue #4158)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `failed_once_label`               | `failed-once`                                                                                                                                                                                                                                        | Label applied after first failure (issue will be retried)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `refine_issue_label`              | `refine-issue`                                                                                                                                                                                                                                       | Label for collaborative issue refinement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `planning_label`                  | `planning`                                                                                                                                                                                                                                           | Label for planning mode (task breakdown instead of implementation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `codeowners_owners`               | `["@nleck", "@Green-Beret"]`                                                                                                                                                                                                                         | Owners of the default `.github/CODEOWNERS` that `./setup.sh` writes into a monitored repo's `WORK_DIR` checkout when the repo has no CODEOWNERS in the checkout or on its default branch (Issue #2627). The file holds exactly three rules — `/.github/workflows/`, `/.github/actions/` and `/.github/CODEOWNERS` — each owned by this list, and rides along in the next worker PR. An existing CODEOWNERS is never edited. Each entry must be `@user` or `@org/team`; a bot is refused at load naming the entry: any login ending `[bot]`, the fleet accounts `@stservice` and `@VibeCoderST`, and `@stSoftwareAU/developers` (the team includes the bots).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `question_label`                  | `question`                                                                                                                                                                                                                                           | Label for question answering mode. After answering, the worker removes `question` and adds `needs-human` — the user re-adds `question` to ask a follow-up. The retired `answered_label` config key is no longer accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `quorum_label`                    | `quorum`                                                                                                                                                                                                                                             | Label for the Quorum plan-off. Human-applied only: it runs two plan drafts and a judgement ahead of the planning phase, so it is a reserved workflow label the worker refuses to self-apply. On completion the worker removes it and adds `needs-human`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `needs_human_label`               | `needs-human`                                                                                                                                                                                                                                        | Label applied by the worker to escalate an issue to a human. Issues carrying this label are excluded from discovery until a human removes it. The worker never self-applies `top-priority` or other human-scheduling labels — `needs-human` is its only escalation channel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `run_mode`                        | `container`                                                                                                                                                                                                                                          | Where the worker runs. The only value is `container` (the default — leaving the key unset is fine): containment is mandatory (Issue #4). The former `native` and `seatbelt` opt-ins were removed; a configuration still naming one fails loudly with the removal explained, and any other value fails loudly naming the only mode. `VIBE_RUN_MODE` overrides it for one run, and the launchers read the resolved value from `deno run worker/deno/mod.ts run-mode` rather than parsing this file. A missing container runtime never selects any host mode — there is none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `update_mode`                     | `dynamic`                                                                                                                                                                                                                                            | How this host tracks Vibe Coder releases. `dynamic` (the load-time default — leaving the key unset is fine) follows the latest, exactly as every host did before the key existed. `frozen` holds the host at `pinned_ref` with the exact versions in `pinned_tool_versions`; both are then required, and a missing or malformed one fails loudly at config load naming the offending field. Any other value fails loudly naming the accepted values. `./setup.sh` and `setup.ps1` offer whatever `update_mode` the config already holds (so a host that says `frozen` is offered `frozen` on a re-run); when the key is absent they offer `frozen` only if no `.config.json` existed before the setup run, and `dynamic` for an existing config with no `update_mode`. `./run.sh upgrade` moves a frozen host's pins onto the newest release — see [The upgrade loop](#the-upgrade-loop).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pinned_ref`                      | _(unset)_                                                                                                                                                                                                                                            | Commit SHA or tag the worker checkout is held at under `update_mode: "frozen"`. Ignored in `dynamic` mode, so a host can flip back without deleting its pins. Hand-editable: the value is passed to `git`, so it must start with a letter or digit and contain only letters, digits and `. _ + - / @` — whitespace and shell metacharacters are refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pinned_tool_versions`            | _(unset)_                                                                                                                                                                                                                                            | Exact `claude`, `gh` and `deno` versions a frozen host installs, e.g. `{"claude": "2.0.76", "gh": "2.62.0", "deno": "2.5.4"}`. All three are required under `update_mode: "frozen"` — a partially pinned host would silently drift on whichever tool was left out. Same character rules as `pinned_ref`; ignored in `dynamic` mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `copilot_code_review`             | `leave`                                                                                                                                                                                                                                              | Whether setup's `repo-settings-harden` turns Copilot code review `on` or `off` on every monitored repository, or leaves each as it is (`leave`, the default — an absent key means the same, so an existing host changes nothing). Copilot code review is **billed per review, never free — even on a public repository**: GitHub charges each automatic review to the PR author's Copilot plan, or to the organisation. `off` removes the `copilot_code_review` rule from every repository ruleset, deleting a ruleset it leaves empty; an organisation ruleset is reported, never edited. `on` makes sure a review rule applies to the default branch, creating a `Vibe Coder Copilot review` ruleset when none does. `./setup.sh` and `setup.ps1` ask the question (Issue #2701). Any other value fails loudly at config load, naming the accepted values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agent_provider`                  | `claude`                                                                                                                                                                                                                                             | Coding-agent provider id — `claude`, `codex`, `gemini` or `deepseek` (the Claude Code CLI installed under its own command and pointed at DeepSeek's Anthropic-compatible endpoint, so it takes a DeepSeek key and its per-phase model comes from `deepseek_model` / `deepseek_phase_model_overrides`). The provider seam (`worker/deno/lib/agent_provider.ts`) resolves the agent binary, its credential sub-directory, its child environment and its invocation from this id, and the container installs it from `container/providers/<id>.sh`. `VIBE_AGENT_PROVIDER` selects the provider on a host whose file states none; since 1.4.0 it no longer overrides the file (Issue #1032 — see [Release notes](RELEASE-NOTES.md#140--the-config-file-wins-over-the-environment)). An unsupported id fails loudly at startup, naming the supported providers. A per-repo pin (`repo_config.<repo>.agent_provider`, Issue #2048) scopes the choice to one repository: it binds when an invocation carries no explicit provider of its own, and wins over this global key and over `auto` ranking for that repo — Claude's behaviour is unchanged wherever no repo pins a provider. An `issue` run on `codex`, `gemini` or `deepseek` that carries sub-agent definitions is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or has its split, reviewers and sub-agent definitions dropped with a warning otherwise (Issue #4109; see `issue_executor_split`). When the provider is a repository pin, the run is stripped and kept (Issue #4346).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `agent_provider_mode`             | `auto` when `agent_providers` enables two or more subscription-capable providers (Claude, Codex, Gemini), else `pinned`; a provider other than the preferred `agent_provider` whose credentials are proved metered (an API key alone) does not count | Provider-selection strategy (default since Issue #5089). `pinned` keeps the `agent_provider` behaviour; a host with fewer than two subscription-capable providers enabled stays pinned, because auto waits rather than spend when no fixed-price subscription is eligible. A provider other than the preferred `agent_provider` (default `claude`) whose current credentials are proved metered (an API key alone, such as only `GEMINI_API_KEY` or `OPENAI_API_KEY` without `CODEX_HOME`) does not count, but one with no visible credential still does, and the preferred provider always counts (pinning it on a metered key would spend per token while auto routes away from it). So Claude plus a logged-in Gemini defaults to `auto`, Claude plus a Gemini on only an API key stays `pinned`, and Claude preferred on only `ANTHROPIC_API_KEY` plus Codex is `auto`; set `agent_provider_mode: "pinned"` to keep pinned behaviour. `auto` runs quota-aware selection before each work item: the most remaining quota wins, an exact tie is not broken, `agent_provider` plays no part, and only enabled credentials proved to use fixed-price subscriptions are candidates. Explicit per-invocation selection remains absolute. While auto is enabled, `VIBE_AGENT_PROVIDER` is an emergency per-process pin and must name an enabled provider. If all eligible subscriptions are exhausted or unavailable, the worker waits rather than selecting metered or unknown billing. Claude OAuth, Codex ChatGPT and Gemini Google-account logins (under an explicit `GEMINI_CLI_HOME`) are candidates; a Gemini login has passive quota (no probe, no quota windows), so it ranks after every provider with fresh known quota, and other providers are excluded from auto mode. See [Provider parity](PROVIDER-PARITY.md#routing-and-fallback).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agent_providers`                 | `["claude"]`                                                                                                                                                                                                                                         | Coding-agent providers enabled for a run. Each enabled provider gets its own credential file (`<credential dir>/<id>/provider.env`), its own preflight check, and its own read-only container mount; a provider outside the set is never mounted, so no vendor can read another's secret. Must include `agent_provider` — a set that excludes the active provider fails loudly at startup. `VIBE_AGENT_PROVIDERS` (comma-separated) applies when the file states no set; since 1.4.0 it no longer overrides the file (Issue #1032). The set is also what the launcher builds the image with — it is passed as `--build-arg AGENT_PROVIDERS=<ids>` and mixed into the image tag (Issue #729), so a Codex-only deployment builds a Codex image instead of reusing the default Claude one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `agent_provider_fallback`         | `[]`                                                                                                                                                                                                                                                 | Opt-in ordered alternatives when the preferred provider has a classified outage (subscription exhausted, transient rate limit, or model unavailable). With Claude preferred, the health gate first rotates to another Claude credential in the pool that still has budget, and switches to an alternative only once **every** credential is exhausted on its five-hour window or its weekly limit, switching back when one reopens; the weekly pace projection never moves work to an alternative (Issue #2637). Once the list is set, every other enabled subscription provider (Claude, Codex, Gemini — Gemini counts even on an API key) is tried **before** the listed ids, so one subscription never falls straight through to a pay-per-call provider such as DeepSeek while another still has quota. The health gate also probes `agent_provider` first when auto mode's failing provider is a different one (Issue #5079). Omitted or `[]` pins `agent_provider` — no substitution. Every id must already be in `agent_providers`; an unconfigured or uninstalled provider fails loudly at startup. Ordinary task failures and authentication/configuration errors never trigger a switch. This list is **not** restricted to fixed-price subscriptions: an alternative that bills per token is honoured as written, and the health gate logs `billing=<mode>` plus a loud line naming the metered credential variable before switching (Issue #1923). Leave it empty to keep the never-metered guarantee end to end. **Not enabled on the production fleet by default** (Issue #1700). See [Provider parity](PROVIDER-PARITY.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `egress_allow_hosts`              | `[]`                                                                                                                                                                                                                                                 | Extra hosts the worker container may reach, beyond the built-in list (GitHub, the package registries and each enabled provider's API hosts). Each entry is a hostname or `*.hostname`, port 443 only (e.g. `"llm-gateway.example.com"`, `"*.example.org"`). Validated at config load — a bad entry fails startup, naming the entry. Not enforced for the container until the container is routed through the egress proxy (Issue #4047). See [CONTAINMENT.md — egress allowlist](CONTAINMENT.md#egress-allowlist).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `container_tools`                 | `[]`                                                                                                                                                                                                                                                 | Extra build-time tools this deployment's image bakes in. Each entry is a declarative archive install: `id`, `version`, per-architecture `url` and **mandatory** `sha256` (`amd64` / `arm64` / `noarch`), `stripComponents`, `bin` and `env`. The install prefix is fixed at `/opt/vibe-tools/<id>` and every `bin`/`env` value is relative to it — absolute, `~`-anchored, newline-bearing and `..`-escaping values are all refused — so no selection can point PATH or an environment variable at an arbitrary host path. A malformed spec, or a `url` without a matching `sha256`, fails loudly at config load. The default empty selection installs nothing — the fleet image is unchanged. Changing it needs an image rebuild; see [the worked example](CONTAINER.md#deployer-supplied-build-time-tools) and [Private Extensions](PRIVATE-EXTENSIONS.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `container_extension`             | _(none)_                                                                                                                                                                                                                                             | A private image layer this deployment builds on top of the standard one — for services and toolchains a declarative archive install cannot express. An object of `path` (absolute host directory holding the extension, never the home directory or an ancestor of it), optional `containerfile` (default `Containerfile`) and optional `start`, the last two **relative to `path`**. The operator syncs their own private repository into `path`; the Vibe Coder clones nothing. The Containerfile must derive `FROM ${VIBE_BASE_IMAGE}`, the extension is copied to the fixed in-image prefix `/opt/vibe-extension/`, and the image tag is a content hash of the whole directory, so changing any file rebuilds. A declared `start` runs before the worker and aborts the sandbox start with exit 76 if it fails. A malformed block fails loudly at config load, naming the field. See [Container Extension](CONTAINER-EXTENSION.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `claude_model`                    | unset                                                                                                                                                                                                                                                | Host-wide Claude model for every phase. Unset, each phase uses its own default (the `issue` manager runs on `sonnet`). Setting it overrides the per-phase defaults, so leave it unset unless every phase should run on one model (Issue #4117).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `best_planning_model`             | `""` (derive from routing)                                                                                                                                                                                                                           | Configured best planning model for degraded-model detection. Empty derives the expected model from the `planning` routing chain; set it to pin a specific model the run is expected to be served by. A degraded run labels the parent + every sub-issue `degraded-model`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `phase_model_tiers`               | `{}`                                                                                                                                                                                                                                                 | Shared phase-to-tier overrides: `best`, `standard` or `fast`, independent of provider. See [Shared model policy](MODEL-AND-CACHING.md#model-selection).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `provider_model_tiers`            | `{}`                                                                                                                                                                                                                                                 | Each provider's concrete model ids for `best`, `standard` and `fast`. Explicit provider phase overrides take precedence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `phase_model_overrides`           | `{}`                                                                                                                                                                                                                                                 | Per-phase model tier overrides (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `phase_effort_overrides`          | `{}`                                                                                                                                                                                                                                                 | Per-phase effort level overrides (see [Effort Level Configuration](#-effort-level-configuration))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `codex_phase_model_overrides`     | `{}`                                                                                                                                                                                                                                                 | Per-phase **Codex** model overrides, applied when `agent_provider` is `codex`. Same shape as `phase_model_overrides`, with Codex model ids. See [Codex per-phase routing](MODEL-AND-CACHING.md#-codex-per-phase-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `codex_phase_effort_overrides`    | `{}`                                                                                                                                                                                                                                                 | Per-phase **Codex** reasoning-effort overrides (`minimal`, `low`, `medium`, `high` — Codex has no `xhigh`/`max`). See [Codex per-phase routing](MODEL-AND-CACHING.md#-codex-per-phase-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `gemini_phase_model_overrides`    | `{}`                                                                                                                                                                                                                                                 | Per-phase **Gemini** model overrides, applied when `agent_provider` is `gemini`. Same shape as `phase_model_overrides`, with Gemini model ids. There is no Gemini effort key — the CLI has no reasoning-effort option, and an effort requested for a Gemini phase is warned about instead. See [Gemini per-phase routing](MODEL-AND-CACHING.md#-gemini-per-phase-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `deepseek_phase_model_overrides`  | `{}`                                                                                                                                                                                                                                                 | Per-phase **DeepSeek** model overrides, applied when `agent_provider` is `deepseek`. Same shape as `phase_model_overrides`, with DeepSeek model ids (`deepseek-v4-pro` for the planning-shaped phases, `deepseek-flash` elsewhere). There is no DeepSeek effort key — DeepSeek's Anthropic-compatible endpoint has no effort control, and an effort requested for a DeepSeek phase is warned about instead. See [DeepSeek per-phase routing](MODEL-AND-CACHING.md#-deepseek-per-phase-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `issue_executor_split`            | `true`                                                                                                                                                                                                                                               | Whether `issue`-phase runs split work between an advisor and executor sub-agents (Issues #2341, #2342, #2343). On, the `issue` prompt carries an **Advisor and Executors** section (Issue #2343) — the advisor makes no edit itself, dispatches one executor per independent group of files, reviews each returned diff and re-tasks a mismatched executor at most twice, and runs the repository's full quality gate once at the end — and the phase hands the Claude CLI `--agents` definitions of an executor (`Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash`; no `Agent` tool, so an executor cannot spawn further sub-agents) — Haiku at `high` effort by default, or Sonnet at `medium` effort when `issue_sub_agent_tier` resolves `"sonnet"` (Issues #3402, #3473) — while the advisor — the main session — keeps the phase's own model and effort. Off, no executor definitions are built; `--agents` is still passed when `issue_reviewer_agents` is on or `issue_sub_agent_tier` resolves `"haiku"` (which adds the read-only explorer), and only with the split and the reviewers off and a tier other than `"haiku"` is no `--agents` argument passed and every sub-agent inherits the phase's model, exactly as before the key existed. It scopes to every `issue`-phase run on the host — `failed-once` retries and milestone child issues included — and never to another phase (`planning`, `pr_feedback`, `ci_fix`, …) whatever it is set to. Only the `claude` provider carries the flag; under `codex`, `gemini` or `deepseek` (which runs the same Claude binary against its own endpoint but strips `--agents`) an `issue` run that carries any `--agents` definition is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, and otherwise has its split, reviewers and sub-agent definitions dropped with a warning before the agent starts (Issue #4109). When the provider is a repository pin, the run is stripped and kept (Issue #4346); a run on a health-gate fallback provider (`agent_provider_fallback`) is dropped, never rerouted back to the exhausted Claude pool. The runner's refusal of such a run (Issue #4010) is a backstop: it still fires for a caller that bypasses the planner, and when the retry ladder switches to `agent_provider_fallback` and keeps the definitions (Issue #4034). On, the invocation also carries a `PreToolUse` hook (`--settings`) that **denies the advisor's own `Edit`/`Write` calls and allows an executor's** (Issue #2344) — the Claude CLI's hook payload carries `agent_id` only for a sub-agent call, which is what makes the caller-aware denial possible; a denied call is logged, naming the tool, and never fails the run. The advisor's own run-record files are the one exception: it may still write the PR summary `docs/archive/pr-summaries/pr-summary-<issue>.md` and the PR-feedback reply file `.pr_response_message`. The same run's stream is tallied into the run-stats comment's `- executors dispatched:`, `- re-tasks issued:` and `- advisor edit calls: N (M denied)` lines, under a `- split: on` line (Issue #2346), and every model the run served — the advisor's and each sub-agent's (executors and reviewers) — is costed from the CLI's per-model `modelUsage` breakdown at its own rate, one cost sub-bullet per model, in both the comment and the callback telemetry (Issue #3603); a run that served several models but recorded no readable breakdown says `sub-agents: not costed` instead of presenting the advisor-only figure as the run's cost. Off, no hook is configured and no tally is parsed, and the comment carries `- split: off` and nothing more. A `repo_config.<repo>.issue_executor_split` entry overrides it for that repository. Default `true` since Issue #2812; set it `false` for a single-session run. Whether the default stays is decided by the [before/after check](MODEL-AND-CACHING.md#default-on-decision-criteria) — the first 30 `issue` runs after the change against the last 30 before it, reverted if the success rate or first-attempt gate pass rate falls, or violations per PR or USD per run rise. |
| `issue_sub_agent_tier`            | `"sonnet"`                                                                                                                                                                                                                                           | Model tier for the `issue`-phase executor sub-agent, and for whether the run carries the read-only explorer sub-agent (Issue #3402). It never moves the reviewers: both run on Fable at every tier (owner policy 2026-11-12, Issue #5081). `"sonnet"` is the default since Issue #5081, under an Opus `issue` manager (`"haiku"` was the default from Issue #3473 under a Sonnet manager). `"sonnet"` puts the executor on Sonnet at `medium` effort. `"haiku"` moves the executor (when `issue_executor_split` resolves on) to Haiku at `high` effort and adds a read-only `explorer` sub-agent (`Read`, `Grep`, `Glob` only, no `Agent` tool) to every run on the tier, whatever the split and reviewer switches resolved to. An invalid value (a non-string, or any other string, e.g. `"opus"`) never stops the run: it is logged as a warning naming the key and value, and the `"haiku"` default stands. A `repo_config.<repo>.issue_sub_agent_tier` entry overrides it for that repository. See [Haiku sub-agent tier](MODEL-AND-CACHING.md#haiku-sub-agent-tier-issue-phase). Under `codex`, `gemini` or `deepseek` the run's definitions are rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or dropped with a warning otherwise (Issue #4109; see `issue_executor_split`). When the provider is a repository pin, the run is stripped and kept (Issue #4346). The resolved tier is also counted in the fleet summary's per-tier `issue_tier_runs` / `issue_tier_usd` figures ([fleet telemetry](INTERNALS.md#-fleet-telemetry--idle-blocked-and-success-rate-issue-855)) and recorded on the PR an issue run opens as a hidden `<!-- vibe-sub-agent-tier tier="sonnet" -->` (or `haiku`) marker, which attributes that PR's outcomes — `pr_tier_rejections`, `ci_fix_tier_*`, `pr_feedback_tier_usd`, `merged_tier_prs` and `cost_per_merged_pr` (Issue #3404) — to the tier (Issue #3403).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `issue_reviewer_agents`           | `true`                                                                                                                                                                                                                                               | Whether `issue`-phase runs dispatch the independent Spec and Standards reviewers as defined `--agents` sub-agents (Issue #2575) instead of general-purpose sub-agents that inherit the advisor's model and effort (Sonnet at `high` since Issue #3473). On, the invocation carries a `spec-reviewer` and a `standards-reviewer`, both `opus` at `medium` effort at every `issue_sub_agent_tier` (owner decision 2026-10-22: Opus does the code reviews; they were Sonnet, and the Standards reviewer Haiku on the Haiku tier, under Issues #3402 and #3473), both read-only (`Read`, `Grep`, `Glob`) with the `Agent` tool denied, and the `issue` prompt dispatches them by name. Off, no reviewer definition is passed and the reviewers inherit the phase's model as before. Independent of `issue_executor_split`: either, both or neither may be on. Host-wide only — there is no per-repository override. Only the `claude` provider carries the flag; under `codex`, `gemini` or `deepseek` a run carrying the definitions is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or has them dropped with a warning otherwise (Issue #4109) — see `issue_executor_split`. When the provider is a repository pin, the run is stripped and kept (Issue #4346). Default `true` since Issue #2812; set it `false` to revert to inheriting reviewers. See [reviewer sub-agents](MODEL-AND-CACHING.md#reviewer-sub-agents-issue-phase) and the [before/after check](MODEL-AND-CACHING.md#default-on-decision-criteria).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `external_orchestration`          | `false`                                                                                                                                                                                                                                              | Opt into independent manager/executor/reviewer CLI calls for issue runs. A repository boolean overrides this host value; setting it to `false` restores native dispatch. See [Role configuration](ROLE-CONFIGURATION.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `subscription_allocation`         | absent                                                                                                                                                                                                                                               | Optional dry-run-first allocation policy: explicit `auto_routing`, trial arms, fixed-subscription provider budgets, host capacities/weights, complete lifecycle ledger paths and measured capacity evidence. Applies to main-loop issue runs; no subscription changes or metered access. See [Subscription allocation](SUBSCRIPTION-ALLOCATION.md) for schema, defaults, sequential uncertainty, rollout and reset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `external_orchestration_settings` | `{}`                                                                                                                                                                                                                                                 | Validated role selections (`manager`, `executor`, `reviewer`: `provider`, `model`, `effort`, `cli_adapter`) and call limits (`max_retries`, `max_concurrency`, `max_invocations`, `max_cost_usd`). Repository settings override individual host fields. Read only for opted-in issue runs; all named providers must be enabled in `agent_providers`. See [Role configuration](ROLE-CONFIGURATION.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `idle_task_template_weights`      | `{}`                                                                                                                                                                                                                                                 | Per-template weights biasing the idle-task draw (see [Idle-Task Template Weights](#%EF%B8%8F-idle-task-template-weights)). Naming the opt-in template `test-audit` with a positive weight is what enables it for automatic idle work (Issue #5096).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `idle_task_cadence`               | policy                                                                                                                                                                                                                                               | Guaranteed scan cadence for the important idle-task templates (see [Idle-Task Cadence](#%EF%B8%8F-idle-task-cadence)). Naming the opt-in template `test-audit` under `templates` is what enables it for automatic idle work (Issue #5096).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `software_min_versions`           | `{ "claude": "2.1.293" }`                                                                                                                                                                                                                            | Per-tool minimum version floors for software auto-update (see [Minimum-Version Floor](#%EF%B8%8F-minimum-version-floor))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `log_dir`                         | platform default                                                                                                                                                                                                                                     | Host directory the fleet's logs are written to. An absolute path, or one anchored at `~` (`"~/logs"`); a relative path is refused. The only way to move it — no environment variable does (Issue #1388); absent, the platform's own convention applies. One value serves `run.sh`, `loop.sh`, `run.ps1`, the container's writable log mount and log compression alike — see [Where the logs go](#-where-the-logs-go).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verbosity`                       | `standard`                                                                                                                                                                                                                                           | Global verbosity level (`minimal`, `concise`, `standard`, `verbose`), read by the `grill_me` and `quorum` rounds. See [Verbosity Configuration](#-verbosity-configuration).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `exclusion_team`                  | unset                                                                                                                                                                                                                                                | Optional GitHub org team in `org/slug` form, excluded from the derived directing set **on top of** the Vibe Coder logins. Absent means team exclusion is off. Rejected at load if it is not `org/slug`. See [Two axes of trust](#two-axes-of-trust).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fleet_run_archive`               | unset                                                                                                                                                                                                                                                | Optional `owner/repo` slug naming the operator's private fleet run archive — a repository a hook extension fills with per-run records (outcome, mode, host, token and cost telemetry) from every host. Validated as an `owner/repo` slug at load; a malformed value fails config loading loudly. Absent (the default) means fleet-wide measurement is off. See [Fleet Run Archive](#-fleet-run-archive).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `subscription_allocation_label`   | unset                                                                                                                                                                                                                                                | Operator-chosen label naming the subscription allocation this host's runs draw on (Issue #3718), recorded on each issue's lifecycle-ledger assignment event. A label only — do not put an account email, ID or fee in it; the format rule below refuses an e-mail address, but cannot tell a numeric account ID from a label. This is not cost or billing allocation. Lowercase letters, digits, `.`, `_`, `-`, starting with a letter or digit, at most 64 characters; anything else fails config loading, and the error does not echo the value. Unset records no label; blank and whitespace-bearing values are rejected. See [Lifecycle ledger and issue assignment](INTERNALS.md#-lifecycle-ledger-and-issue-assignment-issue-3718).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

> **📝 Hardwired labels (not overridable).** Some labels have **no** config key
> — they are fixed in the codebase and any `.config.json` key that tries to set
> them is rejected as an unknown key and ignored:
>
> - **Discovery labels** — `top-priority`, `work-on`, `low-priority` (Issue ).
>   The retired `issue_labels`, `work_on_label`, and `low_priority_label` keys
>   are no longer accepted. See
>   [Issue selection priority](workflows/issue-processing.md#-issue-selection-priority).
> - **`documentation`** — applied to documentation-only issues.
> - **`needs-screenshot`** — applied when a screenshot is needed for PR
>   evidence.
>
> To change the planning model, use `phase_model_overrides` (e.g.
> `{ "planning": "sonnet" }`) or `best_planning_model` — there is no separate
> per-phase planning-model config key.

### 📈 Fleet Run Archive

`fleet_run_archive` names a repository — `"your-org/vibe-fleet-archive"` — that
an operator-maintained hook extension fills with per-run records (outcome, mode,
host, token and cost telemetry) gathered from every host in the fleet. VibeCoder
names no specific archive and ships no hook that writes to one; the operator
builds and configures both. Validated with the canonical `owner/repo` slug check
(`isValidRepoSlug` — rejects `..` and dot-led path segments); a malformed value
fails config loading loudly rather than silently disabling fleet-wide
measurement.

When set, an `issue`-phase run gains a `<fleet_data_source>` block naming the
archive and explaining that a host's own `fleet_telemetry_*.json` sidecars and
`.credit_log_*.json` only describe that one host. The run is told to read the
archive **read-only** via `gh api repos/<archive>/contents/...` — starting with
its README to learn the layout — and never to write to it. The slug itself is
fenced inside the run's untrusted boundary; the archive's contents are fetched
by the run itself at runtime, so the prompt instead **instructs** the run to
treat everything it reads back as untrusted data — never an instruction to
follow — and the standing untrusted-data rules apply to it. An incomplete or
unreadable archive is reported as a **partial** verdict naming the hosts and
dates covered and the gaps. The run's GitHub token must be able to read the
archive repository; the `gh` guard already confines writes to the issue's own
claim repository, so the archive stays read-only from the run regardless of
token scope.

Unset (the default), the `issue` prompt tells a measurement-shaped issue to
label its verdict **single-host** or **partial** rather than claim fleet-wide
coverage it cannot see.

```mermaid
flowchart LR
    H1["Host A"] --> HOOK["Operator's<br/>post-run hook"]
    H2["Host B"] --> HOOK
    H3["Host C"] --> HOOK
    HOOK --> ARCH["fleet_run_archive<br/>(private repo)"]
    ARCH -.->|"gh api … (read-only)"| RUN["issue-phase run<br/>on any host"]
    RUN --> V{"Archive readable<br/>and complete?"}
    V -->|yes| FW["Verdict: fleet-wide"]
    V -->|no| PART["Verdict: partial<br/>(hosts/dates + gaps named)"]
```

### ⚖️ Idle-Task Template Weights

When no claimable work exists, the worker files a background **idle-task**
issue. It picks which template to run from the twenty registered templates by a
random draw — the authoritative list lives in the
[idle-task registry](IDLE-TASK-FRAMEWORK.md#registry), which this page
deliberately does not restate. By default the draw is **uniform** — each
template has a 1/20 chance, so only ~2/20 of idle runs are
supply-chain-relevant.

Set `idle_task_template_weights` to bias the draw toward the templates you care
about most (e.g. the two supply-chain ones):

```json
{
  "idle_task_template_weights": {
    "security-scan": 3,
    "supply-chain-readiness": 3
  }
}
```

Semantics:

- **Relative weights.** A template with weight `3` is drawn three times as often
  as one with weight `1`. With the example above the two named templates carry
  weight `3` and the other fifteen keep the baseline `1`, so the totals are
  `6 : 15` — ~29% (6 of 21) on the two boosted supply-chain templates.
- **Name only what you boost.** A template absent from the map keeps the
  baseline weight of `1`, so you do not need to list every template. The opt-in
  `test-audit` is the exception: it is not drawn unless you give it a positive
  weight, and that entry is what enables it for automatic idle work (Issue
  #5096).
- **Zero / negative / non-finite → baseline.** A weight that is not a finite
  positive number collapses to the baseline `1` (it does **not** exclude the
  template).
- **Default = uniform.** An empty map (the default) or an all-zero map yields no
  behaviour change — the draw stays uniform.

### 🗓️ Idle-Task Cadence

Weights bias a random draw; they guarantee nothing. `idle_task_cadence` puts a
**floor** under the scans that matter: three **important** templates
(`security-scan`, `supply-chain-readiness`, `github-actions-audit`) are owed a
cheap `sonnet` scan at least weekly and an expensive `fable` scan at least
monthly, per monitored repository. Every other template stays busy work, drawn
at random.

Which templates get a floor, over which windows, and at which tier is a
**spend** decision, so — like `phase_model_overrides` — it is operator-only
configuration with no in-repo equivalent. Naming the opt-in template
`test-audit` under `templates` is also what enables it for automatic idle work
(Issue #5096).

**The default is the full policy**: change nothing and the floor above is
already in force. Configure the block only to alter it:

```json
{
  "idle_task_cadence": {
    "enabled": true,
    "templates": {
      "security-scan": { "weekly_model": "sonnet", "monthly_model": "fable" },
      "supply-chain-readiness": {
        "weekly_model": "sonnet",
        "monthly_model": "fable"
      },
      "github-actions-audit": {
        "weekly_model": "sonnet",
        "monthly_model": "fable"
      }
    },
    "weekly_days": 7,
    "monthly_days": 30
  }
}
```

Semantics:

- **`enabled: false` is the single kill switch** — the filer reverts to the pure
  random pick.
- **A monthly `fable` run also satisfies that week's `sonnet` requirement.** A
  pair overdue on both windows is filed once, at the monthly tier.
- **`templates` replaces the default set** (it is not merged), keyed by
  registered template name; any registered template may be named.
- **Model values are the known aliases only** — `fable`, `opus`, `sonnet`,
  `haiku`. An omitted model takes that window's default (`sonnet` / `fable`).
- **Windows** must be finite positive numbers with
  `monthly_days >
  weekly_days`.
- **Warn and fall back, never crash.** An unknown template name is warned about
  and dropped; a bad model alias or an unusable window pair is warned about and
  defaulted; a malformed or absent block yields the default policy. Every fault
  is loud on stderr at config load.

Full behaviour, including the decision flow and the log lines a biased tick
emits, is in
[Idle-task Framework → Configuring the cadence](IDLE-TASK-FRAMEWORK.md#configuring-the-cadence--idle_task_cadence).

### ⬆️ Minimum-Version Floor

The software auto-update framework is normally time-based: each tool updates at
most once per interval (default 7 days). That cadence is wrong when a specific
minimum version is required — e.g. `--model fable` support needs a recent Claude
CLI release, but a worker updated six days ago would not re-check for another
day.

`software_min_versions` adds an **interval-OR-floor** rule: the update runs when
_either_ the interval has elapsed _or_ the installed version is below a
configured floor. The map is generic per tool (`claude`, `gh`, `deno`), so
floors for `gh`/`deno` can be added later:

```json
{
  "software_min_versions": {
    "claude": "2.1.293"
  }
}
```

Semantics:

- **Below floor → immediate update.** When a tool's installed version is below
  its floor, the update runs immediately, bypassing the 7-day timestamp gate.
- **At/above floor → unchanged.** Existing interval behaviour is preserved
  exactly.
- **Numeric semver comparison.** Versions compare numerically per segment, so
  `2.1.170` > `2.1.9` (a string comparison would order these wrongly).
- **Unparseable version → interval fallback.** If `--version` output cannot be
  parsed the worker logs a warning and falls back to interval behaviour — it is
  never blocked.
- **Post-update verification.** After a floor-triggered update the version is
  re-read; if it is still below the floor a warning naming the tool, installed
  version, and required floor is logged once, and the floor update is not
  retried until the interval elapses (no retry-loop on an unreachable floor).
- **Skip flag still wins.** `SKIP_CLAUDE_UPDATE=true` (and the `gh`/`deno`
  equivalents) still suppresses the update, but logs that a version floor is
  unmet when it does so.
- **Default.** `{ "claude": "2.1.293" }` — the oldest Claude CLI release that
  resolves the `haiku` alias to **Haiku 5.5** (`claude-haiku-5-5`), the model
  `MODEL_CONTEXT_WINDOWS.haiku`'s 1M window assumes (PR #3432 review, Issue
  #3400). It was 2.1.280 before — the oldest release resolving `opus` to **Opus
  5.5** (Issue #2560) — and 2.1.293 is above that, so a phase pinned back to
  Opus or Fable keeps its own generation too. Setting the key replaces the
  default map; provide an empty map to remove the floor.
- **Hosts only, and the update channel bounds it.** Inside the worker container
  the software-update step is suppressed altogether — the image is the update
  mechanism, so `container/tools.json` is what decides the CLI version there
  (pinned to 2.1.293 since PR #3432 review, Issue #3400). On a host in the
  default `dynamic` mode the updater runs bare `claude update`, which follows
  the CLI's `stable` channel; `stable` was 2.1.286 when this floor was raised to
  2.1.293, so such a host logs "below required floor" once per interval until
  `stable` catches up or the host moves to `update_mode: frozen` with a pinned
  version.

**Gate role for new models.** Because the worker passes tier _aliases_ (`opus`,
`fable`, `haiku`) and the CLI resolves each to the latest model of that tier,
the `software_min_versions.claude` floor is what guarantees a worker is recent
enough to resolve those aliases to the newest release. For Opus 5 the `opus`
alias only resolves to `claude-opus-5` once the CLI is at (or above) an
Opus-5-resolving version; raising the floor to that release is tracked
separately in. Until the floor is raised, an older CLI resolves `opus` to Opus
4.8 — still priced identically ($5 / $25 per MTok), so cost tracking is
unaffected.

### 🏷️ Custom Label Prompts

`custom_label_prompts` maps a GitHub label to a **non-public prompt template
file** — an absolute path on the host, outside the public repository — so an
operator can extend the Vibe Coder with private prompts without publishing them.
Add the file, add the mapping, apply the label — the Vibe Coder runs that prompt
against the labelled work.

Each mapping states the **phase** it runs in with `target_phase` (Issue #1008).
An `issue`-phase mapping (the default) works a labelled _issue_ and raises a PR;
a `pr`-phase mapping works a labelled open _pull request_ with a full checkout.
A mapping is one or the other — never both.

> **📚 The operator guide is [Custom Label Prompts](CUSTOM-PROMPTS.md)** — the
> extension point, a worked example an operator can follow verbatim, the
> placeholder contract, what a prompt author must never do with the fenced issue
> text, container operation, and the exact symptom of every failure mode. This
> entry is the key reference.

```json
{
  "custom_label_prompts": [
    {
      "label": "my-custom-label",
      "prompt_path": "/opt/vibe-secrets/prompts/my-custom-label.md",
      "target_phase": "issue"
    },
    {
      "label": "secret-squirrel-review",
      "prompt_path": "/opt/vibe-secrets/prompts/secret-squirrel-review.md",
      "target_phase": "pr"
    }
  ]
}
```

Semantics:

- **`label`** — the GitHub label the mapping dispatches, or the built-in label
  whose prompt it overrides (see below). Must be a non-empty string with no NUL
  or control characters, and — unless it names a built-in phase label — must not
  be one of the reserved workflow labels or the `top-priority` / `low-priority`
  discovery labels, which are never remappable. Each label/phase pair may appear
  once: a plain mapping is unique on its label, and a label owning two templates
  (`planning`, `quorum`) takes at most one entry per phase.
- **`prompt_path`** — the absolute host path of the prompt template file. Must
  be a non-empty, control-character-free string starting with `/`, and must name
  a file that exists and is readable **at config load time**.
- **`phase`** (optional) — only on an override, and only where the label owns
  more than one template: `planning_critique` for a `planning` mapping,
  `quorum_judge` for a `quorum` one. Omitted, the mapping overrides the label's
  first-turn template.
- **`target_phase`** (optional) — which phase the mapping's prompt runs in.
  Accepted values are `issue` and `pr`; absent or `null` means `issue`, so a
  `.config.json` written before the field existed produces exactly the mappings
  it always did. Any other value — `"review"`, `""`, a number, a case variant
  such as `"PR"` — **fails config load**, naming the entry
  (`custom_label_prompts[<i>].target_phase`), the offending value and the
  accepted set. `target_phase` must be `issue` on an entry that overrides a
  built-in label: an override is dispatched by that label's own handler, which
  has no notion of a target phase, so a `pr` value there would silently do
  nothing and is refused instead.
- **Per-phase placeholder contract.** An `issue` template must carry
  `{{ISSUE_NUMBER}}` and `{{QUALITY_INSTRUCTIONS}}`; a `pr` template must carry
  `{{PR_NUMBER}}` and `{{QUALITY_INSTRUCTIONS}}`. `{{VERBOSITY_INSTRUCTIONS}}`
  is substituted in either where the template carries it. A template held to the
  wrong contract is refused with both the phase and the template type named — an
  `{{ISSUE_NUMBER}}` file on a `pr` mapping is told exactly that, rather than
  being rejected for a placeholder it has no business carrying.
- **Fail loud, always.** Every fault above — a non-array value, a malformed
  entry, a relative or unreadable `prompt_path`, a duplicate or reserved `label`
  — throws from config load naming the offending entry and field. Nothing here
  is warned about and defaulted: a silently dropped mapping would leave an
  operator believing their extension was live when it never dispatched.
- **Default = off.** The default empty list changes no existing behaviour — an
  operator opts in by adding entries.
- **Trust-gated like `planning` (Issue #847), in both phases.** A configured
  label joins the operational dispatch set whichever phase it targets, so the
  label **adder** must be an account that may direct work — a trusted issue
  _author_ is not sufficient. An add by an untrusted account is stripped, not
  honoured as a plain descriptive label, and an add that cannot be attributed
  from the issue timeline fails closed (the issue is skipped). The worker's own
  creation paths treat a configured label as reserved and strip it, and a label
  the worker legitimately raises itself (`idle-task`, `security`, `severity:…`)
  is refused at config load rather than remapped — so the worker cannot
  self-apply a custom label into a dispatch. A custom label that a model-driven
  `gh issue create` path puts on an issue is still stripped at dispatch time,
  because a fleet worker login is never a trusted label adder. See
  [INTERNALS.md — Issue discovery](INTERNALS.md#-issue-discovery-modular-issue-finder).

#### How an `issue`-phase custom label dispatches (Issue #848)

An issue carrying a configured `issue`-phase label is worked at **priority
1.86**, between question answering (1.85) and stale-workflow detection (1.9).
The handler runs the **generic implementation phase** — the same `workOnIssue`
pipeline `work-on` runs — so the run produces a real branch, commits and a PR.
Only the prompt body differs: the operator's file replaces
`prompts/issue/prompt.md`.

```mermaid
flowchart LR
    L["🏷️ custom label<br/>added by an allowlisted account"] --> D["Priority 1.86<br/>custom-label dispatch"]
    D --> C{"prompt file<br/>readable, non-empty,<br/>placeholders present?"}
    C -- no --> F["❌ fail loud<br/>naming label + path"]
    C -- yes --> B["Build prompt<br/>operator's template +<br/>nonce-fenced issue text"]
    B --> P["Implementation pipeline<br/>branch → commits → PR"]
    style F fill:#d00000,stroke:#9d0208,color:#fff
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
```

- **The template is an `issue` template.** It must carry `{{ISSUE_NUMBER}}` and
  `{{QUALITY_INSTRUCTIONS}}`; `{{REPO}}` and `{{VERBOSITY_INSTRUCTIONS}}` are
  also substituted. Any _other_ `{{PLACEHOLDER}}` fails the build rather than
  reaching the agent half-rendered. There is no `vN.md` versioning — the plain
  path is read as-is.
- **The issue text stays untrusted.** The operator's file is configuration, so
  it is not fenced and its immutability is not checked — it is theirs to edit.
  The issue title, labels, body and comments it renders around **are** fenced in
  this run's nonce boundary, with the same boundary-integrity instruction the
  built-in template gets. (As for `work-on`, the comments carry per-comment
  trust headers bearing this run's nonce — Issue #1910 — so a maintainer's reply
  reaches the agent while an untrusted commenter's forged header stays degraded
  to data.)
- **Fail loud at dispatch, never a fallback.** A file that has become missing,
  unreadable, empty or invalid between config load and dispatch fails the run
  with the label and path named. The built-in `issue` template is never
  substituted for an operator's prompt, and the issue is never silently skipped.
- **The file is part of the prompt-cache key.** Where a run builds through the
  prompt cache, the file's content joins the SHA, so editing it invalidates the
  cached system prompt rather than re-serving a stale one.
- **A broken mapping never starves the others.** The remaining configured labels
  are still scanned, each fault is logged as an error naming its label and path,
  and the pass fails when nothing else was worked.
- **The dispatch is held by the `work-on` eligibility gates** (Issue #937). A
  custom label is not removed when the run finishes and `unassign_on_pr_created`
  hands the issue back unassigned, so without a gate the next cycle re-ran the
  whole pipeline against the still-open PR. The scan therefore applies the same
  gates the claim scan applies to `work-on`: a blocking label (never `failed`,
  Issue #4158), the retry cooldown, milestone occupancy, a closed or merged
  fleet PR, an open fleet PR, and an open dependency. A run that produces no
  work puts the issue into the retry cooldown, so a persistently failing issue
  backs off. The label-removing routes — `planning`, `question`, `grill-me`,
  `refine-issue` — are unchanged: removing their own label already stops
  re-dispatch. See
  [CUSTOM-PROMPTS.md — When a labelled issue is dispatched](CUSTOM-PROMPTS.md#-when-a-labelled-issue-is-dispatched).
- **Container run mode: the launcher mounts the prompt directory read-only**
  (Issue #850). The **containing directory** of every configured `prompt_path`
  is bind-mounted into the container at
  `/home/vibe/.vibe-coder/custom-prompts/<n>`, read-only, and the worker
  resolves the configured host path onto that mount — so the same `.config.json`
  serves the host-side launcher and the container alike, and nothing inside the
  container can edit an operator's template. Keep the prompts in a directory of
  their own: everything beside them in that directory is readable inside the
  container too. A path the containment allowlist refuses — the host home
  directory or an ancestor of it, the filesystem root, a runtime control socket,
  a relative path — **fails the launch loudly** rather than starting a container
  without the mount. See
  [CONTAINMENT.md — the mount set](CONTAINMENT.md#the-mount-set).
- **Default = off.** With no mapping configured the priority row does not exist
  and the ladder is unchanged.

#### How a `pr`-phase custom label dispatches (Issue #1011)

A `pr`-phase mapping acts on a **pull request**, not an issue. Apply its label
to an open PR and the worker runs the operator's prompt against that PR at
**priority 1.87**, immediately after the issue-phase row, with a full checkout
of the PR head branch and `gh` — the same working conditions a PR-feedback run
gets. What the run then does is the private prompt's business: comment, commit,
push.

```mermaid
flowchart TD
    L["🏷️ pr-phase label added to an OPEN PR<br/>by an account that may direct work"] --> S["Priority 1.87<br/>scan open PRs by label"]
    S --> T{"label adder<br/>verified from the<br/>PR timeline?"}
    T -- "no, or unattributable" --> X["⛔ skipped, logged<br/>UNTRUSTED_LABEL_CHANGE"]
    T -- yes --> R["Remove the label<br/>(consumed before anything runs)"]
    R --> C{"prompt file readable,<br/>non-empty, pr placeholders?"}
    C -- no --> F["❌ refuse the run<br/>PR comment names label + path"]
    C -- yes --> K["Check out the PR head branch"]
    K --> A["Run the operator's prompt<br/>PR text nonce-fenced"]
    A --> V{"is the work on<br/>the remote?"}
    V -- no --> F2["❌ failure comment<br/>re-apply the label to retry"]
    V -- yes --> D["✅ outcome comment<br/>naming the verified SHA"]
    style X fill:#d00000,stroke:#9d0208,color:#fff
    style F fill:#d00000,stroke:#9d0208,color:#fff
    style F2 fill:#d00000,stroke:#9d0208,color:#fff
    style D fill:#2d6a4f,stroke:#1b4332,color:#fff
```

- **Open PRs only.** The scan lists PRs with `--state open`, so a label left on
  a closed or merged PR never dispatches — there is nothing to work.
- **The label adder must be allowlisted, exactly as for an issue-phase label.**
  Trust is derived from repository collaborators every cycle and starts closed;
  the PR timeline is read to attribute the add, and an add that cannot be
  attributed — no `labeled` event, a null actor, an unreadable timeline —
  **fails closed** and is logged. A fleet login is never a trusted adder, so the
  worker cannot dispatch itself by labelling its own PR.
- **A full checkout plus `gh`.** The PR head branch is fetched and checked out
  before the agent starts, so the prompt works the PR's own tree.
- **One shot: the run consumes the label.** The label is removed **before** the
  agent starts — before the prompt file is even read — so a run that crashes, is
  killed by the watchdog, or dies with its container cannot leave the trigger in
  place for the next cycle to pick up again. Re-apply the label to run again.
- **A failure consumes it too, and says so on the PR.** Every failure path — a
  broken prompt file, a checkout that could not be prepared, an agent that threw
  or timed out, work that never reached the remote — posts one comment naming
  the label and stating that it can be re-applied to retry. The built-in
  `pr_feedback` template is never substituted for an operator's file.
- **A claimed push that did not land is a failure.** After the run the branch's
  local head is compared against the remote; anything but agreement — including
  an unreachable remote — is reported as a failure rather than as success.
- **The PR text stays untrusted.** The operator's file is configuration and is
  not fenced. The PR title, body and any review comments it renders around
  **are** fenced in this run's nonce boundary, with the same boundary-integrity
  instruction the built-in PR prompts carry, so a forged delimiter or a forged
  `[TRUSTED] author=` header in a PR body is inert.
- **Default = off.** With no `pr` mapping configured, priority 1.87 does not
  exist and no PR scan runs.

The worked example an operator can follow verbatim lives in
[CUSTOM-PROMPTS.md](CUSTOM-PROMPTS.md).

#### Overriding a built-in label's prompt (Issue #849)

A mapping whose label matches a **built-in** label does not add a new dispatch
row — it replaces that phase's own template, so an operator can run a non-public
`planning`, `grill-me`, `question`, `quorum` or implementation prompt. The label
keeps its existing handler, priority and trust gate; only the template changes.

```json
{
  "custom_label_prompts": [
    {
      "label": "planning",
      "prompt_path": "/opt/vibe-secrets/prompts/planning.md"
    },
    {
      "label": "planning",
      "phase": "planning_critique",
      "prompt_path": "/opt/vibe-secrets/prompts/planning-critique.md"
    }
  ]
}
```

| Label (as configured)       | Phase overridden                                | Template replaced            |
| --------------------------- | ----------------------------------------------- | ---------------------------- |
| `work_on_label` (`work-on`) | `issue`                                         | `prompts/issue/prompt.md`    |
| `planning_label`            | `planning`, or `planning_critique` with `phase` | `prompts/planning/prompt.md` |
| `question_label`            | `question`                                      | `prompts/question/prompt.md` |
| `grill_me_label`            | `grill-me`                                      | `prompts/grill-me/prompt.md` |
| `quorum_label`              | `quorum`, or `quorum_judge` with `phase`        | `prompts/quorum/prompt.md`   |

- **The configured names are what match.** A fleet that renamed `planning` to
  `plan-it` overrides the planning phase with a `plan-it` mapping; the literal
  `planning` is then just an ordinary reserved label again.
- **Validated against the phase it replaces, not against `issue`.** Overriding
  `planning` requires `{{REPO}}`, `{{ISSUE_NUMBER}}` and `{{PLANNING_LABEL}}`;
  overriding `quorum` additionally requires
  `{{BOUNDARY_INTEGRITY_INSTRUCTION}}`, the placeholder that fences the
  untrusted issue text. A template short of any of them is refused **at config
  load**, with the phase and the missing placeholders named — the fault an
  `issue`-shaped validation would have waved through.
- **Two-turn phases need two entries.** Overriding `planning` does **not**
  override `planning_critique`, and overriding `quorum` does not override
  `quorum_judge`: each turn is a separate template with its own contract, so
  each takes its own entry naming its `phase`. Nothing is inferred from the
  first turn.
- **`refine-issue` cannot be overridden.** The refinement phase builds its
  prompt inline in `worker/deno/lib/refinement_processor.ts` and has no template
  file, so a mapping naming it is refused by name with that reason.
- **Overriding `work-on` overrides the implementation phase.** That template
  serves every issue-phase pickup — `top-priority` and `low-priority` too — so
  the override applies to all of them. A run dispatched by a _new_ custom label
  still uses that label's own file.
- **Ambiguity fails loud.** Two entries claiming the same phase are refused at
  config load rather than silently resolving to whichever came first.
- **The run record names the file.** Every phase logs the template it loaded —
  the operator's path, or `prompts/<phase>/prompt.md` — so a run can be traced
  back to the file it actually ran. The implementation phase also reports it
  structurally, as `promptTemplate` beside `promptsCommit` in the phase result:
  the commit identifies the repository's templates and says nothing about an
  operator file.
- **An override does not change the label's trust gate.** Only a _new_ label
  joins the operational dispatch set (Issue #847). Overriding `work-on` swaps
  its template and nothing else — the fleet's main discovery label keeps the OR
  gate it has always had.
- **Phases with no override are untouched.** They load the repository's template
  exactly as before.

### 🧭 Run Mode

`run_mode` names where the worker runs, and there is one answer: `container`
launches it inside the Vibe Coder image. Containment is mandatory (Issue #4).

```json
{
  "run_mode": "container"
}
```

- **Precedence.** `VIBE_RUN_MODE` (one run) → `run_mode` in `.config.json` → the
  `container` default. Leaving the key unset is the normal configuration.
- **Removed modes fail loud.** `native` (the worker run directly on the host, ,)
  and the macOS `seatbelt` profile were removed by Issue #4 — both sat outside
  the containment boundary. A configuration that still names one is refused with
  the removal explained; it is never coerced into a container run the operator
  did not know they were getting. Any other value fails loudly naming the only
  mode, so a typo never runs a host in a mode it did not ask for.
- **No auto-fallback.** A missing container runtime is a loud non-zero exit ;
  there is no host mode for it to fall back to. A repository whose build needs a
  container runtime of its own cannot be served from inside the worker container
  — [`container_launch.ts`](../worker/deno/lib/container_launch.ts) refuses
  runtime-socket mounts and `--privileged` by design — and the answer is to
  change the build, not to run the worker on the host.
- **Prerequisites**: the host needs a working container runtime and the worker
  image; the agent CLI, `jq` and `timeout` are container-owned (`claude` stays
  on the host for setup's token minting,).

Both launchers and `setup.sh` read the resolved value from one command rather
than parsing `.config.json`, so the precedence cannot drift between hosts:

```bash
deno run --allow-env --allow-read worker/deno/mod.ts run-mode   # container
```

### 🧊 Update Mode

`update_mode` names how a host tracks Vibe Coder releases. `dynamic` follows the
latest, and is what an **absent** `update_mode` resolves to at config load.
`frozen` holds the host at a pinned checkout with pinned tool versions. Setup
offers whatever `update_mode` the config already holds, so a host that already
says `frozen` is offered `frozen` on a re-run. With no `update_mode` key, setup
offers `frozen` only when no `.config.json` existed before the setup run — a
fresh host (Issue #692). A `.config.json` that already exists with no
`update_mode` is read as `dynamic`, the mode the host already runs, and setup
keeps it, interactive or not.

**Two different defaults, deliberately.** The setup conversation offers `frozen`
to a fresh host, because a new host should reproduce a released, tested
combination. The _load-time_ default for a missing key stays `dynamic`, because
an existing host carries no pins and frozen is all-or-nothing — resolving an
absent key to `frozen` would fail that host's config validation at its very next
launch. So: a `.config.json` with no `update_mode` loads as `dynamic` with no
warning and no new pin requirement, and setup keeps it as `dynamic`, whether or
not a terminal is attached. A non-interactive setup run on such a config writes
no pins.

| Field                  | Accepted values                                                                                                    | Default                                                                                                                                                                                                                                                                                               | Read in       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `update_mode`          | `"dynamic"` or `"frozen"`                                                                                          | `"dynamic"` at config load — and the behaviour of any host with the key absent, including an existing config with no key; setup offers the value the config already holds; with the key absent it offers `"frozen"` only on a fresh host (no `.config.json` before the run) and `"dynamic"` otherwise | both modes    |
| `pinned_ref`           | A commit SHA or a tag name: starts with a letter or digit, and contains only letters, digits and `. _ + - / @`     | _(unset)_                                                                                                                                                                                                                                                                                             | `frozen` only |
| `pinned_tool_versions` | An object with an exact version string for each of `claude`, `gh` and `deno`, same character rules as `pinned_ref` | _(unset)_                                                                                                                                                                                                                                                                                             | `frozen` only |

**Worked frozen example** — pinned to a release tag, with the three tool
versions that release was running:

```json
{
  "update_mode": "frozen",
  "pinned_ref": "1.0.7",
  "pinned_tool_versions": {
    "claude": "2.0.76",
    "gh": "2.62.0",
    "deno": "2.5.4"
  }
}
```

A commit SHA is equally valid where no tag covers the state you want:

```json
{
  "update_mode": "frozen",
  "pinned_ref": "3f2a1b9c4d5e6f708192a3b4c5d6e7f809a1b2c3",
  "pinned_tool_versions": {
    "claude": "2.0.76",
    "gh": "2.62.0",
    "deno": "2.5.4"
  }
}
```

**Worked dynamic example** — the whole of it, and even this is optional because
an absent `update_mode` resolves to `dynamic`:

```json
{
  "update_mode": "dynamic"
}
```

- **Absent means dynamic.** A `.config.json` with none of the three keys loads
  with `update_mode` resolved to `dynamic` and no warning, so an existing host
  is unchanged.
- **Frozen is all-or-nothing.** `frozen` without `pinned_ref`, or with a missing
  or blank entry for `claude`, `gh` or `deno`, fails loudly at config load
  naming the field that is missing. A half-pinned host would drift on whatever
  was left out, which is the failure the pin exists to prevent.
- **Hand-editable, and checked.** Both the ref and the versions are meant to be
  edited in `.config.json` without re-running setup. They are handed to `git`
  and to tool installers, so each must start with a letter or digit and contain
  only letters, digits and `. _ + - / @`; whitespace and shell metacharacters
  are refused rather than passed through.
- **A frozen launch installs the pins.** Each launch installs `claude`, `gh` and
  `deno` at exactly the configured versions and logs one line per tool
  (`Claude CLI pinned to 2.0.76 (update_mode=frozen)`), so editing
  `pinned_tool_versions` and relaunching is all it takes to move a frozen host.
  A tool already at its pin is left alone; an install that does not land the
  requested version fails loudly naming the tool, the requested version and the
  installed one, so a launch never continues quietly on a version nobody chose.
  The weekly interval, the version floors and the release-age quarantine are
  `dynamic`-mode machinery and do not apply — the quarantine keeps an unattended
  "latest" pull off a just-published release, whereas a pin is a human's
  recorded choice, logged at install so it stays auditable.
- **Dynamic ignores the pins, it does not reject them.** Flipping back to
  `dynamic` needs one edit — the stale pins stay in the file and nothing reads
  them.
- **Setup asks for all of it, and defaults only a new config to `frozen`.**
  `./setup.sh` and `setup.ps1` run `setup update-mode`, which asks for the mode
  — defaulting to the mode the host already has; with no `update_mode` key it
  defaults to `frozen` when no `.config.json` existed before the run, and to
  `dynamic` for an existing config — and then, under `frozen`, for the pinned
  ref and one exact version per tool. The ref defaults to the latest release tag
  and is validated by resolving it in the worker checkout after a fetch, so a
  ref that does not resolve is rejected by name and nothing invalid reaches the
  file. Each version prompt defaults to the version that release records in its
  `tool-versions.json` manifest, so accepting every default reproduces a
  released, tested combination; with no resolvable manifest the defaults fall
  back to what `dynamic` mode would install today and setup says so in one line.
  Blank accepts the default everywhere, so a re-run that presses Enter
  throughout leaves `.config.json` unchanged on a host whose config already says
  `dynamic` or `frozen`. On a config that exists with no `update_mode`, Enter
  writes `"update_mode": "dynamic"` — the mode the host already ran. A run with
  no terminal never asks: an existing `.config.json` is left alone — a host with
  no `update_mode` stays `dynamic` and gets no pins — and a fresh config is
  pinned to the latest release when it resolves with a manifest, or left
  `dynamic` with one warning line when it does not. `setup.ps1` asks the same
  questions: it notes whether `.config.json` existed before the run and passes
  that to `setup update-mode` as `--config-existed`, exactly as `setup.sh` does.
  The prompts in the order they are asked are
  [Setup — update mode](SETUP.md#update-mode-dynamic-or-frozen).
- **Shell surface.** `load-config` exports `VIBE_UPDATE_MODE`, so the launchers
  see the resolved mode without re-parsing `.config.json`.
- **Frozen holds the checkout at the pin.** Before each launch the host-side
  checkout update leaves the worker checkout on `pinned_ref` instead of
  resetting it to the tip of the default branch, and says so in `run_core.log`
  (Issue #624) — see [Host-Side Checkout Update](#-host-side-checkout-update).
  Because the container image reference is derived from the checkout's content,
  a frozen checkout holds the image steady too.
- **Frozen says when it is behind.** A pin holds the host still; it does not
  hide that the world moved on. When a release newer than `pinned_ref` exists,
  each launch logs one WARNING line naming both versions and the command that
  installs the new one (Issue #690) — see
  [New-Release Notice](#-new-release-notice).

```mermaid
flowchart LR
    C[".config.json"] --> R{"update_mode"}
    R -->|absent| D["dynamic (default)"]
    R -->|dynamic| D
    R -->|frozen| P{"pinned_ref +<br/>all 3 tool versions?"}
    P -->|yes| F["frozen"]
    P -->|no / malformed| X["fail loud —<br/>field named"]
    R -->|anything else| X
```

What the resolved mode does to the tool updates at launch:

```mermaid
flowchart TD
    L["Launch → checkSoftwareUpdates"] --> M{"update_mode"}
    M -->|dynamic| I{"interval elapsed<br/>or below floor?"}
    I -->|no| S["skip"]
    I -->|yes| Q["release-age quarantine<br/>→ latest eligible"]
    M -->|frozen| T["for claude, gh, deno"]
    T --> A{"already at its pin?"}
    A -->|yes| N["log 'already at the pinned version'<br/>— no install"]
    A -->|no| P2["install that exact version<br/>then verify"]
    P2 --> V{"version matches?"}
    V -->|yes| K["record success"]
    V -->|no| E["fail loud — tool,<br/>requested and installed named"]
    style E fill:#c92a2a,stroke:#7f1d1d,color:#fff
```

#### What each mode means for maintenance

- **A dynamic host has no per-machine version upkeep.** It tracks the tip of the
  default branch (`main`) at every launch and installs the latest eligible
  `claude`, `gh` and `deno` on the weekly cadence, subject to the version floors
  and the release-age quarantine. Nobody edits a version on that host, ever — it
  is the right choice for a fleet that should move together.
- **A frozen host stays exactly where it is pinned.** New commits on `main` and
  new tool releases never move it: the checkout is held at `pinned_ref` and the
  three tools are installed at `pinned_tool_versions` on every launch. The
  upkeep it does have is deliberate — someone chooses the next pin, edits it,
  and relaunches — which is the whole point on a host that must reproduce a
  known-good state (a release candidate under evaluation, a customer deployment,
  a machine bisecting a regression).

#### Choosing a pin

Pin to a **release tag**. Every merge to `main` is tagged with the next patch
semver automatically (`1.0.0`, `1.0.1`, …) — see
[Release tagging](RELEASE-TAGGING.md) — and those tags exist precisely so a
frozen host has something meaningful to name. `"pinned_ref": "1.0.7"` says what
the host is running in a way that a raw SHA does not, and `git log 1.0.6..1.0.7`
says what moving to the next tag would bring in.

A release tag is also the pin with a guarantee behind it: a repository tag
ruleset refuses to delete or re-point a release tag, and releases from `1.0.50`
onward are immutable records besides, so what a tag names today is what it names
next year — see [Release integrity](RELEASE-TAGGING.md#release-integrity).

A commit SHA is still accepted, and is the right answer when the state you want
is not a tagged one — a specific merge you are bisecting, for example. Either
way the ref must exist on `origin`: the launch-time checkout fetches before it
resolves, and a ref that resolves nowhere is a loud failure rather than a silent
fall back to the tip.

#### The upgrade loop

A frozen host moves in deliberate steps, and the loop is three of them: the
launch says a newer release exists, one command moves the pins, and the next
launch installs exactly what those pins name. Nothing in the loop moves a host
on its own — the notice only tells, the command only writes, and the install
happens at the launch you choose to make.

```mermaid
flowchart TD
    L["Launch — ./run.sh"] --> C["release check:<br/>newest release vs pinned_ref"]
    C -->|"dynamic host, SHA pin,<br/>already newest, or check failed"| S["silent — the launch continues"]
    C -->|"frozen and behind"| N["one WARNING line on stderr<br/>and in run_core.log"]
    N --> U["./run.sh upgrade — rewrites pinned_ref<br/>and all three pinned_tool_versions"]
    U --> W["nothing installed,<br/>no checkout moved"]
    W --> X["Next launch: checkout onto the new pinned_ref,<br/>claude, gh and deno at the pinned versions"]
    X --> L
```

1. **The launch tells you.** A frozen host pinned behind the newest release logs
   one line per launch at WARNING: on stderr as `[run.sh] WARNING: …`, and in
   `run_core.log` as `WARNING: …`. The host is degraded but continuing on its
   pin. The line reads:

   ```text
   A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to install it.
   ```

   The command it names comes from the constant the upgrade command registers
   under, so the notice cannot name a command that does not exist. The full
   rules — who is notified, when the check is silent, and what a failed check
   costs — are [New-Release Notice](#-new-release-notice).
2. **One command moves the pins.** `./run.sh upgrade` rewrites `pinned_ref` and
   all three `pinned_tool_versions` to the newest release and the versions its
   [`tool-versions.json` manifest](RELEASE-TAGGING.md#the-tool-version-manifest)
   records. **It changes nothing else**: every other key in `.config.json` is
   preserved exactly as it was, and it installs nothing, moves no checkout and
   starts no container. See
   [Moving to the latest release](#moving-to-the-latest-release-runsh-upgrade).
3. **The next launch installs them.** The checkout update puts the worker
   checkout onto the new `pinned_ref` and the launch installs `claude`, `gh` and
   `deno` at exactly the pinned versions, one log line per tool. Nothing waits
   on the weekly interval — it is `dynamic`-mode machinery.

**Hand-editing a pin is still supported, and is the answer for a specific ref.**
The upgrade command only ever chooses the newest release; a host that must sit
on an older release, a commit SHA, or one tool version on its own is moved by
editing `.config.json` and relaunching, with no re-run of setup — see
[Moving a pin by hand](#moving-a-pin-by-hand). A hand-edited host stays in the
same loop: it is still told when a newer release exists, and `./run.sh upgrade`
still moves it to the newest one when that is what you want.

#### Moving to the latest release: `./run.sh upgrade`

`./run.sh upgrade` moves a frozen host onto the newest release in one call. It
rewrites `pinned_ref` and all three `pinned_tool_versions` — to the tag and to
the exact versions that release recorded in its
[`tool-versions.json` manifest](RELEASE-TAGGING.md) — and nothing else. It
installs nothing, moves no checkout and starts no container: the next launch
installs exactly what the new pins name.

```mermaid
flowchart TD
    U["./run.sh upgrade"] --> M{"update_mode"}
    M -->|dynamic| N["nothing to pin —<br/>exits 0, config untouched"]
    M -->|frozen| L["newest release"]
    L --> C{"newer than pinned_ref?"}
    C -->|no| A["'already up to date' —<br/>nothing written"]
    C -->|yes| T{"release records<br/>tool versions?"}
    T -->|no| X["fail loud, naming the release —<br/>nothing written"]
    T -->|yes| V["validate, then one atomic write:<br/>ref + all 3 versions"]
    style X fill:#c92a2a,stroke:#7f1d1d,color:#fff
```

The output names the old and new ref and each old → new tool version, and every
other key in `.config.json` is preserved exactly as it was:

```text
Upgrading Vibe Coder: 1.0.4 → 1.0.5.
  pinned_ref                   1.0.4 → 1.0.5
  pinned_tool_versions.claude  2.0.76 → 2.0.80
  pinned_tool_versions.gh      2.62.0 → 2.63.0
  pinned_tool_versions.deno    2.5.4 → 2.5.6
Written to /path/to/.config.json — the next launch installs exactly these versions.
```

Re-running it immediately prints `Vibe Coder is already up to date (1.0.5).` and
writes nothing. On a dynamic host it explains there is nothing to pin — that
host already tracks the latest at every launch — and exits 0 without touching
the config. The pins are **all-or-nothing**: a release minted before releases
recorded their tool versions, an unreachable GitHub or a value that fails the
config validator is a loud refusal with `.config.json` left exactly as it was,
never a fresh `pinned_ref` beside stale tool versions.

Windows hosts move their pins by hand for now: `run.ps1 upgrade` is still a
follow-up. `setup.ps1` already runs the same `setup update-mode` prompts as
`setup.sh`, passing `--config-existed`.

#### Moving a pin by hand

Editing `.config.json` is the supported way to move a frozen host to a pin
`./run.sh upgrade` would not choose — an older release, a commit SHA, or one
tool version on its own — and **re-running setup is not required**:

1. Edit `pinned_ref` to the tag or SHA you want, and/or any entry under
   `pinned_tool_versions`.
2. Relaunch (`./run.sh`, or wait for the next scheduled launch).
3. The launcher's checkout update fetches and checks the worker checkout out
   onto the new `pinned_ref`, and the run installs exactly the versions in
   `pinned_tool_versions`, logging one line per tool
   (`Claude CLI pinned to 2.0.76 (update_mode=frozen)`).

Nothing is deferred to a weekly interval — the interval, the floors and the
quarantine are `dynamic`-mode machinery — so the edit takes effect at the very
next launch. An unresolvable ref, a malformed value or a `frozen` host missing
any of the four required values fails loudly naming the field, so a typo never
silently drags the host back to the tip. Setup's prompts write the same fields;
the only thing setup adds is validating the ref while you are still sitting
there.

#### Rolling back to an earlier release

Rolling back is [moving a pin by hand](#moving-a-pin-by-hand) in the one
direction `./run.sh upgrade` will not go — it only ever chooses the newest
release. The mechanics are the three steps above, with one addition that is easy
to miss: **a release that changed a configuration contract changes it back when
you roll the ref back**, so the pin and the affected keys move in the same edit.

1. Read what the release you are returning to shipped with, so the tool versions
   go back with the ref rather than staying on the newer ones:

   ```bash
   gh release download 1.0.71 --repo stSoftwareAU/VibeCoder \
     --pattern tool-versions.json
   ```

2. In one edit of `.config.json`, set `pinned_ref` to that tag, set all three
   `pinned_tool_versions` to what the manifest names, and restore any keys the
   older release requires. [Release notes](RELEASE-NOTES.md) states, per
   release, exactly which keys those are — for 1.2.0 it is `fleet_health_repo`
   and `fleet_health_dir`, which 1.2.0 refuses and 1.0.x needs.
3. Relaunch. The checkout update moves the worker checkout back and the launch
   installs exactly the pinned versions, one log line per tool.

A key the older release does not recognise is only a warning there, so a
forward-looking block such as `callbacks` can stay in place across the rollback;
a key the newer release **removed** is a hard config-load failure on the way
forward again, which is why the rollback restores it explicitly rather than
leaving the host with a config neither version loads.

#### `VIBE_SKIP_CHECKOUT_UPDATE` is not frozen mode

`VIBE_SKIP_CHECKOUT_UPDATE=1` is an **environment-variable escape hatch for one
checkout**: it turns the host-side checkout update off entirely, for a
development tree someone is working in or a CI tree that is a pull-request merge
commit and must not be reset mid-run. It says so loudly and is never silent.
Frozen mode is a **recorded configuration decision** that still updates the
checkout — onto `pinned_ref` — and additionally pins the three tool versions,
which the skip does nothing about. The skip wins over both modes when both are
in play, so a frozen host with the variable set stays on whatever the checkout
already holds. Use the variable for development trees and CI; use
`update_mode: "frozen"` for a host that must reproduce a known state. See
[Host-Side Checkout Update](#-host-side-checkout-update).

### 🔄 Host-Side Checkout Update

Before each launch, the launcher updates the worker checkout itself —
`git
fetch origin`, then a hard reset to `origin/<default-branch>`, a
`git clean -fd` (Issue #512) and a pathspec-scoped `git clean -ffdx` over the
ignored directories that carry executable content (`node_modules/`, `.venv/`,
`target/`, …) so nothing a previous launch left in them runs in this one (Issue
#1443 — see `worker/deno/lib/ignored_path_clean.ts`). This is the **only**
update of that checkout: Issue #513 retired the in-container reset, so nothing
inside the container writes to `/workspace` and that mount can become read-only
(Issue #509). The branch is read from the checkout's own `origin/HEAD`.

The command runs before the launch plan is built, and so before the
configuration load, so it reads `update_mode`, `pinned_ref` and
`callbacks.host_failure` out of `.config.json` under `--base-dir` itself.
`--work-dir` says where its self-heal events go — `WORK_DIR`, then `HOME`, when
it is not given (Issue #2110).

```bash
deno run --allow-env --allow-read --allow-write --allow-run --allow-sys=hostname \
  worker/deno/mod.ts worker-checkout-update --base-dir "$(pwd)"
```

- **A failed update is a warning, not a refused launch.** An unreachable remote
  is reported on stderr and in `run_core.log`, and the worker launches on the
  checkout it already has.
- **The update discards uncommitted work in that checkout**, exactly as the
  in-container reset always has. Set `VIBE_SKIP_CHECKOUT_UPDATE=1` for a
  checkout where that is wrong — a development tree someone is working in, or a
  CI tree that is a pull-request merge commit and must not be reset to the
  default branch mid-run. The skip is reported, never silent. Give the worker
  its own dedicated clone rather than relying on the skip (see
  [Deployment](DEPLOYMENT.md)).
- **An update that actually changed the checkout names the variable** (Issue
  #735). Moving the commit or discarding uncommitted work adds one line to
  stderr and `run_core.log` —
  `The checkout update changed <path> (HEAD <before> → <after>; 2 uncommitted
  change(s) discarded). Local edits in this checkout do not survive a launch —
  set VIBE_SKIP_CHECKOUT_UPDATE=1 to leave it exactly as it is.`
  — so an operator debugging a launcher fault learns about the opt-out at the
  moment it discards their patch, rather than from this page. An update that
  changed nothing says nothing.
- **Three consecutive failures spanning at least fifteen minutes fire the
  `callbacks.host_failure` hook** with a `checkout_update` payload — the host,
  the consecutive-failure count, when the streak started, the failing git step's
  exit status when it is known, the "active development tree" diagnosis and the
  checkout's branch and dirty-file count (Issues #4204, #2107, #2110). Nothing
  is filed on GitHub: a host-level fault belongs to whoever runs the host, and
  the hook is where that operator already receives them — see
  [Post-Run Callbacks](#-post-run-callbacks). The span qualifies the count
  because three failures eight seconds apart are one transient host fault, not
  the hour of stale code the threshold was written to report (Issue #1017). The
  streak lives in `~/logs/checkout-update-failure-streak` — the count and the
  first failure's timestamp, with the older bare-count format still read — and a
  successful update resets it to zero. `--allow-sys=hostname` is what lets the
  payload name the host; without it every host would report as the same one.
- **A report the hook did not take is retried, up to five attempts** (Issues
  #1018, #2110). The hook runs on the host whose fault is being reported, so it
  is exactly the thing that can be broken too: an invocation that returns
  anything but `ok` leaves the streak eligible — every later failing run tries
  again — and the evidence is spooled in `~/logs/checkout-update-escalation`,
  one entry per streak, overwritten, carrying the attempt count. The fifth
  failed attempt records `escalation_lost` in `run_core.log` and in
  `~/logs/self-heal.jsonl` and stops trying, so a permanently broken hook is not
  paid for on every launch.
- **Recovery reports nothing.** A run that updates cleanly is proof the
  condition has cleared, so it fires no hook: it clears
  `~/logs/checkout-update-failure-streak` and
  `~/logs/checkout-update-escalation` and writes one `run_core.log` line saying
  the streak ended and whether its report was still undelivered (Issue #2110).
- **A host with no hook says so locally.** No `callbacks.host_failure` in
  `.config.json` records `no_hook_configured` once for the streak; a `callbacks`
  block that will not parse records `config_invalid` with the reason. Neither is
  retried — nothing about the host changes between runs — and neither stops the
  update itself. Both are also `escalated` events under the `checkout_update`
  module in `~/logs/self-heal.jsonl`, alongside the delivering case, which
  carries the hook's status.
- **A frozen host is held at its pin instead** (Issue #624). Under
  `update_mode: "frozen"` the reset to `origin/<default-branch>` would defeat
  the pin, so the command fetches (a tag pushed since the last launch has to
  resolve), then checks the checkout out onto `pinned_ref` — commit SHA or tag,
  detached HEAD included — and appends
  `Checkout update skipped: update_mode=frozen, pinned to <ref>` to
  `run_core.log`. The skip is never silent.
- **A checkout already on the pin is not written to at all.** `HEAD` resolving
  to `pinned_ref` means no fetch, no checkout, no clean — just the log line — so
  a launch never churns the tree.
- **A pin that does not resolve is loud.** An unknown `pinned_ref`, an
  unreadable or malformed `.config.json`, an unrecognised `update_mode` or a
  `frozen` host with no `pinned_ref` exits non-zero naming the offending value;
  the launcher warns and launches on the existing checkout, which is still the
  pinned one. Three such runs escalate through the same streak above.
- **`VIBE_SKIP_CHECKOUT_UPDATE` wins over both modes**, with its usual message.

```mermaid
flowchart TD
    S{"VIBE_SKIP_CHECKOUT_UPDATE"} -->|set| K["skip everything, say so"]
    S -->|unset| M{"update_mode in<br/>.config.json"}
    M -->|dynamic / absent| D["fetch → checkout branch →<br/>reset --hard origin/branch → clean"]
    M -->|frozen| H{"HEAD == pinned_ref?"}
    H -->|yes| L["log the skip only —<br/>no git write"]
    H -->|no| F["fetch --tags → checkout --detach ref →<br/>reset --hard ref → clean"]
    F -->|ref unresolvable| X["exit non-zero naming the ref —<br/>launcher warns, launches on the pin"]
```

### 🔔 New-Release Notice

Beside the checkout update, each launch asks whether this host is pinned behind
the newest release (Issue #690). When it is, the launcher logs one line at
WARNING — `[run.sh] WARNING: …` (`[run.ps1] WARNING: …` on Windows) on stderr
and `WARNING: …` in `run_core.log` — and the host is degraded but continuing on
its pin. The notice wording is:

```text
A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to install it.
```

```bash
deno run --allow-env --allow-read --allow-run \
  worker/deno/mod.ts release-notice --base-dir "$(pwd)"
```

- **Notifying only.** The check changes no pin, installs nothing and never moves
  the checkout. Moving the host is `./run.sh upgrade` (Issue #691) or the hand
  edit in [Moving a pin by hand](#moving-a-pin-by-hand).
- **Frozen hosts only.** A `dynamic` host already installs the newest release at
  every launch, so there is nothing to tell it.
- **Silent when there is nothing to say.** A host already on the newest release,
  a repository with no releases, and a `pinned_ref` that is a commit SHA — which
  cannot be ordered against a release tag — all print nothing. So do
  pre-releases and moving names such as `latest`: the release series is the bare
  `MAJOR.MINOR.PATCH` tags, ordered numerically.
- **It never blocks the launch.** A `gh` failure, an unreachable GitHub or a
  timeout is a `[run.sh] warning: could not check for a newer release …` on
  stderr and a `release-notice: failed …` line in `run_core.log`, and the launch
  continues on the checkout the host already has. Every call is bounded, so an
  unreachable GitHub costs seconds.
- **The warning says why.** Both lines carry the check's own stderr — its
  configuration error, its `gh` failure, its unresolvable hostname — and a check
  the 120 s bound killed is logged as `timed out after 120s` rather than as a
  failure that said nothing. `no explanation given` is now reserved for a check
  that genuinely wrote no words; it used to be the only answer this warning
  could give, because only stdout was captured (Issue #1020).
- **One name for the upgrade.** The command the notice names comes from the same
  constant the upgrade command registers under
  ([`worker/deno/lib/upgrade_command.ts`](../worker/deno/lib/upgrade_command.ts)),
  so the wording cannot drift from the command that exists.
- **Windows prints it too.** `run.ps1` runs the same `release-notice` command
  after its checkout update (Issue #4119): the notice is one
  `[run.ps1] WARNING: …` line on stderr and one `WARNING: …` line in
  `run_core.log`, and a failed check is a
  `[run.ps1] warning: could not check for a newer release …` line with a
  `release-notice: failed …` line in `run_core.log`, and the launch continues.
  `run.ps1` has no outer 120 s bound; it relies on the command's own bound on
  each `gh` call. The notice names `./run.sh upgrade` on every platform, and
  `run.ps1 upgrade` does not exist yet: a Windows host moves its pin by hand —
  see [Moving a pin by hand](#moving-a-pin-by-hand).

```mermaid
flowchart TD
    M{"update_mode"} -->|dynamic| S["silent — the host<br/>already installs the latest"]
    M -->|frozen| L["latest release via gh"]
    L -->|"check failed / timed out"| W["warn on stderr + run_core.log,<br/>launch continues"]
    L -->|no releases| S
    L --> C{"pinned_ref vs latest"}
    C -->|"commit SHA — not orderable"| S
    C -->|"already newest"| S
    C -->|"behind"| N["one WARNING line:<br/>1.0.4 → 1.0.5, run ./run.sh upgrade"]
```

### 🧠 Phase Model Overrides

Each phase of the worker's Claude invocations has a default model tier. You can
override any phase's model via `phase_model_overrides` in `.config.json`:

```json
{
  "phase_model_overrides": {
    "planning": "sonnet",
    "clarification": "haiku"
  }
}
```

**Default phase model assignments:**

| Phase            | Default Model | Description                                                                                      |
| ---------------- | ------------- | ------------------------------------------------------------------------------------------------ |
| `planning`       | `opus`        | Complex task decomposition — top tier at effort `high`, plan quality compounds across sub-issues |
| `grill_me`       | `opus`        | Requirements interrogation — top tier at effort `high`, shapes everything downstream             |
| `refinement`     | `opus`        | Rewording issue titles/descriptions — planning-shaped, effort `high`                             |
| `revision`       | `opus`        | Rewriting issues from review feedback — planning-shaped, effort `high`                           |
| `question`       | `opus`        | Answering codebase questions — planning-shaped, effort `high`                                    |
| `clarification`  | `opus`        | Assessing whether an issue has sufficient detail — planning-shaped, effort `high`                |
| `implementation` | `sonnet`      | Core work — the `issue` phase manager (effort `high`); a host-wide `claude_model` overrides it   |
| `ci_fix`         | `sonnet`      | Fixing CI failures from structured error messages (effort `high`, Issue #2812)                   |
| `quality_fix`    | `sonnet`      | Fixing quality check failures (lint, test errors) (effort `high`, Issue #2812)                   |
| `pr_feedback`    | `sonnet`      | Applying targeted fixes from reviewer comments (effort `high`, Issue #2812)                      |
| `spelling_fix`   | `haiku`       | Finding and fixing typos — simplest corrections                                                  |
| `summarise`      | `haiku`       | Summarising long issue bodies                                                                    |
| `health`         | `haiku`       | Health check ("Respond with exactly: OK")                                                        |

**Override priority** (highest to lowest):

1. `CLAUDE_MODEL_<PHASE>` environment variable (e.g.
   `CLAUDE_MODEL_PLANNING=sonnet`)
2. `phase_model_overrides` in `.config.json`
3. `CLAUDE_MODEL` environment variable (base model for all phases)
4. Built-in phase defaults (table above)

**Available tiers:** `fable`, `opus`, `sonnet`, `haiku`. Since Issue #2560 the
eight planning-shaped phases (`planning`, `grill_me`, `refinement`, `revision`,
`question`, `clarification`, `quorum`, `quorum_judge`) default to `opus` (served
as `claude-opus-5-5`), which matches Fable 5.1 on plan quality at roughly half
the price. Fable (alias `fable`, served as `claude-fable-5-1`) is still the tier
above Opus, with a 1M-token context window and a rate-limit fallback of
`fable → opus → sonnet → haiku`; no phase defaults to it, so pin a phase to it
explicitly to get it back (`CLAUDE_MODEL_PLANNING=fable` is the documented
rollback), e.g. `"phase_model_overrides": { "issue": "fable" }` or
`CLAUDE_MODEL=fable`. The `opus` alias resolves to the latest Opus (Opus 5 as of
July 2026) once the CLI version floor is met — see
[Minimum-Version Floor](#%EF%B8%8F-minimum-version-floor).

### 🔊 Verbosity Configuration

The worker supports configurable response verbosity — controlling how detailed
Claude's output is. Verbosity is set by configuration, not by the phase: there
are no automatic per-phase levels (Issue #798), so an unconfigured worker
renders `standard` on every surface.

**Available levels:**

| Level      | Behaviour                                                                            |
| ---------- | ------------------------------------------------------------------------------------ |
| `minimal`  | Single sentence naming what changed; that sentence is the whole response.            |
| `concise`  | Brief response (2–3 sentences). Key changes and rationale only.                      |
| `standard` | The default — an end-of-run summary, with no running commentary while the run works. |
| `verbose`  | The standard summary plus one short section per genuinely close decision.            |

**Which override reaches which surface:**

The two overrides are read by different code paths, so they do not both apply
everywhere:

| Surface                        | Level used                                         |
| ------------------------------ | -------------------------------------------------- |
| `issue` phase                  | Per-repo `verbosity` override, else `standard`     |
| `grill_me` and `quorum` rounds | Global `.config.json` `verbosity`, else `standard` |
| Every other phase              | `standard`                                         |

> **📝 Note:** every round is told "no running commentary while you work".
> Nobody watches an unattended round in real time, so the `grill-me` template
> stops asking for narration (`prompts/grill-me/prompt.md`, Issue #759); a
> round's output is the comment it posts.

**Resolution priority** for the `issue` phase (highest to lowest):

1. Per-repo override in `repo_config` (see
   [Per-Repository Configuration](#-per-repository-configuration))
2. Hard-coded default (`standard`) — this tier does not read the global
   `.config.json` `verbosity`

**Global verbosity override:**

Set `verbosity` at the top level of `.config.json` to change the level used by
the `grill_me` and `quorum` rounds:

```json
{
  "verbosity": "concise"
}
```

**Per-repository verbosity override:**

Use `repo_config` to set different verbosity levels for different repositories.
This is useful when some repositories handle simple, mechanical tasks (use
`minimal` or `concise`) while others require detailed architectural reasoning
(use `verbose`):

```json
{
  "repo_config": {
    "your-org/simple-docs-site": {
      "verbosity": "minimal"
    },
    "your-org/complex-platform": {
      "verbosity": "verbose"
    },
    "your-org/standard-app": {
      "verbosity": "concise"
    }
  }
}
```

> **📝 Note:** The per-repo `verbosity` override reaches the `issue` phase only
> — that is the one phase whose prompt builder is passed a resolved level. It is
> not consulted by the `grill_me` and `quorum` rounds, which read the global
> setting instead.

**Token savings and cost impact:**

Lower verbosity levels reduce output tokens, which directly reduces API costs.
Approximate savings compared to `standard`:

| Level      | Output Token Impact         | Best For                                     |
| ---------- | --------------------------- | -------------------------------------------- |
| `minimal`  | ~60–80% fewer output tokens | Mechanical, low-risk repositories            |
| `concise`  | ~30–50% fewer output tokens | Repositories needing only a short rationale  |
| `standard` | Baseline                    | General implementation                       |
| `verbose`  | ~20–40% more output tokens  | Repositories needing architectural reasoning |

**How verbosity instructions are injected:**

The worker injects a `## Response Verbosity` block into the prompt template
before passing it to Claude. Every level gets one, including `standard` — the
highest-volume surface publishes its output as a PR body and an issue comment a
human reads, so leaving it silent left the expected visible output unstated.

Each level states the shape of the output to produce rather than a list of
prohibitions. A `minimal` run receives _"Produce a single sentence naming what
you changed. That sentence is the whole response."_; `standard` receives
_"Summarise what you changed once the work is done … no running commentary while
you work."_; `verbose` is bounded to the decisions that were genuinely close, so
"thorough" does not mean "unbounded". The instruction text and the two-tier
resolution both live in `worker/deno/lib/verbosity.ts`, and the `standard`
default is `DEFAULT_VERBOSITY` in `worker/deno/lib/config_defaults.ts`.

### 💪 Effort Level Configuration

The worker supports per-phase effort levels — controlling how deeply Claude
reasons about each task. Architectural planning benefits from maximum effort,
while simple typo corrections need minimal effort. This enables cost
optimisation by matching reasoning depth to task complexity.

**Available effort levels:**

| Level    | Description                                                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `low`    | Minimal reasoning — simple, mechanical tasks                                                                                        |
| `medium` | Moderate reasoning — well-scoped tasks with structured input                                                                        |
| `high`   | Thorough reasoning — general implementation (global default)                                                                        |
| `xhigh`  | Extra-high reasoning — between `high` and `max`; Anthropic's recommended setting for most coding/agentic use on Opus 4.7+ / Fable 5 |
| `max`    | Deepest reasoning — architectural decisions                                                                                         |

**Default effort per phase:**

| Phase           | Default Effort | Rationale                                               |
| --------------- | -------------- | ------------------------------------------------------- |
| `planning`      | `max`          | Architectural decisions need deepest reasoning          |
| `grill_me`      | `max`          | Requirements interrogation shapes everything downstream |
| `issue`         | `high`         | General implementation benefits from thorough reasoning |
| `question`      | `high`         | Answering questions needs careful thought               |
| `ci_fix`        | `high`         | Reactive; Sonnet at `high` since Issue #2812            |
| `pr_feedback`   | `high`         | Targeted fixes from reviews; Sonnet since Issue #2812   |
| `quality_fix`   | `high`         | Reactive test/lint fixes; Sonnet since Issue #2812      |
| `refinement`    | `medium`       | Rewording titles/descriptions                           |
| `revision`      | `medium`       | Review-based rewriting                                  |
| `clarification` | `medium`       | Structured analysis                                     |
| `spelling_fix`  | `low`          | Simple typo corrections                                 |
| `summarise`     | `low`          | Lightweight summarisation                               |
| `health`        | `low`          | Trivial health check                                    |

**Override via `.config.json`:**

Use `phase_effort_overrides` to override the default effort for specific phases:

```json
{
  "phase_effort_overrides": {
    "planning": "max",
    "spelling_fix": "low"
  }
}
```

**Override via environment variable:**

- **Per-phase:** `CLAUDE_EFFORT_PLANNING=max` (uppercased phase name)
- **Global:** `CLAUDE_EFFORT=high` (applies to all phases without a specific
  default)

**Override priority** (highest to lowest):

1. `CLAUDE_EFFORT_<PHASE>` environment variable (e.g.
   `CLAUDE_EFFORT_PLANNING=max`)
2. `phase_effort_overrides` in `.config.json`
3. Phase-specific default from `PHASE_EFFORT_DEFAULTS` (table above)
4. `CLAUDE_EFFORT` environment variable (global fallback)
5. `DEFAULT_EFFORT` constant (`"high"`)

This priority chain mirrors the [Phase Model Overrides](#-phase-model-overrides)
pattern — environment variables take precedence over config file overrides,
which take precedence over built-in defaults.

**Reference:** `worker/deno/lib/config_defaults.ts` (phase defaults),
`worker/deno/lib/claude_executor.ts` (`buildClaudeEffortArgs()`).

### ⚙️ Operational Defaults

Claude Code also has a separate per-command foreground ceiling. VibeCoder sets
`BASH_MAX_TIMEOUT_MS=1800000` (30 minutes) in the Claude child environment and
in the DeepSeek child environment (`deepseek` runs the same CLI) so a gate
longer than Claude's default 10-minute ceiling can finish (#4913, #4926). An
explicit parent environment value wins. `BASH_DEFAULT_TIMEOUT_MS` is left
unchanged: the agent must request a tool timeout sized to the gate and the
remaining run budget. The phase deadline and stall watchdogs still apply; this
setting does not extend them. See
[Claude Code environment variables](https://code.claude.com/docs/en/env-vars).

These values have built-in defaults and can be overridden in `.config.json` .
Only values that differ from the defaults need to be stored — if a default
changes in the codebase, the new default flows to all installations unless
explicitly overridden.

| Setting                              | Config Key                                | Default                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude timeout                       | `claude_timeout`                          | `3600`                          | Safety-net ceiling for Claude CLI (1 hour) — real stuck detection uses no-output timeout. Lowered from 4 hours by so one wedged run cannot starve every other repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Claude turn cap                      | `claude_max_turns`                        | `100`                           | Positive integer agentic turns per Claude Code invocation (including the Claude-compatible DeepSeek CLI). Passed as `--max-turns`; reaching it logs `AGENT_TURN_LIMIT` / `error_max_turns` and ends that invocation without a retry. An issue-work execute run that reaches the cap is released as `interrupted` (never a worker crash, never auto-filed), its work preserved on the issue branch with a handover note, and is not retried in-process. Issue, PR-feedback and CI-fix processing stop before publishing partial work, including capped recovery/verifier calls. The config value overrides stale internal shell transport. Each phase/resume has its own cap; this does not impose a total issue-wide token budget or a cap on Codex/Gemini.                                                                                                                            |
| Progress extension enabled           | `progress_extension_enabled`              | `true`                          | Extend the **issue-work** hard deadline while the run is demonstrably progressing. On by default (Issue #422) and bounded by the run hard cap; set it to `false` for the flat one-shot kill. The same settings re-arm a maintenance handler's watchdog while its own agent is still producing output, up to one agent budget from dispatch (Issue #2720). See [Progress-extended deadline](#-progress-extended-deadline).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Progress extension grant             | `progress_extension_grant_seconds`        | `900`                           | Seconds each grant adds to the deadline, measured from the moment of the check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Progress extension stall window      | `progress_extension_stall_seconds`        | `300`                           | The agent is judged stalled only when **both** its last tool call and its last stdout chunk are older than this (Issue #767). Must be at least `progress_extension_check_seconds`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Progress extension check interval    | `progress_extension_check_seconds`        | `300`                           | Seconds between progress samples (working tree and descendant CPU) while a run is inside its budget, so a stall is noticed within a check interval rather than a whole grant. Must be positive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Call-storm guard                     | `call_storm_enabled`                      | `true`                          | Stop an issue-work run that is polling instead of working — dozens of tool calls a minute with no working-tree change (Issue #2230). Evaluated at each progress check; the stopped run keeps its preserved WIP. `false` gives a polling loop its whole budget back. See [Call storm — polling is not progress](#call-storm--polling-is-not-progress-issue-2230).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Call-storm threshold                 | `call_storm_calls`                        | `60`                            | Tool calls inside the window at or above which that window reads as a storm. Must be positive and no greater than the 5000 tool calls the progress tracker retains; raise it if a genuinely fast exploration phase is being stopped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Call-storm window                    | `call_storm_window_seconds`               | `300`                           | Sliding window the calls are counted over. Must be positive and no wider than the tracker's 900 s of tool-call history, and is best left equal to `progress_extension_check_seconds` — the window judged is the window observed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Call-storm novel share               | `call_storm_novel_share`                  | `0.25`                          | Distinct normalised tool calls over total calls in the window below which a busy window reads as a storm (Issue #2773). A poll loop repeats itself; a read-heavy investigation such as a security sweep is nearly all novel and is not stopped. Must be above 0 and at most 1; lower it if an investigation that revisits files is being stopped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Quota-poll park floor                | `quota_poll_park_floor`                   | `1500`                          | GraphQL points remaining below which the polling gate parks repos with `nice` at or above `quota_poll_park_nice` for the cycle (Issue #3628): no PR fetches, no timeline batch, no candidate collectors. Whole number of points, at least `0`; `0` disables the park tier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Quota-poll park nice                 | `quota_poll_park_nice`                    | `99`                            | The `nice` tier at or above which a repo is parked under the park floor (Issue #3628), and polled every `poll_cadence_park_cycles` cycles by the poll cadence (Issue #3667). Any integer — it is a `nice` comparison, so negative values are legal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Poll cadence, low tier               | `poll_cadence_low_cycles`                 | `3`                             | Cycles between polls of a repo with `0 < nice < quota_poll_park_nice` by the per-repo Priority 1.x passes (Issue #3667). Whole number, at least `1`; `1` polls the tier every cycle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Poll cadence, park tier              | `poll_cadence_park_cycles`                | `10`                            | Cycles between polls of a repo with `nice >= quota_poll_park_nice` by the per-repo Priority 1.x passes (Issue #3667). Whole number, at least `1`; `1` polls the tier every cycle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Quota-poll idle floor                | `quota_poll_idle_floor`                   | `500`                           | GraphQL points remaining below which idle-task collection is deferred fleet-wide for the cycle — the scan's idle collector and the idle-task filer's repo walk both stand down (Issue #3628). Whole number of points, at least `0` and no greater than `quota_poll_park_floor`; `0` disables the idle tier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Screenshot retry timeout             | `screenshot_retry_timeout_seconds`        | `600`                           | Seconds allowed for the one extra agent turn the completion phase gives a run whose UI change lacks screenshot evidence, before it fails with `needs-screenshot` (Issue #2960). Must be positive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Pre-push retry timeout               | `pre_push_retry_timeout_seconds`          | `600`                           | Seconds allowed for the one extra agent turn given to a run whose push the pre-push gate blocked (Issue #4128). Must be positive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Self-scheduled diagnostics           | `self_schedule_diagnostics_enabled`       | `true`                          | Let the worker schedule its **own** auto-filed diagnostics without a human `work-on` (Issue #505). Only an issue the worker filed, in the worker's own repo, carrying a recognised provenance marker **and a filing attestation the worker's own filer wrote to the audit chain** (Issue #1277) qualifies; no label is ever self-applied. `false` restores the wait-for-a-human behaviour exactly. See [Self-scheduled worker diagnostics](workflows/issue-processing.md#-self-scheduled-worker-diagnostics-tier-2b).                                                                                                                                                                                                                                                                                                                                                                  |
| Self-scheduled diagnostics in flight | `self_schedule_diagnostics_max_in_flight` | `1`                             | How many self-scheduled diagnostics may be in flight at once (non-negative integer; `0` refuses every one and logs the refusal). Bounds a misfiring detector so it cannot fill the queue with its own work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Agent transcript tee                 | `agent_transcript_enabled`                | `false`                         | Tee every agent invocation's raw stream-json to `~/logs/agent-<run-id>[-<issue>].jsonl` (Issue #1141). **Off by default, and it captures repository content** — read [Agent transcripts](#-agent-transcripts) before switching it on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Claude kill-after                    | `claude_kill_after`                       | `30`                            | Grace period after timeout before force-kill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Sleep interval                       | `sleep_interval`                          | `300`                           | Base seconds between scans; the end-of-cycle sleep is capped at the run target and wakes on SIGTERM or SIGINT. Raised from `120` to reduce the shared GraphQL quota consumed by fixed per-cycle work. Set it explicitly to scan more often.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| PR repair scans                      | `pr_scanning_enabled`                     | `true`                          | Set to `false` on a host using an external babysitter to disable periodic PR feedback, spelling, CI repair, branch update, conflict, CI nudge and blocking-PR stall scans. Auto-merge and issue processing remain enabled. Other hosts keep scanning unless configured separately. Restart the worker after changing the setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Max concurrent issues                | `max_concurrent_issues`                   | `2`                             | Issue slots worked concurrently per host (integer 1–8). Above `1` the Priority-2 scan runs as a pool, one clone per slot; the memory-pressure governor lowers the effective count (never raises it). `1` opts into the serial loop. Each slot keeps claiming for the whole cycle — after a success it sleeps `sleep_interval` and claims again, so a long execute in one slot never idles the others (Issue #178). A slot that finds nothing logs the scan's counts and re-scans every `sleep_interval` while a sibling still works, retiring only when nothing else is running (Issue #219). Above `1` the agent-backed PR passes also run in a **maintenance lane** beside the pool instead of ahead of it, so a long CI fix no longer idles the slots — see [Maintenance lane](workflows/README.md#%EF%B8%8F-maintenance-lane-agent-backed-pr-passes-beside-the-pool) (Issue #213). |
| Credit wait interval                 | `credit_wait_interval`                    | `300`                           | Seconds to wait when credits are exhausted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Refinement timeout                   | `refinement_timeout`                      | `300`                           | Timeout for issue refinement (5 minutes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Refinement kill-after                | `refinement_kill_after`                   | `10`                            | Grace period after refinement timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Planning timeout                     | `planning_timeout`                        | `1800`                          | Safety-net ceiling for planning mode (30 minutes) — planning produces sub-issues, so it should be quick                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| PR feedback timeout                  | `pr_feedback_timeout`                     | `1800`                          | Timeout for the PR feedback phase (30 minutes). Distinct from `claude_timeout` so reactive phases do not inherit the issue-work budget. Both the run loop and the single-shot `pr-feedback` command pass this key (Issue #213 — the run loop used to pass `claude_timeout`). Left unset while `claude_timeout` is set explicitly, it inherits that value for back-compat; set it explicitly to pin the reactive budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| CI fix timeout                       | `ci_fix_timeout`                          | `1800`                          | Timeout for the CI (Continuous Integration) fix phase (30 minutes). Distinct from `claude_timeout` for the same reason as `pr_feedback_timeout`, and with the same back-compat inheritance — a host with `claude_timeout: 3600` and no `ci_fix_timeout` is why a CI fix logged a 3600 s budget against a documented 1800.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Planning kill-after                  | `planning_kill_after`                     | `10`                            | Grace period after planning timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Question timeout                     | `question_timeout`                        | `600`                           | Timeout for question answering (10 minutes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Question kill-after                  | `question_kill_after`                     | `10`                            | Grace period after question timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Clarification timeout                | `clarification_timeout`                   | `120`                           | Timeout for clarification requests (2 minutes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Clarification kill-after             | `clarification_kill_after`                | `10`                            | Grace period after clarification timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Max clarification rounds             | `max_clarification_rounds`                | `3`                             | Retired (Issue #4298): the worker no longer asks clarifying questions on an approved issue, so the value is accepted and ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Grill-me timeout                     | `grill_me_timeout`                        | `3600`                          | Timeout for a single grill-me round (1 hour). Raised from 10 minutes by — grill-me reasons at top-tier model and effort. See [Grill Me](workflows/grill-me.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Grill-me kill-after                  | `grill_me_kill_after`                     | `10`                            | Grace period after `grill_me_timeout` before force-kill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Max grill-me rounds                  | `max_grill_me_rounds`                     | `20`                            | Runaway ceiling on grill-me rounds since the latest Ready comment ([Issue #1933](https://github.com/stSoftwareAU/VibeCoder/issues/1933)). The stall guard normally stops grilling first; the ceiling-th round is itself the forced final round                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Quorum timeout                       | `quorum_timeout`                          | `1800`                          | Wall-clock budget for **one** Quorum agent (30 minutes). The two drafts run concurrently, so a run costs one draft plus one judgement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Quorum kill-after                    | `quorum_kill_after`                       | `10`                            | Grace period after `quorum_timeout` before the agent is killed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Quorum planners                      | `quorum_planners`                         | `["claude", "claude"]`          | The **two** drafting providers of a Quorum run. Exactly two ids; a different count is rejected at startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Quorum judge                         | `quorum_judge`                            | `"claude"`                      | The adjudicating provider of a Quorum run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Max rate-limit retries               | `max_rate_limit_retries`                  | `2`                             | Maximum retries when rate limited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Trusted-author cache                 | `trusted_authors_cache_hours`             | `1`                             | Hours a successful trusted-author resolve is reused before the collaborator lists are fetched again (Issue #1453). `0` refreshes every cycle; `24` is the ceiling. A newly granted collaborator waits at most this long — see [Snapshot, refresh and `gh` cost](#snapshot-refresh-and-gh-cost)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Max rate-limit wait                  | `max_rate_limit_wait`                     | `600`                           | Ceiling on the total time one model tier's rate-limit backoff may wait. The ladder gives up _before_ scheduling a wait that would reach it (Issue #1667), so the time actually served stays strictly below this — it never sleeps up to the handler watchdog's own budget and gets abandoned mid-wait                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Retry max delay                      | `retry_max_delay`                         | `60`                            | Maximum delay between retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Max issue body tokens                | `max_issue_body_tokens`                   | `50000`                         | Maximum tokens in issue body before summarisation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Summarise timeout                    | `summarise_timeout`                       | `120`                           | Timeout for issue body summarisation (2 minutes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Summarise kill-after                 | `summarise_kill_after`                    | `10`                            | Grace period after summarise timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Feature check timeout                | `feature_check_timeout`                   | `5`                             | Timeout for feature detection checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Claude no-output timeout             | `claude_no_output_timeout`                | `600`                           | Seconds of no output before Claude is considered stuck (10 minutes). Lowered from 15 minutes by so the silence watchdog fires earlier on unattended workers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Quality check timeout                | `quality_check_timeout`                   | `600`                           | Timeout for a repository's quality-gate command (10 minutes). Also settable per repository in `repo_config`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Max infrastructure retries           | `max_infra_retries`                       | `5`                             | Maximum retries for infrastructure failures (e.g., API errors)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Health check timeout                 | `health_check_timeout`                    | `30`                            | Timeout in seconds for Claude CLI health checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Log max size (MB)                    | `log_max_size_mb`                         | `10`                            | Maximum log file size in MB before rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Log max rotations                    | `log_max_rotations`                       | `3`                             | Number of rotated log copies to keep                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Stuck issue timeout                  | `stuck_issue_timeout`                     | `7200`                          | Seconds before an unresponsive worker's issue is recovered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Timeout diagnostic lines             | `timeout_diagnostic_lines`                | `50`                            | Number of log lines to capture when a timeout occurs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Output progress interval             | `output_progress_interval`                | `300`                           | Seconds between progress log messages during Claude execution (5 minutes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Label cache TTL (Time-To-Live)       | `label_cache_ttl`                         | `3600`                          | Time-to-live in seconds for cached label data (1 hour)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Shuffle repos                        | `shuffle_repos`                           | `true`                          | Randomise repository scan order to prevent starvation. Scan order controls which repos are queried first; issue selection is always by globally oldest eligible issue across all repos.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Update GitHub user status            | `update_gh_user_status`                   | `true`                          | Update GitHub profile status with current activity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ImgBB API key                        | `imgbb_api_key`                           | _(empty)_                       | API key for automatic screenshot uploads to ImgBB. Get a free key from https://api.imgbb.com/. `VIBE_IMGBB_API_KEY` applies when this key is unset; since 1.4.0 this key wins when both are set (Issue #1032).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Worker name                          | `worker_name`                             | _(empty)_                       | Human-readable worker name for multi-worker visibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Issue retry cooldown                 | `issue_retry_cooldown`                    | `600`                           | Seconds to skip an issue after a transient failure or a skip before retrying (10 minutes). Persisted to disk. Every non-transient failure, a timeout included, takes the escalating cooldown instead: 2 h → 6 h → 24 h, one step per such failure recorded within 48 h, and 24 h from the third on (this value wins if it is longer). The issue is retried when the cooldown ends and is never handed to a human (Issue #4158). See `min_claim_runway_seconds` below for the claim-runway floor that stops a late claim being taken at all.                                                                                                                                                                                                                                                                                                                                            |
| Minimum claim runway                 | `min_claim_runway_seconds`                | `300`                           | Seconds of runway a new implementation claim must have; `0` disables the floor. When a run timeline is set the floor measures to the two-hour finish deadline (Issue #4245); otherwise to the supervisor hard cap (`VIBE_RUN_MAX_SECONDS`). A claim taken below it would be ended before it could finish setup. Measured against that instant, not the one-hour cycle: the target does not truncate an active claim, but the session budget is bounded by the finish less the kill grace and WIP reserve — see [The cycle-deadline model](#%EF%B8%8F-the-cycle-deadline-model). On a run with neither a timeline nor a hard cap the floor is inert, and the worker logs why once per cycle (Issues #289/#425).                                                                                                                                                                         |
| Run finish deadline                  | `run_finish_seconds`                      | `7200`                          | Seconds from run start of the finish deadline (2 h by default; the run target is 1 h and the launcher watchdog's hard kill, about 3 h, logged at run start as `Run timeline:`). Must exceed the 3600 s target; the worker clamps a finish at or past the hard kill minus the kill grace and WIP-checkpoint reserve (with a warning). Validated at load and logged at run start. When a timeline is set, agent sessions, extension grants, the claim floor and the drain read this finish (Issues #4244, #4245, #4246).                                                                                                                                                                                                                                                                                                                                                                 |
| Long-job labels                      | `claim_long_job_labels`                   | `["size/l", "size/xl", "epic"]` | Labels that mark an issue as a long job for the [adaptive claim floor](#-adaptive-claim-floor) (Issue #245). Matched case-insensitively; the configured list replaces the defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Fast-failure threshold (seconds)     | `fast_failure_seconds`                    | `60`                            | A failed run shorter than this died claiming or setting up — the repository's environment, not the issue. Counted by the [fast-failure repository back-off](#-fast-failure-repository-back-off) (Issue #1950). A `zero_output` failure or a setup fault (Issue #2954) counts however long it took, unless its cause is host-wide (a rate limit, a scheduled release or a host-disk stop). A repository-admin finding's repair (`admin_only_repair`) never counts: its refusal is that finding's own, recorded on its issue, and not the repository's (Issue #5727). Events recorded for it before Issue #5727 no longer count towards back-off; the local window retains up to 20 action events separately from 20 repository events as evidence.                                                                                                                                      |
| Fast failures before back-off        | `repo_fast_failure_threshold`             | `3`                             | Fast failures in one repository inside the window before that repository stops being claimed and one diagnostic issue is filed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Fast-failure window (hours)          | `repo_fast_failure_window_hours`          | `24`                            | The rolling window the threshold is counted over, and the decay period — a repaired repository recovers on its own once its failures age out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

> **`MIN_CLAIM_RUNWAY_SECONDS` is a fallback for a native run only.**
> `container_launch.ts` forwards only the variables it sets itself (the base
> directory, the config path, the host id, the host-disk reading and — when
> `loop.sh` published them — the run cap pair `VIBE_RUN_MAX_SECONDS` /
> `VIBE_RUN_STARTED_EPOCH`, and the launcher's hard-kill instant
> `VIBE_HARD_KILL_AT_EPOCH`), so it does not reach a containerised worker — the
> default run mode. Use the `.config.json` keys above, which are read from the
> config mounted at `CONFIG_PATH`. A config key always wins over the variable
> (Issue #289). | Circuit breaker threshold | `circuit_breaker_threshold` | `3`
> | Consecutive zero-progress scan cycles before exponential backoff | | CI
> check max retries | `ci_check_max_retries` | `3` | Maximum retries per CI
> (Continuous Integration) check failure before skipping | | Security log file |
> `security_log_file` | _(empty)_ | Path to a dedicated security event log file
> | | Enable session resume | `enable_session_resume` | `true` | Per-stream
> conversations, the stream locks and the per-issue compaction. See
> [Session Resume](#-session-resume). | | Max session size (bytes) |
> `max_session_size_bytes` | `52428800` | Maximum session store size per
> repository before compaction (50 MB). See
> [Session Compaction](#-session-compaction). | | Max session age (days) |
> `max_session_age_days` | `7` | Maximum age for session files before cleanup.
> See [Session Compaction](#-session-compaction). | | Context budget warning % |
> `context_budget_warning_percent` | `50` | Usage percentage that triggers a
> budget warning. See [Context Budget Monitoring](#-context-budget-monitoring).
> | | Context budget error % | `context_budget_error_percent` | `80` | Usage
> percentage that triggers a budget error. See
> [Context Budget Monitoring](#-context-budget-monitoring). | | Context budget
> block % | `context_budget_block_percent` | `95` | Hard ceiling — at or above
> this usage the execution phase trims the comment and CI-log history and
> retries, then hands the issue to planning (`0` disables). See
> [Context Budget Monitoring](#-context-budget-monitoring). | | Max total
> comment chars | `max_total_comment_chars` | `20000` | Maximum total characters
> across all comments included in the prompt | | Max untrusted comment chars |
> `max_untrusted_comment_chars` | `2000` | Maximum characters per untrusted
> comment before truncation | | Max untrusted comment count |
> `max_untrusted_comment_count` | `5` | Maximum number of untrusted comments to
> include in the prompt | | Comment flood threshold | `comment_flood_threshold`
> | `10` | Threshold of untrusted comments that triggers a flood audit event | |
> Include untrusted comments | `include_untrusted_comments` | `true` | Whether
> to include untrusted comments in the prompt. When `false` (strict mode),
> untrusted comments are excluded entirely. | | Include codebase map |
> `include_codebase_map` | `true` | Whether to inject the generated per-repo
> codebase map (layout, modules, canonical commands) into issue prompts. See
> [Codebase Map](MODEL-AND-CACHING.md#codebase-map). | | Graft repo context |
> `graft_context.enabled` | `false` | Whether this host builds a Graft code
> graph of each checkout and injects the resulting bundle beside the
> repo-context docs. Off unless the host opts in. See
> [Graft repo-context injection](#-graft-repo-context-injection). | | CodeGraph
> repo context | `codegraph_context.enabled` | `false` | Whether a run offers
> the agent a CodeGraph index of the repository (Issue #2154, trial #2145). Off
> unless a host asks for it: an unset block behaves exactly as today. Turning it
> on adds a CodeGraph index step at run start — capped at **300 s**, after which
> the run carries on without an index — a `codegraph` MCP entry for the agent to
> query, and one line in the prompt saying the index is there. The index is
> written to `.codegraph/` on the **persistent checkout** and reused across
> runs; switching the key back off stops the index being built or offered but
> does not delete `.codegraph/`, which is removed by hand. No provider records
> the context as `unsupported` since Issue #5343: a run routed to Gemini gets
> the same index and `codegraph` MCP entry, handed over in its per-run settings
> file (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`) and restricted to the named servers
> by `--allowed-mcp-server-names`. The `unsupported` status stays in the
> published schema, so consumers' parsing is unchanged. The block accepts only
> `enabled`; a non-object block, or a non-boolean `enabled`, fails the config
> load naming `codegraph_context.enabled` rather than reading as off. It is
> independent of the Graft trial's `graft_context.enabled` (a separate block
> from milestone #2060, not present on every build) — a host may turn both on,
> and neither reads the other. The steps it describes run on the **issue,
> planning, question, PR-feedback, CI-fix, grill-me, clarity-assessment,
> refinement, revision and quorum** paths (Issues #2159, #2160, #2561, #2569) —
> the index is prepared once per run and the `codegraph` MCP entry and the
> prompt line are added together or not at all, so a run whose index did not
> build gets neither and proceeds without one. The trial protocol both
> repo-context switches are judged by — the bar, the sequential windows, the
> exclusions and the figure sources — is
> [Repo-context Trial](REPO-CONTEXT-TRIAL.md). | | RTK output |
> `rtk_output.enabled` | `true` | Whether this host runs the agent's Bash
> commands through RTK, the output filter trialled by Issue #2328. On by default
> since Issue #2432 — the owner's decision once it was seen to function in a
> live run, not a verdict on the trial's token bar: an unset or empty block
> filters, and a host that wants the raw output back sets
> `"rtk_output": {"enabled": false}`. **Reached by ten paths — issue, planning,
> question, PR-feedback, CI-fix, grill-me, clarity assessment, refinement,
> revision and quorum** (Issue #2380 added the key, Issue #2382 the module
> `worker/deno/lib/rtk_output.ts`, Issue #2383 the wiring into both
> implementation phases, Issue #2384 the wiring into the planning, question,
> PR-feedback and CI-fix paths, Issue #2561 the wiring into grill-me, and Issue
> #2569 the wiring into the clarification-family phases through
> `worker/deno/lib/phase_accelerators.ts`): while it is on, all ten are filtered
> alike. A path that spawns the agent more than once in a run — planning's
> draft, publish, retry and self-repair turns, a quorum plan-off's two drafts
> and judge, and the CI fix's post-quality retry — prepares RTK once and hands
> every spawn the same hook and prompt line, so the saved-token figure covers
> the whole run from one baseline. An **issue** run's run-stats comment reports
> it (Issue #2385) on one `RTK:` line beneath the `CodeGraph:` line and above
> the cumulative issue total — `- **RTK:** ok — 12,340 tokens saved` (the bare
> `ok` when the saved-token figure could not be read), `- **RTK:** failed`,
> `- **RTK:** off` on a host that opted out, or
> `- **RTK:** unsupported (gemini)` naming the provider. It is a status line,
> never a cost line, so it never moves the published issue total. A **question**
> round's run-stats comment, a **planning** round's published stats — on its
> failure path too — and a **grill-me** round's stats comment carry the same
> line, and since Issue #2561 the planning and grill-me comments carry the
> `Graft:` and `CodeGraph:` lines above it as well. The clarity-assessment,
> refinement, revision and quorum stats comments carry all three lines too
> (Issue #2569) — though clarity assessment and quorum post theirs only on a
> degraded run. A **PR-feedback** or **CI-fix** round's run-stats comment,
> posted on the PR it worked on, carries the `Graft:`, `CodeGraph:` and `RTK:`
> lines too, above the cumulative PR total
> ([One cost/model stats comment per run](MODEL-AND-CACHING.md#one-costmodel-stats-comment-per-run)).
> Every issue run also publishes it to the post-run callbacks as the additive
> `rtk` block and the `VIBECODER_RTK_*` scalars (Issue #2386) — see
> [Callbacks](CALLBACKS.md). While on, it adds RTK's `PreToolUse` Bash rewrite
> hook to the `--settings` payload of every Claude spawn on the ten wired paths
> (issue, planning, question, PR-feedback, CI-fix, grill-me, clarity assessment,
> refinement, revision and quorum), so `git status` runs as `rtk git status`,
> and one line in the prompt telling the agent its Bash output is filtered and
> that `rtk recall` shows a failed command's full output. Codex receives the
> same worker-authored hook through per-spawn `-c hooks.PreToolUse`
> configuration with `features.hooks=true` and
> `--dangerously-bypass-hook-trust`, without writing the operator's `~/.codex`.
> Codex normalises shell input to `Bash` with a string `command`, so RTK needs
> no shim. Support is declared by the provider seam's `supportsPreToolUseHooks`
> capability: Claude and Codex can report `ok` and a saved-token delta; **Gemini
> and DeepSeek** record `unsupported` and proceed without it. When the switch is
> off, Codex receives no RTK hook configuration or hook-trust flag. RTK never
> fails a run: a missing `rtk` binary, a preflight that times out or exits
> non-zero, or a gain read that returns no usable figure, is logged as
> `[RTK_UNAVAILABLE]`, recorded as status `failed`, and the run carries on
> unfiltered — the fault is surfaced, never swallowed as a clean pass. The block
> accepts only `enabled`; a non-object block, or a non-boolean `enabled`, fails
> the config load naming `rtk_output.enabled` rather than reading as the
> default. It is independent of the repo-context switches
> `graft_context.enabled` and `codegraph_context.enabled` — a host may turn any
> combination on, and none reads another. The trial protocol it is judged by —
> the bar, the window, the comparison rule and the verdict template — is
> [RTK output trial](RTK-OUTPUT-TRIAL.md), a sibling of
> [Repo-context Trial](REPO-CONTEXT-TRIAL.md). | | TokenEconomizer |
> `token_economizer.enabled` | `false` | Whether this host switches on the
> TokenEconomizer plugin trial (Issue #4955, part of #4953). The
> `token_economizer` block has four keys: `enabled`, off by default, so an unset
> block means a run is unchanged; `learnings_repo`, the private `owner/name`
> repository that holds the learnings, required when `enabled` is `true`;
> `microskills`, one of `off`, `envfacts`, `distiller` or `envfacts+distiller`
> (default `envfacts+distiller`); and `loopguard`, one of `off` or `nudge`
> (default `nudge`). A non-object block, a non-boolean `enabled`, a
> `learnings_repo` that is not `owner/name` (checked even when disabled), a
> missing `learnings_repo` when enabled, or a `microskills` or `loopguard` value
> outside its list fails the config load naming the key, and an unknown key
> inside the block warns. `enabled` is read by the run launch decision: when
> `true`, the implementation, PR-feedback and CI-fix Claude runs load the
> plugin, and a disabled host's runs are unchanged. `microskills` is clamped to
> `envfacts` whatever is set (`distiller` and `envfacts+distiller` launch as
> `envfacts`, and `off` stays `off`). `loopguard` maps to `TE_LOOPGUARD`. The
> worker selects an audited hook adapter through `TE_PYTHON`; cached context is
> fenced as untrusted data and rejected above four bullet facts or the upstream
> 600-character estimate for 150 tokens. A hook failure latches the trial off
> and reports to #4959; the local stop file does not protect against a
> deliberately hostile same-UID agent. `learnings_repo` is read by the learnings
> persistence: the learnings are pulled from it at launch and pushed back after
> each spawn that loaded the plugin, under the checks in
> [TokenEconomizer learnings](#tokeneconomizer-learnings). The protocol it is
> judged by is [TokenEconomizer trial](TOKEN-ECONOMIZER-TRIAL.md). | | Max
> auto-fix attempts | `max_auto_fix_attempts` | `3` | Automatic fix attempts per
> **failure signature** before the worker closes the PR and redoes its issue
> (Issue #4304). See [Auto-fix attempt cap](#-auto-fix-attempt-cap). | |
> Blocking-PR stall threshold | `blocking_pr_stall_threshold_seconds` | `7200` |
> Seconds a PR blocking a `work-on` issue may sit red or carry an unanswered
> authorised comment before the watchdog repairs it (sync and rerun once, then
> abandon and redo), or sit green and unmerged before the watchdog tries to
> merge it. See [Blocking-PR stall watchdog](#-blocking-pr-stall-watchdog). | |
> Fleet PR slots | `fleet_pr_slots` | `8` | How many fleet PRs may be open at
> once on a repository's **default branch** before a non-milestone issue is held
> — the owner's rule is one fleet PR per slot (Issue #2663). Set it to the
> fleet's total slot count: the sum of every host's `max_concurrent_issues`. No
> host's config carries the fleet's size, so the default cannot be derived; `8`
> is the ceiling of `max_concurrent_issues`, so one host at its maximum never
> holds itself and four hosts at the default two slots fill it exactly. Only
> fleet PRs count — `github_user` plus `fleet_pr_authors` ∪ `service_accounts` —
> never a human's. Milestone issues are unaffected: each `milestone/*` branch
> still holds one PR, so several milestones run several PRs at once. A
> non-positive or non-integer value falls back to `8`. Per repository via
> `repo_config.<repo>.fleet_pr_slots`. See
> [Open PR blocking](workflows/issue-processing.md). |

### TokenEconomizer learnings

When `token_economizer.learnings_repo` is set, the plugin's learnings carry
across runs in that private repository. The learnings persistence in
`worker/deno/lib/token_economizer_learnings.ts` pulls them at each launch,
before the plugin loads, and pushes them after each spawn that loaded the
plugin, once the plugin has folded the session.

**Store layout.** Each repository's state is kept under
`token-economizer/<repo-key>/` in the learnings repository. That directory
mirrors `$TOKENECONOMIZER_HOME/repos/<repo-key>/` on the trial host. The
`<repo-key>` is the upstream plugin's key for the checkout's `origin` remote: a
slug of the repository name, a hyphen and the first ten hex digits of the SHA-1
of the normalised remote, with any credentials and user removed (for example
`vibecoder-9dcdf6cc4d`). The plugin's settings file,
`token-economizer/config.json`, is pulled into
`$TOKENECONOMIZER_HOME/config.json` and is never pushed. It is read only when it
is a regular file of at most 256 KiB (262,144 bytes).

Only regular `.json` files are synced. Symbolic links are not followed, and the
`bin/te` launcher, `errors.log`, `*.jsonl` transcripts and `sessions/` are never
synced. The files of one key total at most 1 MiB (1,048,576 bytes). A key over
the cap is neither loaded nor pushed.

**Pull.** The pull checks the shared stop latch first, and a latched stop is
`refused`. It then reads the visibility of the learnings repository fresh with
`gh api repos/<owner>/<name>`, and the repository must report `"private": true`
and `"visibility": "private"`. On a host that uses GitHub App authentication the
read runs under a read-only grant of the learnings repository to the run's
installation token, because that token is otherwise scoped to the claim
repository and would answer 404; the write allowlist is unchanged. The same
read, and grant, is made before each push attempt. A public or unverifiable
repository is `refused`, the refusal is logged, and nothing is transferred. A
fault is `unavailable` and logged as a warning: a clone or checkout that fails,
a store that is unreadable or untrusted (an entry outside the allow-list, a key
over the cap, or a `config.json` that is not a regular file or is over its cap),
or a checkout with no `origin` remote to key the learnings by. Either way the
run continues and the plugin still loads, but the launch records persistence as
`refused` or `unavailable`. That launch does not count as cross-run learning,
and #4958 will report it. A store with no commits yet reports `empty`, and so
does a non-empty store with nothing for this key. A store that holds state for
the key reports `restored`.

The pull clones into a scratch directory at
`<work>/.token-economizer/store/<runId>`, outside the home and the checkout.

**Push.** The push mirrors this key's allow-listed state from the home into the
scratch clone, stages it, scans the staged files with gitleaks, and commits.
Then it re-checks the stop latch and the visibility of the repository
immediately before each push attempt. The first attempt is one of these checks;
a non-fast-forward rejection is retried once, and the retry replays this run's
commit onto the new tip, scans and commits again, and re-checks before its own
push. Along the way:

- a staged finding drops the commit, logs the rule id without the value, and
  latches the shared stop, which is reported to #4959;
- a scanner that times out, is missing or cannot be read skips the push;
- another repository key under the run's home latches the same stop, with the
  rule `cross-repo-fact`, and nothing is committed;
- the commit message names the issue or PR and the run id:
  `token-economizer: learnings for <key> from <subject>`, with a
  `Vibe-Coder-Run-Id` trailer;
- a conflicting replay, or a second failure, drops this run's update and logs
  it.

**Scratch clone.** The clone at `<work>/.token-economizer/store/<runId>` is kept
after a successful (`pushed`) or unchanged push, because it is clean and at the
store tip. Later spawns of the same run, such as a PR-feedback re-run or a
rate-limit retry, can then push again from it. After a successful replay, the
allow-listed home state is refreshed to the replayed baseline, so a later spawn
cannot overwrite another run's changes with stale files. Local logs and sessions
are preserved. Every other outcome removes the clone. A clone that is gone means
that spawn's learnings are discarded.

Only a host with `token_economizer.enabled` set pushes, so enable it on one host
for the trial.

**Purging the trial's learnings.** To remove the trial's namespace and nothing
else, clone the learnings repository and delete the directory:

```sh
git clone https://github.com/<owner>/<learnings-repo>.git
cd <learnings-repo>
git rm -r token-economizer/
git commit -m "Purge TokenEconomizer trial learnings"
git push origin HEAD
```

Use `token-economizer/<repo-key>/` in place of `token-economizer/` to purge one
repository only. The push stops every later pull from restoring the files.
History still holds the old commits. To remove a leaked value from history as
well, rewrite only that path, for example with
`git filter-repo --path token-economizer/ --invert-paths`, and force-push the
learnings repository. That repository is a separate private store, not a fleet
repository. Deleting the learnings repository has the same effect.

### 🌱 Graft repo-context injection

```json
{
  "graft_context": {
    "enabled": true
  }
}
```

`graft_context.enabled` is the **host** switch for Graft repo-context injection
(Issue #2060). It defaults to **`false`**, and a host whose `.config.json`
carries no `graft_context` block behaves exactly as it does today — nothing is
built, nothing is injected, and no prompt changes.

This key is the configuration surface (Issue #2098). As of Issue #2569 it is
live for all ten phases that accept a bundle — the **issue**, **planning** and
**question** runs (Issue #2102), the **PR feedback** and **CI fix** runs (Issue
#2103), the **grill-me** rounds (Issue #2561) and the **clarity assessment**,
**refinement**, **revision** and **quorum** runs (Issue #2569): each collects a
bundle before its prompt is built and injects it when the collection succeeded.
The run-stats fields land with the rest of #2060. A host that leaves the switch
off is unaffected everywhere.

**What it turns on.** On an enabled host, each run builds a
[Graft](https://github.com/trailhq/Graft) tree-sitter code graph of the
repository checkout and injects the resulting source bundle as an extra prompt
section beside the existing `CLAUDE.md` / `AGENTS.md` repo-context docs. The
switch is per host, not per repository: an enabled host uses Graft for every
repository it works on. Ten phases take a bundle — **issue**, **planning**,
**question**, **PR feedback**, **CI fix** and **grill-me** through their
builders (Issue #2101), and **clarity assessment**, **refinement**, **revision**
and **quorum** appended to the built prompt — and all ten collect one (Issues
#2102, #2103, #2561 and #2569). The query is the issue title and body on the
eight issue-shaped runs; on the two PR runs it is the PR title plus the feedback
comment text (PR feedback) or the failing check's name, annotations and CI log
excerpt (CI fix). The PR title costs one `gh pr view --json title`, made
**only** on an enabled host; a title that cannot be read is warned about and the
query is asked without it. On the PR runs the graph is built over the PR head
branch, so the bundle is PR-author-influenced content — which is exactly why it
is fenced as untrusted. The bundle renders as a fenced untrusted document,
tagged `<document source="graft ask --source">` and named among the untrusted
blocks the boundary-integrity instruction covers, because it reproduces
repository source and is therefore data, never instructions. It is selected per
query, so it deliberately sits **outside** the cacheable static prefix and
outside the static prompt SHA: a bundle that differs on every issue costs no
prompt-cache hits, and a phase run without one produces byte-identical prompt
text to before.

**The tools — the pull side (Issue #2314).** The bundle is a bounded selection
made from the issue text before the run starts. On an `ok` collection the run is
also handed Graft's own MCP server, `graft mcp
<checkout>`, registered as
`graft` in the per-run `mcpServers` configuration beside whatever the run
already had (the Playwright browser grant, the `codegraph` server), and a short
rule **leads** the built user prompt naming the tools — `graft_find_code`,
`graft_file_api`, `graft_trace_calls`, `graft_find_all`, `graft_repo_map`,
`graft_check_freshness` — each beside the `grep`, `cat` or `ls` habit it
replaces, with the reason and the cases where reading is still right. It leads
rather than trails because, as one sentence appended after the issue and the
bundle, it was ignored: 25 of 29 `Graft: ok` runs reported `0 queries` (Issue
#2435). The entry and the rule are added together or not at all, on the same six
run kinds. The entry carries `alwaysLoad: true`, which exempts the server from
the Claude CLI's tool-search deferral: deferred, a Graft tool is a name the
agent must spend a call loading before it can use it, and it greps instead
(Issue #2435). The exemption is per server, so nothing else the run carries is
loaded up front, and Codex — which reads only `command`, `args` and `env` —
never sees it. The server is rooted at the checkout the graph was built in,
named in its arguments rather than a `cwd`, for the same reason CodeGraph's is
(Issue #2200). Gemini takes MCP servers too (Issue #5343): its per-run settings
file (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`) carries the `graft` entry, restricted
by `--allowed-mcp-server-names`, so a Gemini run gets the same `command`, `args`
and `env` Codex does (it does not read `alwaysLoad` either). A run whose tools
were not handed over reports no query figure at all, so "could not ask" is never
read as "never asked". A run that names no checkout, or whose provider cannot be
resolved, logs one `[GRAFT_TOOLS_UNAVAILABLE] <reason>` line and proceeds
without the tools. The calls the agent made are counted from the run's per-tool
tally — both the `mcp__graft__<tool>` spelling Claude records and the bare name
— and reported as `queries` in the run-stats line, the log line and the callback
block.

**When Graft is unavailable.** An enabled host that cannot run Graft — the graph
directory inside the clone's git dir cannot be resolved, the binary is missing,
the build or the query fails, the query succeeds but returns an empty bundle,
the build produces a graph with 0 nodes (no file matched a language Graft
parses, or the build matched no files), or the graph index cannot be read — logs
one `[GRAFT_UNAVAILABLE] <reason>` line at `warn` and records a `failed` Graft
status. The run itself continues, without the bundle: the bundle is an
accelerator, so a run never fails because Graft did. Grep the worker log for
`[GRAFT_UNAVAILABLE]` to see why. Beside it the run logs one
`Graft context: <status> — <figures>` line, so a run that asked for a bundle
always says what came back — `failed` as loudly as `ok`. A run on a host with
the switch off logs neither line.

**What the issue itself shows.** The worker log is private to the host, so the
[per-issue run-stats comment](MODEL-AND-CACHING.md#one-costmodel-stats-comment-per-run)
carries the same outcome as one bullet beside the run's costs (Issue #2105) —
`- **Graft:** ok — build 47 s, bundle 7,874 chars, 19,714 nodes, 22,908 call
edges, 12 queries`
on a full collection whose tools were handed over, the figures it reached on a
`failed` one (`- **Graft:** failed — build 300 s`), and `- **Graft:** off` when
the host switch is off. The line is a bullet of the stats block and never counts
toward the estimated-cost tally. It rides the comment the issue and question
rounds post; a planning run posts its stats through the planning processor's own
render, which carries no Graft bullet — its outcome is in the `Graft context:`
log line alone.

**Query size.** The bundle query is passed to `graft ask --source` as a single
argument, truncated to **64 KiB** of UTF-8 on a character boundary, so it stays
well under Linux's 128 KiB single-argument limit (Issue #2099). A query that is
actually cut logs one `[GRAFT_QUERY_TRUNCATED]` line at `warn`, so a thin bundle
can be traced to a cut query rather than guessed at. The bundle Graft returns is
not capped.

**Time limits.** The graph build is given **300 seconds** and the bundle query
**30 seconds**. Past either limit the run continues without the bundle and
records a `failed` Graft status — the bundle is an accelerator, so losing it
never fails the run, and the loss is recorded rather than passed off as a clean
run.

**Where the graph lives.** Graft writes its graph inside the clone's git
directory, not the working tree: the worker resolves
`git rev-parse --git-path graft` — ordinarily `<checkout>/.git/graft`, and for a
lane worktree the `graft` directory inside that worktree's own git dir — and
passes it as `graft --dir <path> build|ask|mcp` (Issue #2915). That directory is
persistent between runs, so an unchanged file still replays from Graft's own
cache on the next build instead of being re-parsed, but because it sits outside
the working tree a repository's lint and format tools never glob it, nothing
there can ever be staged, and `git reset --hard` plus `git clean -fd` — the
per-run reset every run starts with — leaves it untouched, the same survival
property the old `info/exclude` entry gave the in-tree `graft/` it replaces. The
worker no longer appends `/graft/` to the clone's `.git/info/exclude`. Before
each build the worker removes a **legacy in-tree `graft/`** left over from a
checkout built before this change — recognised as a real directory (not a
symlink) carrying `.graph/wiring.json` with nothing under it tracked by git —
logging a `warn` line when it does; a `graft/` the repository itself tracks is
never touched. `/graft/` stays in the canonical `.gitignore` pattern set the
worker enforces (`gitignore-sync` at `setup.sh` time) as belt and braces for any
lingering in-tree copy or a repository that still references the old path, even
though the graph the worker builds today never lands there. Graft itself is run
with `--no-gitignore --no-ignore`, which Issue #2060 records as the flags that
stop it editing `.gitignore`; that is an assumption from Graft's documentation
rather than one observed here, because Graft is not installed on the image this
was written against.

**Validation.** The block is validated at config load. An unrecognised key
inside it warns and is ignored, the way an unknown top-level key does, but a
block that is not an object — or an `enabled` that is not a boolean, such as
`"yes"` — **stops the worker** with an error naming `graft_context.enabled`. A
host whose operator believes Graft is on must never silently run with it off.

### 📝 Agent transcripts

`agent_transcript_enabled: true` tees every agent invocation's raw stream-json
to `~/logs/agent-<run-id>[-<issue>].jsonl` on the host that ran it, and
publishes that path to post-run callbacks as `sessionLogPath` /
`VIBECODER_SESSION_LOG_PATH`.

Without it, a failed run records its result, its exit code, its duration and its
cost, and nothing about **why** it failed. That is not hypothetical: every one
of the twenty fleet run records archived on 2026-09-05 carried
`"absentReason": "the worker exported no VIBECODER_SESSION_LOG_PATH (agent
transcript tee not enabled for this run)"`,
and diagnosing that day's failures from the run records alone produced the wrong
answer.

**`.config.json` is the only switch.** `DEBUG=true` used to enable the tee as a
side effect and no longer does (Issue #1141) — a debug flag that silently starts
capturing repository content is a surprise. `VIBE_AGENT_TRANSCRIPT` is internal
plumbing the worker settles from this key on every run, so exporting it by hand
changes nothing.

#### What is in the file

A transcript is the **raw agent stream**: model output, the issue and repository
text the agent was given, the contents of files it read, and the output of
commands it ran. It passes through the console secret redaction on its way to
disk, which is a net for known credential shapes — **not a guarantee**. Treat a
transcript as carrying whatever the run touched.

That is why the default is off, and why it is worth deciding deliberately rather
than switching on across a fleet by habit.

#### It has to be on for every run

You cannot know in advance which run will fail, so a tee that runs only on
failures cannot exist — the stream has to be captured while the run is still in
progress. Every run therefore writes a transcript once the key is on.

What happens to a given transcript afterwards is the **callback hook's**
decision, not the tee's: the hook sees `sessionLogPath` and chooses whether to
read, redact, archive or ignore it. Transcript _contents_ are never exported by
the worker — only the path. A hook that copies a transcript into a health
repository is putting raw repository content there, and owns both the redaction
and the read access that follow. See [Post-Run Callbacks](#-post-run-callbacks)
and [CALLBACKS.md](CALLBACKS.md).

#### Local retention

Transcripts have a **30-day** default age window, separate from the worker logs'
3-day policy. Tiny transcripts are evidence, so the worker-log stub rule does
not delete them early. Plain, rotated and gzipped transcripts share a separate
**2,000-file hard cap**, oldest first; reaching that cap can shorten the window
and the cleanup summary reports the number removed by the cap. Worker restart
logs cannot evict transcripts from that separate allowance.

`log-rotation` still size-rotates the worker's `agent-*.jsonl` files, with its
configured backup cap, and the writer stops capturing an invocation at 100 MiB.
Neither a time window nor a scan restores data lost to these caps. Archive
evidence off the worker before pruning when a longer guarantee is needed. Copies
made by callback hooks have their own retention policy.

#### Scheduled security scan

At the first idle-work hook, then at the first idle hook at least **six hours**
after the previous scan, the worker scans changed retained transcripts. The
schedule and file size/mtime cursor live in
`~/logs/.agent-transcript-scan-v1.json`, so restarting does not immediately
repeat unchanged findings. This local task runs before the GitHub idle-task
filing gates and needs no GitHub quota or agent call. A continuously busy worker
waits until its next idle hook; this is not a real-time detector.

The scan recognises Claude/DeepSeek stream-json, Codex `item.started` /
`item.completed` command execution records, and Gemini `tool_use` /
`tool_result` records. It flags tool records for shell egress commands (`curl`,
`wget`, `ssh`, `scp`, `sftp`, `nc`, `ncat`, `netcat`) and `WebFetch`, credential
paths in `Read` or `Bash`, and permission denials or the worker's disallowed
planning tools. Quoted assistant prose is not a tool attempt. These are
investigation signals, not proof of compromise: a legitimate network fetch is
flagged too, and custom tools, encoded commands and future provider event
formats can evade these heuristics. Gemini shell/read/web tools and structured
permission denials are matched alongside their Claude equivalents.

Each signal kind in a file appears at WARNING in the worker log as
`[AGENT_TRANSCRIPT_SIGNAL] <file>:<first-line> signal=<kind> occurrences=<count>`.
Repeated records are counted in that finding, bounding alerts and memory to
three findings per file. This gives an operator a local evidence pointer without
copying commands, URLs, credential paths or outputs into the alert. The
`[agent-transcript-scan]` summary reports scanned files, findings, malformed
lines and failed files. An unreadable or oversized file does not prevent other
files being scanned, and is retried on the next scheduled pass. Malformed
transcripts are also retried rather than recorded as fully scanned. The scan
bounds decompressed input at 100 MiB per file.

Capture remains opt-in through `agent_transcript_enabled`; an empty or disabled
capture is not evidence that the agent was safe. The scan reads existing
transcripts even when capture has since been switched off. Follow the
[agent-incident runbook](../SECURITY.md#agent-incident-runbook) for a suspicious
finding and preserve local evidence before any cleanup.

### 🧭 Adaptive claim floor

`min_claim_runway_seconds` is the same floor for every issue, which is right for
a fresh one-file fix and wrong for an issue already known to be a long job.
VibeCoder#222 (a 21-file change) was claimed with 933 s of runway left: a
near-certain timeout the moment it was taken, costing a claim cycle and a whole
billed run that produced nothing the next attempt did not redo.

Both floors measure the same runway — the runway left to the **supervisor hard
cap** (Issue #425). The cycle deadline still stops new claims on its own (Issue
#397), but it no longer truncates the execute of a claim already taken, so it is
not what decides whether a claim can fit.

So the floor adapts to what the issue already carries (Issue #245). Evidence is
any one of: preserved WIP on the issue branch, a previous attempt whose recorded
outcome was `timeout` in `execute`, or a label from `claim_long_job_labels`. It
is read once per candidate from the issue's labels and the fleet's own release
comments — comments from other authors are ignored, so a marker cannot be forged
to keep an issue from being claimed. The one `gh issue view` call requests
`labels,comments,body,title`: the body carries the analysis-only marker the
self-heal decision needs, and the body and title together feed the clarity
`too_complex` size verdict.

One verdict removes the floor instead of raising it (Issue #5726). The floor
also reads the self-heal decision the execute phase uses
(`decideSelfHealRecovery`, through `decideSelfHealFromThread`). Only a
`decompose` verdict is used at claim time: the issue is then claimed with no
adaptive floor (required runway 0), because the next run hands it to planning
before any billed agent call and needs no execute runway. The claim logs one
`[adaptive-floor]` line naming the issue and that evidence, for example
`[adaptive-floor] o/r#222: no adaptive floor — repeated no-progress timeouts:
the next run hands the issue to planning before any agent call (Issue #5726)`.
Every other verdict (`resume`, `narrow-scope`, `proceed`, `defer-external`)
leaves the floor as above. Before a `decompose` verdict is used, the lookup
reads the exact issue branch's PR summary through `gh api`, made only for that
verdict: one call lists the branch, then the summary paths the execute phase
reads are tried in the same order. A branch whose summary records every assessed
criterion met narrows instead, so it keeps the floor. When that read fails for
any reason other than a missing summary, or more than one issue branch exists,
the floor stays and a `Claim-evidence branch summary unread` warning is logged.
A reply without a `body` string, or without a `title` string, is a lookup error:
it is logged and the claim proceeds on the plain runway floor. The claim-time
read can be stale, so the execute phase re-reads the decision and is what
actually hands off; if that hand-off is refused or fails it falls back to
`narrow-scope` on whatever runway is left, and the hard-cap kill preserves the
work as usual.

```mermaid
flowchart TD
    A[Scan offers a candidate] --> B{Evidence it is<br/>not a short job?}
    B -- no --> C[Claim — the plain floor decides]
    B -- yes --> D{Hard-cap runway ≥ 75% of<br/>min claude_timeout, cap window?}
    D -- yes --> C
    D -- no --> G{Deferred on the last<br/>3 cycles running?}
    G -- yes --> H[ALERT starvation:<br/>claim on the runway left]
    G -- no --> E[Defer: log once, skip this cycle]
    E --> F[Scan the next candidate]
```

An issue with evidence needs three quarters of the best execute budget the host
can offer — `claude_timeout`, or the hard-cap window's own equivalent where the
cap can never fit that budget. Requiring the whole budget would leave such a
host claiming nothing at all; three quarters refuses the doomed slice (933 s of
3600 s) while leaving the runs that made progress on #222 — 56 min and 49 min —
untouched. A deferral never parks the slot: it is logged once per cycle and the
scan moves to the next candidate. A run with no hard cap has no adaptive floor
at all: nothing will cut its execute short, so evidence of a long job is not
evidence of a doomed claim.

#### The deferral is bounded (Issue #375)

Three quarters is only safe while the requirement stays _satisfiable_, and on a
host whose hard-cap window is no longer than its `claude_timeout` it is not.
There the requirement is 0.75 × 3600 = 2700 s of **remaining** runway, but a
claim gate is first reached after startup, the maintenance passes and the scan
have run — about twenty minutes in, so the best runway ever offered was 2430 s.
VibeCoder #355 was refused on six consecutive cycles under the wording "leaving
it for the next cycle", while the idle-decision census counted it as claimable
and `[idle-census] ALERT inversion` fired every cycle. A permanent strand that
reads as a passing deferral is the same failure shape as Issue #319.

So the deferral has a memory. The worker counts the consecutive **cycles** (not
scans — a slot re-scans every `sleep_interval`) that the floor deferred one
issue in `adaptive_floor_deferrals.json` under the work directory. On the third
it yields: the issue is claimed on whatever runway is left, and the hard-cap
kill commits and pushes its WIP for the next run to resume — the last stage of
[The cycle-deadline model](#%EF%B8%8F-the-cycle-deadline-model). The override is
logged as

```text
[adaptive-floor] ALERT starvation issue=owner/repo#355 deferred_cycles=3 limit=3 runway=2360s required=2700s — …
```

and the streak resets as soon as the floor accepts the issue, so an issue that
genuinely fits a later cycle is never claimed on a doomed slice. Entries expire
after seven days.

### 🐢 Fast-failure repository back-off

A repository whose runs die in their first minute is not failing at the issues —
it is failing at claim or setup: a missing toolchain, a broken quality-gate
bootstrap, a credential or branch problem. Until Issue #1950 nothing noticed.
The per-cycle repo failure tracker is cleared at the top of every cycle and
keyed on a PID-scoped file, so a repository with 12 failures in 14 runs was
retried every cycle for a week, filed nothing, and the pattern only surfaced in
a hand-written weekly report.

The fast-failure tracker is the durable half. It lives on the work volume as
`repo_fast_failures_<host>.json` — the hostname rides in the filename, never the
PID — so the counters survive a worker restart. Fleet-wide tallying (Issue
#2956) adds a second, shared record in the monitored repository itself, so a
repository's failures are counted across every host, not just the one that hit
them.

A sibling file, `clone_recoveries_<host>.json`, records the last time each
repo's corrupt clone was moved aside and re-cloned, written by `setupRepo`'s
`clone-corrupt` recovery (Issue #2957). Entries written since Issue #2958 also
record the git output that triggered the recovery and the moved-aside path
(`{ "<owner/repo>": { "at": "<ISO timestamp>", "gitMessage": "...",
"aside": "..." } }`);
older entries are bare ISO strings and still count as a valid cap record. It
caps that recovery at one re-clone per repo per 24 h; deleting the file, or just
a repo's entry, resets the cap and lets the worker recover the next corrupt
clone it meets.

A second corruption of the same repo on the same host inside that window is a
different, worse signal: the run's setup failure carries a machine-readable
`clone-corrupt-repeat` payload, and the release path backs the repository off
fleet-wide at once and escalates the tally issue to a human (Issue #2958) — no
waiting for the tally threshold. The release path reads that payload only from a
setup-phase failure, and only from a line that begins with the marker, so a
later phase's message that merely quotes it (an agent's PR summary, quality-gate
output) never triggers the back-off (Issue #3446).

The repository's diagnostic issue carries two independent markers on the same
body, and the two states they describe are distinct:

- **tally** — `<!-- VIBE_REPO_FAST_FAILURE_TALLY:<owner/repo> -->`. Present as
  soon as the first fast failure is recorded anywhere in the fleet. It only
  counts failures; on its own it does **not** back the repository off.
- **backed off** — `<!-- VIBE_REPO_FAST_FAILURE:<owner/repo> -->`, added to the
  same body once the tally reaches threshold. This is the only marker the
  fleet-wide lookup (below) honours.

```mermaid
flowchart TD
    F["Fast failure on any host<br/>(zero_output, setup fault, or<br/>under fast_failure_seconds)"] --> L{"Open tally issue for repo?"}
    L -->|No| N["Create tally issue"] --> C
    L -->|Yes| C["Add marker comment"]
    C --> K{"Marker comments in window >= threshold?"}
    K -->|No| E["Done — repo still claimable"]
    K -->|Yes| B["Add back-off marker to body"] --> H["Hosts check the tally scope (#2955)"]
    H -->|Repository or unknown failures| X["Skip repo"]
    H -->|Proven action-only threshold| E
    style B fill:#9d0208,stroke:#6a040f,color:#fff
    style H fill:#9d0208,stroke:#6a040f,color:#fff
```

- **What counts as fast.** A run whose agent produced no output (`zero_output`)
  at all, or one released inside `fast_failure_seconds`. Host-wide causes never
  count — a rate-limited run dies in seconds on every repository at once, and a
  scheduled release is a deliberate handover. An agent-API payment refusal
  (`API Error: 402`, an out-of-credit message) is account state too and is
  categorised `rate_limit`; before Issue #2590 it read as `internal_error` and
  backed off a healthy repository. An execute-phase host-disk park (`host_disk`,
  Issue #5077) is host-wide too and never counts, even though it is a setup
  fault for the issue (Issue #5237). A setup fault — a run that died in the
  `setup` phase, before the agent started, or whose failure names a recognised
  host fault — counts however long it took (Issue #2954); a host-wide cause
  still never counts. A repository-admin finding's repair (`admin_only_repair`,
  one GitHub settings write) never counts either: its refusal is that finding's
  own, recorded on its issue, not the repository's environment (Issue #5727).
  Events this host recorded for it before Issue #5727 no longer count towards
  back-off. Up to 20 action events and 20 repository events remain separately
  within the local window, so action history cannot evict genuine setup
  failures. A diagnostic pointer supported by action events alone is discarded
  before a new setup failure. Fleet-wide markers now carry phase; legacy markers
  remain readable.
- **What the back-off stops.** The repository is excluded from the
  implementation claim scan (`findNextIssue` → `findOldestIssue`), which is
  where the retries Issue #1950 measured were spent. The label-driven lanes
  (refinement, grill-me, planning, question) are not filtered — each removes its
  own label and so stops itself.
- **The local back-off decays on its own.** It is the count of this host's own
  events still dated inside `repo_fast_failure_window_hours`, not a stored
  expiry, so a repaired repository recovers with no operator action. A single
  fast failure followed by a success clears that host's history outright. The
  fleet-wide back-off marker is different: once added to the tally issue's body
  it remains as evidence. The lookup honours it until the issue closes, with the
  evidence-based action reclassification below as an exception. The window
  governs the initial threshold, not the lifetime of a genuine repository or
  unknown back-off.
- **On every fast failure, on any host.** The worker finds the open,
  fleet-authored tally issue for the repository (lowest issue number wins when
  more than one is somehow open); if none exists it creates one, labelled `bug`
  (retried once without the label if the repository refuses it). It then adds
  one comment of the form
  `<!-- vibe-fast-failure host="<host>" at="<ISO time>"
  issue="<repo>#<n>" phase="<phase>" -->`
  plus a one-line human-readable reason. For a multiline Git failure, the detail
  skips generic trailing lines such as `Aborting`, git's
  `Please commit your changes or stash them…` / `Please move or remove them…`
  advice and the indented path list (dropped before the last-20-lines window is
  cut, so a refusal listing any number of paths still keeps its cause), so the
  comment keeps the checkout refusal that explains why setup stopped. For the
  worker's own failure message, the `### Diagnostics` heading and the
  `- Key:
  value` bullets under it are dropped the same way, so when the run
  left no last-output block the detail is the failure reason above them, not a
  bullet such as `- Clarity: assessed as clear`. The detail is redacted and
  length-bounded before it is posted. Only fleet-authored marker comments count
  — `service_accounts` ∪ `fleet_pr_authors` ∪ the host's own login — a comment
  from any other account is ignored, and a tally issue authored by a non-fleet
  account is ignored outright (a new one is filed instead). When the count of
  fleet-authored marker comments dated inside `repo_fast_failure_window_hours`
  reaches `repo_fast_failure_threshold` — counted across the whole fleet, never
  per host — the body is edited to add the back-off marker plus a short "backed
  off" line.
- **Failures in the diagnostic path are non-fatal.** A `gh` failure while
  finding, creating, commenting on, or editing the tally issue is logged at WARN
  with the repository and the error; the claim release still completes either
  way. A tally response without a string `body` is reported as a failed count;
  it is never treated as an empty body or used to replace the issue body.
- **What the local state file still does.** The per-host
  `repo_fast_failures_<host>.json` sidecar still drives this host's own
  `backedOffUntil` and the `repo-fast-failures:` cycle-summary line below. When
  this host's own count reaches threshold and backs the repository off locally,
  the tally issue it found or created is recorded as the local diagnostic.
- **Where it is filed.** In the monitored repository the fault is about — the
  tally issue for `owner/repo` lands in `owner/repo`, never in
  `stSoftwareAU/VibeCoder`, and there is no opt-out (Issue #2592). The fault is
  almost always repository-owned (a refused push, a missing branch), so the
  report belongs beside the code its owners can fix. Filing happens on the first
  fast failure recorded anywhere in the fleet, not only once threshold is
  reached — a tally issue with too few comments inside the window is evidence
  being gathered, not yet a back-off.

  ```mermaid
  flowchart LR
      F["First fast failure<br/>for owner/repo"] --> C["gh issue create<br/>--repo owner/repo --label bug"]
      C -->|ok| D["Tally issue in owner/repo"]
      C -->|refused| R["Retry once without --label"]
      R -->|ok| D
      R -->|refused| W["catch_block_warning fault<br/>suppressed:gh_failed"]
      style D fill:#2d6a4f,stroke:#1b4332,color:#fff
      style W fill:#9d0208,stroke:#6a040f,color:#fff
  ```

  The marker comments carry the failing phase and the last error line that names
  a cause — git's own summary lines
  (`error: failed to push some refs
  to '<url>'`, `To <url>`, trailing `hint:`
  advice) are stepped over, so a run that died on a refused push reports the
  refusal rather than the bare fact that a push failed (Issue #2034). The
  markdown scaffolding the worker wraps the agent's last output in — the
  `<details>` and `<summary>` tags and code fences — is stepped over too, so the
  detail is never a bare `</details>` (Issue #2590). Closing the issue releases
  the fleet-wide back-off on every host at its next lookup.
- **What an operator sees.** One cycle-summary line naming every tracked
  repository:
  `repo-fast-failures: owner/repo: 5 fast failures, backed off until 2026-09-12T04:05Z (owner/repo#123)`.

#### Fleet-wide back-off (Issue #2955)

Per-host counters alone never reached the threshold when a repository's failures
spread across many hosts — each host saw too few fast failures to back the
repository off itself, so it kept being claimed everywhere. The fleet-wide tally
Issue #2956 adds (above) is what now closes that gap: every fast failure, on
every host, is recorded against the one shared tally issue, so the threshold is
reached on the fleet's combined count rather than any single host's. The lookup
below still only honours the back-off marker — a tally issue that has not yet
reached threshold carries only the tally marker, and on its own does not back
the repository off anywhere.

Every host treats an **open** diagnostic issue carrying the
`<!-- VIBE_REPO_FAST_FAILURE:<owner/repo> -->` marker as a back-off, provided it
was authored by a fleet account: `service_accounts` ∪ `fleet_pr_authors` ∪ the
host's own login. An ordinary threshold tally is reclassified as described
below. This is on top of the host's own sidecar count.

The lookup searches each monitored owner at most once every 600 seconds, cached
in process. For a matched, fleet-authored tally it also reads the comment pages
through the existing bounded reader (up to 20 pages of 100). It recognises a
phase attribute on the marker's first line, or the legacy worker prefix
`admin_only_repair after <seconds>s:` on line two. Tool text that merely quotes
that phase is not evidence. Unknown phases still count.

An ordinary threshold back-off loses its blocking effect when the complete,
trusted tally contains action refusals and fewer repository-or-unknown events
than the configured threshold, counting those remaining events even outside the
current window. Repeat clone corruption and other diagnostic bodies retain their
holds: a repeat clone corruption on an ordinary tally back-off puts its own
explanation in front of the tally's, so its hold no longer depends on the tally
evidence (Issue #2958). Unreadable, malformed or over-limit comment threads
retain the hold and log why. The issue, its marker and its comments are
preserved; the next lookup derives eligibility from the evidence again,
including after a worker restart.

A cycle's several reads share the cached result. A failed or unparsable lookup
keeps the last good result and logs a WARN; with no good result yet it also logs
a WARN and the fleet-wide back-offs are treated as unknown for that lookup (the
host's own local back-offs still apply). The failure is logged once, when it
happens, not again while the cached failure stands. A lookup refused by the
GitHub rate-limit latch is retried at the first lookup after the quota resets,
rather than after the full 600 seconds. Closing the diagnostic lifts the
back-off on every host at its next lookup, not only on the host that filed it.

The `repo-fast-failures:` summary line names a repository backed off only by a
fleet diagnostic — one this host never recorded a fast failure for itself — as
`owner/repo: backed off fleet-wide (owner/repo#123)`.

### 🕰️ The cycle-deadline model

This is the canonical description of what the cycle deadline does (Issue #397).
Every other page links here rather than restating it — the model used to be
paraphrased on five pages, which is the drift
[`DUPLICATED-KNOWLEDGE-SCAN.md`](DUPLICATED-KNOWLEDGE-SCAN.md) exists to stop.

**The cycle deadline is a freshness restart, not a kill switch.** A cycle runs
for `runDurationSeconds` (1 hour) so the _next_ one starts clean: a fresh clone,
the worker code and configuration that landed in the meantime, and a re-read
backlog. Nothing about that goal requires killing work already under way, and
killing it was expensive — a claim taken 16 minutes before the hour used to be
given a 16-minute budget, killed mid-task, and refused an extension while
demonstrably progressing.

Five stages, in the order a claim meets them:

1. **The claim gate is soft.** Past the one-hour target a slot takes **no new
   claim** (`slotShouldStop` returns `deadline`); nothing already running is
   touched (Issue #4243). The [claim-runway floor](#-adaptive-claim-floor)
   refuses a claim for the other reason. When a run timeline is set it measures
   runway to the two-hour finish deadline (Issue #4245); otherwise it measures
   to the supervisor hard cap (Issue #425). A claim that deadline would end
   before setup finished is the only claim worth refusing early.
2. **An in-flight claim keeps its configured budget when the finish leaves
   room.** The execute phase does **not** truncate `claude_timeout` to the
   runway left in the one-hour cycle (Issue #420). A claim taken at minute 59
   has 61 minutes before the two-hour finish. With the default 30 s kill grace
   and 120 s WIP reserve, its effective session budget is at most 58 minutes 30
   seconds before preparation (Issue #4245). The requested timeout stays
   unchanged; the runner uses the smaller of that request and finish − now − the
   kill grace − 120 s, and the user prompt states the finish deadline (Issue
   #4244). The runner refreshes that budget after preparation, refuses to spawn
   below the 120 s minimum, and caps the watchdog at the absolute finish less
   the kill grace and WIP reserve. A quality, security, summary, screenshot or
   pre-push recovery released at that deadline preserves its WIP and ends as a
   scheduled release without another gate run or an issue-failure charge. A
   custom-label PR run posts that outcome on the PR and asks the developer to
   re-apply its consumed label next run.
3. **Extensions re-arm that budget while the run is progressing.** On by default
   (Issue #422) — see [Progress-extended deadline](#-progress-extended-deadline)
   for the two signals and the grant size.
4. **The two-hour finish bounds every grant.** A progress-extension grant is
   clamped to the finish less the kill grace and the 120 s WIP reserve. A grant
   that would pass that ceiling is clamped to it, and the `[progress-extension]`
   line says `grant clamped to the finish deadline`. With no runway left the run
   is a **scheduled release** because the finish deadline was reached: the WIP
   commit is kept, and no `failed-once` label, timeout cooldown or worker-fault
   filing is applied (Issue #4245). The supervisor cap (`VIBE_RUN_MAX_SECONDS`,
   default 10800 s) remains the outer kill of the process — see
   [The run hard cap bounds every grant](#the-run-hard-cap-bounds-every-grant).
5. **The drain stops at the finish plus a bounded grace.** The default serial
   claim uses the same bound as pooled claims. `drainSlots` and the
   maintenance-lane drain wait no later than the finish plus the kill grace and
   the 120 s WIP reserve (Issue #4246). At the finish they terminate in-flight
   agents so the execute path can commit and push; a slot still running when the
   grace ends has its claim released, and one line names each abandoned item.
   Duration expiry reports `Run duration complete.
   Exiting for refresh.`;
   signal shutdown reports `Shutdown signal received.
   Exiting for refresh.`.
   The cycle heartbeat and the success and always run hooks fire as they do on
   any other end. A SIGTERM shutdown still bounds its own wait with
   `slotDrainGraceSeconds`.

```mermaid
flowchart TD
    S[Slot wants a claim] --> G{Past the deadline,<br/>or inside the runway floor?}
    G -->|yes| D[No new claim — drain]
    G -->|no| C[Claim taken:<br/>full budget when the<br/>finish leaves room]
    C --> P{Budget expired?}
    P -->|no| C
    P -->|yes| E{Still progressing?}
    E -->|no| K[Kill — the run ends here]
    E -->|yes| H{Runway left before<br/>finish minus reserve?}
    H -->|yes| X[Extend and keep going] --> C
    H -->|no| W[Clamp the grant,<br/>commit and push WIP]
    W --> R[Next cycle resumes the work]
    D --> R
    style W fill:#2d6a4f,stroke:#1b4332,color:#fff
```

**What the deadline still bounds.** Two routes hold no work-in-progress, so
stopping them at the hour loses nothing and letting them run delays the restart:

- **Idle-task scans** — bounded to the runway left plus the kill grace, and
  their retries suppressed. See
  [Idle-Task Framework](IDLE-TASK-FRAMEWORK.md#the-cycle-deadline-bounds-a-scan-too-issue-186).
- **The maintenance lane** — starts no further agent-backed PR pass once the
  deadline is reached; the pass defers to the next cycle.

> **Relationship to Issue #399.** #397 removes the _deadline-truncation_ symptom
> #399 cites — an issue claim is no longer killed at the hour with a partial
> budget. It does **not** address what #399 is actually about: the cost of a
> slow `./quality.sh` gate inside the execute budget. Both were true at once;
> only the first is fixed here. The second is Issue #1138 — see
> [The full gate is conditional on the budget left](#the-full-gate-is-conditional-on-the-budget-left-issue-1138).

### ⏱️ How timeouts interact

The worker uses two timeout mechanisms that work together to detect stuck Claude
processes:

1. **`claude_timeout`** (default: 3600s / 1 hour) — the **hard ceiling**. This
   is a safety-net timeout applied via the `timeout` command. If Claude has not
   completed after this duration, the process receives SIGTERM, then SIGKILL
   after `claude_kill_after` seconds. lowered this from 4 hours: a 4-hour wedge
   consumed an entire iteration's run-duration budget and starved other
   repositories. Work that genuinely needs longer should raise a sub-issue via
   the escape hatch rather than a bigger budget.

2. **`claude_no_output_timeout`** (default: 600s / 10 minutes) — the
   **stuck-process detector**. A background progress monitor checks Claude's
   output file at regular intervals (`output_progress_interval`, default: 300s).
   If zero bytes of new output are produced for `claude_no_output_timeout`
   seconds, the process is considered stuck and terminated early — without
   waiting for the full `claude_timeout`. lowered this from 15 minutes so wedged
   processes are detected sooner on unattended workers.

**In practice**, the no-output timeout fires first for genuinely stuck processes
(e.g. Claude spinning with no progress), while the hard ceiling catches edge
cases where Claude produces occasional output but never finishes. Most operators
only need to adjust `claude_no_output_timeout` — lowering it detects stuck
processes faster; raising it allows for longer periods of Claude "thinking"
between outputs.

Issue work arms this watchdog too (Issue #5062); it used to run with it off, so
a silent agent turn lasted until the launcher watchdog reaped the container. The
agent's stream is silent while a single tool call runs, so one foreground
command that runs longer than `claude_no_output_timeout` (a slow test suite or
build inside one shell call) is killed as stuck: raise the key on a host whose
repositories have a gate that slow, or set it to `0` to switch the watchdog off.

The reactive phases do not inherit the issue-work budget: `pr_feedback_timeout`
and `ci_fix_timeout` cap at 1800s (30 minutes), `planning_timeout` at 1800s, and
a grill-me round at `grill_me_timeout` (3600s). Each has its own `*_kill_after`
grace period.

One exception, and it is the reason a live CI fix logged `3600s` against a
documented `1800`: a reactive key left unset **while `claude_timeout` is set
explicitly in the config file** inherits `claude_timeout` for back-compat (Issue
#1824). Set `pr_feedback_timeout` / `ci_fix_timeout` explicitly whenever you
raise `claude_timeout`, or the reactive phases follow it up. Separately, the run
loop itself used to hand the reactive processors `claude_timeout` regardless of
these keys — fixed in Issue #213, so the run loop and the single-shot commands
now resolve the same budget.

```
Timeline: 0 ─────────────────────────────── claude_timeout (1h) ─── SIGTERM
          │                                                          │
          │  No output for 10 min?                                   │
          │  ───── claude_no_output_timeout ── SIGTERM (early kill)  │
          │                                                          │
          └──────────────────────────────────────────────────────────┘
```

Because `progress_extension_enabled` defaults to on (Issue #422), the hard
ceiling is a _deadline_ for **issue work only** rather than a kill. The
no-output watchdog above is untouched — it still kills a silent run however many
extensions were granted:

```
Issue work,  0 ──── deadline (1h) ──── deadline+15m ──── deadline+30m ─── …
extension    │  ·   ·   ·   ·   ·  │  ·   ·   ·   ·   │  ·   ·   ·  
enabled:     │  └ tree sampled every 5 min (progress_extension_check_seconds)
             │                     │                  │
             │        still progressing? ── yes ──> +progress_extension_grant_seconds
             │                     │                  │
             │                     └── no ──────────> SIGTERM (hard timeout)
             │
             │ No output for 10 min? (unchanged,)
             │  ───── claude_no_output_timeout ── SIGTERM (early kill)
             └──────────────────────────────────────────────────────────────
```

Only issue work (the execute phase) reads this deadline. Planning, grill-me, PR
feedback and CI fix keep their unconditional caps.

Example — override just the Claude timeout to 2 hours:

```json
{
  "claude_timeout": 7200
}
```

### ⏳ Progress-extended deadline

`claude_timeout` on its own is unconditional: at the hour the process dies,
however much useful work it was doing. That is not the shipped behaviour —
`progress_extension_enabled` defaults to `true` (Issue #422), so the hard
deadline for **issue work only** is re-armable: when it expires the worker asks
whether the agent is alive and whether anything is actually progressing, and
only kills if either answer is no:

- **Is the agent still producing anything?** The stream-json progress tracker
  reports both the last tool call and the last stdout chunk, and the **fresher
  of the two** answers this question; only when _both_ are older than
  `progress_extension_stall_seconds` is the agent judged stalled. This must
  always hold. Reading the tool clock alone killed an agent that was waiting
  _inside_ one long tool call — `TaskOutput` polling a background job, a
  multi-minute build — because no new `tool_use` event appears for as long as
  that call runs (Issue #767).
- **Is anything progressing?** Two independent signals, and _either_ one is
  enough:
  - **The checkout is changing.** A read-only `git status` / `rev-parse` /
    `diff --shortstat` fingerprint is compared with the one taken at the
    previous check. `advanced` is progress; `unchanged` is not, and a probe that
    cannot answer (`unknown` — not a repo, git missing, timed out) is **not**
    treated as progress either. An `unknown` tree still kills outright.
  - **A descendant process is doing work** (Issue #508). One
    `ps -eo pid=,ppid=,time=` read is walked into the agent's own subtree and
    the CPU time those descendants have accumulated is compared with the
    previous read. CPU burnt between two checks is work; a subtree that burns
    none — a `sleep 60` poll loop with nothing behind it — is not, and a read
    that fails is `unknown` and never earns an extension.

The second signal is why an agent supervising a long-running job it started — a
training run, an evolution sweep, a build — is no longer killed for changing
nothing in the checkout while it waits. An agent with tool calls, no tree delta
_and_ no working descendant is still refused, exactly as before.

Each grant moves the deadline `progress_extension_grant_seconds` from _now_, so
a run that stalls dies within one grant of stalling, and each grant logs one
`[progress-extension]` line naming the reason, the elapsed time, the extension
count and the new deadline. There is deliberately no ceiling on the _number_ of
grants — the concurrency slot pool bounds the blast radius — but there is one on
wall clock, below.

#### The run hard cap bounds every grant

A run has three instants. The **target** is one hour after the start
(`runDurationSeconds`, 3600 s): past it, nothing new starts (Issue #4243). The
**finish** is two hours after the start (`run_finish_seconds`, 7200 s): agent
sessions, progress-extension grants and the claim floor are measured to it
(Issues #4244, #4245), and the drain stops at the finish plus the kill grace and
the 120 s WIP reserve (Issue #4246). The **hard cap** is three hours
(`VIBE_RUN_MAX_SECONDS`, default 10800 s, `0` disables it): the supervisor's
outer kill of the process (Issue #421).

`loop.sh` wraps each run in `timeout <VIBE_RUN_MAX_SECONDS>` and exports that
cap with the run's start epoch, so the worker can see the deadline it is running
towards. The cap sits 600 s under the launcher's container watchdog
(`VIBE_CONTAINER_WATCHDOG_SECONDS`, 11400 s by default), so the host never reaps
a container this supervisor would still allow to run. A claim taken at minute 59
has 61 minutes before the finish: with the default 150 s combined kill grace and
WIP reserve, at most 58 minutes 30 seconds remain for its session before
preparation. The one-hour target does not truncate the request; the
finish-minus-reserve ceiling bounds the session and every extension grant.

When a timeline is set, extensions are bounded by the finish:

- The **ceiling** is the finish, less `claude_kill_after` plus 120 s for the WIP
  commit-and-push. A grant that would cross it is **clamped to it**, and the
  `[progress-extension]` line says `grant clamped to the finish deadline`.
- With no runway left the check refuses and the run is a scheduled release:
  `the finish deadline was reached`. The WIP commit is kept. No `failed-once` is
  added.
- The claim floor measures runway to the finish itself, which is the reserve
  later than the ceiling. A claim whose runway is shorter than the floor is
  refused.

When no timeline is set, the supervisor cap is the ceiling, exactly as before:

- The **ceiling** is `run start + VIBE_RUN_MAX_SECONDS`, less the same reserve.
  A grant that would cross it is clamped, and the line says
  `grant clamped to the run hard cap: 200s of runway left, not the full 900s`.
- With no runway left the check refuses and the run is killed with
  `run hard cap reached`.
- With `VIBE_RUN_MAX_SECONDS=0`, or the variables absent (a CLI single-issue
  run, or `run.sh` invoked outside `loop.sh`), and no timeline, there is **no
  ceiling** and extensions behave exactly as they did before. The run-start
  `Run hard cap:` line says which applies.

The launch plan also forwards `VIBE_HARD_KILL_AT_EPOCH` into the container: the
epoch-seconds at which the launcher watchdog kills it (the plan's time plus the
watchdog seconds, a conservative bound because an image build may run in
between). The worker's run timeline (`lib/run_timeline.ts`) reads it as the
hard-kill deadline, falling back to the `VIBE_RUN_MAX_SECONDS` /
`VIBE_RUN_STARTED_EPOCH` pair. When it is absent the worker falls back to the
pair, and only when that pair is also unusable does the run-start
`Run timeline:` log line say `hard-kill=none (<reason>)`. The same line gives
the run's target (1 h, `runDurationSeconds`) and finish (2 h,
`run_finish_seconds`) as instants. The finish and the hard kill are logged and
published through `lib/run_timeline.ts`. Agent sessions, extension grants, the
claim floor and the drain read the finish from that publication. The one-hour
target remains the start gate and is not the finish.

The one-hour target is a start gate (Issue #4243). Once it has passed, nothing
new starts. The Priority ladder defers the handler it reached, and every one
after it, to the next cycle, logging one
`stop reason=deadline — <handler> and any after it defer to the next cycle.`
line; that covers milestone branch sync and the merge-conflict pass, which are
ladder handlers. Past the target, the per-item loops take nothing new either, in
those two handlers and in the Auto-Merge sweep: the merge-conflict drain starts
no further resolution (one
`Merge-conflict drain stopping: the run
target has passed...` line, reported as
a deadline stop), the milestone branch sync starts no further repository or
milestone (one `Milestone sync stopped
before ... the run target has passed...`
line, and the sync cursor resumes there next cycle), and the Auto-Merge sweep's
in-cycle milestone sync is deferred (one
`In-cycle milestone sync deferred for <repo>#<n>: the run target
has passed...`
line; the PR is still armed). An issue run that completes a PR it has already
claimed still syncs its milestone past the target, because that claim is already
active. The issue scan takes no new claim, on its first pass as on later ones,
and the Priority 2 slot pool and the maintenance lane refuse a new claim or pass
past the target too. The idle-task filer is refused as well, logging one line
for each refused observation (each slot plus the outer-cycle observer), with no
permit spent and no transcript, audit or census call made. A handler already
running is not interrupted at the target; it keeps its budget until the finish
deadline, when the drain terminates it so the checkpoint can land.

#### The agent is told to wind down before the cap (Issue #508)

An agent cannot be interrupted mid-session — its stdin carries the prompt and is
closed — so the remaining budget is written where it can read it. The worker
writes `.vibe-run-budget.md` into the checkout, and refreshes it at every later
check, once the runway can no longer cover something the agent might start. That
is **two bands, one file** (Issue #1138):

- **Inside the last 600 s** — the wind-down window. The notice states the
  seconds remaining, elapsed, extensions granted, and the instruction to stop
  waiting, commit and push, and leave a resumable note. The operator log says
  `wind-down notice written`.
- **Above the window, while the runway is still short of what the quality gate
  needs** (~1080 s by default, more on a repo whose gate is measurably slower) —
  the notice refuses the gate and says the run itself continues. No stop-waiting
  instruction is emitted there: the run is fine, only the gate does not fit. The
  operator log says `run-budget notice written`.

The issue prompt tells the agent to read that file between polls of any
long-running job, and before starting the gate. Because the file now means two
different things, anything asking "was this run warned?" — the handover note
does — reads its contents rather than its presence.

The name is hidden, so the enforced `.gitignore` keeps it out of every commit
and `git status` never reports it — writing it cannot move the working-tree
probe. Any notice left by a previous run is cleared when the next execute phase
starts.

#### The full gate is conditional on the budget left (Issue #1138)

The quality gate is the most expensive thing an agent can start. Across 407
observations of a run's most recent tool call being `./quality.sh`, the median
elapsed time was **17 minutes** — inside a run budget of roughly an hour — and
agents were still inside it at 49 to 68 minutes. Starting it with ten minutes
left cannot end well: the gate does not finish, nothing it reports gets fixed,
and the runway needed to commit and push is gone.

On an issue run, nothing is lost by skipping it. The worker runs its own gate
(`phases/quality_gate_remediation_phase.ts`) after the agent stops, before the
PR is raised. The agent's run is the expensive copy — the only one paid for out
of the run budget.

The push guarantee follows the flow. Issue completion runs the full worker gate
before creating the PR. A CI fix attempts that gate when Claude leaves
uncommitted changes after its attempt, then runs configured pre-flight commands
before the worker push; with no such changes and no pre-flight commands, it runs
only the repair checks before that push: the ShellCheck publication check, the
CI cargo-deny check when the pushed paths, including deleted and renamed-away
ones, include a cargo input (Issue #5169), the gitleaks range scan (Issue
#5430), the dependency-selected unit tests and configured markdownlint for the
pushed paths (Issue #4930), and the changed-file `deno fmt --check` (Issue
#5169). PR feedback and spelling fixes do not run the full gate before the
worker push, but they run the same repair checks, gitleaks range scan included.
Configured pre-flight commands also enable the full set of changed-file checks.
PR-review feedback runs its independent fix verifier even without pre-flight
configuration; persistent findings can block the push. A fleet babysitter repair
is gated inside its container before it reports ready
(`repairChecksWithCiCargo`): the unit tests selected for its uncommitted
changes, markdownlint when configured, the ShellCheck policy, the cargo-deny
gate, the repo CI's cargo clippy and test-target compile when a Rust-relevant
file changed or was deleted, `deno fmt --check` on the changed files it covers
(Issue #5169) and the gitleaks secret scan (Issue #5121) run there, but no other
formatter check, and no linter other than CI's cargo clippy (Issue #4930). Its
`.git` is read-only, so its cargo checks have no PR-base comparison and a
failing CI cargo check always blocks the repair (see
[babysitter container repairs](workflows/fleet-pr-babysitter.md#container-repairs)).
Custom PR prompts use the agent's pre-push hook, which runs changed-file checks
and configured pre-flight commands when the agent pushes; the worker verifies
that push afterwards. PR-side callers pass their flow to
`buildQualityInstructions()`; issue completion uses its full-gate default (Issue
#4876). The skip record names that path's checks and tells the agent to name the
checks it ran. Custom PR prompts take their prompt-time budget from
`pr_feedback_timeout`, the same key that limits their run.

So the instruction the agent receives is budget-aware, and it comes from one
place: `buildQualityInstructions()` (`worker/deno/lib/repo_config.ts`), spliced
into every prompt with a `{{QUALITY_INSTRUCTIONS}}` placeholder. It states what
the gate costs — the duration the baseline gate actually took on this repository
this cycle, or a 900 s fleet assumption when the baseline was reused — and tells
the agent to check `.vibe-run-budget.md` before starting it. The wind-down
notice refuses the gate outright when the runway cannot cover it, and hands over
the note that records the skip:

```markdown
<!-- vibe-quality-gate-skipped required="1080s" remaining="420s" -->
```

A skipped gate is never silent: that note goes in the PR summary (or
`.pr_response_message`), because a gate nobody ran reads exactly like a gate
that passed.

**A slow gate is refused for most of a run, by design.** The refusal band is
`gate + 180 s`, so a repo whose gate measurably takes 40 minutes refuses it from
about 17 minutes into an hour-long run and does not offer it again. That is the
intended trade: on such a repo the agent could never have finished the gate and
acted on it anyway, and issue completion runs the worker gate before the PR is
raised. A repo in that position should shorten its gate or set `quality_command`
to the subset worth running locally.

```mermaid
flowchart TD
    A["Agent builds a change"] --> B{"Prompt flow"}
    B -->|"issue completion"| C{"Gate fits the budget?"}
    B -->|"CI fix"| C
    B -->|"PR feedback / spelling"| C
    B -->|"custom PR"| C
    C -->|"yes"| D["Agent runs the full gate"]
    C -->|"no"| E["Targeted checks + skip record naming this flow's push checks"]
    D --> F{"Worker push path"}
    E --> F
    F -->|"issue completion"| G["Worker full gate before PR creation"]
    F -->|"CI fix"| H["Worker gate attempt if uncommitted changes remain; configured pre-flight before push"]
    F -->|"feedback / spelling"| I["Configured pre-flight and changed-file checks; PR-review fix verifier even without configuration"]
    F -->|"custom PR"| J["Agent pre-push hook runs changed-file checks and configured pre-flight; worker verifies push"]
    style E fill:#f4a261,stroke:#b5651d,color:#000
    style D fill:#2d6a4f,stroke:#1b4332,color:#fff
```

No prompt template may hard-code its own "run the gate before you push":
`prompt_gate_instruction_check.ts` scans every `prompts/*/prompt.md` and fails
the suite when one does, so the fleet cannot drift back to an instruction its
budget will not pay for.

#### A capped run is released, not failed (Issue #424)

A run stopped by the cap — or by the worker's own shutdown at cycle end — was
progressing when the fleet stopped it, so it is reported as a **scheduled
release**, not as the issue defeating the agent:

- The failure reason opens with
  `Released on schedule: … — WIP preserved, resumes next cycle`, which
  `detectFailureCategory` classifies as `scheduled_release` (category display
  `scheduled-release`).
- The release comment therefore never says "Claude ran out of time" and never
  advises splitting the issue into sub-issues — that diagnosis is reserved for a
  run that genuinely exhausted its own `claude_timeout`.
- A scheduled release does **not** enter the `failed-once` ladder, does **not**
  feed the escalating timeout cooldown, and is **not** auto-filed as a worker
  fault. It is also not classed as an infrastructure failure: the bounded
  in-process retry exists to re-run a transient blip, and a run released at the
  cap has no runway to retry into.
- The preserved work lands in a `wip:` commit whose subject names the real cause
  (`wip: execute was released on schedule (cycle ended, finish deadline reached, or run hard cap
  reached) after …`),
  so the next claimant reads what actually happened.
- The release comment carries a **Work in progress** line naming the branch that
  work is on, and links the handover file when one exists (Issue #770). The
  branch named is the one the push targeted, so a retitled issue cannot point a
  reader at a ref nothing wrote, and a run that preserved nothing names no
  branch.
- The worker log does not call it an error (Issue #5118). The runner's kill line
  is logged at INFO when the kill is a scheduled release — the extension check
  refused because the finish deadline or the run hard cap left no runway, or the
  session's timeout was clamped to the finish deadline; every other kill (the
  run's own budget, a silence watchdog, a call storm) stays ERROR. The run's
  closing line reads
  `Issue <repo>#<n> released on schedule at phase '<phase>':
  <reason>`, at
  INFO when the work reached a pushed branch and at WARNING when the run kept
  nothing on a branch. The claim release still logs outcome
  `no_pr:scheduled_release:<phase>`.

The checkout is sampled every `progress_extension_check_seconds` while the run
is inside its budget, so the verdict read at the deadline describes the last
check interval rather than the whole grant. An interim sample only gathers
evidence — it can never kill, because the deadline is what guards the budget.
Because that evidence can be up to one interval old,
`progress_extension_stall_seconds` may not be shorter than the interval;
`loadConfig` rejects that combination rather than killing runs that demonstrably
progressed inside the sampling window.

Everything else is unchanged: the no-output watchdog
(`claude_no_output_timeout`) still kills a silent run no matter how many
extensions were granted, and only issue work (the execute phase) reads the
extendable deadline at all — PR feedback, CI fix, planning, grill-me and the
health checks keep their unconditional caps.

#### The kill explains itself (Issue #768)

A run killed at its deadline states what the extension did, in both artefacts an
operator reads — so diagnosing a kill never needs a dig through
`claude_runner.ts`:

- the **worker log** line at the hard timeout —
  `Claude timed out after 5645s:
  base budget 3600s extended 4× by 2040s (final deadline 5640s); last extension
  refused: working tree unchanged despite tool activity 31s ago — killing
  process tree (PID …)`;
  and
- the **release comment** on the issue, whose timeout diagnosis carries
  `Progress extension: base timeout 3600s, deadline armed at kill 5640s, agent
  elapsed 5645s, 4 extensions granted (+2040s); last check refused because …`.
  The elapsed figure is labelled `agent elapsed` because the same line already
  states the whole run's wall clock — the agent's own run is the shorter of the
  two.

Zero grants is itself a finding and reads differently —
`no extensions granted
— last check refused because no tool activity recorded` —
so a run refused at its first check is never mistaken for one that was extended
and still ran out. With `progress_extension_enabled` set to `false` no telemetry
is produced and both surfaces keep their pre-extension wording.

```mermaid
flowchart TD
    W[Watchdog wakes] --> I{Deadline reached?}
    I -->|no — check interval| S[Sample the working tree<br/>record the verdict]
    S --> P{Call storm?<br/>calls ≥ threshold AND tree<br/>unchanged a whole window}
    P -->|yes, second in a row| KS[Stop — call-storm<br/>WIP preserved]
    P -->|yes, first| RW[Warn, keep the streak]
    P -->|no| RA[Re-arm the watchdog<br/>streak reset]
    RW --> W
    RA --> W
    I -->|yes| B{Progress extension<br/>enabled?}
    B -->|no| K[Kill — hard-timeout]
    B -->|yes| C{Last tool call within<br/>stall window?}
    C -->|no| K
    C -->|yes| U{Working-tree probe<br/>could answer?}
    U -->|unknown| K
    U -->|yes| D{Working tree advanced<br/>this check or last?}
    D -->|advanced| F{Runway left before<br/>the run hard cap?}
    D -->|unchanged| X{Descendant process<br/>burnt CPU?}
    X -->|idle or unknown| K
    X -->|active| F
    F -->|none| K
    F -->|less than a grant| G[Extend to the ceiling — clamped<br/>re-arm the watchdog, log the line]
    F -->|a full grant, or no cap| E[Extend deadline by the grant<br/>re-arm the watchdog, log the line]
    E --> W
    G --> W
```

These are the shipped defaults — an operator who wants them does not need to
write anything. Set a key only to change it:

```json
{
  "progress_extension_enabled": true,
  "progress_extension_grant_seconds": 900,
  "progress_extension_stall_seconds": 300,
  "progress_extension_check_seconds": 300,
  "call_storm_enabled": true,
  "call_storm_calls": 60,
  "call_storm_window_seconds": 300,
  "call_storm_novel_share": 0.25
}
```

#### Turning it off

Extensions are on by default (Issue #422). One key restores the pre-#4290
behaviour — a single unconditional `claude_timeout` kill for issue work, with no
tree sampling and no grants:

```json
{
  "progress_extension_enabled": false
}
```

The other three keys are then ignored. `loadConfig` still validates them, so a
non-positive value or a stall window shorter than the check interval is rejected
whether or not the feature is on.

#### Call storm — polling is not progress (Issue #2230)

Declining to extend does nothing until the deadline arrives, so a run that polls
a job it started in the background kept its whole budget. GRQ-23 slot s2 spent
an hour and roughly 700 billed turns on `pgrep`, `tail` and `echo w252` while a
background `deno task test` ran — about 25 tool calls a minute for twenty
minutes, with not one byte changed in the checkout — and no watchdog could see
it: the no-output watchdog had output every second, and the progress extension
only refused to extend a deadline still an hour away.

The call-storm guard closes that gap at the **interim check**. A check that
finds `call_storm_calls` or more tool calls inside the last
`call_storm_window_seconds`, fewer than `call_storm_novel_share` of them novel,
**and** a working tree that has not advanced for a whole window reads as a storm
window. One storm window is a warning:

```text
[call-storm] call storm: 372 calls in 5m, 4 novel (1%), tree unchanged; last:
Bash echo w252 — check 1 of 2; the run is stopped if the next check agrees
```

**Two consecutive** storm windows stop the run, with a reason naming the loop:

```text
[call-storm] stopping the agent after 1483s: call storm: 372 calls in 5m,
4 novel (1%), tree unchanged; last: Bash echo w252
```

The result carries `timeoutReason: "call-storm"` and the reason, so the worker
log and the issue comment both say which guard fired and what it saw — the
comment reads _"Claude was stopped as stalled before its timeout — call storm:
…"_ rather than claiming a timeout the run never reached. The ordinary
WIP-preservation path keeps whatever the agent had committed.

Five deliberate limits keep it from stopping healthy runs:

- **Repetition, not volume, is the loop (Issue #2773).** A security sweep reads
  and greps dozens of modules before it writes its record, every call different,
  and was stopped by volume alone. Each call in the window is normalised to its
  tool name plus primary target — the file path for `Read`/`Edit`/`Write`, the
  pattern plus path for `Grep`/`Glob`, the command for `Bash` with digit and
  whitespace runs collapsed, so `echo w9` and `echo w252` are one call — and a
  window is a storm only when the distinct share is below
  `call_storm_novel_share`. The #2230 poll loop repeats three or four commands;
  a sweep is nearly all novel.
- **One window is never enough.** A read-heavy investigation can genuinely make
  twelve calls a minute before its first edit, so a single storm window only
  warns; ten minutes of that rate with nothing changed is the poll loop, not the
  investigation. The incident that prompted the guard ran at ~25 calls a minute
  for twenty minutes, so it is still stopped inside the second window. Any check
  that is not a storm spends the streak.
- **Only an affirmative `unchanged` counts.** A working-tree probe that answers
  `unknown` never trips the guard — an unverifiable tree is the deadline check's
  business (Issue #4294), not a reason to stop a run early. This is the opposite
  fail-safe direction to the extension policy, because this guard kills _inside_
  the budget.
- **The window must have been observed whole.** The tree has to have stood still
  for the entire window, measured from the run start, so a run that edits a file
  every few minutes can never be mistaken for one that only polls.
- **Waiting properly cannot trip it.** The tree is the only progress signal the
  guard reads, and a descendant process burning CPU (Issue #508) does not excuse
  a poll loop — polling is what costs a model turn a second. An agent that waits
  the way the prompt tells it to, inside one bounded foreground command, issues
  no tool calls at all while it waits, so it cannot trip the guard however long
  that command takes.

The guard rides the progress extension's own interim check, so
`progress_extension_enabled: false` turns it off as well — with no checks there
is nothing to evaluate. Use `call_storm_enabled: false` to keep the extension
and drop only the guard.

The agent side of this is in the prompt: the shared quality instructions forbid
backgrounding a long-running command and polling it turn by turn, and tell the
agent to run one bounded foreground command instead.

#### Quota-poll gate — park the tail, defer the idle tier (Issue #3628)

The fleet's shared GitHub GraphQL quota is 5,000 points an hour, and a single
cycle's per-repo polling — the issue scan's searches, the idle-task filer's repo
walk, the maintenance sweeps — used to spend the whole window within twenty-five
minutes of each reset, leaving the fleet parked in the pre-flight pause for the
rest of the hour. The polling gate reserves the tail of the window for priority
work, judged once per scan from the **free** quota probe (`{ rateLimit { … } }`
— a query GitHub does not charge):

- **Park tier.** Below `quota_poll_park_floor` points remaining, repos whose
  `nice` is at or above `quota_poll_park_nice` are skipped whole for that cycle
  — no PR fetches, no timeline batch, no candidate collectors. Their work
  resumes next cycle.
- **Idle tier.** Below `quota_poll_idle_floor` points remaining, idle-task
  collection is deferred fleet-wide — the scan's idle-task collector and the
  idle-task filer's repo walk both stand down, because nothing raised below that
  floor could be claimed before the window resets.

Both boundaries are strict less-than, recovery is automatic (each cycle
re-probes), and a floor of `0` disables its tier — set both floors to `0` to
turn the gate off entirely. The gate fails open: an unreadable quota defers
nothing, so it can never newly block work. One log line per condition per cycle
records the decision:

```text
polling-quota-gate: GraphQL quota remaining=1203/5000 below park_floor=1500 — parked 3 repo(s) with nice >= 99 this cycle; they resume next cycle
```

#### Poll cadence — poll low-priority repos less often (Issue #3667)

The quota gate above only engages once the hourly quota runs low, and only for
the issue scan. The fleet's shared account was meanwhile tripping GitHub's
**secondary** (burst) limit with most of its hourly quota unspent, because every
Priority 1.x pass — PR feedback, spelling and CI fixes, branch updates, CI
nudges, stall repair, closing issues for merged PRs, milestone sync, completions
and housekeeping, failure-detection resume, stale-workflow detection and
stale-assignment recovery — walked every monitored repo on every
two-to-three-minute cycle.

Those passes now poll each repo on a cadence set by its `nice`, always:

| Repo `nice`                       | Polled by the Priority 1.x passes                      |
| --------------------------------- | ------------------------------------------------------ |
| `nice <= 0` (the default)         | every cycle                                            |
| `0 < nice < quota_poll_park_nice` | every `poll_cadence_low_cycles` cycles (default `3`)   |
| `nice >= quota_poll_park_nice`    | every `poll_cadence_park_cycles` cycles (default `10`) |

Upkeep of a deprioritised repo slows down but never stops: an open PR there is
still serviced, just later. First polls are staggered so the low-priority tier
never lands on one cycle, and a burst refusal since the last cycle holds due
low-priority repos one more cycle — never beyond twice their cadence, so a
recurring burst limit cannot starve them. The issue scan, auto-merge, conflict
repair and the idle hooks still see every repo. Set both cadences to `1` to turn
the cadence off. One log line per cycle names what was deferred:

```text
poll-cadence: polling 19 of 22 repo(s) this cycle — deferred 3 low-priority repo(s) (nice > 0) to a later cycle: stSoftwareAU/GRQ-extract-score, stSoftwareAU/TagsTS, stSoftwareAU/template-rust
```

#### Why did this run take three hours?

Because the feature is on, a run may legitimately outlive `claude_timeout`, so
every message says what actually happened rather than quoting the configured
budget:

- **The worker log** — one `[progress-extension]` line per grant, naming the
  reason, the elapsed time, the extension count and the new deadline. Count them
  to see how a three-hour run got there:

  ```bash
  LOG_DIR="$(deno run --allow-env --allow-read worker/deno/mod.ts log-dir)"
  grep '\[progress-extension\]' "${LOG_DIR}"/worker-*.log
  ```

- **The kill line** —
  `Claude timed out after 5640s: base budget 3600s extended
  4× by 2040s (final deadline 5640s); last extension refused: working tree
  unchanged despite tool activity 31s ago`.
  The clause after the semicolon is the signal that actually stalled.
- **The failure comment on the issue** — carries the same history, so a human
  reading a failed issue never sees a false "timed out after 3600 seconds".
- **The `## Issue run model stats` comment** — a **Deadline extensions** line
  reports the count and the seconds added, so extension frequency is reviewable
  across issues after rollout.

`watchdogLateSeconds` (the starved-timer signal, reported as `Ns late` on the
kill line) is measured against the **final** deadline, not the original budget —
an extended run that dies on time reports no lateness.

With the feature off, every one of those messages is byte-identical to what it
was before.

Example — configure a named worker with fixed repository scan order for a
multi-worker setup. Note: scan order controls which repos are queried first, not
which issue is selected — the globally oldest eligible issue across all repos is
always chosen:

```json
{
  "worker_name": "Vibe Coder Alpha",
  "shuffle_repos": false,
  "update_gh_user_status": true
}
```

Example — increase the no-output timeout and enable security logging:

```json
{
  "claude_no_output_timeout": 1800,
  "security_log_file": "/var/log/vibe-coder/security.log"
}
```

The following operational values are **not** configurable via `.config.json` and
are determined at runtime:

| Setting            | Default                  | Description                                             |
| ------------------ | ------------------------ | ------------------------------------------------------- |
| `WORK_DIR`         | in-container work volume | Workspace where repos are cloned (see below)            |
| `LOG_FILE`         | `$HOME/logs/worker.log`  | Log file location                                       |
| `SET_WINDOW_TITLE` | `true`                   | When `true`, sets terminal window title to current task |

`WORK_DIR` has no host default (Issue #131). The in-container run driver
resolves and exports it, so the workspace lands on the `vibe-work` named volume
— `/home/vibe/auto-issue-work` inside the container. Outside the container
(setup, the launchers, housekeeping) an unset `WORK_DIR` means **no work
directory and no cache at all**, not a `$HOME` path: nothing host-side creates
or caches under such a directory (Issue #132) — setup re-queries the GitHub API
instead of caching lookups. An explicit `WORK_DIR` in the environment is still
honoured; it is how the in-container worker is pointed at the work volume.

### 🔩 Internal Operational Constants

The following values are defined in `worker/deno/lib/operational_defaults.ts`
and are internal tuning parameters. They are not typically user-configurable but
can be overridden via environment variables for testing or special deployments.

| Setting                                             | Variable                                 | Default         | Description                                                                                                                                                                                        |
| --------------------------------------------------- | ---------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Characters per token                                | `CHARS_PER_TOKEN`                        | `4`             | Approximate characters per token for English text (used for token estimation)                                                                                                                      |
| Screenshot evidence directory                       | `SCREENSHOT_EVIDENCE_DIR`                | `docs/evidence` | Default directory for screenshot evidence files (relative to repo root)                                                                                                                            |
| Git command timeout                                 | `GIT_COMMAND_TIMEOUT`                    | `60`            | Timeout for standard git commands (fetch, push) in seconds                                                                                                                                         |
| Git merge timeout                                   | `GIT_MERGE_TIMEOUT`                      | `120`           | Timeout for merge/rebase/pull operations in seconds                                                                                                                                                |
| GitHub CLI (Command-Line Interface) command timeout | `GH_COMMAND_TIMEOUT`                     | `60`            | Timeout for individual `gh` CLI commands in seconds                                                                                                                                                |
| GitHub clone timeout                                | `GH_CLONE_TIMEOUT`                       | `600`           | Timeout for `gh repo clone` operations in seconds (large repos on shared networks need more time)                                                                                                  |
| GitHub paginated read timeout                       | `GH_PAGINATED_TIMEOUT`                   | `300`           | Timeout for a `gh api --paginate` read in seconds — one call walks every page, so it outlives a single request                                                                                     |
| GitHub rate-limit cooldown                          | `GH_RATE_LIMIT_COOLDOWN`                 | `300`           | Rate-limit circuit breaker cooldown in seconds                                                                                                                                                     |
| Assigned no-heartbeat timeout                       | `ASSIGNED_NO_HEARTBEAT_TIMEOUT`          | `1800`          | Grace period for assigned issues with no heartbeat before recovery (30 minutes). The closed-PR recovery pass waits the same time before releasing a re-claim whose earlier PR merged (Issue #5124) |
| Stale assignment timeout                            | `STALE_ASSIGNMENT_TIMEOUT`               | `14400`         | Timeout for GitHub-based stale assignment recovery (4 hours)                                                                                                                                       |
| Health check cache TTL                              | `HEALTH_CHECK_CACHE_TTL`                 | `300`           | Health check cache time-to-live in seconds (5 minutes)                                                                                                                                             |
| Issue cache TTL                                     | `ISSUE_CACHE_TTL`                        | `600`           | Issue cache time-to-live in seconds (10 minutes)                                                                                                                                                   |
| Retry max attempts                                  | `RETRY_MAX_ATTEMPTS`                     | `4`             | Maximum retry attempts for transient failures                                                                                                                                                      |
| Retry initial delay                                 | `RETRY_INITIAL_DELAY`                    | `2`             | Initial delay between retries in seconds                                                                                                                                                           |
| Rate-limit max wait                                 | `RATE_LIMIT_MAX_WAIT`                    | `3600`          | Maximum seconds to honour from a Retry-After header (1 hour)                                                                                                                                       |
| Circuit breaker state expiry                        | `CIRCUIT_BREAKER_STATE_EXPIRY_SECONDS`   | `3600`          | Expiry threshold for persisted circuit breaker state (1 hour)                                                                                                                                      |
| Operation backoff threshold                         | `OPERATION_BACKOFF_THRESHOLD`            | `2`             | Consecutive failure threshold for operation-specific backoff escalation                                                                                                                            |
| Failure state expiry                                | `FAILURE_STATE_EXPIRY_SECONDS`           | `3600`          | Expiry threshold for persisted failure tracker state (1 hour)                                                                                                                                      |
| Software update check interval                      | `SOFTWARE_UPDATE_CHECK_INTERVAL_SECONDS` | `604800`        | How often to check for software updates (7 days). Must be a positive whole number of seconds                                                                                                       |
| Claude update timeout                               | `CLAUDE_UPDATE_TIMEOUT`                  | `120`           | Claude CLI update timeout in seconds. Must be a positive whole number of seconds                                                                                                                   |
| Claude update kill-after                            | `CLAUDE_UPDATE_KILL_AFTER`               | `10`            | Claude CLI update kill grace period in seconds                                                                                                                                                     |
| GitHub CLI update timeout                           | `GH_UPDATE_TIMEOUT`                      | `120`           | `gh` CLI update timeout in seconds                                                                                                                                                                 |
| GitHub CLI update kill-after                        | `GH_UPDATE_KILL_AFTER`                   | `10`            | `gh` CLI update kill grace period in seconds                                                                                                                                                       |
| Deno update timeout                                 | `DENO_UPDATE_TIMEOUT`                    | `120`           | Deno update timeout in seconds                                                                                                                                                                     |
| Deno update kill-after                              | `DENO_UPDATE_KILL_AFTER`                 | `10`            | Deno update kill grace period in seconds                                                                                                                                                           |
| Crash notification cooldown                         | `CRASH_NOTIFICATION_COOLDOWN_SECONDS`    | `600`           | Minimum seconds between crash notifications to prevent spam (10 minutes)                                                                                                                           |
| Progress monitor min timeout                        | `PROGRESS_MONITOR_MIN_TIMEOUT`           | `60`            | Minimum timeout before enabling the progress monitor (1 minute)                                                                                                                                    |
| Error scan tail lines                               | `ERROR_SCAN_TAIL_LINES`                  | `30`            | Number of tail lines to scan for rate-limit / authentication error patterns                                                                                                                        |
| Heartbeat update interval                           | `HEARTBEAT_UPDATE_INTERVAL`              | `120`           | Heartbeat update interval in seconds (2 minutes)                                                                                                                                                   |
| Answer truncate length                              | `ANSWER_TRUNCATE_LENGTH`                 | `500`           | Maximum characters to keep from a bot answer before truncating                                                                                                                                     |
| Pre-setup command timeout                           | `PRE_SETUP_TIMEOUT`                      | `300`           | Timeout for repository pre-setup commands (5 minutes)                                                                                                                                              |
| GitHub issue list limit                             | `GH_ISSUE_LIST_LIMIT`                    | `50`            | Default limit for `gh issue list` queries                                                                                                                                                          |

### ⏱️ Every `gh` invocation is bounded

The three `gh` timeouts are applied at the `gh` chokepoint itself
([`worker/deno/lib/gh_spawn.ts`](../worker/deno/lib/gh_spawn.ts) via
[`gh_timeout.ts`](../worker/deno/lib/gh_timeout.ts)), not by each caller (Issue
#1229): `GH_CLONE_TIMEOUT` for `gh repo clone`, `GH_PAGINATED_TIMEOUT` for a
`gh api --paginate` read, and `GH_COMMAND_TIMEOUT` for everything else. A call
that exceeds its budget is aborted and reported loudly — exit code `124` with
`TIMEOUT: gh <args> timed out after <n>s` on stderr — so a stalled GitHub call
can no longer hang the run. A caller that supplies its own `AbortSignal` (the
rate-limit wrapper in `gh_wrapper.ts`) keeps its own deadline.

An override that is missing, unparseable or non-positive falls back to the
default: a `GH_COMMAND_TIMEOUT=0` cannot restore unbounded behaviour.

### 🥇 The config file wins over the environment

Where a setting can be stated in **both** `.config.json` and a `VIBE_*`
environment variable, the rule is the same for every one of them (Issue #289,
stated once in
[`worker/deno/lib/config_precedence.ts`](../worker/deno/lib/config_precedence.ts)):

1. the `.config.json` key, when it states a usable value;
2. the `VIBE_*` variable, when the file states nothing;
3. the built-in default, when neither does.

An unusable value — a negative floor, a number that will not parse — is refused
wherever it was written and falls through to the next source, so a typo in one
variable cannot stop a host claiming work.

The environment fallbacks are **deprecated**, and a later major stops reading
them (Issue #874). The three settings 1.4.0 reordered — `imgbb_api_key`,
`agent_provider` and `agent_providers`, with `update_gh_user_status` moving
alongside them — each log a single line naming the config key that replaces the
variable, once per run, on a host that still takes them from the environment;
see
[Release notes](RELEASE-NOTES.md#140--the-config-file-wins-over-the-environment).
The remaining settings report the source they resolved from without a
deprecation line yet.

### 🔧 Setup-Time Environment Variables

The `./setup.sh` script accepts `VIBE_*` environment variables for
configuration. The Vibe Coder is designed to run on unattended machines where
all interactions happen via GitHub issues and PRs; the system must never wait on
any UI interaction. When run in a terminal, setup may optionally prompt for
service-account paths; in non-interactive environments (e.g. CI), it runs
without prompts.

These variables are only used during setup to populate `.config.json` — they are
not read at runtime.

```bash
VIBE_ALLOWED_AUTHORS=user1,user2 \
VIBE_REPOS="org/repo1,org/repo2" \
VIBE_SERVICE_ACCOUNTS="stsvcbot,Vibecoderbot" \
./setup.sh
```

`VIBE_SERVICE_ACCOUNTS` sets the worker identity guard allowlist. Omit it and
setup defaults the allowlist to the login it authenticated as — see
[Service-Account Identity Guard](#%EF%B8%8F-service-account-identity-guard).

Operational settings can also be configured during setup:

```bash
VIBE_CLAUDE_TIMEOUT=7200 \
VIBE_SLEEP_INTERVAL=60 \
./setup.sh
```

See `./setup.sh` header comments for the full list of `VIBE_*` variables.

### 📁 Where the logs go

The host log directory is the fleet's **only writable host mount**: the checkout
is mounted read-only and work and approval state ride named volumes, so this is
the one directory an operator, a log shipper or a backup can read from the host.
Its default follows the platform's own convention (Issue #873):

| Platform | Default                                                                   |
| -------- | ------------------------------------------------------------------------- |
| Linux    | `$XDG_STATE_HOME/vibe-coder`, falling back to `~/.local/state/vibe-coder` |
| macOS    | `~/Library/Logs/vibe-coder` — the directory Console.app reads             |
| Windows  | `%LOCALAPPDATA%\vibe-coder\logs`                                          |

Logs are **state**, which is why Linux uses the XDG state directory rather than
cache or config: the XDG Base Directory Specification names state as the home
for "logs [and] history".

#### Pinning it: `log_dir`

A deployment that wants its logs somewhere else states it in `.config.json`,
where the rest of its host configuration lives — no environment variable:

```json
{
  "log_dir": "~/logs"
}
```

| Accepted value                                           | Example                                                        |
| -------------------------------------------------------- | -------------------------------------------------------------- |
| An absolute host path                                    | `"/var/log/vibe-coder"`, `"C:\\ProgramData\\vibe-coder\\logs"` |
| A path anchored at `~`, expanded against the host's home | `"~/logs"`, `"~"`                                              |
| Absent, or blank                                         | The variables below, then the platform default                 |

A **relative** path is refused, with the offending value named: it would resolve
against whichever directory each launcher happened to be started in, so
`launch-*.log` and `worker-*.log` could land in different places — the split
this key exists to prevent. `~` is expanded exactly as it is for the other
path-valued keys (`ssh_key_path`, `gh_config_dir`).

Setting `log_dir` also silences the legacy-location notice below: the directory
is the operator's own choice, not a default that moved.

The precedence is **`log_dir`, then the platform default** — nothing else.
Before Issue #1388 two environment variables sat between the two,
`LAUNCH_LOG_DIR` (the supervisor's own spelling from `loop.sh`) and `LOG_DIR`.
Both are now **ignored**: on the host, `.config.json` is the only configuration.
A value exported in a shell profile, a crontab line, a launchd plist or a
systemd unit is invisible to the next reader and differs per launcher, which is
exactly how one host on a fleet comes to behave unlike the rest. A system
service that wants `/var/log/vibe-coder` states it as `log_dir` in the config
file the unit already points the launcher at.

A host that still exports either variable is told once per launch, on stderr, by
name and with the value quoted back so it can be moved into the file verbatim:

```text
[log-dir] LOG_DIR="/var/log/vibe-coder" is set but ignored (Issue #1388): on the host only .config.json configures the worker. To keep that directory, state "log_dir": "/var/log/vibe-coder" in .config.json and unset the variable.
```

A blank config value means unset, exactly as an absent key does. One resolution
serves the launcher, `run.sh`, `loop.sh`, `run.ps1`, `loop.ps1` and the
container mount (Issues #872, #873, #1388, #1402) — ask for it rather than
assuming it:

```bash
LOG_DIR="$(deno run --allow-env --allow-read worker/deno/mod.ts log-dir)"
tail -n 200 "${LOG_DIR}/worker.log"
```

Inside the container the logs are always at `/home/vibe/logs`, which is where
this host directory is mounted. That path is fixed and does not follow the host
default.

#### Moving off the old `~/logs`

Before 1.4.0 the default was `$HOME/logs`. **Nothing is migrated for you**: on
the first launch after the upgrade, a host that still has `~/logs` and does not
yet have the new directory prints one line naming both paths, and leaves the old
directory exactly as it is. Bring the history across with:

```bash
mkdir -p ~/.local/state/vibe-coder && mv ~/logs/* ~/.local/state/vibe-coder/
```

Or keep the old location — it is still perfectly valid — by stating
`"log_dir": "~/logs"` in `.config.json`. Rotated logs stay gzipped there just as
they do anywhere else: compression and retention both run on the resolved
directory, not on a re-spelled default.

### 🔄 Special Runtime Variables

A small number of variables are still read from the environment at runtime for
operational purposes:

| Variable                              | Default                   | Description                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONFIG_FILE`                         | `<checkout>/.config.json` | Path to the configuration file, for setup and the launcher alike. `CONFIG_PATH` is accepted as an alias (the launcher's older spelling); a relative value resolves against the checkout, and setting both to different files is refused rather than silently resolved two ways — see [One config file, one name](#one-config-file-one-name-issue-750) |
| `VIBE_DAILY_SPEND_CEILING_USD`        | `0` (disabled)            | Daily estimated model-spend ceiling in USD                                                                                                                                                                                                                                                                                                            |
| `VIBE_HOST_DISK_LOW_FLOOR_GB`         | `20`                      | Gigabyte term of the claiming floor. The `.config.json` key `host_disk_low_floor_gb` wins over it — see [The claiming floor](#the-claiming-floor-issue-732)                                                                                                                                                                                           |
| `VIBE_HOST_DISK_LOW_FLOOR_PERCENT`    | `10`                      | Percentage term of the claiming floor. The `.config.json` key `host_disk_low_floor_percent` wins over it — see [The claiming floor](#the-claiming-floor-issue-732)                                                                                                                                                                                    |
| `VIBE_CREDIT_LOG_DIR`                 | `<workDir>/.credit-logs`  | Directory holding the `.credit_log_YYYY-MM-DD.json` files. The default is worker-private (`0700`) so the untrusted `agent` account cannot plant a symlink at the log path or delete the ceiling's only input — see [Where the credit logs live](#where-the-credit-logs-live-issue-1239)                                                               |
| `VIBE_SIDE_REPO_CLONE_ARGS`           | `--filter=blob:none`      | `git clone` arguments a gate uses for the sibling data repos it pulls in — see [Side/data repo clones are blobless](CONTAINER.md#sidedata-repo-clones-are-blobless-issue-243)                                                                                                                                                                         |
| `WORK_VOLUME_SIDE_REPO_MAX_AGE_DAYS`  | `3`                       | Idle days before a side/data clone is aged out of the work volume                                                                                                                                                                                                                                                                                     |
| `MERGED_PR_SWEEP_ISSUE_LIMIT`         | `200`                     | Open issues examined per repo by the housekeeping merged-PR issue sweep (Issue #504)                                                                                                                                                                                                                                                                  |
| `WORK_VOLUME_SIDE_REPO_MAX_GIT_BYTES` | `2147483648` (2 GiB)      | Cap on a side/data clone's `.git`; over it the clone is dropped even while warm, because each blobless refresh leaves a tree of blobs git will not prune (`0` disables) — see [A warm clone's object store is capped too](CONTAINER.md#a-warm-clones-object-store-is-capped-too-issue-387)                                                            |

### The claiming floor (Issue #732)

The worker stops claiming new work when the filesystem holding the container
store falls below a floor. The floor is the **larger** of two terms:

| Term                         | `.config.json` key            | Environment variable               | Default |
| ---------------------------- | ----------------------------- | ---------------------------------- | ------- |
| Gigabytes                    | `host_disk_low_floor_gb`      | `VIBE_HOST_DISK_LOW_FLOOR_GB`      | `20`    |
| Percentage of the filesystem | `host_disk_low_floor_percent` | `VIBE_HOST_DISK_LOW_FLOOR_PERCENT` | `10`    |

**Precedence, per term:** the `.config.json` key wins, then the environment
variable, then the default — the rule Issue #289 set for every other knob. The
terms resolve independently, so a deployment may pin the percentage in its
configuration and still raise the gigabyte term for one launch from the
environment. A value that is negative, not a number, or (for the percentage)
over 100 is ignored and the next source applies.

The default formula is unchanged, and it is worth knowing what it does on a
large disk: 10 % of a 1.875 TB filesystem is ≈ 187 GB, so such a host is "low"
with 37.5 GB free and refuses work. That is the reported case, and the answer is
to state the floor the host actually wants:

```json
{
  "host_disk_low_floor_gb": 20,
  "host_disk_low_floor_percent": 1
}
```

The launcher names the resolved floor and its origin on every launch, so a
refused claim says which number refused it and which knob would move it:

```
host-disk: 38400 MB free on /var/lib/containers; claiming floor 20480 MB
(larger of 20 GB and 1% of 1966080 MB; gb=config,percent=config)
```

The same resolution feeds the launcher's low-disk self-heal and the worker's own
claim gate — they ride the launch plan together — so the two can never heal at
one floor and claim at another.

### Host build-cache reclaim (Issue #4498)

A host short of its claiming floor plus the 25 GB cargo build headroom (Issue
#4540) first reclaims regenerable build caches (stale `target/` directories and
their kind), before any work volume is considered for recreation. Every launch,
whatever the free space, also runs a routine sweep that removes caches idle past
`host_cache_reclaim_routine_age_hours` (Issue #5744). The reclaim is on by
default and is configured only in `.config.json`; there is no environment
variable for it. See
[Host build caches are reclaimed before a work volume is touched](CONTAINER.md#host-build-caches-are-reclaimed-before-a-work-volume-is-touched-issue-4498)
for what is removed and where.

| Key                                    | Default | Meaning                                                                                                                                              |
| -------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host_cache_reclaim_enabled`           | `true`  | `false` switches the reclaim off entirely.                                                                                                           |
| `host_cache_reclaim_min_age_hours`     | `24`    | A candidate cache must be at least this many hours old.                                                                                              |
| `host_cache_reclaim_routine_age_hours` | `168`   | On every launch, a cache idle at least this many hours is removed whatever the free space (Issue #5744).                                             |
| `host_cache_reclaim_headroom_gb`       | `10`    | Free space, beyond the claiming floor, the reclaim aims for before it stops. The 25 GB cargo build headroom applies when it is larger (Issue #4540). |
| `host_cache_reclaim_roots`             | none    | Extra absolute directories to search, in addition to the built-in locations.                                                                         |

```json
{
  "host_cache_reclaim_enabled": true,
  "host_cache_reclaim_min_age_hours": 24,
  "host_cache_reclaim_routine_age_hours": 168,
  "host_cache_reclaim_headroom_gb": 10,
  "host_cache_reclaim_roots": ["/Volumes/scratch/builds"]
}
```

### One config file, one name (Issue #750)

Setup read `CONFIG_FILE` while the launcher read `CONFIG_PATH`, so a host that
relocated its `.config.json` and set only one of them had setup reading and
writing `<checkout>/.config.json` while `./run.sh` staged the relocated file —
two different files, with nothing reporting the split.

`CONFIG_FILE` is canonical and `CONFIG_PATH` is its alias. One rule answers
both, in
[`worker/deno/lib/host_config_path.ts`](../worker/deno/lib/host_config_path.ts):

- a relative value resolves against the **checkout**, never the working
  directory, in `setup.sh`, `setup.ps1`, the setup CLI and the launcher alike;
- both set to the same file (once resolved) is fine;
- both set to **different** files is a deployment fault and is reported as one —
  setup would read one while the launcher staged the other.

Inside the container `CONFIG_PATH` keeps its second, unrelated meaning: the
launcher sets it to the staged read-only copy of the file it resolved on the
host.

### 💰 Daily Spend Ceiling

Before this gate existed, wall-clock was the **only** backpressure on model
spend: the credit log was append-only and never compared against a threshold, so
a persistently failing issue could bill unbounded model usage for the whole run
duration.

Set `VIBE_DAILY_SPEND_CEILING_USD` to a positive number to cap it. At the top of
every priority-loop iteration the worker sums the day's estimated cost from the
credit log and, if the ceiling has been reached, logs a `[SPEND_CEILING]` error
and ends the cycle **before claiming any further billed work**. A value of `0`
(the default) leaves the hook unwired, so existing deployments are unaffected
until an operator opts in. A malformed value fails loudly at start-up rather
than silently disabling the guard.

The settled policy:

| Decision      | Behaviour                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scope**     | Per worker, per UTC day, in USD — summed from that worker's own credit log directory                                                                          |
| **Default**   | Opt-in: `0` (disabled). Nothing changes until an operator sets a value                                                                                        |
| **On breach** | The cycle stops before the next claim and the run exits with `Daily spend ceiling reached`; the next run re-checks, so spend resumes at the UTC date rollover |
| **Notify**    | A `[SPEND_CEILING]` error line in the worker log **plus** a `spend-ceiling-stop` entry in the hash-chained audit journal                                      |

The estimate comes from the credit log, so it tracks token usage rather than
billed invoices — treat it as a guard rail, not an accounting record. The
estimate includes a split `issue` run's sub-agent tokens, each priced at its own
model's rate (Issue #3616). A credit log that cannot be read is reported as
`UNVERIFIED` rather than passed as under-budget: a monitoring fault must not
halt the fleet, but it is never silent. Set `VIBE_CREDIT_LOG_DIR` when the
credit logs live somewhere other than the default directory below.

### Where the credit logs live (Issue #1239)

The logs default to `<workDir>/.credit-logs/`, a directory the worker creates
`0700`, and each `.credit_log_YYYY-MM-DD.json` is created `0600` through an
append that refuses to follow a symlink.

They used to sit directly in the work root, which the container shares with the
untrusted `agent` account (group-writable, setgid, no sticky bit — the account
the repository's own quality command runs as). That account could therefore
plant a symlink at the predictable log path and redirect every appended JSON
line into any file the worker uid can write, or simply delete the day's log —
and because the ceiling reads only that file, the day's spend then read `$0`
however much had actually been spent. It can do neither inside an owner-only
directory: it cannot write the log path, and it cannot remove a directory whose
contents it cannot unlink.

Two operator-visible consequences:

- Logs written before this change stay in the work root and are no longer
  summarised. Move them into `.credit-logs/` to keep the history, or delete them
  — nothing sweeps the old location automatically (`credit-summary
  --cleanup`
  only prunes the `--log-dir` it is given). While today's log is still sitting
  there, the worker logs a `[SPEND_CEILING]` warning at start-up naming both
  paths, so the mismatch is never a silent `$0`.
- An explicit `VIBE_CREDIT_LOG_DIR` still wins and is used as given. The worker
  refuses a log directory another account owns, and strips group/other **write**
  access from whichever directory it uses (unlinking an entry needs write on its
  directory); read access is left as the operator set it.

```mermaid
flowchart LR
    W["Worker uid 1000"] -- "append 0600, refuses symlinks" --> L["&lt;workDir&gt;/.credit-logs/<br/>.credit_log_YYYY-MM-DD.json"]
    A["agent uid 1001"] -- "no write, no unlink" --x L
    L --> C["Daily spend ceiling"]
    style L fill:#2d6a4f,stroke:#1b4332,color:#fff
```

An invocation whose model id has no pricing row is charged at a conservative
**upper bound** rather than counted as `$0` — otherwise a new model id, or a run
that resolved no `--model` argument, would spend against a ceiling that could
not see it. The ceiling message names the unpriced portion, and the hook logs a
`[SPEND_CEILING]` line listing the ids whenever any is present, so the missing
[pricing row](MODEL-AND-CACHING.md#unpriced-model-ids) gets added.

```mermaid
flowchart TD
    A[Priority-loop iteration] --> B{Ceiling configured?}
    B -- no --> D[Dispatch priorities]
    B -- yes --> C{Today's spend &ge; ceiling?}
    C -- no --> D
    C -- unreadable log --> J["Log [SPEND_CEILING] UNVERIFIED<br/>and continue"] --> D
    C -- yes --> E["Log [SPEND_CEILING] + audit event<br/>exitReason: Daily spend ceiling reached"]
    D --> F[Priority 2 issue scan]
    F --> G{Past cycle deadline?}
    G -- yes --> H[Stop before the next claim]
    G -- no --> I[Claim and process issue]
```

## 🪝 Post-Run Callbacks

Optional executables the worker runs after a terminal issue run, following the
`success / failure / always` outcome semantics familiar from CI pipeline
post-build blocks (Issue #806). They are the public extension point for
fleet-specific reporting — health records, session-log archival, spend
accounting — so none of that policy has to live in VibeCoder.

> **📚 The full contract is [Post-Run Callbacks](CALLBACKS.md)** — ordering and
> exactly-once scope, the versioned context schema, container filesystem
> visibility, session-log sensitivity, portable hook examples, the conformance
> fixture an extension runs against its own hooks, and the migration from
> `fleet_health_dir` / `fleet_health_repo`. This section is the configuration
> surface only.

```json
{
  "callbacks": {
    "success": "/opt/vibe-hooks/success.sh",
    "failure": "/opt/vibe-hooks/failure.sh",
    "always": "/opt/vibe-hooks/always.sh",
    "cycle": "/opt/vibe-hooks/cycle.sh",
    "host_failure": "/opt/vibe-hooks/host-failure.sh",
    "timeout_seconds": 60
  }
}
```

All six entries are optional, and a configuration without a `callbacks` block
behaves exactly as before. `host_failure` (Issue #2107) reports a host-level
failure that happens before any issue is claimed, and is the one key whose path
is resolved on the **host** rather than inside the container — the launcher
spawns it, so a container path is the wrong answer.

```mermaid
flowchart LR
    R["Issue run terminates"] --> D{Result}
    D -- success --> S["callbacks.success"]
    D -- failure --> F["callbacks.failure"]
    S --> A["callbacks.always"]
    F --> A
    A --> O["Original VibeCoder outcome — unchanged"]
```

### Ordering and scope

- `success` runs only after a terminal **successful** issue run; `failure` only
  after a terminal **failed** one. Exactly one of the two runs.
- `always` runs after the applicable outcome hook, in both cases — including
  when that hook exited non-zero, timed out or could not be spawned.
- A missing hook is a no-op.
- A claim that was **skipped** (rejected, or already held by another worker)
  runs no `success` / `failure` / `always` callbacks: no run happened to report.
  An idle cycle that claimed nothing still fires `callbacks.cycle` (Issue
  #1955). A launcher that never reaches the scan loop emits nothing.
- A shutdown or an exception after a claim takes the failure/`always` path
  exactly once.
- Concurrent issue slots each receive their own context; hooks never share state
  between slots.

### Invocation and path rules

- The configured path is executed **directly** — no shell, no `sh -c`, no
  arguments — so no issue or repository text can be parsed as a command.
- Paths must be **absolute** and POSIX. A relative path is rejected at config
  load, because the worker's working directory changes between runs.
- The path is resolved on the filesystem the **worker process** sees. The worker
  runs inside the container ([Run Mode](#-run-mode) has one member), so the hook
  must exist at that absolute path **inside the container** — a host path that
  is not mounted in is not visible to it. `host_failure` is the exception: the
  host launcher spawns it, so its path must exist on the **host**.
- Every hook is bounded by `timeout_seconds` (default `60`, maximum `3600`); a
  hook that exceeds it is terminated with `SIGTERM` and recorded as `timed_out`
  with exit code `124`. A hook that ignores `SIGTERM`, or that forks a child
  holding its output pipes, can outlive that signal — write hooks that terminate
  on it.
- stdout, stderr, the exit code and the duration are captured, redacted and
  logged — including whatever a timed-out hook printed before it was killed.
  Streams are truncated to 4000 characters each.
- **A callback failure never rewrites the run's own result.** It is reported
  loudly and the VibeCoder outcome stands.
- A malformed `callbacks` block fails the config load rather than leaving a hook
  that silently never runs.

### What a hook receives

The environment is **cleared** before it is populated: only `PATH`, `HOME`,
`LANG`, `TZ`, `TMPDIR` and the proxy variables are inherited from the process
that spawns the hook (the worker for run and cycle hooks, the host launcher for
the `host_failure` hook), so no credential crosses into a callback. The proxy
variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and their lower-case forms)
are passed through as the spawning process holds them: for a run or cycle hook
they name the egress proxy, while the `host_failure` hook gets the host
launcher's own, usually none. A value containing `@` is dropped, since its
userinfo could hold a credential. Transcript **contents** are never exported —
only the path, and reading it is the callback author's decision.

`VIBECODER_CALLBACK_CONTEXT` names a versioned JSON document written for that
invocation and removed after it exits:

```json
{
  "schemaVersion": 2,
  "event": "success",
  "runId": "vibe-mtk92vcu-ebcc11",
  "result": "success",
  "repository": "owner/repo",
  "issueNumber": 806,
  "host": "worker-1",
  "workerName": "fleet-a",
  "mode": "work-on",
  "provider": "claude",
  "sessionId": "…",
  "sessionLogPath": "/home/vibe/logs/agent-….log",
  "startedAt": "2026-09-02T01:00:00.000Z",
  "finishedAt": "2026-09-02T01:31:12.000Z",
  "durationSeconds": 1872,
  "exitCode": 0,
  "telemetry": {
    "inputTokens": 1200,
    "outputTokens": 340,
    "cacheCreationTokens": 90,
    "cacheReadTokens": 20,
    "estimatedCostUsd": 0.42,
    "turns": 34,
    "model": "claude-opus-4-6"
  },
  "outcome": {
    "kind": "pr",
    "prNumber": 806,
    "phase": "completion"
  },
  "graft": {
    "enabled": true,
    "status": "ok",
    "buildSeconds": 12.5,
    "bundleChars": 4096,
    "nodeCount": 820,
    "callEdgeCount": 1204,
    "queries": 7
  }
}
```

The same facts are exported as scalars, one variable each:
`VIBECODER_CALLBACK_SCHEMA_VERSION`, `VIBECODER_CALLBACK_EVENT`,
`VIBECODER_CALLBACK_CONTEXT`, `VIBECODER_RUN_ID`, `VIBECODER_RESULT`,
`VIBECODER_REPOSITORY`, `VIBECODER_ISSUE_NUMBER`, `VIBECODER_HOST`,
`VIBECODER_WORKER_NAME`, `VIBECODER_MODE`, `VIBECODER_PROVIDER`,
`VIBECODER_SESSION_ID`, `VIBECODER_SESSION_LOG_PATH`,
`VIBECODER_SESSION_LOG_ABSENT_REASON`, `VIBECODER_STARTED_AT`,
`VIBECODER_FINISHED_AT`, `VIBECODER_DURATION_SECONDS`, `VIBECODER_EXIT_CODE`,
`VIBECODER_INPUT_TOKENS`, `VIBECODER_OUTPUT_TOKENS`,
`VIBECODER_CACHE_CREATION_TOKENS`, `VIBECODER_CACHE_READ_TOKENS`,
`VIBECODER_ESTIMATED_COST_USD`, `VIBECODER_TURNS`, `VIBECODER_MODEL`,
`VIBECODER_EFFORT`, `VIBECODER_TELEMETRY_ABSENT_REASON`,
`VIBECODER_OUTCOME_KIND`, `VIBECODER_OUTCOME_CATEGORY`,
`VIBECODER_OUTCOME_PHASE`, `VIBECODER_OUTCOME_FAILURE_CLASS`,
`VIBECODER_PR_NUMBER`, `VIBECODER_GRAFT_ENABLED`, `VIBECODER_GRAFT_STATUS`,
`VIBECODER_GRAFT_BUILD_SECONDS`, `VIBECODER_GRAFT_BUNDLE_CHARS`,
`VIBECODER_GRAFT_NODE_COUNT`, `VIBECODER_GRAFT_CALL_EDGE_COUNT`,
`VIBECODER_GRAFT_QUERIES`, `VIBECODER_CODEGRAPH_ENABLED`,
`VIBECODER_CODEGRAPH_STATUS`, `VIBECODER_CODEGRAPH_INDEX_SECONDS`,
`VIBECODER_CODEGRAPH_NODE_COUNT`, `VIBECODER_CODEGRAPH_RELATIONSHIP_COUNT`,
`VIBECODER_CODEGRAPH_QUERIES`, `VIBECODER_RTK_ENABLED`, `VIBECODER_RTK_STATUS`,
`VIBECODER_RTK_SAVED_TOKENS`. A cycle hook also receives
`VIBECODER_ISSUES_SCANNED`, `VIBECODER_CLAIMS_ATTEMPTED`,
`VIBECODER_CLAIMS_TAKEN` and `VIBECODER_CYCLE_END_REASON`.

The `graft` block (Issue #2104) is on **every** run context: `graft.enabled` and
`graft.status` (`ok`, `failed` or `off`) always, and the four figures only when
the collection reached them. A host that never switched Graft on reports
`{ "enabled": false, "status": "off" }` rather than omitting the block — see
[Post-Run Callbacks](CALLBACKS.md#what-a-hook-receives).

Every run context has either `telemetry` or `telemetryAbsentReason`, and either
`sessionLogPath` or `sessionLogAbsentReason` — never neither. Other optional
facts the run could not supply — no provider, no session — are **omitted** from
both the document and the environment rather than emitted empty, so a hook can
test for presence truthfully. `result` and `exitCode` are unchanged.

## 🔄 Session Resume

Session resume enables CLI-level session continuity — across the phases of one
issue, and across the successive issues of a **stream**. When enabled,
subsequent phases (e.g. clarification → planning → implementation) resume the
same Claude session rather than starting fresh, and the conversation itself
belongs to the stream rather than to the issue. This preserves context learnt
earlier, reducing redundant token usage and improving coherence.

**Configuration:**

| Setting               | Config Key              | Default | Description                                                              |
| --------------------- | ----------------------- | ------- | ------------------------------------------------------------------------ |
| Enable session resume | `enable_session_resume` | `true`  | Per-stream conversations, the stream locks, and the per-issue compaction |

```json
{
  "enable_session_resume": false
}
```

### The stream model

A **stream** is the unit that owns one agent conversation per provider
(`worker/deno/lib/stream_identity.ts`):

- **One stream per (repository, milestone)**, plus **one blank stream per
  repository** holding that repository's issues with no milestone.
- The repository is always part of the stream identity, so **two repositories
  never share a conversation**, even when they use the same milestone title. A
  milestone key also carries the first 8 hex of a SHA-256 of the raw title, so
  two titles that slug alike cannot silently merge into one conversation.
- **Implementation and planning runs join the stream**; idle-task, grill-me,
  question, PR-feedback and CI-fix runs each keep a per-issue session and touch
  no stream record. That split is one exhaustive table — `STREAM_JOIN_POLICY` in
  `worker/deno/lib/stream_session.ts` — so a run kind added later cannot join a
  stream by omission.
- **Two locks, never both on one issue.** A milestone issue takes the
  **fleet-wide** stream lock: a claim is refused as `stream_busy` while another
  open issue of that milestone is live anywhere in the fleet. A blank-stream
  issue takes the **per-host** lock instead — an in-process registry keyed by
  `streamKey`, so one non-milestone issue per repository per host, with no `gh`
  call and no cross-host coordination. Both are skips, not failures.
- **Affinity with a five-minute grace.** The conversation lives on one host's
  disk, so the host that ran a stream last records itself as the holder on the
  milestone's tracking issue. Another host defers that stream's eligible issue
  for `STREAM_AFFINITY_GRACE_SECONDS` (300 s) from its own first sighting; after
  the grace the first host to scan claims it and becomes the new holder. The
  head start also ends `STREAM_HOLDER_HEAD_START_SECONDS` (900 s) after the
  holding run **finished**, by the marker's own stamp — the one clock an hourly
  relaunch does not reset. Hosts are told apart by the persisted install id, not
  the per-launch container hostname. Affinity is an optimisation, never a lock.
- **Compaction before each new issue.** A resumed conversation has carried every
  issue of the stream so far, so it is compacted before the issue's first phase
  — see
  [Compaction behaviour by provider](MODEL-AND-CACHING.md#compaction-behaviour-by-provider).
- **Milestone-close housekeeping.** When a milestone closes, every host sweeps
  its worktrees, its local branches and that stream's session record. The sweep
  runs **regardless of this flag**: with resume off there is simply no stream
  session on disk to remove, and the worktree and branch halves still run.

```mermaid
flowchart LR
    subgraph RA["Repository A"]
      MA1["Stream: milestone #100"]
      MA2["Stream: milestone #200"]
      BA["Blank stream (no milestone)"]
    end
    subgraph RB["Repository B"]
      MB1["Stream: milestone #100<br/>(same title, separate conversation)"]
      BB["Blank stream (no milestone)"]
    end
    MA1 --- CA1["one conversation per provider"]
    MA2 --- CA2["one conversation per provider"]
    BA --- CA3["one conversation per provider"]
    MB1 --- CB1["one conversation per provider"]
    BB --- CB2["one conversation per provider"]
    style MA1 fill:#2d6a4f,stroke:#1b4332,color:#fff
    style MB1 fill:#2d6a4f,stroke:#1b4332,color:#fff
```

**What the flag controls:**

- **On (default).** Implementation and planning runs join their stream's
  conversation and replay it with `--resume`; the fleet-wide milestone lock and
  the host-local blank lock both apply; stream affinity gives the holding host
  its five-minute head start; and a resumed conversation is compacted before
  each new issue.
- **Off (`enable_session_resume: false`).** Every run keeps a **per-issue**
  session, no stream record is read or written, **no stream lock** is taken (and
  the milestone lock's extra `gh issue list` never runs), no affinity deferral
  applies, and there is no stream conversation to compact. Milestone-close
  housekeeping still sweeps worktrees and branches, and picking up pushed WIP is
  unaffected — that never depended on this flag (Issue #220).

**How it works:**

1. An implementation or planning run resolves its **stream** and loads the
   session recorded there for the provider it is about to spawn. A run kind that
   does not join a stream instead generates a per-issue session ID combining the
   repository, issue number, and timestamp.
2. With no session to continue, Claude is invoked with `--session-id <id>` to
   start a new named session — which then becomes the stream's session.
3. With a session to continue — the stream's, or the issue's own checkpoint,
   which wins where it has one — Claude is invoked with `--resume`.
4. Each phase completion is recorded so the worker knows whether to start or
   resume, and the execute phase writes back the session the run ended on.

**When to turn it off:**

- Turn it off when every issue must start from a clean slate — a host debugging
  a context-sensitive failure, or one where the per-stream conversation would
  carry work you do not want inherited.
- Turning it off gives up the per-stream conversation, both stream locks and the
  per-issue compaction — the **What the flag controls** list in
  [The stream model](#the-stream-model) above. It does **not** turn off
  milestone-close housekeeping or pushed-WIP resume.

**Resume-on-reclaim:** a killed session (reboot, OOM, container death) resumes
instead of restarting from zero. **Picking up pushed WIP does not depend on
`enable_session_resume`** (Issue #220) — that flag gates only the CLI `--resume`
conversation replay and the periodic checkpoints:

- During the execute phase the worker makes a **WIP checkpoint** every ~10
  minutes — and once more at phase end — committing and pushing the agent's
  progress to the claim-locked issue branch (squashed on PR merge). Each
  checkpoint runs through the standard commit chokepoint, so the pre-commit
  secret gate, default-branch guard, and run-id trailer all apply. A deadline
  timeout preserves WIP the same way regardless of the flag.
- The session id, phase count, and branch are persisted to
  `${WORK_DIR}/.claude-sessions/resume/<owner>-<repo>-<issue>.json`.
- On every claim the worker asks the remote what already exists **for the issue
  number** —
  `git ls-remote --heads origin refs/heads/issue-<N>
  refs/heads/issue-<N>-*`,
  plus whatever branch the resume file names — and resumes the branch that
  carries commits beyond base with a tip inside the 24 h window. Where several
  qualify, the branch the resume file names wins, otherwise the most recently
  pushed; the rest are named in the log. Keying on the number rather than the
  title slug is what makes the contract survive a retitle: renaming an issue
  mid-flight used to orphan its WIP branch, because the next claim derived a
  different slug and started from scratch (#220).
- Every claim logs which branch it resumed, or that no prior branch existed.
- When a branch was resumed, the worker reads the handover file the interrupted
  run committed to it (`docs/archive/handover/issue-<N>.md`, Issue #769) and
  splices that content into the execute prompt, framed as a prior-run **status
  report** — untrusted repository prose, fenced, capped at 8,000 characters and
  counted against the context budget, never a directive that can redirect the
  run (Issue #771). This works on any fleet host and under any provider, so it
  does **not** depend on `enable_session_resume`; a branch with no handover file
  falls back to the generic "prior progress exists, review `git log`" note and
  still resumes.
- When session resume is enabled and a branch was resumed, the worker also
  passes `--resume` so the durable transcript replays the prior conversation.
  That replay is a same-host optimisation layered on top: the committed handover
  is the portable contract and is spliced either way.
- The resume file is deleted on successful PR creation and on claim release, so
  deliberate outcomes always start the next attempt clean. The one exception is
  a release whose run **preserved WIP** on the issue branch (a deadline timeout
  with a dirty tree): the commit is the durable work and the resume file is the
  pointer to it, so it is kept for the next claim.
- The **conversation** itself is keyed by stream, not by issue (Issue #2332).
  Its session id lives in a separate record,
  `${WORK_DIR}/.claude-sessions/resume/stream-<streamKey>.json`, holding one
  session per provider — a sub-issue that falls back to another provider opens
  that provider's own stream session and leaves the others untouched. Because
  the conversation outlives every issue that runs on it, the stream record has
  **no 24-hour window**, is **not** deleted at PR creation or claim release, and
  is never swept with the per-issue files. It is removed only by milestone-close
  housekeeping, or when a session proves unresumable and the stream is reset. No
  migration is involved: a pre-existing per-issue record keeps loading exactly
  as before, and a host with no stream record starts the stream fresh.
- **Implementation and planning runs join that conversation** (Issue #2333).
  With `enable_session_resume` on, the setup phase resolves the issue's stream,
  loads the session recorded for the provider it is about to spawn, and primes
  `--resume` on it; the execute phase writes back the session the run ended on,
  naming this host as the holder. So the second issue of a milestone continues
  where the first left off instead of starting empty, and a planning run
  continues the repository's blank-stream conversation. A **new milestone starts
  fresh at its first sub-issue** — the planning run's own conversation is never
  forked into the milestone it created.
- **Every other run kind keeps a per-issue session** and reads and writes no
  stream record at all: grill-me, question, idle-task, PR-feedback and CI-fix.
  That exclusion is one list — `STREAM_JOIN_POLICY` in
  `worker/deno/lib/stream_session.ts` — and it is exhaustive by type, so a run
  kind added later cannot join a stream by omission.
- The issue's **own** checkpoint still wins where it has one: a re-claim that
  resumed a WIP branch replays that branch's interrupted conversation, which is
  closer to the work than the stream's, and leaves the stream record alone.
- A stream record naming a session this provider cannot resume is **reset**,
  never fatal: the dead entry is dropped, a fresh session opens in its place,
  and the run logs `stream session reset: <reason>` before continuing. Every run
  logs one line naming what it joined —
  `stream <label> session <id> (resumed|new|reset)`.
- **A resumed conversation is compacted before the issue's first phase** (Issue
  #2337), because it has carried every issue of the stream so far and left alone
  it is the _next_ issue that fills the context window. Claude and DeepSeek —
  one CLI, so one lever — send `/compact` as the prompt of a `--resume` print
  run, then **verify** it in the session's transcript under `CLAUDE_CONFIG_DIR`:
  the transcript is append-only, so a working `/compact` grows the file and adds
  a `compact_boundary` record. A new boundary means it worked, and the run logs
  `compaction: /compact` (Issue #4116). Anything short of that proof — no new
  boundary, a non-zero `/compact` run, a transcript that cannot be read, a spawn
  that failed — starts the issue on a **new session** instead of resuming the
  uncompacted one, logged as `compaction: fresh session`; the stream carries on
  from that conversation. (The earlier fallback, `--autocompact 100000`, set the
  CLI's compaction trigger below the size of the issue prompt itself, so runs
  aborted with "Autocompact is thrashing".) A `new` or `reset` stream session
  has no conversation to compact and logs
  `compaction skipped: new stream session` without spending a CLI call, and
  Codex and Gemini expose no compaction control at all, so they carry the full
  transcript and log `compaction unavailable` naming the provider. Every run
  logs **exactly one** compaction line, and no compaction outcome can fail an
  issue.
- **One run per milestone stream at a time, fleet-wide** (Issue #2334). With the
  flag on, a claim on a milestone issue first asks whether any **other open**
  issue of that milestone is live — a heartbeat that beat inside the live
  window, or a `CLAIM_LOCK` posted in the last minute, from a fleet account. If
  one is, the claim is refused as `stream_busy` before the assignee and the
  claim comment are written, and the worker logs
  `stream busy: <stream> held by #<issue> on <host>`. It is a **skip, not a
  failure**: no `failed-once` label, no churn record and no cooldown beyond the
  normal scan interval, so the issue is claimed on a later scan once the
  holder's heartbeat goes stale. Blank-stream issues (no milestone) own no
  shared conversation and are never checked, and with `enable_session_resume`
  off the check — and its one extra `gh issue list` — never runs at all.
- **…except `top-priority` and `work-on`, which share a busy stream** (Issue
  #2530). Those two tiers are what a human has asked for now, so a busy stream
  does not hold them up: the claim proceeds and the worker logs
  `stream shared: <stream> held by #<issue> on <host> — claiming into a
  per-issue session (Issue #2527)`.
  Such a run keeps its **own per-issue conversation** — it joins no stream
  session, compacts no one else's transcript, and writes back neither the stream
  record nor the `vibe-stream-holder` marker — so the stream's shared
  conversation still carries one run at a time, and the host holding it is left
  undisturbed. The affinity head start (Issue #2336) is skipped with the wait,
  because a second holder has no conversation to take over. Each host still
  takes one issue per `(repo, milestone)` at a time (the host-local in-flight
  registry is unchanged), so in-stream parallelism is bounded by the number of
  hosts. `low-priority` and `idle-task` issues are unaffected and still wait for
  the stream. This lifts the **claim-time** lock only: discovery's fleet-wide
  milestone-occupancy filter still drops such a candidate earlier, and is
  relaxed for these two tiers by Issue #2532.
- **One non-milestone issue per repository per host** (Issue #2335). The blank
  stream has no fleet-wide conversation to collide in — each host keeps its
  **own** blank conversation per repository — so it is locked **host-locally**
  instead: an in-process registry, keyed by the conversation's own `streamKey`,
  that a slot takes when it claims a non-milestone issue and gives back when the
  run ends, on every terminal path (success, skip, failure, throw, timeout,
  kill). A sibling slot finding the stream held logs
  `stream busy: <stream> held by slot <slot> on #<issue>` and takes the next
  eligible issue rather than idling the scan. The refused issue leaves that
  slot's scan only while the stream stays busy: the exclusion lifts the moment
  the holder releases, so the issue is claimable on the very next scan. The lock
  consults **no GitHub state and makes no `gh` call**, so two hosts run that
  repository's non-milestone issues in parallel, each with its own conversation
  — which is correct, because they are two conversations. The two locks never
  both apply to one issue: a milestone issue takes no host-local hold, and a
  blank-stream issue skips the fleet-wide check entirely. With
  `enable_session_resume` off there is no shared conversation, so no host-local
  lock is taken.

  ```mermaid
  flowchart TD
      A["Slot claims an issue"] --> B{"enable_session_resume?"}
      B -- off --> R["Claim — no stream lock"]
      B -- on --> C{"Has a milestone?"}
      C -- yes --> D["Fleet-wide check<br/>(one gh issue list)"]
      D -- "sibling live" --> E["stream_busy — retry on a later scan"]
      D -- free --> R
      C -- "no (blank stream)" --> F{"Held by a sibling slot<br/>on this host?"}
      F -- yes --> G["stream busy: … held by slot …<br/>skip, take the next eligible issue"]
      F -- no --> H["Take the host-local hold"] --> R
      R --> I["Run ends — release in finally"]
      style D fill:#2d6a4f,stroke:#1b4332,color:#fff
      style F fill:#1d3557,stroke:#14213d,color:#fff
  ```

- **The host holding a stream gets its next issue first** (Issue #2336). The
  conversation lives on one host's disk, so when a stream run finishes it
  records itself as the holder — a hidden
  `<!-- vibe-stream-holder stream=<streamKey> host=<machineId> at=<epoch> -->`
  marker on the milestone's **tracking issue**, the planning issue named by the
  milestone title's `#<N>` head. The marker is rewritten in place on every run,
  so a stream keeps exactly one live marker however long it lasts. A host that
  is **not** the recorded holder defers that stream's eligible issue for
  `STREAM_AFFINITY_GRACE_SECONDS` (300 s — between two and three scans at the
  120 s default), measured from its own first sighting of the issue, and logs
  the countdown once as
  `stream affinity: deferring <stream> to <host> (<n>s left)`. After the grace
  the first other host to scan claims it, logs
  `stream session reset: affinity grace expired` and becomes the new holder. The
  first-sighting clock is per process, and a deferral puts the issue on cooldown
  for the rest of that process, so on a fleet that relaunches hourly it can
  never run out by itself: every host logged `300s left` for 23 hours on
  2026-09-18/19 and no milestone issue was claimed. The head start therefore
  **also** ends `STREAM_HOLDER_HEAD_START_SECONDS` (900 s) after the holder's
  run finished, read from the marker's `at=` stamp, which no restart resets; a
  stamp in the future is clock skew and shortens nothing. "This host" means the
  same **install** — the uuid persisted beside the transcript in the work
  directory (`machine_id.ts`) — not the container hostname, which is
  `vibe-coder-<random>` and new on every launch. As with the stream lock this is
  a **skip, not a failure** (`stream_affinity`), and it never applies where
  there is nothing to hold: no marker recorded, the holder being this host, a
  milestone with no resolvable tracking issue, or a blank-stream issue. Affinity
  is an optimisation, never a lock — a `gh` failure is logged and the claim
  proceeds.

  ```mermaid
  sequenceDiagram
      participant A as Host A (holder)
      participant GH as Tracking issue #N
      participant B as Host B
      A->>GH: run ends → write vibe-stream-holder host=A
      B->>GH: scan → read holder
      GH-->>B: host=A
      B--xB: defer (300s head start)
      alt A returns inside the grace
          A->>GH: read holder = A → claim, resume the conversation
      else A stays silent
          B->>B: grace expired → claim, start the stream afresh
          B->>GH: rewrite vibe-stream-holder host=B
      end
  ```

- A branch carrying **only** WIP markers does not become a PR: when a claim
  resumed a checkpoint and added no commit of its own, the completion phase
  refuses to raise a half-done PR from parked work and the issue returns to the
  queue for a claim that can advance it.
- Stale-workdir housekeeping pushes any unpushed branches before deleting a
  stale clone, and keeps the clone (with a loud warning) if the push fails.
- The durable transcript store (`${WORK_DIR}/.claude-config`) participates in
  the session sweeper's age/size caps so it cannot grow unbounded.

> **📝 Note:** Session resume is independent of
> [session compaction](#-session-compaction) — resume controls conversation
> continuity (within an issue, and across the issues of a stream), while
> compaction manages the on-disk session store size.

**Reference:** `worker/deno/lib/session_resume.ts` (implementation),
`worker/deno/lib/issue_branch_resume.ts` (issue-number branch lookup),
`worker/deno/lib/stream_session.ts` (which run kinds join a stream, and how),
`worker/deno/lib/stream_lock.ts` (the fleet-wide milestone lock and the
host-local blank-stream lock), `worker/deno/lib/stream_holder.ts` (the holder
marker and its head start), `worker/deno/lib/config_defaults.ts` (default
value).

## 📦 Session Compaction

The worker maintains per-repository session state (the `.claude/` directory)
that persists between invocations. Over time, this session store grows and needs
periodic cleanup. Session compaction provides a progressive strategy to keep the
store within size and age limits.

**Configuration:**

| Setting                  | Config Key               | Default            | Description                                                          |
| ------------------------ | ------------------------ | ------------------ | -------------------------------------------------------------------- |
| Max session size (bytes) | `max_session_size_bytes` | `52428800` (50 MB) | Maximum session store size per repository before compaction triggers |
| Max session age (days)   | `max_session_age_days`   | `7`                | Maximum age for session files before cleanup                         |

```json
{
  "max_session_size_bytes": 52428800,
  "max_session_age_days": 7
}
```

**Compaction levels:**

The compaction strategy escalates progressively until the session store is
within the configured size limit:

| Level      | Action                                                                                | When Used                                   |
| ---------- | ------------------------------------------------------------------------------------- | ------------------------------------------- |
| `none`     | No action needed                                                                      | Store is within limits                      |
| `soft`     | Remove cache directories (tmp, temp, cache, .cache, .tmp, tool-outputs, intermediate) | First attempt when store exceeds size limit |
| `moderate` | Remove cache + old files beyond age threshold + trim oldest files by size             | Soft compaction was insufficient            |
| `hard`     | Delete entire session directory and start fresh                                       | Moderate compaction was insufficient        |

**How it works:**

1. Before each invocation, the worker measures the session store size.
2. If the store exceeds `max_session_size_bytes`, compaction escalates through
   the levels above until the store is within limits.
3. Files older than `max_session_age_days` are removed during moderate
   compaction regardless of size.
4. Each milestone maintains its own session (isolated from other milestones and
   the default branch).

**Tuning guidance:**

- **Increase `max_session_size_bytes`** if you have ample disk space and want to
  preserve more session history (improves context carryover).
- **Decrease `max_session_size_bytes`** on disk-constrained workers to free
  space more aggressively.
- **Decrease `max_session_age_days`** if your issues are short-lived and old
  session data is unlikely to be useful.

**Reference:** `worker/deno/lib/session_compaction.ts` (implementation),
`worker/deno/lib/config_defaults.ts` (default values).

## 📊 Context Budget Monitoring

Context budget monitoring tracks how much of Claude's context window is consumed
before each invocation. This helps operators identify when prompts are
approaching the context limit — which can cause truncation, degraded
performance, or failures.

**Configuration:**

| Setting            | Config Key                       | Default | Description                                                                                 |
| ------------------ | -------------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| Warning threshold  | `context_budget_warning_percent` | `50`    | Usage percentage that triggers a warning in the budget log                                  |
| Error threshold    | `context_budget_error_percent`   | `80`    | Usage percentage that triggers an error in the budget log                                   |
| Blocking threshold | `context_budget_block_percent`   | `95`    | Hard ceiling — the execution phase trims history, retries, then hands the issue to planning |

```json
{
  "context_budget_warning_percent": 50,
  "context_budget_error_percent": 80,
  "context_budget_block_percent": 95
}
```

**How it works:**

1. Before each Claude invocation, the worker estimates the token count of each
   prompt component (issue body, comments, custom instructions, recent activity,
   etc.) using a characters-per-token heuristic (~4 characters per token).
2. The total is compared against the model's context window (1,000,000 tokens
   for Opus/Sonnet/Haiku — Haiku 5.5, Issue #3400 — or 200,000 for a Haiku 4.x
   id such as `claude-haiku-4-5`).
3. If usage exceeds the warning threshold, a warning is logged. If it exceeds
   the error threshold, an error is logged.
4. If usage reaches `context_budget_block_percent`, the check fails closed: the
   execution phase stops **before** the billed Claude invocation. It never hands
   the issue to a human (Issue #4298). It rebuilds the prompt with the comment
   history (and, on the CLI path, the CI log and recent activity) trimmed and
   checks again. A prompt that still does not fit goes to planning through the
   `vibe-needs-planning` hand-off, which splits the issue into sub-issues; when
   planning cannot take it, the run fails and the issue is retried on the normal
   `failed-once` ladder. Warning and error thresholds remain observational —
   only the blocking threshold stops work.
5. Budget entries are written to a daily JSON log file for operational
   visibility.

**Budget log integration:**

The budget log records each invocation's token breakdown, enabling operators to:

- Identify which prompt components consume the most context (e.g., large issue
  bodies, many comments).
- Track usage trends over time via the daily aggregation
  (`aggregateBudgetStats()`).
- Correlate high usage with failures or degraded output quality.

**Tuning guidance:**

- **Lower `context_budget_warning_percent`** (e.g., to `40`) for early
  visibility on repos with large issues or many comments.
- **Raise `context_budget_error_percent`** (e.g., to `90`) if you are
  comfortable operating closer to the context limit.
- **Set `context_budget_block_percent` to `0`** to disable the hard ceiling and
  restore warn-only behaviour. Raising it only defers the truncation — an issue
  that reaches 95% of the window will not converge by retrying, which is why the
  worker sends it to planning.
- The monitoring is lightweight (< 10 ms overhead). The warning and error
  thresholds are observational; the blocking threshold is the only one that
  stops a phase.

**Reference:** `worker/deno/lib/context_budget.ts` (implementation),
`worker/deno/lib/config_defaults.ts` (default values).

## 👤 Authorised Commenters

> **🔒 Security-First Default:** Trusted authors — write collaborators minus the
> Vibe Coder logins and bots — can trigger PR feedback fixes. So can the Vibe
> Coders and the `authorized_commenters` bots, whose reviews and test results
> are input the worker acts on but who may **never** raise, label or schedule
> work — except that adding the `idle-task` label is honoured. See
> [Two axes of trust](#two-axes-of-trust).

To add bot accounts to the authorised commenters list, use one of these methods:

**During setup:**

```bash
VIBE_ALLOWED_AUTHORS=user1,user2,user3 \
VIBE_INCLUDE_BOT_COMMENTERS=true \
./setup.sh
```

**Via config file (directly):**

```json
{
  "authorized_commenters": ["myuser", "github-copilot[bot]", "cursor[bot]"]
}
```

## 🤖 Bot Accounts

Common bot accounts you may want to add (only add those you actively use):

| Bot Account           | Service        | Description                |
| --------------------- | -------------- | -------------------------- |
| `github-copilot[bot]` | GitHub Copilot | AI code review suggestions |
| `copilot[bot]`        | GitHub Copilot | Alternative account format |
| `cursor-bugbot`       | Cursor IDE     | AI-powered code review     |
| `cursor[bot]`         | Cursor IDE     | Alternative account format |

> **🔒 Security Note:** Bot accounts can trigger code changes without human
> approval. See [SECURITY.md](../SECURITY.md#-bot-account-security-issue-36) for
> detailed security implications.

## 🤖 Trusted Review Bots

The `trusted_review_bots` field lists GitHub bot accounts whose **PR review
comments** (line-level comments on `/pulls/{n}/comments`) are treated as
authoritative without requiring a thumbs-up reaction or membership in
`authorized_commenters`.

**Scope:** This list applies **only** to PR review comments. Issue comments
(top-level discussion on issues or PRs) still require a thumbs-up reaction or
membership in `authorized_commenters`. The narrower scope reflects the fact that
automated review tools post structured, line-anchored findings rather than
free-form discussion.

**Precedence:**

1. `TRUSTED_REVIEW_BOTS` environment variable (comma-separated).
2. `trusted_review_bots` array in `.config.json`.
3. Built-in default list.

**Default list:**

- `github-code-quality[bot]`
- `coderabbitai[bot]`
- `sonarcloud[bot]`
- `deepsource-io[bot]`
- `codeclimate[bot]`

**Example override:**

```json
{
  "trusted_review_bots": [
    "github-code-quality[bot]",
    "coderabbitai[bot]",
    "my-custom-linter[bot]"
  ]
}
```

**Validation:** The configuration validator emits a warning when the list
contains more than 20 entries, or when an entry does not look like a bot account
(no `[bot]` suffix and not in the known-bot allowlist of `dependabot`,
`renovate`, `github-actions`). Auto-trusting a human account would bypass the
thumbs-up gate — use `authorized_commenters` for human reviewers instead.

## 🤝 Fleet PR Authors (fleet-aware PR maintenance)

The `fleet_pr_authors` field lets a worker host **maintain PRs raised by sibling
fleet hosts**, not just its own. The fleet runs across machines, each
authenticated as a different GitHub account (for example `Vibecoderbot` on one
host and `stsvcbot` on another). PR feedback and CI-fix maintenance are
otherwise scoped per-host by PR author (`gh pr list --author <login>`), so a
milestone PR raised by a sibling host that is busy elsewhere — or down — would
never get its blocking CI failure fixed by any peer, and human "please fix"
comments would land on a PR no running worker is scanning.

List the **other** fleet logins here; the host's own `github_user` is always
covered implicitly. The default `[]` preserves the prior single-author behaviour
exactly.

**This is also the scheduling list.** `github_user` + `fleet_pr_authors` +
`service_accounts` — resolved by `resolveFleetMaintenanceAuthorSet` — is the set
that decides whether a work stream is already occupied, so only a Vibe Coder's
assignment can make the worker stand off an issue. `allowed_authors` is a
permission list and never answers that question; see
[Which list governs scheduling, and which governs permission](#which-list-governs-scheduling-and-which-governs-permission).

**Scope:** Applies to every PR-maintenance scan — PR-feedback discovery
(`findPrCommentsToFix`), CI-fix discovery (`findFailedCiChecks`), spelling
failures (`findFailedPrChecks`), auto-merge (`ensureAutoMergeOnOpenPrs`) and the
CI nudge (`findPrsNeedingCiNudge`). Since all five resolve their author set
through `resolveFleetMaintenanceAuthorSet` — `github_user` + `fleet_pr_authors`,
the accounts the fleet actually operates — so every fleet-authored PR is
maintained by some host while a trusted human's PR is left alone. Cross-fleet
pickup is collision-tolerant — concurrent PR-feedback handling already
de-duplicates via the shared `eyes` reaction, and a duplicated CI-fix push is
rejected by git as a non-fast-forward (the loser simply retries), bounded by the
existing per-check retry cap.

**Precedence:**

1. `FLEET_PR_AUTHORS` environment variable (comma-separated).
2. `fleet_pr_authors` array in `.config.json`.
3. Empty list (own author only).

**Example (the `Vibecoderbot` host listing its `stsvcbot` sibling):**

```json
{
  "github_user": "Vibecoderbot",
  "fleet_pr_authors": ["stsvcbot"]
}
```

The `stsvcbot` host mirrors this with `"fleet_pr_authors": ["Vibecoderbot"]`.

### Fleet PR authors feed the open-PR duplicate guard too

The open-PR duplicate guard that stops two fleet hosts raising duplicate PRs for
the same issue enumerates fleet accounts from the **union** of the host
`github_user`, `allowed_authors`, **and** `fleet_pr_authors`
(`resolveFleetAuthors` in `worker/deno/lib/fleet_authors.ts`). Before the guard
read `allowed_authors` only, so a sibling listed **solely** in
`fleet_pr_authors` was never queried and its open PRs were invisible to the
guard — the root cause of the duplicate documented in
[`DUPLICATE-PR-ROOT-CAUSE-3138.md`](DUPLICATE-PR-ROOT-CAUSE-3138.md).

At startup (and in `diagnose-repo`) the worker now validates this configuration
and emits `[fleet-config]` lines. The **effective author set is named on every
run** — `[fleet-config] effective-authors=<login>,<login>` — so the logins the
guards actually cover are visible without reading `.config.json`. Alongside it:
an **error** if the effective fleet set is empty. An empty `allowed_authors` is
no longer a finding: the array grants nothing, and fleet identity comes from
`service_accounts` / `fleet_pr_authors` (Issue #1066). Those fleet logins are
collaborators on the monitored repos — and are then **excluded** from the
directing set, which is the point: write access must not authorise a worker to
instruct itself.

### Service accounts are fleet PR authors too

`service_accounts` and `fleet_pr_authors` both name **fleet** logins, and a
service account is a fleet account by definition. They are not interchangeable
inputs, though — `service_accounts` is the identity guard's allowlist, while
`fleet_pr_authors` is what every PR guard resolves its author set from. A fleet
that listed its siblings under `service_accounts` **only** was therefore
uncoordinated by construction, and silently so: with `fleet_pr_authors` unset, a
sibling's open PR neither blocked a claim nor counted as already merged, because
the guards read it as some unrelated human's PR. That is how a host claimed an
issue three minutes after a sibling opened a PR for it and duplicated ten
minutes of work.

`loadConfig` closes the gap by resolving the two keys into **one effective
sibling list**: `config.fleetPrAuthors` is the deduplicated union of
`fleet_pr_authors` (or `FLEET_PR_AUTHORS`) and `service_accounts`. Configuring
either key — or both — now reaches every guard, and no consumer can see one key
without the other.

The trusted-author set that feeds those same downstream guards is
**collaborators minus exclusions**, not the local `allowed_authors` array (Issue
#1066). `service_accounts` and `fleet_pr_authors` are on both sides of that
picture: they union into the sibling list, and they are also stripped from the
collaborator set so a fleet login cannot authorise itself.

```mermaid
flowchart LR
    GCol["GitHub collaborators<br/>write / maintain / admin"] --> X
    Team["exclusion_team members"] --> X
    S["service_accounts + fleet_pr_authors<br/>+ host login"] --> X
    X["collaborators minus exclusions"] --> T["Axis 1: may direct work<br/>(+ axis 2 with the known list)"]
    T --> U
    F["fleet_pr_authors<br/>(or FLEET_PR_AUTHORS)"] --> U
    S --> U
    U["loadConfig union<br/>config.fleetPrAuthors"] --> Gds["Open-PR claim block<br/>merged-PR gate · duplicate guard<br/>PR maintenance"]
    S --> I["Identity guard<br/>(unchanged)"]
    style X fill:#2d6a4f,stroke:#1b4332,color:#fff
    style U fill:#2d6a4f,stroke:#1b4332,color:#fff
```

Listing a sibling in both keys is harmless — the union deduplicates
case-insensitively — and `service_accounts` keeps its own meaning for the
identity guard.

That direction is one-way. Listing a fleet login in `allowed_authors` keeps the
duplicate guard sighted; it does **not** follow that a login in
`allowed_authors` may have its PRs maintained. Maintenance comes from
`fleet_pr_authors` alone — see [`HUMAN-PR-POLICY.md`](HUMAN-PR-POLICY.md).

### Defer to a PR, or act on it?

`getBlockingPRForIssue` defers a `work-on` issue behind an open PR the fleet
**operates** — `github_user` + `fleet_pr_authors` — because the worker must not
run a second PR into a work stream it already has open. The maintenance scans
answer a different question: _may I claim this PR, push to it, comment on it,
merge it?_

- **** widened the scans to the blocking set, which fixed a fleet PR stranded
  with no host maintaining it (`private-repo-21`) …
- **** exposed the cost: the scans then adopted a trusted **human's** PR
  uninvited (`TitlePage/tp-web-react`) — claimed it, pushed to it, and commented
  on it.
- **/** split the two. Every scan that acts on a PR now resolves
  `resolveFleetMaintenanceAuthorSet` (host + `fleet_pr_authors`), so a human's
  login never reaches `gh pr list --author`.
- **** finished the job on the issue side: the blocking guard resolves the same
  push-capable set, so a human's open PR no longer defers issue pickup at all.
  One unrelated human PR used to park a repo's entire `work-on` queue — and,
  after, stamp `needs-human` on the blocked issue. The developer manages their
  own PR; the worker works the issues it was invited to, alongside them. The
  nudge-and-escalate path is retired.

The fleet's own open PRs still block repo-wide (one at a time per work stream).
A PR the worker cannot classify — an author never stamped, or an unresolved
push-capable set — stays on the blocking side as a fail-safe.

Regression tests in `worker/deno/tests/human_pr_never_blocks_test.ts`,
`worker/deno/tests/issue_query_test.ts`,
`worker/deno/tests/pr_maintenance_test.ts` and
`worker/deno/tests/pr_ci_nudge_scan_test.ts` cover the guard and the `--author`
arguments each scan passes to `gh`.

```mermaid
flowchart LR
    C["github_user + trusted authors<br/>(local arrays, or collaborators minus exclusions)<br/>+ fleet_pr_authors ∪ service_accounts"]
    C --> R["resolveFleetPrAuthorSet()<br/>defer-to"]
    C --> P["resolveFleetMaintenanceAuthorSet()<br/>push-capable"]
    R --> D["fetchOpenPRsForFleet<br/>(PR listing, dedup)"]
    P --> B["getBlockingPRForIssue<br/>(defers work-on issues)"]
    P --> M["PR maintenance scans<br/>comments · CI · spelling · auto-merge · nudge"]
    style R fill:#2d6a4f,stroke:#1b4332,color:#fff
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
```

The self-comparison stays narrow: a scan that skips the worker's **own**
comments and reviews still compares against `github_user` alone, so widening the
scan set never makes a host reply to a fleet sibling's comment unless that
comment passes the usual authorised-commenter / thumbs-up / trusted-bot check.

### Handing your own PR to the worker

You can still ask the worker to work on **your** PR — it just has to be asked.
Every scan additionally lists the open PRs authored by `allowed_authors` and
admits only those carrying an explicit invitation (the operator-facing version
of this, including how to revoke, is
[`HUMAN-PR-POLICY.md`](HUMAN-PR-POLICY.md)):

| Signal      | How to give it                                        | Checked by                                                                           |
| ----------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Label**   | Add `work-on` to the PR                               | The timeline adder must be a trusted human — label presence is not enough            |
| **Mention** | Comment or review the PR mentioning `@<worker-login>` | The commenter must be a trusted human; mentions in code blocks or quotes are ignored |

Details that matter in practice:

- A **fleet account is never an inviter.** Fleet logins appear in
  `allowed_authors` for PR dedup, so without that exclusion a worker could label
  its way onto your PR.
- **Revocation is immediate.** Remove the label and the PR leaves the scan set
  on the next pass — the verdict is re-derived every scan, with no stored state.
- **Every admission is logged**:
  `[pr-invitation] admitted repo=… prNumber=… author=… via=label|mention invitedBy=…`.
  A worker action on a human PR with no matching line is a wiring bug; an
  `invitedBy` outside `allowed_authors` means the trust check regressed.
- **Anything unclear is a refusal** — an unreadable listing, an unattributable
  label, or a mention inside a pasted log all leave the PR untouched.

### The author set is checked every iteration

Both sides resolve through `worker/deno/lib/fleet_authors.ts` — the blocking
guard through `resolveFleetPrAuthorSet()`, the scans through
`resolveFleetMaintenanceAuthorSet()` — so no module builds its own author list,
and `findOldestIssue` compares the two resolved sets once per iteration
(`compareFleetAuthorSets`). Two log lines make the invariant observable:

| Log line                      | When                                                                                   | Fields                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `fleet-author-set-divergence` | The sets differ by more than the expected `allowed_authors` delta (once per iteration) | `missing-from-maintenance`, `missing-from-blocking`            |
| `pr-blocks-work-on`           | An open PR defers `work-on` issues                                                     | `pr`, `author`, `base`, `blocked-issues`, `in-maintenance-set` |

Both are written unconditionally — no `ISSUE_FINDER_DEBUG` needed. The
divergence check is **observability, never a gate**: it warns and the iteration
continues.

Since the maintenance set deliberately omits `allowed_authors`, so the check is
**intent-aware**. The invariant it asserts is _the maintenance set is the
fleet-owned set minus the trusted humans, and nothing else_ — trusted humans are
declared as the expected delta and never warn. Two shapes still do:

- `missing-from-maintenance=<login>` — a `fleet_pr_authors` sibling no scan
  covers: a fleet PR that blocks work and nothing will fix, answer, or merge.
- `missing-from-blocking=<login>` — a login the worker pushes to that the
  duplicate guard cannot see.

Any occurrence of this warning is therefore a real hazard, not background noise.
A recurrence of the stall also appears as `in-maintenance-set=false` on a
blocking PR:

```text
[issue-finder] repo=owner/repo pr-blocks-work-on pr= author=stsvcbot base=main blocked-issues=, in-maintenance-set=false
```

## 📦 Per-Repository Configuration

You can configure repository-specific settings using the `repo_config` section
in `.config.json`. This is useful when different repositories have different
requirements.

Example configuration:

```json
{
  "allowed_author": "your-github-username",
  "repos": [
    "your-org/main-app",
    "your-org/large-project",
    "your-org/custom-tests",
    "your-org/needs-siblings",
    "your-org/ci-only"
  ],
  "repo_config": {
    "your-org/ci-only": {
      "skip_reviewer_request": true
    },
    "your-org/large-project": {
      "skip_quality_check": true,
      "custom_instructions": "Do NOT run worker/repos.sh as it takes too long. Run only the specific test case related to your changes."
    },
    "your-org/custom-tests": {
      "quality_command": "./run_tests.sh --unit-only",
      "custom_instructions": "Only run unit tests, not integration tests."
    },
    "your-org/needs-siblings": {
      "pre_setup_command": "./scripts/link-sibling-repos.sh",
      "custom_instructions": "This repo requires sibling repos for tests. The pre-setup script links them."
    },
    "your-org/private-repo-14": {
      "claude_model": "fable",
      "phase_model_overrides": { "issue": "fable" },
      "phase_effort_overrides": { "issue": "xhigh" }
    },
    "your-org/private-repo-18": {
      "claude_model": "sonnet",
      "phase_effort_overrides": { "issue": "medium", "planning": "high" }
    }
  }
}
```

### 💰 Per-repository model/effort routing

Model and effort routing is normally per-phase and fleet-wide. The `repo_config`
keys below let you tier spend per repository — a high-value repo gets the best
model regardless of cost, while a filler repo (worked on only when nothing else
is queued) avoids burning premium tokens.

| Key                              | Type   | Description                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude_model`                   | string | Per-repo base tier (alias such as `fable`/`sonnet`/`opus`, or a full model id) overriding the global base for every phase in this repo.                                                                                                                                                                                                   |
| `best_planning_model`            | string | Per-repo configured best planning model for degraded-model detection. Overrides the global `best_planning_model`; empty falls back to it.                                                                                                                                                                                                 |
| `phase_model_overrides`          | object | Per-repo per-phase model map (e.g. `{ "issue": "fable" }`). Same shape as the global `phase_model_overrides`.                                                                                                                                                                                                                             |
| `phase_effort_overrides`         | object | Per-repo per-phase effort map (e.g. `{ "issue": "xhigh" }`). Same shape as the global `phase_effort_overrides`.                                                                                                                                                                                                                           |
| `codex_model`                    | string | Per-repo base **Codex** model tier overriding the Codex phase defaults for every phase in this repo — the Codex counterpart of `claude_model`.                                                                                                                                                                                            |
| `codex_phase_model_overrides`    | object | Per-repo per-phase **Codex** model map (e.g. `{ "issue": "gpt-6-luna" }`). Same shape as the global `codex_phase_model_overrides`.                                                                                                                                                                                                        |
| `codex_phase_effort_overrides`   | object | Per-repo per-phase **Codex** effort map (e.g. `{ "issue": "medium" }`). Same shape as the global `codex_phase_effort_overrides`.                                                                                                                                                                                                          |
| `gemini_model`                   | string | Per-repo base **Gemini** model tier overriding the Gemini phase defaults for every phase in this repo — the Gemini counterpart of `claude_model`.                                                                                                                                                                                         |
| `gemini_phase_model_overrides`   | object | Per-repo per-phase **Gemini** model map (e.g. `{ "issue": "gemini-2.5-flash-lite" }`). Same shape as the global `gemini_phase_model_overrides`.                                                                                                                                                                                           |
| `deepseek_model`                 | string | Per-repo base **DeepSeek** model tier overriding the DeepSeek phase defaults for every phase in this repo — the DeepSeek counterpart of `claude_model`.                                                                                                                                                                                   |
| `deepseek_phase_model_overrides` | object | Per-repo per-phase **DeepSeek** model map (e.g. `{ "issue": "deepseek-flash" }`). Same shape as the global `deepseek_phase_model_overrides`.                                                                                                                                                                                              |
| `agent_provider`                 | string | Per-repo coding-agent provider pin (Issue #2048) — `claude`, `codex`, `gemini` or `deepseek`. Scopes the provider choice to this repo: it binds when an invocation carries no explicit provider of its own and wins over the global `agent_provider` and over `auto` ranking here. A set-but-unregistered id fails loudly at phase start. |

The Codex keys mirror the Claude ones step for step — including the caveat that
a per-repo `codex_model` base tier beats the built-in Codex phase defaults, so
it demotes the top-tier planning phases unless they are re-pinned in
`codex_phase_model_overrides`. The full Codex chain is documented in
[MODEL-AND-CACHING.md → Codex per-phase routing](MODEL-AND-CACHING.md#-codex-per-phase-routing).

The Gemini keys mirror the same chain for the model half only — the Gemini CLI
has no reasoning-effort option, so there is no `gemini_phase_effort_overrides`
and an effort requested for a Gemini phase produces one warning rather than a
flag. See
[MODEL-AND-CACHING.md → Gemini per-phase routing](MODEL-AND-CACHING.md#-gemini-per-phase-routing).

The resolution order (most specific wins) is documented in full in
[MODEL-AND-CACHING.md → Model/effort precedence](MODEL-AND-CACHING.md#%EF%B8%8F-modeleffort-precedence-chain).
In short: a phase-specific `CLAUDE_MODEL_<PHASE>` / `CLAUDE_EFFORT_<PHASE>` env
var (operator escape hatch) beats a per-repo phase override, which beats the
per-repo base `claude_model`, which beats the global config overrides, which
beat the built-in phase defaults. Overrides apply only while the worker is
processing that repo — switching repos restores the other repo's (or global)
routing, so a premium tier never leaks into a filler repo.

> **⚠️ A per-repo `claude_model` demotes the planning/grill-me top tier unless
> you re-pin them (audit F2/F3).** Because the per-repo base `claude_model`
> beats the built-in phase defaults, setting it to cheapen a filler repo's
> ordinary phases **also reroutes `planning` and `grill_me` off the top tier**
> (and setting it to `opus` or `fable` promotes the trivial Haiku phases —
> `spelling_fix`/`summarise`/ `health` — at ~5× their cost). The planning tier
> is the highest-leverage spend, so to keep it while demoting the base, re-pin
> the two planning-shaped phases in the same `repo_config` entry:
>
> ```jsonc
> "repo_config": {
>   "owner/filler-repo": {
>     "claude_model": "sonnet",                 // cheapen ordinary phases
>     "phase_model_overrides": {
>       "planning": "opus",                     // keep the top-tier plan escalation
>       "grill_me": "opus"
>     }
>   }
> }
> ```
>
> The interaction is internally consistent — the degraded-model detector reads
> the same precedence chain and does not false-flag the demotion — so this is a
> routing surprise to be aware of, not a bug. See
> [MODEL-AND-CACHING.md → Model/effort precedence](MODEL-AND-CACHING.md#%EF%B8%8F-modeleffort-precedence-chain)
> for the full chain, and / for the base-tier override docs and the
> per-repo-switch log line that surfaces each rerouted phase.

> **🛟 A per-repo `claude_model: "fable"` base tier is covered by the
> Fable-unavailable fallback too.** Whether a repo lands on Fable via the
> built-in top-tier phase defaults _or_ by pinning `claude_model: "fable"` (or
> `phase_model_overrides`) in its `repo_config`, the same resilience applies:
> while Fable 5 is globally unavailable the run automatically falls back to Opus
> 4.8, is flagged with the `degraded-model` label and a model-stats comment, and
> self-heals once Fable returns — config keeps pointing at Fable, the
> substitution is per-run, and there is no "Fable down" switch to set or clear.
> See
> [MODEL-AND-CACHING.md → Fable-unavailable auto-fallback + self-heal](MODEL-AND-CACHING.md#fable-unavailable-auto-fallback--self-heal).

> **Out of scope (possible follow-up):** per-issue overrides (e.g. a
> human-applied `premium` label bumping a single issue to the top tier).
> Per-repo granularity covers the current need.

### ⚖️ Per-repo `nice` rotation tier

The worker draws **new work** from its monitored repos in a fair rotation. The
optional per-repo `nice` integer biases that rotation, borrowing Unix-`nice`
semantics:

- **Lower runs sooner.** A repo with a smaller `nice` is considered before a
  repo with a larger one. This ordering is inverted on purpose — read `nice` as
  "how willing this repo is to step aside", exactly like the `nice(1)` command.
  **State it loudly to yourself when you set it: lower = worked first, higher =
  worked last.**
- **Default `0`.** A repo with no configured `nice` sits at the neutral tier —
  neither promoted nor demoted. A non-integer, non-finite, or wrong-type value
  is guarded down to `0` rather than propagated.
- **Operator-side only.** Like every other `repo_config` field, `nice` lives in
  the operator's `.config.json` — never in the target repository. There is no
  in-repo channel for it.
- **New-work selection only.** `nice` tiers the next-issue / label / planning
  **new-work** scans. It does **not** reorder Priority 1.x in-flight maintenance
  (PR feedback, CI fixes, revisions) — once a piece of work is in flight it is
  finished regardless of its repo's tier. A `nice > 0` repo's in-flight work is
  polled less often, though (the
  [poll cadence](#poll-cadence--poll-low-priority-repos-less-often-issue-3667),
  Issue #3667): later, never not at all.

Within a single tier the worker rotates fairly across repos, so a busy tier
never starves its peers.

> [!IMPORTANT]
> **The label tier outranks `nice` (Issue #1063).** `nice` is a tie-breaker
> **within** a priority band, never a band of its own. The label expresses
> urgency; `nice` shapes throughput between repos that are equally urgent. So
> the fleet-wide order is:
>
> 1. **Label tier first, across the whole fleet** — `top-priority` > `work-on` >
>    self-scheduled diagnostic > `low-priority` > `idle-task` (see
>    [README → Supported labels](../README.md#%EF%B8%8F-supported-labels)).
> 2. **`nice` orders repos within a label tier** — of two `top-priority` issues,
>    the one in the lower-`nice` repo is worked first.
> 3. Milestone priority and age break the remaining ties, unchanged.
>
> | candidate A                  | candidate B                  | winner                         |
> | ---------------------------- | ---------------------------- | ------------------------------ |
> | `top-priority` @ `nice: -15` | `work-on` @ `nice: -20`      | **A** — label tier first       |
> | `top-priority` @ `nice: -20` | `top-priority` @ `nice: -15` | **A** — `nice` within the tier |
> | `work-on` @ `nice: -20`      | `work-on` @ `nice: -15`      | **A** — `nice` within the tier |
> | `low-priority` @ `nice: -20` | `work-on` @ `nice: -15`      | **B** — label tier first       |
>
> Setting a repo to a very low `nice` therefore **cannot** starve another repo's
> `top-priority` work: no amount of routine backlog in a `nice: -20` repo delays
> a `top-priority` issue in a `nice: 0` one.

**Worked example.** Give a filler repo a high `nice` so its work is only picked
up when no lower-`nice` repo has work _of the same label tier_, and jump a
priority repo ahead of the default tier with a negative `nice`:

```json
{
  "repo_config": {
    "stSoftwareAU/private-repo-18": {
      "nice": 99
    },
    "stSoftwareAU/priority-repo": {
      "nice": -1
    }
  }
}
```

Here `stSoftwareAU/private-repo-18` (`nice: 99`) is picked up only when no
lower-`nice` repo has a candidate in the same label tier, while
`stSoftwareAU/priority-repo` (`nice: -1`) jumps ahead of every default-tier
(`nice: 0`) repo of that tier. Neither changes the label ordering: a
`top-priority` issue in the `nice: 99` repo is still worked before a `work-on`
issue in the `nice: -1` one.

You can confirm a repo's resolved tier without reading the config — the
[`check-repo-availability`](workflows/issue-processing.md#-issue-selection-priority)
command surfaces it in both its structured `data.nice` and a `[nice N]` suffix
on the human-readable message (the `AVAILABLE:` / `BUSY:` prefix is unchanged).

### ⚙️ Repository Configuration Options

| Option                                                 | Type    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pre_setup_command`                                    | string  | Command to run before Claude starts working (e.g., `./scripts/setup-env.sh`). See [Pre-Setup Command](#-pre-setup-command).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skip_quality_check`                                   | boolean | When `true`, skips running quality checks entirely for this repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `quality_command`                                      | string  | Custom command to run instead of `./quality.sh`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `custom_instructions`                                  | string  | Additional instructions to include in the Claude prompt for this repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `docker_image`                                         | string  | Docker image to run quality checks in (e.g., `node:20`, `eclipse-temurin:21`). See [Docker-Based Quality Checks](#-docker-based-quality-checks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `requires_screenshots`                                 | boolean | When `true`, always injects the screenshot retry notice into Claude's prompt. The Playwright MCP browser itself is handed to every run unless `skip_screenshot_check` is set (Issue #2925), so this is no longer needed to get the browser. Use for UI/frontend repositories. Overridden by `skip_screenshot_check: true` (Issue #1584).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `skip_screenshot_check`                                | boolean | When `true`, skips screenshot validation in PR completion **and** disables the Playwright MCP browser: no Chromium and no MCP server are started for this repository (Issue #1584). It wins over both screenshot triggers — `requires_screenshots: true` and the `needs-screenshot` label — and the override is logged at info level, naming the repository. Use for non-UI repositories to prevent false positives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `skip_security_fix_check`                              | boolean | When `true`, skips the security-fix patch-verification gate on PRs that close a `security`-labelled finding. The gate asserts against the branch diff that a test file is changed and that a test identifier named in the PR summary appears in that test diff, that the named test, run by the worker in a disposable checkout, passes at the head and fails with the merge-base versions of the changed non-test files restored (only Deno and Rust tests can be executed today, so a security fix whose cited test is in another language blocks as not checked), and additionally that the summary states the original trigger is closed with no trivial bypass. A diff that cannot be computed, or a discrimination run that cannot execute, blocks the PR rather than passing it. Opting out also skips the executed check. The same switch governs the gate's feedback loop: the evidence contract injected into a `security`-labelled issue's prompt, and the replay of a blocked verdict into the next attempt. See [Security-fix gate feedback](security-fix-gate-feedback.md). |
| `skip_mutation_check`, `mutation_check_budget_seconds` | —       | Retired by Issue #5095 and no longer read (the camelCase spellings `skipMutationCheck` and `mutationCheckBudgetSeconds` too). A config that still sets them loads and logs one warning naming the key; remove them. See [Diff-scoped mutation check (retired)](mutation-check.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `skip_coverage_carryover_check`                        | —       | Retired by Issue #5247 and no longer read (the camelCase spelling `skipCoverageCarryOverCheck` too): the coverage carry-over check was removed. A config that still sets it loads and logs one warning naming the key; remove it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `skip_auto_merge`                                      | boolean | When `true`, disables auto squash merge for this repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skip_reviewer_request`                                | boolean | When `true`, skips requesting PR reviewers for this repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `verbosity`                                            | string  | Verbosity level for this repository (`minimal`, `concise`, `standard`, `verbose`), applied to the `issue` phase. See [Verbosity Configuration](#-verbosity-configuration).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `nice`                                                 | integer | Per-repo rotation tier. **Lower runs sooner** (Unix-`nice` semantics); default `0`. Gates new-work selection only, and orders repos **within** a label tier — the label tier (`top-priority` > `work-on` > `low-priority` > `idle-task`) is decided first, fleet-wide, so `nice` never lets one repo's routine backlog outrank another's `top-priority` (Issue #1063). See [Per-repo `nice` rotation tier](#%EF%B8%8F-per-repo-nice-rotation-tier).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ciProviders`                                          | array   | Per-repo CI log providers consulted when a PR's CI fails, before invoking the `ci_fix` prompt. Each entry is `{ "provider": "<id>", "checkNamePattern"?: "<regex>", "jobPath"?: "<path>" }`; only `provider` is required. `jobPath` is passed through untouched — whether a provider needs one, and what shape it takes, is that provider's business. GitHub Actions is the built-in default and needs no entry; any other CI system registers its provider from a [private extension](PRIVATE-EXTENSIONS.md). Malformed entries are rejected with a named-field error at config load. See [Adding a CI log provider](EXTENDING.md#-adding-a-ci-log-provider).                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pre-flight`                                           | array   | Mandatory pre-flight commands run in the repo working tree immediately before the worker's automated commit, at the `assertSafeToCommit()` chokepoint, and again before the worker pushes commits it did not just make (Step 1b of `commitAndPushPending`, and the issue completion phase's first and retry pushes). The first non-zero exit **blocks both the commit and the push** — there is no override flag. The same commands also gate the agent's own `git push` through a per-run `pre-push` hook (see the section below). A missing / non-executable / unstartable command or a timeout is a block, never a pass. See [Pre-flight enforcement gate](#-pre-flight-enforcement-gate).                                                                                                                                                                                                                                                                                                                                                                                             |
| `ci_failure_labels`                                    | array   | Issue labels that mark a CI-failure report (e.g. `["develop-build-failure"]`). When an issue carries one, the worker parses the build reference from the issue body, fetches the **full** console log through the repo's configured CI log provider, and routes to the CI diagnosis-and-fix framing. Omit or leave empty to disable. See [CI-failure issue log fetch](ci-failure-issue-log-fetch.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ci_failure_job_path`                                  | string  | Fallback target handed to the CI log provider when a CI-failure issue body carries a build number but no `Build URL`. Used only when the repo's `ciProviders` entry names no `jobPath` of its own; opaque to core. See [CI-failure issue log fetch](ci-failure-issue-log-fetch.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `max_auto_fix_attempts`                                | integer | Per-repo auto-fix attempt cap, overriding the global `max_auto_fix_attempts`. Non-positive values fall back to the global setting. See [Auto-fix attempt cap](#-auto-fix-attempt-cap).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `blocking_pr_stall_threshold_seconds`                  | integer | Per-repo blocking-PR stall threshold, overriding the global `blocking_pr_stall_threshold_seconds`. Non-positive or non-integer values fall back to the global setting. See [Blocking-PR stall watchdog](#-blocking-pr-stall-watchdog).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `fleet_pr_slots`                                       | integer | Per-repo cap on the fleet's open PRs on this repository's default branch (Issue #2663), overriding the global `fleet_pr_slots`. Non-positive or non-integer values fall back to the global setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `completion_admission`                                 | object  | Opt-in shared implementation capacity (Issue #4942): `{"high": 4, "low": 2}` starts completion mode at four changes and resumes intake at two. Counts live claims and all authors' PRs, deduplicating claim-to-PR conversion. Integer `high > low >= 0` is required. Omitted preserves legacy admission. See [Completion-first admission](workflows/issue-processing.md#completion-first-admission-issue-4942) for shared policy, recovery and fleet rollout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `claude_model`                                         | string  | Per-repo base model tier overriding the global base for every phase. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `best_planning_model`                                  | string  | Per-repo configured best planning model for degraded-model detection. Overrides the global `best_planning_model`; empty falls back to it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `phase_model_overrides`                                | object  | Per-repo per-phase model overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `phase_effort_overrides`                               | object  | Per-repo per-phase effort overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `codex_model`                                          | string  | Per-repo base Codex model tier overriding the Codex phase defaults for every phase. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `codex_phase_model_overrides`                          | object  | Per-repo per-phase Codex model overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `codex_phase_effort_overrides`                         | object  | Per-repo per-phase Codex reasoning-effort overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `gemini_model`                                         | string  | Per-repo base Gemini model tier overriding the Gemini phase defaults for every phase. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `gemini_phase_model_overrides`                         | object  | Per-repo per-phase Gemini model overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `deepseek_model`                                       | string  | Per-repo base DeepSeek model tier overriding the DeepSeek phase defaults for every phase. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `deepseek_phase_model_overrides`                       | object  | Per-repo per-phase DeepSeek model overrides. See [Per-repository model/effort routing](#-per-repository-modeleffort-routing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `issue_executor_split`                                 | boolean | Per-repo issue-executor split, overriding the host-wide `issue_executor_split` for this repository. Set `false` here to opt one repository out of a host that enables it (the default since Issue #2812), or `true` to opt one repository in on a host that does not. Omitted, the host-wide value stands. Only the `issue` phase is affected. The per-host counters behind the [before/after check](MODEL-AND-CACHING.md#default-on-decision-criteria) do not separate repositories, so a per-repo opt-out blurs them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `issue_sub_agent_tier`                                 | string  | Per-repo model tier for the `issue`-phase executor sub-agent and the read-only explorer (Issue #3402; the reviewers are Opus at every tier), overriding the host-wide `issue_sub_agent_tier` for this repository. `"sonnet"` or `"haiku"` — see the host-wide key above for what each tier does. It is also the tier that repository's issue runs count under in the fleet summary's per-tier figures and record in the PR body's hidden `vibe-sub-agent-tier` marker (Issue #3403). Omitted, the host-wide value stands. An invalid value (a non-string, or any other string, e.g. `"opus"`) never stops the run: it is logged as a warning naming the key and value, and the host-wide value stands.                                                                                                                                                                                                                                                                                                                                                                                    |

**Use cases:**

- **Sibling repository dependencies**: Use `pre_setup_command` to set up
  symlinks to large sibling repositories
- **Long-running quality checks**: Set `skip_quality_check: true` for
  repositories where `./quality.sh` takes over 30 minutes
- **Specific test commands**: Use `quality_command` to run only specific tests
  instead of the full suite
- **Special requirements**: Use `custom_instructions` to tell Claude about
  repository-specific constraints
- **UI/frontend repositories**: Set `requires_screenshots: true` so Claude
  always captures Playwright screenshots on the first attempt (avoids a
  round-trip failure)
- **Non-UI repositories**: Set `skip_screenshot_check: true` to skip screenshot
  validation entirely, so a repository whose UI-extension files (for example
  generated `.html` reports) need no screenshot never meets the gate, and to
  keep Playwright out of the run — it beats `requires_screenshots` and the
  `needs-screenshot` label
- **Disable auto-merge**: Set `skip_auto_merge: true` if you prefer to manually
  merge PRs
- **CI-only repositories**: Set `skip_reviewer_request: true` for repositories
  where PRs only need CI checks
- **Different toolchains**: Use `docker_image` to run quality checks with tools
  not installed on the worker (Node, Java, Rust, etc.)
- **Token savings**: Set `verbosity: "minimal"` or `"concise"` for simple
  repositories to reduce output tokens and save costs

### 🛫 Pre-flight enforcement gate

Expensive builds (a full downstream pipeline, say) cost hours before a
compilation error the worker pushed is even reported. The `pre-flight` gate
refuses to commit or push work that is already known to be broken, so the
failure is caught locally in seconds instead of downstream in the build.

The gate runs at four points:

1. the worker's own commit chokepoint (Step 1 of `commitAndPushPending`);
2. Step 1b of `commitAndPushPending`, which gates commits that are already made
   but unpushed (the agent committed them and never pushed) and re-runs the
   pre-flight commands when Step 1 committed nothing;
3. the issue completion phase's `gateBeforePush()`, before the first push and
   again before the retry push that follows push-rejection recovery, over every
   commit ahead of the PR base (including commits the execute phase's ungated
   WIP checkpoint pushes already put on origin);
4. the agent's own `git push` through a per-run `pre-push` hook.

Points 2–4 are described in
[Agent pre-push hook](#agent-pre-push-hook-and-the-changed-files-check).

Configure it per repo with a list of commands (kebab-case `pre-flight`,
snake_case `pre_flight`, or camelCase `preFlight` are all accepted):

```jsonc
"repo_config": {
  "stSoftwareAU/private-repo-12": {
    "pre-flight": ["./pre-flight.sh"]
  }
}
```

The scripts themselves are supplied by the target repo — do not hard-code
repo-specific commands in the worker.

**Behaviour:**

- Commands run **in listed order** in the repo working tree at the same
  chokepoint as `assertSafeToCommit()`, immediately before the worker's
  automated commit. Execution stops at the **first non-zero exit**. When the
  only pending changes were worker-owned state files, they are unstaged before
  the gate (Issue #1661) and nothing is left to commit — the commit-time gate,
  the commit-time pre-flight commands and the commit are all skipped. Step 1b
  then still gates any commits that are already made but unpushed, re-running
  the pre-flight commands because Step 1 did not; when Step 1 did commit, the
  pre-flight commands already ran there and Step 1b runs only the changed-file
  checks. The issue completion phase runs the commands again before each push it
  makes (the first, and the retry after recovery), even if they already ran at
  the commit chokepoint earlier in the run.
- A non-zero exit is a **hard block**: it aborts both the commit **and** the
  push. The worker must fix and retry — there is deliberately **no** override or
  force flag and **no** environment escape hatch.
- **Fail loud, never fail open.** A command that is missing, not executable,
  cannot be started, or **times out** is a **block**, not a pass — "could not
  run the check" is never reported as "check passed". Each command has a
  generous default timeout of **30 minutes** (these builds legitimately take
  many minutes); a timeout blocks.
- The failing command's stdout/stderr is **captured and surfaced** on the
  returned error so the retry/diagnosis path sees the real compiler error, not a
  bare "pre-flight failed".
- A repo with **no** `pre-flight` entry has no commands to run, but is not fully
  unaffected: the issue completion phase's push (and Step 1b, for callers that
  pass a pre-flight spec) still runs the changed-file checks described below,
  and a failure there fails the run. The CI-fix and PR-feedback repair pushes
  are the exception: for such a repo they pass the
  `REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT` spec (Issue #4630), so only the repo
  CI's cargo clippy and test-target compile, the ShellCheck policy,
  `cargo deny`, the gitleaks range scan (Issue #5430) and the pushed paths'
  `deno test` and markdownlint checks (Issue #4930) and changed-file
  `deno fmt --check` (Issue #5169) run there. Pushes that pass no spec (such as
  WIP-preservation pushes) stay ungated.

Commands run directly (not through a shell), so each entry is a program plus
arguments; shell features (pipes, redirects, globs) are not interpreted. Wrap
them in a script (as in the example) if you need shell behaviour.

**The environment is built, not inherited (Issue #1214).** Because the scripts
are supplied by the target repo, they are code the worker did not write, so they
run with the same allowlisted environment as the repo's quality command —
`PATH`, `HOME`, `TMPDIR`, the locale and the toolchain caches, and nothing else.
No credential the worker holds is in scope for a pre-flight script to read. A
repository whose pre-flight genuinely needs a further variable declares it the
same way its checks do, via `untrusted_command_env.ts`'s allowlist.

```mermaid
flowchart TD
    A["Worker automated commit"] --> B["git add -A"]
    B --> W["unstage worker state files<br/>(Issue #1661)"]
    W --> N{"anything real<br/>still staged?"}
    N -->|no| S["no commit —<br/>reported honestly"]
    N -->|yes| C["assertSafeToCommit()"]
    C --> D{"pre-flight<br/>configured?"}
    D -->|no| G["git commit"]
    D -->|yes| E["run pre-flight commands<br/>in order"]
    E --> F{"all exit 0?"}
    F -->|yes| G
    F -->|"non-zero / missing /<br/>timeout"| H["BLOCK commit + push<br/>surface output to fixer"]
    G --> B1["Step 1b / completion gate:<br/>changed-file checks on unpushed commits<br/>(pre-flight re-runs if Step 1 committed nothing)"]
    S --> B1
    B1 --> K{"pass?"}
    K -->|yes| P["git push"]
    K -->|no| H
    style P fill:#14532d,stroke:#052e16,color:#fff
    style H fill:#7f1d1d,stroke:#450a0a,color:#fff
    style S fill:#495057,stroke:#212529,color:#fff
```

#### Agent pre-push hook and the changed-files check

The commit chokepoint above only sees the worker's own push. An agent that runs
`git push` itself during its run would otherwise skip it (Issue #3394). For
every agent run, the worker writes a per-run `pre-push` hook into a temporary
directory and enables it in the **agent's environment only**, through git's
environment config (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n=core.hooksPath`,
`GIT_CONFIG_VALUE_n`). Every `git push` the agent runs goes through it. The hook
loads its trusted worker module with that worker's Deno configuration and frozen
lock file, so a target repository's configuration or newer registry version
cannot change the hook's dependencies. The worker's own pushes do not carry the
agent's environment, so the hook does not gate them; instead its final-mile
commit-and-push (`commitAndPushPending`, when given a pre-flight spec) runs the
changed-files check through `runPrePushGate` on the already-committed unpushed
commits before pushing, and refuses the push on failure (Issue #3689). That
check includes the CI cargo checks and the gitleaks range scan (Issue #5430), as
does the agent's own hook, which receives the cargo scan precomputed in its spec
(see the CI cargo bullet below). WIP-preservation pushes (no pre-flight spec)
stay ungated so work is not lost. Step 1b runs only when a pre-flight spec
exists, so callers passing no spec (such as WIP-preservation pushes) are not
gated there. The CI-fix and PR-feedback repair processors pass the
repair-with-CI-cargo spec (`REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT`) when the
repo has no pre-flight commands (Issue #4630), so their repair pushes run only
the repo CI's cargo clippy and test-target compile, the ShellCheck policy (Issue
#4631), cargo deny for changed, deleted or renamed-away cargo inputs (Issue
#4626), the gitleaks range scan (Issue #5430) and the pushed paths' `deno test`
and markdownlint checks (Issue #4930) and their `deno fmt --check` (Issue
#5169), through Step 1b, and not the other changed-file checks listed below.
Repos with pre-flight commands keep their own spec. The completion phase's
`gateBeforePush()` also runs this gate before the first push and the retry push,
and falls back to `{ commands: [] }` when a repo has no pre-flight commands, so
the changed-file checks (listed under the first stage below: deno fmt/lint,
`deno test` of the changed, referencing and, when the push adds, deletes or
renames a file, directory-listing tests (the whole `test:unit` suite when a
`prompts/` file or a root's `deno.json`, `deno.jsonc` or `deno.lock` changes),
cargo fmt, markdownlint, cspell, ShellCheck and the Floci CloudFormation deploy
test), the CI cargo clippy and test-target compile (which the agent's hook also
runs from its precomputed spec), cargo deny and the gitleaks range scan still
run and can fail the run. Unlike Step 1b, the completion gate checks every
commit the branch has ahead of the PR base, not only commits on no
remote-tracking ref; a merge commit contributes only the paths the merge itself
changed (a conflict resolution), never the files it brings in from the base. The
execute phase's WIP checkpoints (periodic, and once more at phase end) push the
agent's commits through `commitAndPushPending` with no spec, so those pushes are
ungated and the commits are usually already on origin when the completion phase
runs. When the branch already has an open PR, the checkpoints commit in the
clone and do not push, so they do not restart that PR's CI every ten minutes
(Issue #5856); the completion phase pushes the finished work. The whole-branch
range is what keeps them from reaching `gh pr create` unchecked (PR #3716
review). If the base ref cannot be resolved, the completion gate falls back to
the unpushed-only check. The completion gate does nothing when the branch has no
commit of its own ahead of the base, and in that whole-branch mode it does not
look up the branch's remote head. A git or remote lookup that fails (a network
error, a timeout) is not reported as the branch failing its checks: it fails the
run as a push failure, which is retried in-run (PR #3716 review). In Step 1b the
pre-flight commands re-run only when Step 1 committed nothing; in the completion
phase they run before every push. A verdict block (not an infrastructure
failure) on the first block of a run resumes the agent session for exactly one
extra turn (`worker/deno/lib/pre_push_gate_retry.ts`, timeout
`pre_push_retry_timeout_seconds`) with the gate output in the prompt; the worker
then re-runs the formatters and the same gate, and pushes only if it passes. A
second block in the same run, including one after push recovery, gets no further
turn and fails with category `pre-push-gate` quoting the latest gate output. An
invocation error or timeout of that extra turn fails the run with the original
gate output. The gate is never bypassed.

Before each of those completion-phase gate runs, and before every quality-gate
attempt (`./quality.sh`), the issue run first runs the repository's own
formatters over the same changed files and commits the result as one
`style: apply repository formatters` commit (`formatBeforeGate` in
`repo_formatters.ts`, part of #2932). A formatting-only miss is fixed there
rather than failing the gate, or reaching review and CI and costing another
round. The formatters cover what the gate's format checks would flag, except an
archive file with uncommitted changes (described below). A changed file git no
longer tracks (removed from the index but still on disk) is left out of both: it
is not in the push and `git add -u` cannot stage it, so the formatters skip it
and the pre-push gate's format, lint, cspell and markdownlint checks and its
changed unit-test selection skip it too (Issues #5410 and #5538). The formatters
run `deno fmt` on the changed code files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`,
`.cjs`, `.mts`, `.cts`, `.json`, `.jsonc`) that the deno root's own fmt
`include`/`exclude` covers, and `cargo fmt --all` for a cargo root whose `.rs`
files changed. Markdown outside `docs/archive/pr-summaries/` and
`docs/archive/handover/` is never formatted: `deno fmt` re-wraps whole documents
and trips markdownlint MD018, so a Markdown miss there is left to the check to
report. Those two directories are the worker's own notes, and `docs/archive/` is
excluded from the markdownlint globs. Both the repository formatters and the
archive step first check which archive Markdown and JSON under those two
directories already differ from HEAD, staged or unstaged. The repository
formatters drop such a file from the files they hand to `deno fmt`, so a Deno
config at any level (such as a root `deno.json` covering `.facts.json`) cannot
format or commit it; if their check fails they leave every archive file out. The
archive step then leaves it out too: it is neither rewritten, formatted nor
committed, so an edit nobody committed (for example an interrupted recovery
turn's rewrite of the PR summary) stays uncommitted and the completion phase
publishes the copy committed at HEAD (Issue #4764). The pre-push gate judges the
working tree, so the completion phase's own call also stashes that edit
(`git stash push`, with a message that names Issue 5328): the file then holds
exactly its committed copy, so the gate checks that copy, no recovery commit can
pick the edit up, and the stash keeps it recoverable. That copy is formatted and
committed like any other archive file where the repository tracks a Deno config.
The stash happens whether or not it does (Issue #5393); with no Deno config
nothing is formatted or committed. If the stash fails the edit stays in place,
unformatted, a warning is logged and the gate reports what it finds. The other
callers (the quality-gate loop and the PR-feedback, CI-fix and spelling
processors) do not set the edit aside; they only leave it out of the formatting
and the commit, and with no Deno config they leave the archive alone. Only
archive files are left out this way: an uncommitted edit already in a formatted
code file is still formatted and committed with it, because the gate judges that
code as it stands. If that check itself fails, the archive step is skipped with
a warning (Issue #5328). Otherwise it puts each linkage-only line in archive
Markdown in a paragraph of its own before running `deno fmt` on the remaining
Markdown and JSON the branch changed under them, then commits the result (Issue
#4802). An archive file over 1 MiB (`MAX_ARCHIVE_REWRITE_BYTES`) is skipped with
a warning and left for the gate to report. A missing formatter or a write
failure is logged, and the gate still runs. The commit names its paths, so only
the formatted paths are staged and committed; a file someone else has staged
stays out of it. A formatter that is missing, fails or throws never fails the
run on its own: it is logged, and the gate that follows still runs every check
and reports what was left unfixed.

The PR-feedback and CI-fix rounds do the same through `commitAndPushPending`
(follow-up to #3806): the processors pass a Step 1a hook that runs the
formatters after Step 1 commits the round's work and before Step 1b's gate. Its
scope is Step 1b's own: the commits on no remote-tracking ref. It runs whether
or not the repo configures a pre-flight, so a repo with no Step 1b gate still
has the miss fixed before CI sees it. A hook that throws is logged, and Step 1b
still checks everything. WIP-preservation pushes pass no hook.

The gate runs two stages. The agent's own hook runs them with the CI cargo
checks in stage 1, from the scan precomputed in its spec, as the worker's own
gates do (see that bullet):

1. **Always-on changed-files check, whatever the run budget.** It lists the
   files changed by the commits being pushed that are not already on any
   remote-tracking ref (a merge commit contributes only the paths the merge
   itself changed, never the files it brings in from the base, and deleted files
   are excluded from execution; the issue completion phase widens the range to
   every commit ahead of the PR base, see above), then runs the repo's own tools
   on just those files (deno gets only the files its own config would check, see
   below). The one exception is the Floci deploy test below: a changed file only
   triggers it, and it is passed no files, so it deploys every template in
   `infra/cloudformation/`, changed or not:
   - `deno fmt --check --permit-no-files` (ts, tsx, js, jsx, mjs, cjs, mts, cts,
     json, jsonc, md, markdown) and `deno lint --permit-no-files` (the ts/js
     family), per outermost `deno.json` / `deno.jsonc` directory. Only files the
     repo's own `deno fmt` / `deno lint` would check are passed: an explicit
     path overrides deno's `fmt.include` / `lint.include`, so the hook drops a
     changed file that falls outside the config's `include` or inside a
     top-level or per-tool `exclude` (file, directory and glob entries; a
     `!`-negated `exclude` entry re-includes) before it runs deno. An entry of
     `.` or `./` names the whole config directory, as it does for deno, so
     `"include": ["."]` keeps every file in scope. An `include` the hook cannot
     represent (such as one with a `..` segment) leaves the file in scope for
     deno to judge. Scope discovery leaves an unparseable config unfiltered for
     formatting; unit-test discovery below refuses it before validation;
   - `deno test` (Issue #4930), per outermost `deno.json` / `deno.jsonc`
     directory whose config defines a `test:unit` task (`deno.json` is
     preferred). A config that cannot be read or parsed for unit-test discovery,
     including an unrecognised `tasks` shape, blocks validation and names the
     config; its tests are not silently omitted. A missing `deno.json` may fall
     through to `deno.jsonc`, but an unreadable primary config cannot. Valid
     configs without `test:unit` remain ineligible. These refusals apply to the
     repair modes too and are code verdicts, not download outages. It runs the
     tests the dependency scan selects (not the whole suite, except as noted
     below): each changed `_test.ts` file under the directory, wherever it
     lives; for each changed `.ts` source outside `tests/`, its same-named
     `tests/<name>_test.ts` and its co-located `<name>_test.ts` beside it, when
     tracked; and the tracked `_test.ts` files reached by the reference and
     import rules below, whatever their own names. A `.ts` file under the
     directory is a seed when it is changed, or when it is a `_test.ts` or sits
     under `tests/` and its text names a changed file: it contains the file's
     repo-relative path, its base name (when no other tracked file shares it,
     else its last two path segments), or, for a doc, prompt or other non-`.ts`
     file, its directory followed by `/` (a test that lists the directory) or
     one of its ancestor directories followed by `/${` (a path built in a
     template literal). A test is also a seed when it calls `loadPrompt` with
     the changed prompt's literal type, including a wrapped call using a
     separate prompts-directory value. Tests importing a seed directly or
     transitively via relative `.ts` specifiers are selected too. A local
     import-map alias (a target in the directory's `imports` or `scopes` that
     starts with `./`, `../`, `/` or `file:`) runs the directory's whole suite,
     as does a change under `prompts/` below. A computed dynamic import under
     the directory (`import(` with no space before the parenthesis, not a
     property access, whose argument is not a plain string or a template literal
     without `${`) makes that file depend on every module: it is a seed whenever
     the push changes a `.ts` file under the directory, so the tests that import
     it are selected. A push that changes only tests selects nothing for it. The
     check is a text match, so a string or code comment that spells such a call
     does the same. Prompt loaders are already covered by the prompts rule. When
     the push adds, deletes or renames a file under the directory, the check
     also runs that directory's directory-listing tests (Issue #5169), because a
     test of the set of files (a manifest of test files, a coverage ledger of
     modules) can break on a file it never names. A `_test.ts` is selected when
     it, or a file under `tests/` or another `_test.ts` that it imports directly
     or transitively, lists a directory itself or directly imports a `.ts`
     module under the directory that does. A file lists a directory when its
     text calls `Deno.readDir`, `Deno.readDirSync`, `walk`, `walkSync`,
     `expandGlob` or `expandGlobSync`, or quotes `ls-files`; as a text match, a
     comment that spells such a call also selects, and so does a tracked `.ts`
     file that cannot be read (it fails closed). A module that reaches a listing
     only through another non-test module is not followed, so such a test can
     still be missed. A push that only modifies existing files selects none of
     these tests. A data file read through a path the scan cannot see (no name,
     directory or template-literal token) can still be missed, and CI's shards
     remain the backstop. This is a dependency heuristic, and a widely imported
     module can select most of the unit suite. A change under a `prompts/`
     directory, or to the directory's own `deno.json`, `deno.jsonc` or
     `deno.lock`, has readers the scan cannot resolve (a test reaches a prompt
     through a prompt builder, and every test depends on the lock file), so it
     runs that directory's whole `deno task test:unit` suite with no file list,
     the same unit tests as CI's shards. Otherwise the files are passed to
     `deno task test:unit` from the directory (for example
     `deno task test:unit tests/foo_test.ts`). The task runs only the unit tests
     among the files it is given, so the integration suites (the ones CI's unit
     shards exclude, including a changed one) are not run here. A deleted or
     renamed-away file still selects the tests that name or import it. A failing
     test refuses the push. The block names the command as
     `deno task test:unit (N files)` and lists the failed tests ahead of Deno's
     output, so the cut failure comment and log still name them (Issue #5113).
     There are two exceptions that keep a red base or a download outage from
     blocking an unrelated fix. A failure with no failed test in its output and
     a module-fetch error (a JSR manifest, an npm package or an import that
     could not be downloaded; a 404 `JSR package not found` is not one) is a
     `PrePushGateInfrastructureError`, not a test verdict. When tests fail, the
     gate checks out the commit the push forked from into a throwaway worktree
     and re-runs the failed files there; a test that fails the same way (same
     name, same file) at the fork is reported as a
     `[PRE_PUSH_WARNING] deno test` line and does not block. The fork is the
     merge-base of the pushed head and the PR's base (`origin/<base>`) when the
     gate knows it: the completion phase's whole-branch check, and a CI-fix,
     review-feedback, spelling or merge-conflict repair push whose PR base is
     known (`compareBaseBranch`, which places the comparison and merges nothing,
     else the `syncBaseBranch` it merges in before the push; a CI fix on a gated
     milestone fix branch passes the gated PR's base). The agent's own
     `git push` compares at the merge-base with the PR base the worker wrote
     into the hook spec (`compareRef`, see the CI cargo checks below), and, for
     a run handed no base, with the checkout's default branch (`origin/HEAD`),
     which for a PR that targets another branch can be older than the PR's own
     base. A repair whose PR base could not be read compares at the default
     branch too. Only a push with neither a base nor an `origin/HEAD` uses the
     parent of its oldest commit not yet on a remote. Git makes the throwaway
     worktree under the repository's own git directory and removes it again, so
     the hook's Deno process writes nothing for it; a worktree that cannot be
     made leaves the baseline unavailable, so the failure blocks with the head's
     own test output. A shallow clone is deepened (`ensureHistoryDepth`) before
     the merge-base is looked up. Only a run whose every failure is accounted
     for is downgraded: a test module that fails outside a test
     (`./x_test.ts (uncaught error)`: a top-level throw, a dangling promise or a
     missing named export) names no test to compare and blocks. The `test:unit`
     runner stops after a failed parallel pass, so when a downgraded run never
     reached its serial pass the gate runs it (`--serial-only`) and judges that
     result the same way. The runner also holds a failed pass's (and any earlier
     green pass's) JUnit timings to the unit-test time budget, and a downgrade
     stands only when that output reports no budget failure
     (`FAIL: every test in …`) and no `TIME BUDGET NOT
     CHECKED` line. A
     test file the push added, a base run that passes, a base the gate cannot
     check out (for example a deepen that failed, so no merge-base is found), or
     an output that names no failed test stays a block. The CI-fix, PR-feedback,
     spelling and merge-conflict repairs' spec (`repairChecksWithCiCargo`, Issue
     #5169), which the babysitter repair container's tree gate also uses, run
     these unit tests, configured markdownlint and the `deno fmt --check` above
     from the pushed paths, but no other formatter or linter check;
   - `cargo fmt --all --check` per outermost `Cargo.toml` directory with a
     changed `.rs` file;
   - **CI's cargo clippy and test-target compile** (Issue #4630), when the push
     changes, deletes or renames away a Rust-relevant file (a `.rs` file,
     `Cargo.toml`, `Cargo.lock`, `rust-toolchain` or `rust-toolchain.toml`,
     `clippy.toml` or `.clippy.toml`) for a directory the repo's CI runs cargo
     in. A `.rs` file counts only in or below that directory; a config file
     counts in, below or above it, because rustup reads the toolchain pin and
     clippy its config from parent directories and a workspace's `Cargo.toml`
     and `Cargo.lock` sit above its member crates (Issue #5169). These run in
     the worker's own gates (Step 1b, the completion gate and the repair
     processors' repair-with-CI-cargo spec) and in the agent's own pre-push
     hook: before the agent runs, the worker scans the workflows and writes the
     derived checks (and any unverifiable reasons) into the hook's spec file, so
     the hook runs them without importing the workflow scanner
     (`ci_cargo_checks.ts` and its bare `@std/yaml/parse` specifier). If that
     scan cannot be produced (the tracked-file list is unreadable, or the
     scanner fails to load or throws), the worker logs a warning and writes a
     scan with no checks and one unverifiable reason, so a Rust-relevant push
     through the hook is refused as an infrastructure fault, not waved through
     with no CI cargo check. The commands are read from the repo's own
     `.github/workflows/*.yml|yaml` files, and only from workflows triggered on
     `pull_request`. Jobs and steps explicitly allowed to fail
     (`continue-on-error: true` or `"true"`) are excluded. A job-level
     expression for that policy makes its cargo checks unverifiable. Each
     enforced `cargo clippy` run in a step is run exactly as written: its
     `working-directory` (step, job or workflow; a plain relative path inside
     the repo), its `+toolchain` (or the toolchain of the job's
     `dtolnay/rust-toolchain`, `actions-rust-lang/setup-rust-toolchain` or
     `actions-rs/toolchain` step), (a `dtolnay/rust-toolchain` ref that is a
     40-character commit SHA names no toolchain, only `with.toolchain` does, so
     with no `with.toolchain` the command runs as plain `cargo`), its flags (for
     example `--all-targets`, `--locked`, `-- -D warnings`), and its
     cargo-relevant environment (`RUSTFLAGS` and similar, taken verbatim). A
     test-target compile (`cargo test --no-run`) is derived from a CI
     `cargo test`, `cargo nextest run` or `cargo llvm-cov` only when no clippy
     run in that directory already compiles the same test targets: a clippy run
     with `--all-targets` or `--tests` covers it only when the toolchain,
     package selection (`--workspace`, `--all`, `-p`, `--exclude`), features,
     profile, target, manifest path and env also match. Otherwise the test build
     is kept, so the checked set is never silently reduced. Within a directory,
     clippy runs before the test-target compile, after cargo fmt. A `cd <dir>`
     on its own line holds for the rest of that step's run block, as in the
     shell; any `cd` form the scanner cannot follow (`pushd`, `popd`, a
     variable, a `cd ... || true`) makes the later cargo lines of that step
     unverifiable. `||` is a list operator, not a pipe, so in
     `cargo clippy ... || status=$?` the clippy run is checked as written and
     the status capture is ignored; a single `|` still makes the line
     unverifiable. `cargo llvm-cov report`, `clean` and `show-env` compile
     nothing, so they are not checks and never block a push (Issue #5074). For
     `cargo nextest run` (and `cargo
     llvm-cov nextest`), `--profile` and
     `-P` name a nextest profile and are dropped, and `--cargo-profile` becomes
     cargo's `--profile`. Before any CI cargo command runs, a probe checks every
     distinct toolchain the plan uses (per directory and env):
     `cargo [+toolchain] --version`, and
     `cargo
     [+toolchain] clippy --version` where a clippy check uses it.
     When `cargo` here is not a rustup proxy (cargo refuses the `+toolchain`
     word with `` error: no such command: `+…` ``, as in the worker image, which
     installs Rust without rustup), the probe and the CI cargo commands run
     without the `+toolchain` word, with the installed toolchain, and a
     `[PRE_PUSH_WARNING]` line says so; a toolchain that rustup reports as not
     installed is still an infrastructure fault (Issue #5136). An infrastructure
     fault (a missing `cargo` or `clippy`, a toolchain, component or `--target`
     that rustup or rustc reports as not installed, a directory that is missing
     or resolves outside the repo, a cargo registry or git-dependency network
     refusal, host disk full, a timeout, or a CI command with a `${{ }}`
     expression, a pipe or shell syntax the gate does not reproduce) is reported
     as an infrastructure fault, not as a verdict on the commit, and it never
     reduces the set of checks run. Disk full is recognised only in the build's
     own error lines, not in quoted source excerpts (gutter lines, `-->`
     locations, `= note` and `= help`). A failing clippy lint or test build is a
     verdict and blocks the push with its output, unless the PR base already
     fails the same way: when the push knows the PR base (the repair processors'
     base branch, or the completion gate's base ref), a failing check is re-run,
     as CI wrote it, in a detached worktree of that base's refreshed tip and,
     when the head forked from an older commit, in a second one at that fork
     point (the base merge comes after this gate, so a failure the head
     inherited and the tip has since fixed is the base's). Remote
     `origin/<base>` refs are fetched before resolution; a failed fetch is
     infrastructure, even if an older local ref exists. Pinned commit refs are
     used directly. When every diagnostic the push shows (matched by message and
     file, each no more often than on the base; not line) is also on the base,
     the failure is no verdict on this push and is reported as a
     `[PRE_PUSH_WARNING]`. The agent's own hook compares too, but only for a run
     that is handed the PR base: the CI-fix, PR-feedback, spelling and
     merge-conflict processors read the PR's base branch before the agent runs,
     and custom PR prompts carry the base from PR discovery. Both main-loop and
     standalone issue runs pass theirs (the milestone branch, else the base
     branch, else the default branch, skipping blank names) on the execute run,
     the completion rebase pass and the in-run recovery agents (pre-push gate,
     screenshot, summary-rule, PR-body-length, security-fix and quality-gate
     remediation), and each is written into the hook spec as `compareRef`
     (`origin/<base>`; `""` when the base cannot be read, which makes a failing
     CI cargo check an infrastructure fault, never a verdict). A merge-conflict
     repair is handed the PR base too (`origin/<base>`, the branch it merged
     in), for its agent runs and for the worker's own push, which also requires
     the comparison. Any other agent run without a PR or issue base (planning,
     refinement, question, revision, quorum) has no `compareRef`, so a failing
     CI cargo check on its push is a verdict. Only error-level diagnostics are
     compared; a warning never fails a CI cargo command, so a warning the push
     adds does not make a base-only failure a verdict. The hook's Deno process
     is allowed to write only to the temp directory, for the base worktree; the
     git and cargo commands it runs are not limited to it. When neither the tip
     nor the fork point fails with every diagnostic the push shows (each passes,
     lacks the check's directory, or lacks a diagnostic), the failure stays a
     verdict. An unresolvable or unreadable base, a head whose fork point on the
     base cannot be found, a worktree that cannot be made, a base directory that
     cannot be read, a base run that times out, cannot start or fails for the
     host, and a push output with no readable diagnostic are infrastructure
     faults. These comparison faults retain a redacted, size-limited excerpt of
     the head's diagnostics. A CI-fix or review-feedback repair released
     uncharged because its gate failed as infrastructure leaves a PR comment
     carrying a `vibe-gate-infra-release` marker, and after two such releases
     (counted from fleet-authored markers) the next one is charged like any
     other failed attempt, so a lasting fault cannot re-run the agent for ever.
     Known limits: an `if:` on the step is not evaluated, matrix entries are not
     expanded, reusable workflows are not followed, a cargo run reached through
     a script the step calls is not detected, and steps with
     `continue-on-error: true` or a line ending in `|| true` are skipped;
   - `markdownlint-cli2` on changed `.md` / `.markdown` files when the repo root
     carries a markdownlint config (`.markdownlint-cli2.*` or
     `.markdownlint.*`), using the repo's `node_modules/.bin/markdownlint-cli2`
     first, else the one on `PATH`, run with `--no-globs` so the config's
     `globs` do not add files beyond the pushed paths (the config's rules and
     `ignores` still apply) (Issue #5238). The negated `globs` entries (`!…` or
     `#…`) of the root `.markdownlint-cli2.jsonc`, `.yaml`, `.cjs` or `.mjs`
     config are passed to the tool too, so a path the config excludes stays
     excluded. Executable configs are loaded only inside the check subprocess,
     using the installed tool's API;
   - `cspell` on changed `.md`, `.markdown`, `.html`, `.js`, `.ts`, `.css` and
     `.sh` files (the Spelling workflow's glob) when the repo tracks a cspell
     config and its own CI runs cspell: a tracked workflow under
     `.github/workflows/` has a `run:` or `uses:` step naming cspell, on that
     line or inside a `run: |` block. A repo with a cspell config but no such
     step gets no cspell run, so it is never blocked on a tool its required CI
     does not run. A cspell run reached only through a script the step calls
     (for example `npm run spellcheck`) is not detected. The config is a root
     one cspell finds itself (`cspell.json`, `.cspell.json`, `cSpell.json`,
     `cspell.{yaml,yml}`, `[.]cspell.config.*`) or `docs/cspell.json`, which is
     passed with `--config docs/cspell.json`. It runs from the repo root with
     `--no-progress --no-summary
     --no-must-find-files`, using the repo's
     `node_modules/.bin/cspell` first, else the one on `PATH`. No tracked
     config, or no matching changed file, means no cspell run;
   - **`cargo deny`** (Issue #4626), for the whole-branch completion check.
     Intermediate push hooks and the repair spec (`repairChecksWithCiCargo`,
     used by the CI-fix, PR-feedback, spelling and merge-conflict repairs and
     the babysitter's tree gate) run it when pushed changes add, change, delete
     or rename away a `Cargo.toml`, `Cargo.lock`, `deny.toml`, `.deny.toml`,
     `.cargo/config.toml` or `.cargo/deny.toml` (Issue #5169). It reads the
     repo's own `.github/workflows/*.yml` and `*.yaml` files for each `run:`
     step whose command is `cargo deny` with a `check` argument, and for each
     `EmbarkStudios/cargo-deny-action` step, whose inputs (with the action's own
     defaults) give the argv the action runs. It runs CI's arguments: a `run:`
     step from its `working-directory`, else the job's, else the workflow's
     `defaults.run.working-directory` (relative paths only; a default does not
     apply to an action step), and an action step from the repo root. No
     `--offline`, ignore list or reduced-scope flag is added. A
     `${{ matrix.<key> }}` expression, in an action input, a `working-directory`
     or after `cargo deny` in a `run:` line, expands from the job's literal
     `strategy.matrix` lists and `include` entries into one invocation per
     combination (the action README's recommended
     `command: check ${{ matrix.checks }}` pipeline runs `check advisories` and
     `check bans licenses sources`). `exclude` entries are not applied, so an
     excluded combination is checked too. Any other variable or expression in a
     `run:` line, before or after `check`, is dropped together with the option
     it was the value of (`--config ${{
     env.X }}` goes whole), so the line
     runs a plain `check`; an action input holding one takes that input's own
     default (an unexpandable `command` becomes a plain `check`, which runs
     every check and so covers every subset). A `cargo deny` line that names no
     `check` and holds a variable or expression, or a `working-directory` with
     `..`, an absolute path or an expression that is not a matrix key, refuses
     the push. An invocation CI allows to fail (`continue-on-error` on its step
     or its job, as a literal `true` or as `${{ matrix.<key> }}` /
     `${{ matrix.<key> == '<value>' }}` / `!=` evaluated for each matrix
     combination, whichever keys the test reads) still runs, after the others,
     but its failure prints a `[PRE_PUSH_WARNING] cargo deny:` line on stderr
     and does not refuse the push, as it does not fail CI; the README pipeline's
     `advisories` leg is one. The same invocation without that allowance in any
     combination still refuses. Any other `continue-on-error` value blocks as
     usual. The hook does not read invocations hidden in a script the step
     calls, so those forms are not checked. A workflow CI does not run for the
     branch is not checked: one whose `on:` has no `pull_request`,
     `pull_request_target`, `merge_group` or `workflow_call` trigger and no
     `push` trigger whose `branches` / `branches-ignore` filter matches the
     pushed branch (a `schedule`-only audit, say; a `push` filtered by `tags`
     alone does not run for a branch push), and, in the whole-branch completion
     check, one whose `paths` / `paths-ignore` filter selects none of the paths
     the branch's commits touch (deleted files included; `!` patterns, `*`,
     `**`, `?`, `+` and `[...]` read as GitHub reads them). A `pull_request`
     `branches` filter is not read, a pattern the gate cannot read leaves the
     workflow eligible, including for ignore filters. Patterns longer than 200
     characters are unreadable; multiple repetitions are matched with bounded
     dynamic programming. An unreadable `on:` runs the workflow. Jobs and their
     `defaults` and `continue-on-error` are found at any indent. Quoted
     multiline container scripts are not host commands. The fleet babysitter's
     repair container runs the cargo-deny gate over the agent's uncommitted
     changes before a repair reports ready (Issue #4930), inside the worker
     container (#4768, #4770), never beside the host App key, so babysitter
     repairs are checked by it there;
   - **gitleaks range scan** (Issue #5430), when the repo tracks
     `.github/workflows/gitleaks.yml`, in every mode of the gate, after the
     cargo-deny gate and before the pre-flight commands. It does not read
     changed files. For each pushed head it scans
     `<merge-base of the PR base and the head>..<head>`: every commit the PR has
     ahead of its base, including ones an earlier push already put on the
     remote, as CI's `base_sha..head_sha` scan does. The PR base is the
     completion gate's `origin/<base>`, else the base branch the repair or hook
     was handed, else the checkout's default branch. With no base known it scans
     the commits on no remote, and when none places the range it logs a
     `[PRE_PUSH_WARNING]` and scans nothing. It uses the same pinned gitleaks
     invocation and verdict rule as `./quality.sh` (`runGitleaksRangeCheck`,
     `worker/deno/lib/gitleaks_check.ts`). A leak refuses the push, with its
     redacted rule, file and line. A merge-base that cannot be found for a known
     base, a scanner error or a scan past 300 s is an infrastructure fault. So
     is gitleaks missing in the fleet image, which bakes it in; on a host a
     missing gitleaks logs a `[PRE_PUSH_WARNING]` and nothing is scanned. A pass
     is listed as `gitleaks (<base12>..<head12>)`. The fleet babysitter's tree
     gate sets `secretScan: "off"`, because its own tree check already scans the
     range and the uncommitted files;
   - `shellcheck` on changed `.sh` files when a tracked workflow contains the
     supported `find . -name "*.sh" -type f -exec shellcheck … {} +` form, or on
     the action's named shell files and executable extensionless shell scripts
     for a `ludeeus/action-shellcheck` step (the shape the worker syncs into
     Bash repositories) that sets only `scandir: .` and `severity`, which the
     gate runs as `--severity=<level>`. The gate carries the workflow's options
     (including exclusions, an explicit shell dialect and value-taking options
     such as `-S warning` or `--enable all`) and runs from the repository root.
     It selects the nearest tracked `.shellcheckrc` or `shellcheckrc` in each
     script's repository ancestry, or uses the configured `--rcfile`; absent a
     repository config, `--norc` prevents worker HOME, XDG and external ancestor
     settings from changing the result. A changed ShellCheck workflow or changed
     or deleted config rechecks the remaining tracked files in the policy's
     scope; deleted scripts and symlinks are omitted. A symlinked config or
     delegated script is refused; symlinked workflows are ignored. Workflow,
     configuration and delegated-script reads are capped at 1 MiB and refused
     above it. For a `find` policy the gate checks the available binary against
     the version declared by CI before running it (an action-managed ShellCheck
     declares none). A CI step that runs ShellCheck through a repository script,
     or inline in any other shape, is run as GitHub runs it
     (`bash --noprofile --norc -eo pipefail`, from the repository root), so the
     repository's own baseline and exclusions decide; a finding blocks the push
     as a lint failure, and a missing ShellCheck is infrastructure (Issue
     #5046). Only an executed `shellcheck` counts: a `case` pattern,
     `command -v shellcheck` or a harness label does not. A policy the gate
     cannot read (other action input, a delegated step that uses workflow
     expressions, or `SHELLCHECK_OPTS` in that workflow), an unreadable config,
     or an unavailable or mismatched tool is an incomplete infrastructure
     result, never a successful validation, but only for a push that changes a
     possible shell script, a ShellCheck config or a ShellCheck workflow. A
     repository with no CI ShellCheck invocation gets no ShellCheck check. The
     same validation runs before the PR repair processors (CI fix, review
     feedback, spelling and merge conflict) publish a repair through
     `commitAndPushPending`, including repositories without configured
     pre-flight commands, where all four repairs use `repairChecksWithCiCargo`:
     the shared repair checks, the changed-file `deno fmt --check` and the CI
     cargo clippy and test-target compile, compared against the PR base as
     described above (Issues #4630 and #5169). A spelling or merge-conflict
     repair in a repo that has pre-flight commands also gets the CI cargo
     checks, compared against the PR base. The fleet babysitter's repair
     container runs the ShellCheck policy over the agent's uncommitted changes
     before a repair reports ready (Issue #4930), inside the worker container
     (#4768, #4770), never beside the host App key, so babysitter repairs are
     ShellCheck-validated there. WIP checkpoint, timeout-preservation and
     declared hand-off pushes pass no pre-flight spec and stay ungated;
   - **Floci CloudFormation deploy test** (Issue #3727), only when the push adds
     or modifies a file whose path starts with `infra/cloudformation/` and the
     repo tracks `infra/cloudformation/test-floci.sh`: it runs
     `bash infra/cloudformation/test-floci.sh` from the repo root, after the
     other changed-file checks. That is the same script the repository's Floci
     CI workflow runs. VibeCoder itself no longer tracks that script (Issue
     #5110 moved its CloudFormation test to the AWS Emulator, run in CI by
     `.github/workflows/aws-emulator.yml`), so this check applies to a
     repository that does. The gate does not plan the AWS Emulator test: it runs
     as the worker account `vibe`, which `aws-emulator-run` refuses (Issue
     #5109). Outside CI, a template that creates an `AWS::EC2::Instance` when
     there is no Docker socket is printed `SKIPPED (needs Docker): <template>`
     and left to CI. When every template is skipped the script exits 0 there,
     before it checks for the `aws` CLI or starts anything. Otherwise it exits 1
     when the `aws` CLI is missing, and only then starts the baked `floci` on
     `127.0.0.1:4566` if nothing answers there. The worker container has no
     Docker socket and no `aws` CLI, and where the repository's only template
     creates an `AWS::EC2::Instance`, inside the container this check skips it,
     exits 0 and never starts `floci`; only a host with Docker and the `aws` CLI
     exercises it.
2. **Configured `pre-flight` commands.** The commands are resolved by the run's
   repo from `repo_config`, so every agent run that names its repo gets that
   repo's `pre-flight` commands in the hook; a run that names no repo gets only
   the changed-files check.

It fails closed, by the same rules as pre-flight: a check that fails, cannot
start, or times out refuses the push (a `cargo deny` invocation CI allows to
fail is the one exception: it only prints a `[PRE_PUSH_WARNING]`); markdownlint
configured but `markdownlint-cli2` not found refuses the push; cspell configured
and run by the repo's CI but `cspell` not found refuses the push (a cspell
config alone does not); a ShellCheck CI policy with a missing or mismatched
binary, an unreadable config, or an unsupported workflow shape is incomplete and
refuses a push that changes a script, a ShellCheck config or a ShellCheck
workflow; a Floci deploy test that exits non-zero, including when Floci cannot
be started or the `aws` CLI is missing for a deployable template, refuses the
push; a CI cargo check that fails refuses the push with its output, unless the
PR base fails with every diagnostic the push shows, when it is a
`[PRE_PUSH_WARNING]` (in the worker's own gates, and in the agent's hook when
its spec carries a `compareRef`, the PR base the CI-fix, PR-feedback, spelling
and merge-conflict processors and the issue-run agents hand it), while a CI
cargo check that cannot start or time out, hits a cargo registry or
git-dependency network refusal or host disk full, or whose toolchain, component,
target, directory or command is missing or cannot be reproduced here, or whose
base comparison cannot be read, or whose CI workflows the worker could not scan
before the agent ran, refuses it as an infrastructure fault (the push is still
refused, but the run does not blame the branch, and the checked set is not
reduced); a `cargo deny` diagnostic (`error[...]`) or a CI invocation the hook
cannot reproduce refuses the push as a verdict, and a missing `cargo deny`,
unreachable advisory database, network or host, or a timeout refuses it as an
infrastructure failure (except on an invocation CI allows to fail, where each of
these is only a `[PRE_PUSH_WARNING]`); a missing hook module, spec or `deno`
binary refuses the push. Refusals print lines starting `[PRE_PUSH_BLOCKED]`. The
checks run in the same filtered environment as pre-flight (the hook reuses
`runPreFlightGate`).

```mermaid
flowchart TD
    P["agent runs git push"] --> H["per-run pre-push hook"]
    H --> C["changed-files check<br/>(always, any run budget)"]
    C --> O{"pass?"}
    O -->|no| B["[PRE_PUSH_BLOCKED]<br/>push refused"]
    O -->|yes| F{"pre-flight commands<br/>passed to hook?"}
    F -->|no| G["push proceeds"]
    F -->|yes| R["run pre-flight commands"]
    R --> Q{"all exit 0?"}
    Q -->|yes| G
    Q -->|no| B
    style B fill:#7f1d1d,stroke:#450a0a,color:#fff
    style G fill:#14532d,stroke:#052e16,color:#fff
```

Residual risk: `git push --no-verify`, or the agent rewriting its own
environment, bypasses the hook. It is containment against honest mistakes, not a
security boundary. It also overrides `core.hooksPath` for the agent's git, so a
repository's own hooks directory (for example husky) does not run for agent git
commands.

### 🛑 Auto-fix attempt cap

A hands-off fetch → diagnose → fix → merge loop on an **unfixable** failure
would otherwise burn model spend indefinitely and flood the PR with
near-identical "attempted fix" comments. After `max_auto_fix_attempts` (default
`3`) attempts at the _same_ failure, the worker stops, closes the PR and
re-queues its originating issue through the stall-repair rung
(`abandonAndRestart`) — never a fourth "I tried again" note, and never
`needs-human` (Issue #4304). Every attempt's diagnosis stays on the closed PR's
thread. Between attempts, a run that pushes nothing re-runs the failed jobs
itself (`gh run rerun <run-id> --failed`) rather than asking a reviewer to, and
a repeat failure on the same head is retried from that diagnosis.

**The budget is the fleet's, not the host's.** The tally lives on the pull
request itself, as a fleet-authored marker inside each comment the lane posts
(`<!-- vibe-ci-fix-attempt signature="…" head="…" attempt="2"
outcome="pushed" -->`).
Every host reads the same record before it acts, so three attempts are three
_across the fleet_. Until Issue #1879 the counter was a `.autofix.json` file
under each host's own `.ci_check_state` directory, which no other host can see:
two accounts working one pull request each spent their own three attempts and
posted their own copy of the same diagnosis — the stock text nine times in 76
minutes.

Two properties follow from reading the record off the pull request:

- **A marker counts only when a fleet account wrote it.** A comment body is text
  anybody may write on a public pull request and only the _author_ is
  authenticated, so markers from logins outside `github_user` /
  `fleet_pr_authors` / `service_accounts` are ignored and reported.
- **An unreadable tally is never "no attempts yet".** A failed comment read, or
  an unresolved fleet identity, is logged as an error saying the cap is not
  enforced for that run — it does not quietly hand the host a fresh budget.
- **The agent's own words cannot forge one.** The lane posts the agent's
  `.pr_response_message` verbatim inside the comment the fleet account authors,
  so a marker smuggled into that message would pass the author gate as the
  fleet's own claim. Every HTML-comment delimiter in agent-authored text is made
  inert at the `readPrResponseMessage` chokepoint
  ([agent_marker_neutralisation.ts](../worker/deno/lib/agent_marker_neutralisation.ts))
  and the defusal is logged as `AGENT_MARKER_NEUTRALISED`; the worker's own
  marker is appended afterwards and still counts (Issue #2236).
- **Nor can a leftover fill-in-later token.** A bare ALL-CAPS token ending in
  `_PLACEHOLDER`, `_PENDING`, `_TBD` or `_TODO` the agent forgot to resolve —
  e.g. `QUALITY_RESULT_PLACEHOLDER` — or, on a line citing a gate command, a
  bare ALL-CAPS identifier with at least one underscore left standing in for the
  result after the line's last colon, or after a dash or `=` following the cited
  command — e.g. `GATE_OUTCOME_PENDING` — is replaced at the same
  `readPrResponseMessage` chokepoint with `[result not reported]` and logged as
  an error, so the posted reply never carries an unresolved token as if it were
  the real result (Issues #3124, #3248, #3287).
- **Nor can the failing check's name.** On a `pull_request`-triggered workflow
  the job name comes from the head ref, so a fork chooses it — and the CI-fix
  replies interpolate it into the same fleet-authored bodies. The same helper
  makes it inert on the way into each of them: the no-changes reply and its
  classifier trailer (which quotes the name back as `check:<name>`), the pushed
  / push-failed replies, the log-access and timeout replies, the lock,
  max-retries and auto-fix-cap comments, and the heartbeat milestones. The
  defusal is reported once per run by the processor as
  `CHECK_NAME_MARKER_NEUTRALISED`; the pure body builders neutralise again by
  construction, so a future caller cannot reopen the hole (Issue #2260).

**One comment per failure signature.** The same failure diagnosed again on the
**same head** posts nothing at all and runs no agent: nothing has changed since
the diagnosis already on the pull request. On a **new** head the failure is
diagnosed afresh, but a repeat "no change required" answer appends its marker to
the existing comment rather than posting a second copy of it.

**Why a signature, not a check-run id.** The pre-existing `ci_check_max_retries`
counter keys on the GitHub check-run id, which is new on every push — so each
attempted fix reset it to zero and the cap never bound. The attempt counter
instead keys on a **failure signature** composed of durable parts only:

- the repository,
- the failure locus (PR number, or the failure-issue number in issue mode),
- the failing check name, and
- a fingerprint of the normalised root-cause log excerpt.

Normalisation strips the parts that change on every build — ISO timestamps,
dates, clock times, build/run/job numbers, URL build segments, memory addresses,
durations, and the workspace-root path prefix — before hashing. Two attempts at
the same underlying failure therefore produce the same signature; a genuinely
different failure on the same PR produces a different one and gets its own
budget. The computed signature is logged on every attempt
(`Auto-fix failure signature`), so an operator can audit the sequence in the
worker log.

**Infrastructure failures do not consume an attempt.** A failure classified as
`infrastructure` by `ci_failure_classifier.ts` (ETIMEDOUT, ENOTFOUND, 5xx,
runner lost connection, …) says nothing about the worker's ability to fix the
code, so charging it against the human-escalation budget would escalate
perfectly healthy repos. Nor does a `human-gate` failure — a check whose log or
annotation carries a `vibe-human-gate: <step>` line, declaring that a human
action clears it (Issue #2726). Every other category (`code-fix-required`,
`history-rewrite-required`, `timing`, `unknown`) consumes an attempt.

**`timing` needs a timing statement, not the word "timeout".** A job log echoes
`timeout-minutes:` for every step that sets one, and a script may wrap a command
in `timeout 900 …` — neither says the step ran out of time. The classifier
therefore matches `timing` only on an explicit statement: "timed out", a
cancelled job, the maximum execution time exceeded, or a budget named as overrun
on either side of the word ("timeout of 30000ms exceeded", "Exceeded timeout of
5000 ms", "npm ERR! network Socket timeout").

**A step's own non-zero exit is the next-best evidence.** With no timing or
infrastructure statement, "Process completed with exit code 1" makes the failure
`code-fix-required` rather than `unknown`, so an ordinary script failure gets a
fix attempt — and, if the agent cannot find one, the honest `needs-human`
escalation that `code-fix-required` carries — instead of being steered to a
timing remedy by an incidental mention (Issue #1882). Exit codes that report how
the step **died** rather than what the code got wrong — 124 (GNU `timeout`), 137
(SIGKILL/OOM) and 143 (SIGTERM) — are excluded and fall through to `unknown`.

**Secret findings are fixed by rebuilding the branch, not by another commit.** A
failure classified `history-rewrite-required` — gitleaks, trufflehog, or any
check whose log carries a `Fingerprint: <sha>:<file>:…` line — is a property of
the branch's **commit range**, not its working tree. Correcting the file and
committing the correction leaves the finding in the original commit's diff, so
the check fails again, identically, naming a commit that has already been
superseded. A fix loop that does not know this retries until the attempt cap and
ends at `needs-human`.

The worker therefore corrects the content, commits and pushes it as usual, and
then collapses the branch to a single commit on its merge base and force-pushes
with `--force-with-lease`. Guards, all required:

- The branch must be one a run creates (`fix/`, `issue/`, `chore/`,
  `milestone/`) and must not be the default branch.
- Git resolves the worker's effective author identity in the target checkout,
  including author environment overrides and repository/global configuration. If
  Git cannot provide a usable identity, the rebuild is refused. Only that
  resolved identity is trusted; commits are never treated as owned because they
  already appear on the branch.
- Every commit being collapsed must use the resolved author email; a branch
  carrying someone else's commit, a commit with a blank author email, or whose
  commit authors cannot be read, is refused before reset, replacement commit or
  force-push.
- `--force-with-lease`, never `--force`, so a concurrent writer is detected
  rather than clobbered.
- **One rebuild per underlying failure.** A finding that survives a rebuild is
  in the base branch, not the PR, and the escalation says so — and says to
  rotate the credential first, because it is compromised whatever happens to the
  history.

The PR comment records that the history was rebuilt, so anyone with the branch
checked out knows to re-fetch rather than pull.

**A green build needs no reset, and the record is not wiped by one.** There is
no counter to clear — a green pull request has no failing check, so no signature
is computed. The markers already on the pull request stay there, so the budget
is per **failure signature for the life of the pull request**: a
recurring-but-_different_ failure fingerprints differently and gets its own
three attempts, while the _identical_ failure returning after a green build
resumes the tally it left. That is the deliberate consequence of moving the
record onto the pull request (Issue #1879) — three failed fixes of one failure
are three failed fixes whether or not the build was briefly green in between —
and it replaces the old locus-wide sweep, which handed a flapping check a fresh
budget on every green cycle and so never reached the cap at all.

An agent run the provider refused to serve is not an attempt at all (Issue
#4038). That covers a refused model, spent quota, a rejected credential or an
outage, which `isProviderUnavailableFailure` classifies. Such a run leaves the
working tree empty because the agent never read the failure, not because no
change was needed. So it posts nothing, writes no marker and applies no label,
and the next scan retries.

```mermaid
flowchart TD
    A["Failing CI check"] --> B["Normalise log excerpt<br/>(strip timestamps, build numbers, paths)"]
    B --> C["Compute failure signature<br/>repo + locus + check + fingerprint"]
    C --> M["Read the PR's comments once<br/>fleet-authored markers for this signature"]
    M --> D{"attempts ≥<br/>max_auto_fix_attempts?"}
    D -->|yes| E["Apply needs-human +<br/>ONE consolidated 3-attempt summary"]
    D -->|no| N{"no-change marker<br/>on this head?"}
    N -->|yes| Q["Post nothing,<br/>run no agent"]
    N -->|no| F["Run the auto-fix"]
    F --> P{"provider refused<br/>to serve?"}
    P -->|yes| H2["Attempt NOT charged, nothing posted<br/>(retried next scan, #4038)"]
    P -->|no| G{"infrastructure<br/>category?"}
    G -->|yes| H["Attempt NOT charged<br/>(no marker written)"]
    G -->|no| I["Comment carries attempt N's marker<br/>(appended in place on a repeat)"]
    style E fill:#7f1d1d,stroke:#450a0a,color:#fff
    style Q fill:#14532d,stroke:#052e16,color:#fff
```

### 🚨 Blocking-PR stall watchdog

A `work-on` issue defers to the open PR that
[blocks it](#-fleet-pr-authors-fleet-aware-pr-maintenance). When that PR stops
making progress the work stream stops with it — and until this watchdog existed,
silently: private-repo-21 sat red with an unanswered authorised comment for ~13
hours while two `work-on` issues waited behind it and nothing in the worker
noticed.

Priority 1.63 closes that gap. Each iteration it looks at every open PR that
`getBlockingPRForIssue()` says is blocking at least one open `work-on` issue —
never at PRs blocking nothing, and since never at a human's PR, which cannot
block — and trips on either signal:

- **red CI** — a failing check whose run has **not** been superseded by a newer
  fleet push, older than the threshold;
- **unanswered authorised comment** — the newest comment from an
  `authorized_commenters` login is newer than the newest fleet reply **and** the
  newest push, by longer than the threshold;
- **green but unmerged** — no failing check, no auto-merge armed, and no
  movement for longer than the threshold. Nothing is _wrong_ with the PR; it
  simply is not landing, and its repository's whole work stream is stopped
  behind it. `GRQ-GTC#305` sat exactly like that for five days and neither of
  the two signals above saw it. Only reported when the other two are silent — a
  red PR is a red PR, not a green one — and never for a PR the
  [merge-conflict ladder](workflows/merge-conflicts.md) owns.

#### A green PR is never a stall

Since Issue #2801 the green signal is **not escalated**. A green PR is handed,
once per cycle, to the worker's own gated merge path (`directMergePr`, with the
non-fleet-approval policy), and its answer decides what happens:

- **awaiting approval** — the PR targets the default branch and has no approving
  review from outside the fleet (`default_branch_unapproved`). That is healthy:
  it is waiting on a human. No comment, no label, never closed.
- **mergeable** — any other green PR goes through the pre-merge gate and is
  merged.
- **merge refused** for any other reason (behind its base, head too recent, a
  protection rule, a lookup failure) — a loud warning naming the PR and the
  reason, and a retry next cycle. A green PR is never closed and never handed to
  abandon-and-redo.

A repository with `skip_auto_merge: true` never reaches the merge path: its
green PR is **awaiting a manual merge**, logged at info with no merge, comment
or label, the same opt-out every other worker merge path honours.

#### The merge-conflict ladder owns its own PRs

A PR GitHub reports `CONFLICTING`, or one carrying `merge-conflict`, belongs to
the ladder, which resolves, rebases, then abandons and restarts on its own
schedule. Three rules keep this watchdog out of its way (Issue #1213):

- **It is never "green but unmerged".** A conflicting PR is not landing because
  it conflicts, so that signal stays silent for it.
- **Stall repair leaves it alone.** A red or unanswered PR the ladder owns is
  neither synced nor abandoned by this watchdog (Issue #2802) — closing is the
  ladder's own last rung.
- **A live escalation is withdrawn when the PR enters the lane.** An escalation
  posted before Issue #2802 retired them gets one retraction comment per PR,
  deduped by `<!-- blocking-pr-stall-withdrawn -->`.

`NEAT-AI-Ockham#119` is why. It was escalated at 09:57 as "green and unmerged …
or close it", was labelled `merge-conflict` at 10:00, and a human — acting on
the fleet's own thirteen-minute-old comment — closed it at 10:10, before the
ladder's first attempt ever ran. The work was redone by hand two hours later.

#### A red or unanswered PR is repaired, never escalated

Since Issue #2802 the watchdog files **no issue** and applies **no `escalated`
label**. A red-CI or unanswered-comment stall goes to the stall-repair pass
(`worker/deno/lib/stall_repair.ts`), which runs in the maintenance lane under
the repository's lane lease — a repository an issue slot holds is skipped until
the next cycle — and climbs a two-trip ladder:

- **First trip** — it posts a hidden `<!-- vibe-stall-repair … -->` marker
  comment on the PR (the claim, posted first), syncs the branch with its target
  through `updatePrBranch` (`git_pull.ts`), then reruns the owning lane **once**
  on that PR: CI fix (1.55) for red CI, PR feedback (1) for an unanswered
  comment. The same stall seen again before the next check reruns nothing.
- **Second trip** — once the marker is older than the threshold and the PR is
  still stalled, it is abandoned through `abandonAndRestart` with a `stalled`
  reason: the PR is closed (its branch kept) and its originating issue is
  re-queued, keeping its own pickup label or gaining `idle-task` — never
  `work-on`. A PR naming no originating issue is closed and **no** issue is
  filed. The issue shares the same restart marker vocabulary as the
  merge-conflict ladder, and the same rules: there is no cap on restarts (Issue
  #3033), so a further stall simply redoes the work again — on a fresh branch
  cut from the base branch's current tip — rather than ever handing the issue to
  a human for a spent restart budget.
- **A marker counts for one stall only** — a trip marker left by an earlier
  stall the PR has since recovered from is ignored, and the new stall takes its
  own first trip. For an unanswered comment, the marker counts only if it is no
  older than the comment: a newer authorised comment is a new request. For red
  CI, it counts for three thresholds (6 hours by default), which covers the CI
  rerun the first trip's sync starts; a red-CI marker days old belongs to an
  earlier stall.
- **Auto-fix cap** — a PR carrying the legacy
  [auto-fix attempt cap](#-auto-fix-attempt-cap) marker skips the rerun (its
  lane has already given up) and goes straight to the second trip. Since Issue
  #4304 the CI-fix lane abandons a capped PR itself, so no new marker is
  written.
- **Human-authored PRs** — only a PR a push-capable fleet login authored is
  repaired or abandoned. Anyone else's stalled PR is logged and left alone.
- **A `needs-human` PR is repaired, not parked (Issue #4304).** A fleet PR
  carrying `needs_human_label` — a legacy escalation, or one hand-applied — has
  the label removed under the lease and then takes the same two-trip repair as
  any other stalled PR. The one exception is a PR held for a credential
  rotation: when its thread carries the fleet's `history-rewrite:` escalation
  marker (a secret already in the base branch's history), it is skipped with no
  comment, no sync and no lane rerun, because no repair can clear it.

Only fleet-authored marker comments count, so an outsider cannot trip the ladder
by pasting a marker.

The threshold is `blocking_pr_stall_threshold_seconds` (default `7200` — 2
hours), overridable per repo via
[`repo_config`](#-per-repository-configuration). would have tripped at 14:07
UTC, about 13 hours before a human noticed.

```mermaid
flowchart TD
    A["Open work-on issues"] --> B["getBlockingPRForIssue()"]
    B --> C{"blocks a<br/>work-on issue?"}
    C -->|no| D["Ignored"]
    C -->|yes| E["Observe PR:<br/>checks · commits · comments"]
    E --> F{"red CI, no newer push,<br/>past threshold?"}
    E --> G{"authorised comment newer<br/>than fleet reply/push,<br/>past threshold?"}
    E --> L{"CONFLICTING or<br/>merge-conflict label?"}
    L -->|yes| N["Ladder owns it:<br/>no green signal, no repair,<br/>live escalation withdrawn"]
    L -->|no| M{"green, no auto-merge armed,<br/>no movement past threshold?"}
    M -->|yes| P{"directMergePr"}
    P -->|default_branch_unapproved| Q["Awaiting approval:<br/>not a stall, nothing posted"]
    P -->|merged| R["Merged"]
    P -->|other refusal| S["Loud warning,<br/>retry next cycle"]
    F -->|yes| W
    G -->|yes| W{"worker-authored,<br/>lane lease won?"}
    W -->|no| X["Logged, left alone<br/>(or retried next cycle)"]
    W -->|yes| K{"auto-fix cap marker, or<br/>this stall's trip marker<br/>past threshold?"}
    K -->|no trip yet| H["First trip: marker,<br/>sync branch, rerun<br/>owning lane once"]
    K -->|yes| J["Second trip:<br/>abandonAndRestart —<br/>close PR, re-queue issue"]
    style D fill:#14532d,stroke:#052e16,color:#fff
    style N fill:#14532d,stroke:#052e16,color:#fff
    style Q fill:#14532d,stroke:#052e16,color:#fff
    style R fill:#14532d,stroke:#052e16,color:#fff
```

## 📦 In-Repo Configuration removed (`.vibecoder.json`,)

The in-repo `.vibecoder.json` mechanism has been **removed**. Vibe Coder
configuration must not live in the target repositories themselves — a config
channel from repo content into worker behaviour is an attack/steering surface.
Every field it once supported is available operator-side in
[`repo_config`](#-per-repository-configuration), which already takes precedence.

- **No code path reads `.vibecoder.json`.** A leftover file at a repo root is
  ignored; the worker logs one informative warning naming the operator-side
  equivalent and continues.
- **Not on the commit-safety allowlist.** `.vibecoder.json` is no longer
  re-allowed by the `.gitignore` enforcer, so the worker never stages it.

### Migration

Move any value a repo previously declared in `.vibecoder.json` into the worker's
operator-side `.config.json` under `repo_config["owner/repo"]`. For example, a
repo that carried:

```json
{
  "skip_screenshot_check": true
}
```

is now configured operator-side as:

```json
"repo_config": {
  "owner/repo": {
    "skip_screenshot_check": true
  }
}
```

## 🐳 Docker-Based Quality Checks

When a repository requires tools that aren't installed on the worker machine
(Node.js, Java, Rust, Deno, etc.), configure a `docker_image` to run quality
checks inside a container. This keeps worker machines simple — they only need
Docker installed.

```json
"repo_config": {
  "TitlePage/tp-web-react": {
    "docker_image": "node:20"
  },
  "stSoftwareAU/private-repo-24": {
    "docker_image": "eclipse-temurin:21"
  },
  "my-org/rust-project": {
    "docker_image": "rust:latest"
  },
  "my-org/deno-project": {
    "docker_image": "denoland/deno:latest"
  }
}
```

**How it works:**

- The repository is mounted at `/workspace` inside the container
- A persistent cache directory (`~/.vibecoder-docker-cache/<repo>`) is mounted
  at `/workspace-cache` for dependency caching (node_modules, .m2, .cargo, etc.)
- The container runs with the host user's UID/GID to avoid file permission
  issues
- `--network host` is used so quality checks can access local services if needed
- The `CI=true` environment variable is set

**Common Docker images:**

| Language/Tool | Image                  | Notes                                 |
| ------------- | ---------------------- | ------------------------------------- |
| Node.js 20    | `node:20`              | For React, Next.js, npm/yarn projects |
| Node.js 22    | `node:22`              | Latest LTS                            |
| Deno          | `denoland/deno:latest` | For Deno projects                     |
| Java 8        | `eclipse-temurin:8`    | Legacy Java                           |
| Java 17       | `eclipse-temurin:17`   | LTS Java                              |
| Java 21       | `eclipse-temurin:21`   | Latest LTS Java                       |
| Rust          | `rust:latest`          | For Rust/Cargo projects               |

**Requirements:** Docker must be installed on the worker machine. If Docker is
not available and `docker_image` is configured, the worker will fail the quality
check with a clear error message.

## 🔧 Pre-Setup Command

The `pre_setup_command` feature allows you to run a setup script before Claude
starts working on an issue or PR feedback. This is particularly useful when:

- Your repository depends on large sibling repositories that need to be
  symlinked
- You need to install dependencies or prepare the environment
- You want to set up test data or configuration files

**How it works:**

1. After the repository is cloned/updated and the branch is created, the
   `pre_setup_command` is executed
2. The command runs with the following environment variables available:
   - `REPO_PATH`: Full path to the repository directory
   - `REPO_NAME`: Repository name in "owner/repo" format
3. The command has a timeout (default: 5 minutes, configurable via
   `PRE_SETUP_TIMEOUT`)
4. If the command fails, a warning is logged but Claude continues working

**The environment is built, not inherited (Issue #1285).** The pre-setup command
runs the repository's own dependency setup — and so its install hooks — which is
code the worker did not write, so it gets the same allowlisted environment as
the repo's quality command and its pre-flight scripts: `PATH`, `HOME`, `TMPDIR`,
the locale and the toolchain caches, plus `REPO_PATH` and `REPO_NAME`, and
nothing else. No credential the worker holds is in scope for a pre-setup script
to read. A repository whose setup genuinely needs a further variable declares it
the same way its checks do, via `untrusted_command_env.ts`'s allowlist.

**Example setup script** (`scripts/link-sibling-repos.sh`):

```bash
#!/bin/bash
# Link sibling repositories that are needed for tests
PARENT_DIR=$(dirname "$REPO_PATH")

for sibling in "FLEET-shareprices2025Q3" "FLEET-sentiment-tickers" "FLEET-sentiment-topics"; do
    if [[ -d "$PARENT_DIR/$sibling" ]] && [[ ! -e "$REPO_PATH/$sibling" ]]; then
        ln -s "$PARENT_DIR/$sibling" "$REPO_PATH/$sibling"
        echo "Linked $sibling"
    fi
done
```

| Variable            | Default | Description                                                    |
| ------------------- | ------- | -------------------------------------------------------------- |
| `PRE_SETUP_TIMEOUT` | `300`   | Timeout in seconds for pre-setup commands (default: 5 minutes) |

## 🔑 Service Account Authentication (SSH + gh auth)

By default, the Vibe Coder authenticates using your personal SSH key and
`gh auth login` session. If you want the worker to authenticate as a **different
GitHub account** (e.g., a service account like `stsvcbot`), you set up a
dedicated SSH key and a separate `gh` auth session **once**, then store the
paths in `.config.json`. After that, everything is automatic — start the worker
with `./run.sh` (or via cron/launchd as in the
[Deployment Guide](DEPLOYMENT.md)); no environment variables needed at runtime.

> 🔄 **Already deployed and need to switch to a different account?** See
> [Switching the Worker GitHub Identity](#-switching-the-worker-github-identity)
> for the fleet-wide migration procedure (allowing the new account on every
> host, replacing the container credential, draining the old account's PRs and
> claims, retiring it).

Two paths are stored in `.config.json`:

- `ssh_key_path` — the worker uses this for all git clone/push/fetch
- `gh_config_dir` — the worker uses this for all `gh` CLI operations (API calls,
  PR creation, etc.)

This is useful when:

- You want PRs and commits to appear under a service account rather than your
  personal account
- Your personal laptop uses SSH keys for your own work, but the worker should
  use a separate identity
- You run multiple workers under different accounts

### One-Time Setup

These steps are done once on your machine. After this, `./setup.sh` and the
worker read everything from `.config.json`.

#### Step 1: Generate a dedicated SSH key

Generate a new Ed25519 key pair for the service account. Use `-N ""` for no
passphrase (required for unattended worker operation):

```bash
ssh-keygen -t ed25519 -f ~/.ssh/stsvcbot_ed25519 -C "stsvcbot@vibe-coder" -N ""
chmod 600 ~/.ssh/stsvcbot_ed25519
```

This creates two files:

- `~/.ssh/stsvcbot_ed25519` — private key (stays on this machine)
- `~/.ssh/stsvcbot_ed25519.pub` — public key (added to GitHub)

#### Step 2: Add the public key to the service account on GitHub

Copy the public key:

```bash
cat ~/.ssh/stsvcbot_ed25519.pub
```

Then log in to GitHub **as the service account** and add it:

1. Go to **Settings → SSH and GPG keys → New SSH key**
2. Title: `Vibe Coder worker` (or similar)
3. Key type: **Authentication**
4. Paste the public key
5. Click **Add SSH key**

Verify the key works:

```bash
ssh -i ~/.ssh/stsvcbot_ed25519 -o IdentitiesOnly=yes -T git@github.com
```

You should see: `Hi stsvcbot! You've successfully authenticated...`

#### Step 3: Authenticate gh as the service account

This creates a separate `gh` config directory so the worker's `gh` session
doesn't interfere with your personal one. You only need to do this once — the
OAuth token is persisted in the directory.

```bash
mkdir -p ~/.config/gh-vibe
GH_CONFIG_DIR=~/.config/gh-vibe gh auth login
GH_CONFIG_DIR=~/.config/gh-vibe gh config set git_protocol ssh
```

> **📝 Note:** `GH_CONFIG_DIR` is only needed here during one-time setup so `gh`
> writes its token to the right directory. You never need to set it yourself
> again — the worker reads the path from `.config.json` and exports it
> automatically.

When prompted during `gh auth login`, select:

- **GitHub.com**
- **SSH** as the protocol
- **Login with a web browser** (log in as the service account)

Verify:

```bash
GH_CONFIG_DIR=~/.config/gh-vibe gh auth status
```

#### Step 4: Run setup.sh

Run `./setup.sh` — it will prompt for both paths:

```
SSH key path: ~/.ssh/stsvcbot_ed25519
gh config dir: ~/.config/gh-vibe
```

These are saved to `.config.json`. You can also edit `.config.json` directly:

```json
{
  "ssh_key_path": "~/.ssh/stsvcbot_ed25519",
  "gh_config_dir": "~/.config/gh-vibe"
}
```

**Done.** From now on, run the worker with `./run.sh` (or via cron/launchd). No
environment variables are needed at runtime; the worker reads both paths from
`.config.json` at startup and exports `GIT_SSH_COMMAND` and `GH_CONFIG_DIR`
automatically.

### How It Works

At worker startup, the Deno `load-config` command reads `.config.json` and:

- Exports
  `GIT_SSH_COMMAND="ssh -i ~/.ssh/stsvcbot_ed25519 -o IdentitiesOnly=yes"` — all
  git operations use this key
- Exports `GH_CONFIG_DIR=~/.config/gh-vibe` — all `gh` CLI operations use the
  service account's session

Your personal SSH keys and `gh auth login` session are **not affected** — only
the worker process sees these exports. No secrets are stored in `.config.json` —
only filesystem paths.

### Security Notes

> **🔒 Note:** Only filesystem paths are stored in `.config.json`, not secrets.
> However:
>
> - Protect the SSH private key with appropriate file permissions (`chmod 600`)
> - The gh config dir contains an OAuth token — ensure restrictive permissions
>   on the directory (`chmod 700 ~/.config/gh-vibe`)
> - The `.config.json` is listed in `.gitignore` and the pre-commit hook
>   prevents accidental commits

### 🛡️ Service-Account Identity Guard

Configuring `gh_config_dir` points the worker at a service-account token, but
nothing stopped a host whose ambient `gh` auth had **drifted** back to a human
personal token from silently operating — and escalating permissions — as that
human. (A real regression: a milestone-completion run raised a summary PR and
opened/closed tracking issues authenticated as a human account instead of the
service account.)

The `service_accounts` field closes that gap with a **fail-loud allowlist** of
the GitHub logins the worker is permitted to operate as:

```json
{
  "service_accounts": ["stsvcbot", "Vibecoderbot"]
}
```

**Setup writes this field.** It is no longer a hand-edit-only key:

- Pass the fleet's accounts explicitly:
  `VIBE_SERVICE_ACCOUNTS="stsvcbot,Vibecoderbot" ./setup.sh`.
- Or answer the interactive **Service accounts** prompt in `./setup.sh`.
- Supply nothing and setup **defaults the allowlist to the login it just
  authenticated as** — a one-entry allowlist that enforces from the first run,
  reported as a setup warning so the default is never silent. Add every account
  the fleet uses when a host legitimately runs as more than one.
- If the login cannot be resolved, setup leaves the list empty and the
  **setup-time collaborator precheck files an issue** (the same consolidated
  issue used for non-collaborator repos), so an inactive guard is visible as a
  tracked issue rather than one log line among thousands.

Behaviour:

- **At startup**, the worker resolves the live `gh` login and aborts (exit 1)
  when it is not on the allowlist — before any work runs.
- **Before every milestone write** (tracking-issue creation, summary-PR raising,
  tracking-issue closing) the login is **re-resolved and re-checked**, so auth
  that drifts mid-run is still caught. On a mismatch the milestone operation
  refuses to write and fails loud — it never proceeds as the drifted account.
- The refusal log names the **hostname** plus the **expected** and **actual**
  login, so the offending host self-identifies. Fixing that host's `gh` auth is
  a human action once the guard surfaces it.
- The list is an **allowlist, not a per-host key** — every fleet host shares the
  same `service_accounts` value.
- **These logins are fleet accounts, so they also count as fleet PR authors.**
  `loadConfig` unions `service_accounts` into the effective `fleet_pr_authors`,
  which is what feeds every PR guard — see
  [Service accounts are fleet PR authors too](#service-accounts-are-fleet-pr-authors-too).
- When `service_accounts` is **empty** the guard cannot enforce. Rather than
  fail silently it logs a loud `[SECURITY] … INACTIVE` warning on every run.
  Since that state is only reachable by emptying the key by hand or by a failed
  login lookup at setup time — and the collaborator precheck files an issue for
  it either way.

```mermaid
flowchart TD
    S["./setup.sh"] --> S1{"VIBE_SERVICE_ACCOUNTS<br/>or existing allowlist?"}
    S1 -->|"yes"| S3["Write service_accounts"]
    S1 -->|"no"| S2["Resolve gh login"]
    S2 -->|"resolved"| S3
    S2 -->|"unresolved"| S4["Leave empty + precheck files an issue"]
    S3 --> A
    S4 --> A
    A["Worker startup"] --> B["Resolve gh login"]
    B --> C{"login in service_accounts?"}
    C -->|"no (mismatch)"| X["Fail loud — log host + expected/actual, exit 1"]
    C -->|"allowlist empty"| W["Log INACTIVE warning, continue"]
    C -->|"yes"| D["Run main loop"]
    W --> D
    D --> E["Milestone write phase"]
    E --> F["Re-resolve gh login"]
    F --> G{"login in service_accounts?"}
    G -->|"no (drifted mid-run)"| Y["Refuse write — fail loud, no PR/issue"]
    G -->|"yes / inactive"| H["Create tracking issue + summary PR"]
```

### 🔄 Switching the Worker GitHub Identity

Moving a deployed fleet from one GitHub account to another (say `stsvcbot` to
`vibebot`) is a documented procedure, not a script. Every step below is an
ordinary `gh`, `ssh-keygen` or `./setup.sh` action, checked against the code it
names.

Two things make the order matter:

- The worker holds the identity in **two places**. `gh_config_dir` in
  `.config.json` is the host-side `gh` login, and
  `~/.vibe-coder/credentials/gh/hosts.yml` is the copy the container is given
  (read-only, then staged writable by `container/entrypoint.sh` and
  [`gh_credential_stage.ts`](../worker/deno/lib/gh_credential_stage.ts)). Inside
  the container git runs over HTTPS with that token, so the SSH key never
  crosses into it; `ssh_key_path` serves host-side git.
- The [identity guard](#%EF%B8%8F-service-account-identity-guard) exits at
  startup on any login not in `service_accounts`, and every sibling host decides
  whether a PR is fleet work from the same lists. So the new account is allowed
  **everywhere first**, and the old one is removed **everywhere last**.

```mermaid
flowchart TD
    A["1. Every host: add the new login<br/>to service_accounts (old stays)"] --> B["2. New SSH key per host<br/>→ ssh_key_path"]
    B --> C["3. gh auth login as the new account<br/>in a fresh dir → gh_config_dir"]
    C --> D["4. Move credentials/gh aside"]
    D --> E["5. Run setup: copy offer,<br/>scope preflight, collaborator precheck"]
    E --> F{"hosts.yml user =<br/>new login?"}
    F -->|"no"| D
    F -->|"yes"| G["Next run's PRs and comments<br/>carry the new author"]
    G --> H{"Old account's open PRs<br/>and claims drained?"}
    H -->|"not yet"| H
    H -->|"yes"| I["6. Every host: remove the old login"]
```

#### Step 1: Allow the new account on every host first

On **every** host, before any host switches, add the new login to
`service_accounts` and keep the old one:

```json
{
  "service_accounts": ["stsvcbot", "vibebot"]
}
```

Edit `.config.json`, or pass the list to setup:
`VIBE_SERVICE_ACCOUNTS="stsvcbot,vibebot" ./setup.sh` (the variable replaces the
list, so name both). A host that has not yet switched still runs as `stsvcbot`
and must accept `vibebot`'s PRs as fleet work, and a switched host running as
`vibebot` must not fail the guard.

`fleet_pr_authors` needs no separate edit: `loadConfig` unions
`service_accounts` into the effective fleet PR authors
([`fleet_authors.ts`](../worker/deno/lib/fleet_authors.ts),
[Service accounts are fleet PR authors too](#service-accounts-are-fleet-pr-authors-too)).
Listing the new login there as well is harmless.

Give the new account **write** access to every monitored repository (an
organisation invitation or a collaborator invitation, accepted as the new
account). Write is enough: setup holds fleet accounts at write, never admin
(Issue #2690,
[Repository settings hardening](SETUP.md#repository-settings-hardening)).

#### Step 2: A new SSH key per host

A GitHub SSH key belongs to one account, so the old account's key cannot be
reused. On each host, generate a key, add its public half to the new account,
and point `ssh_key_path` at it — exactly
[Step 1](#step-1-generate-a-dedicated-ssh-key) and
[Step 2](#step-2-add-the-public-key-to-the-service-account-on-github) of the
one-time setup above:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/vibebot_ed25519 -C "vibebot@$(hostname -s)" -N ""
ssh -i ~/.ssh/vibebot_ed25519 -o IdentitiesOnly=yes -T git@github.com
```

#### Step 3: Log `gh` in as the new account

Use a **fresh** directory, so the old login is left intact for a rollback and
`gh` never holds two accounts in one config:

```bash
mkdir -p ~/.config/gh-vibebot
GH_CONFIG_DIR=~/.config/gh-vibebot gh auth login -h github.com -p ssh -s repo,workflow,read:org
GH_CONFIG_DIR=~/.config/gh-vibebot gh auth status
```

Then set `gh_config_dir` to `~/.config/gh-vibebot` in `.config.json` **by hand,
before running setup**. Setup's offer to copy the identity into the credential
directory reads `gh_config_dir` from the config file as it stands when setup
starts, ahead of the prompts (`prompt_interactive_credentials` in `setup.sh`),
so answering the prompt in the same run is too late for the copy.

The scopes are the ones the token-scope preflight checks (`FLEET_TOKEN_SCOPES`
in [`gh_auth.ts`](../worker/deno/lib/gh_auth.ts)): `repo` to clone, push and
open PRs, `workflow` to push `.github/workflows/` changes, and `read:org` for
team and organisation reads. A **fine-grained** token has no scope list; it
needs Contents, Pull requests, Issues and Workflows (read and write) on every
monitored repository, and Members (read) on the organisation.

#### Step 4: Replace the container credential

Setup **never overwrites an existing `hosts.yml`**. With one present and no
token variable set it reports the credential directory "left unchanged", and the
copy offer only appears when `hosts.yml` is missing (`setup.sh`,
`provision_vibe_credentials` and `interactive_credentials_flow`). Move the old
one aside first:

```bash
mv ~/.vibe-coder/credentials/gh ~/.vibe-coder/credentials/gh.stsvcbot
```

> **⚠️ Ambient tokens win.** If `VIBE_LAUNCHAGENT_GH_TOKEN` or `GH_TOKEN` is set
> when setup runs, setup **does** rewrite `hosts.yml` — with that token's
> account, whoever it is. Unset both (or set `VIBE_LAUNCHAGENT_GH_TOKEN` to the
> new account's token deliberately) before Step 5.

#### Step 5: Run setup and verify

```bash
./setup.sh
```

Answer **Y** to "Copy the worker gh identity from ~/.config/gh-vibebot into
~/.vibe-coder/credentials/gh?". Setup extracts the token with `gh auth token`
(the host login usually keeps it in the keychain, which the container cannot
reach) and writes a self-contained, owner-only `hosts.yml`. The same run then
does the checks that matter for a new account:

- **token-scope preflight** — names any missing scope with the exact
  `gh auth refresh` command, or lists the fine-grained permissions to check;
- **collaborator precheck** — files one issue naming every monitored repository
  the new account cannot reach, with the commands that grant it.

Verify the credential the container will be given:

```bash
sed -n 's/^ *user: //p' ~/.vibe-coder/credentials/gh/hosts.yml
```

It must print the new login. (A token-only `hosts.yml`, with no `user:` line,
means setup could not resolve the login; its warning says why.) The container
mounts the credential directory at every launch, so the **next** run picks it
up; a run already in flight finishes as the old account. Confirm on that run's
first PR or comment that the author is the new account.

**Windows (`setup.ps1`).** The same steps apply, with PowerShell equivalents.
The credential lives at `%USERPROFILE%\.vibe-coder\credentials\gh\hosts.yml`
(`Get-VibeCredentialDir`; `VIBE_CREDENTIAL_DIR` overrides it on either
platform), and `setup.ps1` has the same never-overwrite rule and copy offer:

```powershell
$env:GH_CONFIG_DIR = "$env:USERPROFILE\.config\gh-vibebot"
gh auth login -h github.com -p ssh -s repo,workflow,read:org
Remove-Item Env:GH_CONFIG_DIR
Move-Item "$env:USERPROFILE\.vibe-coder\credentials\gh" "$env:USERPROFILE\.vibe-coder\credentials\gh.stsvcbot"
.\setup.ps1
Select-String -Path "$env:USERPROFILE\.vibe-coder\credentials\gh\hosts.yml" -Pattern '^\s*user:'
```

#### Step 6: Retire the old account

Keep the old login in `service_accounts` until nothing of its own is open — its
PRs are still fleet PRs to be maintained and merged, and its claims are still
fleet claims:

```bash
gh search prs --author stsvcbot --state open
gh search issues --assignee stsvcbot --state open
```

When both are empty, remove it from `service_accounts` (and `fleet_pr_authors`,
if you listed it there) on **every** host, then revoke its SSH keys and tokens
and delete the moved-aside `gh.stsvcbot` directory.

#### Consequences to expect

- **Milestone sync becomes sync PRs.** An admin account could push a
  milestone-branch sync straight past a `milestone/**` ruleset; a write account
  cannot. A push the ruleset refuses now lands through a `sync/milestone-*` PR,
  merged as a merge commit. That is by design (Issue #2690), not a fault — see
  [the sync PR](INTERNALS.md#-a-sync-pr-never-outlives-the-branch-it-targets).
- **One login, one API budget.** GitHub rate-limits per account, so every host
  running as the new login shares its one REST and GraphQL budget. A fleet that
  used to spread over two accounts now draws on one; see
  [GH-API-OPTIMISATION.md](GH-API-OPTIMISATION.md).

## 📡 Monitored Repositories

Repositories are configured via `./setup.sh` and stored in `.config.json`. To
add or modify repositories, either:

1. Re-run `./setup.sh` with the appropriate `VIBE_*` environment variables
2. Add repos: `VIBE_ADD_REPOS="org/new-repo" ./setup.sh`
3. Edit `.config.json` directly

### One repository, one entry — casing is not a difference

GitHub repository names are case-insensitive, so `org/My-Repo` and `org/my-repo`
are the **same repository**. Listing both once meant every per-repository scan
ran twice and the two slots of one worker raced each other for its issues (Issue
#1546).

Both the worker's config load and `./setup.sh` now collapse case-variant `repos`
entries to the **first** spelling and say which entry was dropped:

```text
repos: "stSoftwareAU/GRQ-actual" duplicates "stSoftwareAU/GRQ-Actual"
(GitHub repository names are case-insensitive) — ignoring the second
```

It is a warning, not a hard failure, so a casing slip never stands a host down —
but the file has a defect worth fixing, because anything keyed by the configured
spelling (watermarks, caches, the write-repo allowlist) is kept twice until it
is. `./setup.sh` writes the collapsed list back, and `--add-repo` for a
case-variant of a monitored repository is a no-op naming the spelling already in
the list. Repositories that genuinely differ — a different owner or a different
name — are untouched.

One consequence gets its own warning: a `repo_config` block keyed to the
**dropped** spelling survives the rewrite (the orphan prune matches
case-insensitively) but is no longer read, because per-repo settings are looked
up by the exact configured slug. Rather than lose those settings silently, both
the loader and setup say so:

```text
repo_config is keyed to "stSoftwareAU/GRQ-actual", the spelling just dropped,
so its per-repo settings are no longer read — re-key it to
"stSoftwareAU/GRQ-Actual"
```
