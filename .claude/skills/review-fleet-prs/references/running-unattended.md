# Running unattended

On an always-on host, `scripts/run.sh` under the skill directory
(`.claude/skills/review-fleet-prs/`) does the same without an open session.
Every 5 minutes it runs one gate pass on the host, and it starts a headless
`claude -p` round, in the Vibe Coder's worker container, only when a PR is
ready. It loops for ever, retries after a failed pass, kills a round that runs
over 50 minutes, and keeps one runner per machine.

The loop starts by getting the latest code from GitHub, with the same
`worker-checkout-update` command the worker's launcher runs: it resets the
checkout to `origin/main` (or holds it at `pinned_ref` on a frozen host), so
**uncommitted work in that checkout is discarded** unless
`VIBE_SKIP_CHECKOUT_UPDATE=1` is set. When GitHub cannot be reached it says so
in `runner.log` and starts on the code it has. While it runs it restarts on
`run.sh` whenever that file changes on disk, and so updates again. `--once` and
`--install` do not touch the checkout (Issue #6537).

A runner stuck on an old copy of its script cannot correct itself, so the
worker's launcher (`run.sh` at the root of the checkout) runs
`scripts/run.sh --heal` before every launch. That restarts the installed
service once it has failed 6 passes in a row, about half an hour, and records
it in `run_core.log`. It is checked again at the next launch, usually an hour
later. A service its owner stopped stays stopped (Issue #6556).

Each ready PR gets a round of its own, and up to `pr_reviewer_parallel` rounds
(`.config.json`, default 3, see
[CONFIGURATION.md](../../../../docs/CONFIGURATION.md#-parallel-review-rounds))
run at once, so a quick review posts without waiting for a slow one
(Issue #4395). The gate is told which PRs are in a round (`--in-flight`) and
skips them as `in-flight`, so a PR is never in two rounds on one host. The loop wakes every
30 seconds to collect finished rounds: after a round succeeds, or when the gate
left PRs `over-limit`, the next gate pass runs at once to fill the free slot,
rather than after the full 5 minutes (Issue #4396). A round that failed waits
for the interval, so a PR that keeps failing is not retried straight away.
Stopping the runner stops the rounds it started and deletes their claims (see
[Several hosts](#several-hosts)).

A review round does only steps 1, 2 and 4 of [SKILL.md](../SKILL.md)'s
"Reviewing the ready PRs". Step 3, learning from recurring findings, runs in a
round of its own (Issue #4397): at most once an hour, and only when `log.jsonl`
has a sent-back review since the last one. `learned-lines` in the state
directory records how many `log.jsonl` lines a learning round has covered; it
advances only when the round succeeds, so a failed one is retried the next hour.
A runner's first start covers only reviews posted from then on. Learning takes
one of the `pr_reviewer_parallel` slots while it runs.

Several hosts can run the loop at once, each with its own runner: a claim on
GitHub keeps them off each other's PRs (see [Several hosts](#several-hosts)).

```bash
.claude/skills/review-fleet-prs/scripts/run.sh --install   # start at login, restart on exit
.claude/skills/review-fleet-prs/scripts/run.sh --once      # one pass, in the foreground
```

A host installed before Issue #3299 moved `run.sh` into `scripts/` still starts
the old path; its service now only forwards to `scripts/run.sh`, so re-run
`--install` to point the service at `scripts/run.sh` directly. A runner already
looping when the move lands keeps calling `app_token.ts`, `gate.ts`, `post.ts`,
`escalate.ts` and `review_log.ts` at the old root path (it never exits to pick
up the shim); thin forwarders of the same names stay at the skill root, each
calling the moved helper's own code, until that runner is restarted onto
`scripts/run.sh` too.

`--install` registers a launchd agent on macOS or a systemd user service on
Linux. The host needs what the Vibe Coder worker on it already has: `deno`,
`jq`, `gh` signed in, the container runtime, the built worker image (the
worker's own `./run.sh` builds it), and the worker's credential directory
(`~/.vibe-coder/credentials/`, see [SETUP.md](../../../../docs/SETUP.md)). No
host `claude` login is used. The log is `runner.log` in the log directory
(`<logs>/review-fleet-prs/`, see [notes.md](notes.md)). Every pass writes a line
to it: an idle pass logs `gate: nothing ready (...)` with the gate's skip
counts, so a quiet log still shows the gate running every 5 minutes. Rounds run
side by side, so each round's lines are tagged with its PR
(`[owner/repo#7] ...`), and each round's files sit in their own
`rounds/<timestamp>-<owner>-<repo>-<n>/` directory. A headless round cannot send
the PushNotification in [SKILL.md](../SKILL.md)'s step 4; `summary.md` still
shows what is waiting.

The reviewer requests `container-launch-plan --review-round`, which selects
an image containing both Claude and Codex, even on a Claude-only worker host.
The plan builds a missing image (including any configured private extension)
with the existing pinned provider installer. The image tag covers that provider
set, and egress permits both providers. Credential mounts remain those selected
by the worker configuration; Codex still uses the round's own login. The first
round after an image change can take longer while that image is built.

## Several hosts

Several hosts can each run `run.sh`. Each machine keeps its own `runner.lock`,
which guards that machine's loop. A per-PR claim on GitHub is what stops two
hosts reviewing the same PR (Issue #4398). Only a `run.sh` round posts a claim,
so an interactive `/review-fleet-prs` session does not.

Before a round starts, `scripts/claim.ts claim` posts this hidden PR comment:

```text
<!-- vibe-review-claim sha=<head> host=<host> expires=<iso> -->
```

`sha` is the PR's head commit, `host` is `hostname -s`, and `expires` is now
plus the round timeout (3000 seconds by default), capped at 7200 seconds
whatever `REVIEW_FLEET_PRS_ROUND_TIMEOUT` is set to. The host then re-reads the
PR's claim comments. The live claim at that head with the **lowest comment id**
wins.

- The loser deletes its own claim and starts no round for that PR. It logs
  `claimed by another host`, which is not an error, and the loop moves on.
- The winner runs its round. When the round posts, `post.ts` deletes the claims
  at the head it reviewed, right after posting. `run.sh` deletes this host's
  claim when the round finishes, fails or times out, when a round cannot start,
  and when the runner stops.

```mermaid
sequenceDiagram
    participant A as Host A
    participant G as PR comments on GitHub
    participant B as Host B
    A->>G: post claim (comment 101)
    B->>G: post claim (comment 102)
    A->>G: re-read claims at this head
    G-->>A: 101 is the lowest live claim
    A->>A: 101 wins and runs the round
    B->>G: re-read claims at this head
    G-->>B: 101 is the lowest live claim
    B->>G: delete own claim 102
    B->>B: log claimed by another host and skip the PR
    A->>G: post.ts posts the review and deletes the claims
```

A failed claim (a GitHub error or a missing permission) is an error: the round
is not started, and the pass's failure is escalated like any other (see
[Persistent failure escalation](#persistent-failure-escalation)). The claim is a
PR comment, so no new permission is needed: the App's existing Issues and Pull
requests write cover it.

The gate reads the same claims. `gate.ts --host=<name>` (`run.sh` passes
`hostname -s`) skips a PR as `claimed-elsewhere` when a live claim at its
current head was made by another host. That check runs after `in-flight` and
before `over-limit`, so such a PR never takes one of the slots. The gate ignores
its own host's claims, because its own rounds are already `in-flight`.

A claim is live until its `expires=` time, and for at most 2 hours after its
comment was created (`MAX_CLAIM_SECONDS`, 7200), whatever its `expires=` says.
Expired claims are ignored, so a crashed host or a forged expiry cannot hold a
PR for longer than that.

The claim is a comment, not a commit status. The reviewer App has
`statuses: read` only, and a pending status would make the gate's own rollup
read the PR as `waiting-ci`.

Two limits remain:

- Two hosts can still both review a PR in the rare case that a claim comment is
  not yet visible to the other host's re-read (GitHub read-after-write lag). The
  cost is then a duplicate review.
- Any account that can comment on the PR can post a forged claim. It holds the
  review off for at most 2 hours at that head.

## Where a round runs, and on which Claude subscription

The gate and the escalation stay on the host: they make no model calls. Each
round runs as a `container run` of the worker image (Issue #3293), built from
the worker's own launch plan (`mod.ts container-launch-plan`), so it gets the
same image, credential mounts and entrypoint staging as the worker. Two things
differ from the worker's run:

- The worker's named volumes are not mounted: the worker's container may hold
  them, and a round needs none of its durable state.
- The reviewer App token reaches the round as `GH_TOKEN`, passed to the runtime
  by name (`--env GH_TOKEN`), so its value is never on a command line, in a
  `bash -x` trace or on disk.

Inside, the entrypoint's `review-round` mode runs `claude -p` with the round's
model and effort (`review_model` and `review_effort` in `.config.json`, see
[CONFIGURATION.md](../../../../docs/CONFIGURATION.md#-reviewer-model-and-effort)),
on the subscription the worker's Claude credential pool ranks first
(`worker/deno/lib/review_round.ts`). Each link below is taken only when the
previous attempt ended with a usage-limit refusal, and a failure that is not a
usage limit stops the chain. Each switch is logged once with an `INFO: ` prefix
naming what it switched to. Running out of quota is never logged as an error.
Each attempt runs in the worker's private provider boundary (Issue #5973), so it
can read only its own provider's credential. When the boundary cannot be proved,
the attempt is refused with `[PROVIDER_ISOLATION_UNAVAILABLE]` and the round
ends.

1. **The configured model.** Opus 5.6 at `high` by default.
2. **Pool rotation.** Try every other available Claude subscription once
   before switching models. Labels are logged, never tokens. The round's
   container holds only the subscription the host plan selected (Issue #5973),
   so when that one is spent and the plan's non-secret `pool-state.json` shows
   another with budget that no earlier container of the round tried for this
   model, the round exits 79 (`REVIEW_ROUND_RELAUNCH_EXIT`), or 80
   (`REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT`) for the Opus step-down. `run.sh`
   re-plans it with `--exclude-pool-labels` naming every subscription already
   tried for that model, so the host stages an untried one, and re-runs it with
   `--tried-labels` (and `--start-phase step-down` for 80, so Fable and Astra
   are not run again). Each model keeps its own tried list, so every eligible
   subscription is tried once per model. Only a Fable override adds the Opus step.
   At most eight relaunches are made; the last runs with `--relaunched` and
   takes the chain below rather than asking again. The observed
   `You've reached your Fable limit. Switch to another model to continue.`
   refusal counts as a model cap, even when the subscription has other quota.
3. **Astra via Codex.** When a Codex credential reaches the round (see _Which Codex
   credentials reach a round_ below), the round runs `codex exec --json` on
   `gpt-6-astra` at reasoning effort `high`, and logs
   `INFO: round fell back to provider codex (model gpt-6-astra)`. It gets the same round prompt, plus a short note telling Codex to read the skill
   file itself and to do each reviewer's review itself, since Codex has no
   skills or Agent tool. The round container's checkout is mounted read-only, as
   for Claude rounds. Codex's own CLI sandbox is not used, because it cannot
   start inside the worker container (Issue #4356,
   `worker/deno/lib/orchestration/read_only_guard.ts`). With no Codex credential
   the round logs `no Codex credential; skipping the codex fallback`.

   **Which Codex credentials reach a round.** A round's container mounts the
   checkout, the round directory and the log directory, not the
   `vibe-agent-state` named volume. The round tries its own Codex home first:
   `<log_dir>/review-fleet-prs/codex` (`~/logs/review-fleet-prs/codex` with the
   fleet's config), which `run.sh` creates owner-only (0700) on the log
   directory's mount and passes to the round as `VIBE_REVIEW_CODEX_HOME`. It is
   shared by every round's container, outlives each round, and `run.sh`
   neither writes a login into it nor prunes it. When its `auth.json` is a
   login, Codex runs with `CODEX_HOME` set to a private copy of it (so, under
   the billing fail-closed rule, no `OPENAI_API_KEY` or `CODEX_API_KEY`
   reaches that Codex child), and the worker writes a refreshed login back
   there, so it persists across rounds (Issue #5973). The round never seeds or copies a login into that home. With no
   login there it logs
   `no Codex login in the round's Codex home <home> (no auth.json); trying the worker's Codex credential`
   and the worker's credential applies: an API key in `codex/provider.env`
   (metered), or a `CODEX_HOME` on a mount the round shares whose `auth.json`
   is already a login. The documented subscription setup
   ([CODEX-SUBSCRIPTION-AUTH.md](../../../../docs/CODEX-SUBSCRIPTION-AUTH.md))
   puts `CODEX_HOME` on `vibe-agent-state`, which is still not mounted in a
   round, so that case logs
   `no Codex login at <home>/auth.json in the round (no auth.json); skipping the codex fallback`
   and continues to DeepSeek after any eligible Fable step-down.

   The login in the round's Codex home must be its own. If its `auth.json` is
   a copy of the worker's one-time login seed
   (`~/.vibe-coder/credentials/codex/auth.json`: identical text, or the same
   refresh token), the round refuses it and logs
   `the round's Codex home <home> holds a copy of the worker's one-time login seed, not a login of its own; trying the worker's Codex credential`.
   ChatGPT login refresh tokens rotate, so a copy shares its refresh token with
   the worker's and whichever refreshes first can sign the other out. To
   enable it, log in to that directory once with its own ChatGPT login, for
   example on the host with the Codex CLI:
   `CODEX_HOME=~/logs/review-fleet-prs/codex codex login --device-auth`, with a
   `config.toml` in that directory holding
   `cli_auth_credentials_store = "file"` and `forced_login_method = "chatgpt"`.
   Do not copy the worker's seed or the worker's agent-state `auth.json` there.
   Issue #5127 (a follow-up to Issue #5083) added this.
4. **Opus.** When Astra is unavailable or usage-limited, a configured Fable
   round tries `claude-opus-5-6` at `xhigh` across every available Claude subscription.
   Fable refusals do not exclude those subscriptions from Opus. A missing
   Codex executable also skips Astra and reaches Opus; other execution failures
   still stop the round.
5. **DeepSeek.** Only after the eligible Fable, Astra and Opus attempts have
   exhausted quota (or Astra has no credential),
   the round runs once more on the worker's **DeepSeek** provider
   (`deepseek-v4-pro`, in the worker's own pinned child environment: no Claude
   credential reaches the third-party endpoint), and logs
   `INFO: round fell back to provider deepseek` so a DeepSeek review is never
   presented as an Opus one (Issue #3632). With no DeepSeek credential the round
   says `no other subscription has budget; the round stays failed`.

The round is given container paths: the skill at
`/workspace/.claude/skills/review-fleet-prs`, and this state directory under the
worker's log mount, which `scripts/post.ts` is told with `--state-dir`. The
round's prompt is `prompt.md` in its round directory, beside `claude.log`, which
shows the round's readable output (each result's text); the CLI runs with
`--output-format stream-json`, and each attempt's full stream is
`stream-<n>.jsonl` there. The round's directory also holds `test-policy.json`, a
read-only snapshot of only the test-change policy's config keys (no credential),
and the round's prompt tells `scripts/post.ts` to read it with `--config`; a
round whose snapshot cannot be written is not started (Issue #5174).

## What each review cost

Every review names the model run that wrote it, so a DeepSeek review is never
read as an Opus one on GitHub, and carries its estimated cost, so cost per
merged PR can include review. The driver records each attempt (`claude -p`, or
`codex exec` for Codex) in the round directory's `review-run.json` before it
starts (provider, model, effort, its stream file) and again with its exit status
when it ends.
`post.ts` reads the attempt still running and ends the review with a footer line
and a hidden marker:

```text
_Review run: provider claude · model claude-opus-5-6 · effort high · cost unknown._
<!-- vibe-review-run round="20261016-101500" attempt="1" provider="claude" models="claude-opus-5-6" effort="high" usd="unknown" -->
```

and appends the PR to the round's `posted.jsonl`. After the round, whether it
succeeded or failed, `run.sh` runs `scripts/review_cost.ts --round-dir=<dir>` as
the reviewer App, which prices each attempt that ended and edits each of its
reviews on GitHub to the figure, e.g.
`estimated cost $0.4100 (estimate
only; this PR's 1/3 share of the round)` with
`usd="0.4100" share="1/3"`, and logs `round cost: {...}` in `runner.log`.

The split rule: for a Claude attempt, one round is one CLI session whose main
session starts one reviewer sub-agent per ready PR. The CLI's per-message stream
usage under-reports output tokens, so no exact per-PR figure exists; its result
`modelUsage` is exact for the whole session, sub-agents included. Each Claude
attempt is therefore priced from its last result line, with the worker's own
pricing (`worker/deno/lib/cost_estimate.ts`, `token_usage.ts`). A Codex attempt
is priced from the usage events in its `codex exec --json` stream, with the same
pricing table. Each attempt's figure is split equally across the PRs the round
was given (the gate's `ready` list). A round is never a
resumed session, so `modelUsage` needs no baseline. The figure is an estimate
only; a DeepSeek attempt's is labelled `API-equivalent estimate`, and a
`claude-*` id a DeepSeek attempt reports (an agent definition still naming a
Claude model, answered by DeepSeek's endpoint) is named and priced as
`deepseek-v4-pro`. A review keeps `cost unknown` (never `$0`) when its attempt
never ended (the alarm killed it), its stream has nothing to price (no result
line for Claude, no usage events for Codex), a model has no pricing row
(`gpt-6-astra` has none yet, so a Codex review stays `cost unknown`), or the
edit failed. When the worker image for the current checkout is not built yet,
the pass fails with `round not started: the worker image is not built`; the
worker's next launch builds it.

## As a GitHub App

Configure the required `pr_reviewer_app` in `.config.json` (see
[CONFIGURATION.md](../../../../docs/CONFIGURATION.md#-reviewer-app-for-fleet-pr-reviews)).
`scripts/run.sh` reviews as that App's bot instead of the `gh` user.
`scripts/app_token.ts` mints a fresh installation token for every pass, since
one lasts an hour. When minting fails, the pass is skipped; it never falls back
to posting as the `gh` user. The App needs **Pull requests**, **Issues**,
**Contents** and **Workflows** read and write, plus **Checks** and **Commit
statuses** read: Contents write lets the Dependabot upkeep arm auto-merge
or merge a clean PR through the gated direct merge, and lets the
skill request a branch refresh for an approved PR that passes the shared
strict-base readiness and ownership policy (`update-branch`);
Workflows write lets it merge Dependabot's GitHub Actions bumps, which change
`.github/workflows/*`. Installation is needed on every monitored repo and on
`stSoftwareAU/VibeCoder` (for improvement issues). Add `<app-slug>[bot]` to
`authorized_commenters` (not `pr_reviewers`, which would make PR creation fail).
Also add the login to `service_accounts` or `fleet_pr_authors` on every fleet
host, so worker and reviewer lanes trust the same strict-base refresh owners.
The reviewer refuses refreshes if its own configuration omits the login.
An interactive `/review-fleet-prs` session is separate from this runner and
still uses its invoking `gh` credentials.

The token must carry Pull requests write, Issues write, Contents write,
Workflows write, Checks read and Statuses read. `scripts/app_token.ts` checks
the minted token's `permissions` and fails the pass with one message naming each
missing permission. The token is capped to those permissions and Metadata read.
It also asks for organisation **Members** read when the installation grants it,
so the test-change policy can read the `exclusion_team` members. It never asks
for Administration. If the App itself lacks a permission, the message points at
the App's permission settings page; if the App has it but the installation has
not yet accepted it, the message says to accept the new permissions on the
installation page.

## Persistent failure escalation

A pass fails when the App token or the gate fails, when its claim cannot be
posted or re-read (see [Several hosts](#several-hosts)), when the round's
container cannot be started (`round not started: <why>`), or when the round
exits non-zero: it failed, or the 50-minute alarm killed it (and its container,
by name). `runner.log` then says `round failed (exit N)` or
`round timed out after 3000s` instead of `round done`.

After 12 consecutive failed passes (about an hour at the 5-minute interval),
`scripts/escalate.ts` opens one deduplicated issue in `stSoftwareAU/VibeCoder`,
titled `review-fleet-prs runner failing on <host>:
<error>`, using the reviewer App token. If the App token is unavailable,
failure history is recorded locally and publishing fails closed without using
a user account. The issue is public, so the error has
secrets redacted and every repo reference other than `stSoftwareAU/VibeCoder`
replaced with `<repo>`, and the log path is shown relative to the home
directory; the host name is in the title, so give the host a name that discloses
nothing private. If the error changes, it retitles the issue and comments on it.
It appends a `[review-fleet-prs-health] host=… status=unhealthy …` line to
`health.log` in the log directory, which is also echoed to `runner.log`. The
first successful pass after that comments, closes the issue and logs
`status=recovered`. State lives in `failures.json` in the log directory. If the
escalation itself fails, that is logged as "escalation failed" and the next pass
retries it.

`scripts/run.sh --once` runs the same housekeeping as the loop: pruning rounds
older than 30 days, rotating `runner.log` past 10 MB, and emptying the service's
own `service.out` in place past 10 MB (launchd holds it open, and everything in
it is also in `runner.log`). Running `bash -x run.sh` does not print the minted
token, since tracing is suspended around the mint.
