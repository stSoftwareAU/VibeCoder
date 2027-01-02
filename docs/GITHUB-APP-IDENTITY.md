# 🪪 GitHub App Identity Instead of Shared PATs

How to move dependency-update workflows and the worker's own GitHub calls from a
shared personal access token (PAT) to a GitHub App (Issue #5861).

Everything here is opt-in. Until an operator sets the keys below, the existing
PAT paths keep working. Creating the App, its trust policies and its variables,
and later retiring the PATs, is separate, authorised work (Issue #5987).

```mermaid
flowchart TD
    W["Dependency-update workflow"] --> S{"Selected in<br/>app_token_workflows?"}
    S -->|"no"| P["ACTIONS_PUSH template<br/>(unchanged)"]
    S -->|"federated"| O["Job OIDC token + trust policy<br/>no stored credential"]
    S -->|"environment"| E["Private key in the default-branch-only<br/>production Environment"]
    O --> T["1-hour App token: this repository,<br/>contents + pull requests"]
    E --> T
    T -->|"mint refused"| F["Run fails, no other token tried"]
    T -->|"minted"| R["Pull request that starts CI"]
```

## Which workflows need an App token

| Workflow             | Runs on                                               | Needs                                                 | Token          |
| -------------------- | ----------------------------------------------------- | ----------------------------------------------------- | -------------- |
| `cargo-upgrade.yml`  | `schedule`, `workflow_dispatch` on the default branch | Push a branch and open a pull request whose CI starts | App token      |
| `deno-outdated.yml`  | `schedule`, `workflow_dispatch` on the default branch | The same                                              | App token      |
| Every other template | Pull requests and scans                               | Read the repository, or write its own issues          | `GITHUB_TOKEN` |

A pull request opened with `GITHUB_TOKEN` does not start other workflows, so its
required checks never run. That is the only reason these two need more.

## Opting a workflow in

Do this only after the App exists.

1. Use a private, organisation-owned App with **Contents** and **Pull requests**
   write access and nothing else. Install it only on the repositories that run
   these workflows. Do not widen an App that is used for something else.
2. For a federated workflow, add one trust policy naming the exact repository,
   workflow file, default branch and events. The issue setup files lists them.
   For an environment workflow, store the key as
   `DEPENDENCY_UPDATE_APP_PRIVATE_KEY` in the `production` Environment.
3. Set the `DEPENDENCY_UPDATE_APP_CLIENT_ID` variable.
4. Select the workflow in `.config.json`, by exact path:

   ```json
   {
     "app_token_workflows": {
       "owner/repo/.github/workflows/cargo-upgrade.yml": "federated"
     }
   }
   ```

5. Run `./setup.sh`. Setup files an issue carrying the template and the trust
   policy if the workflow still uses the PAT. It changes no App, policy or
   secret.
6. After the change merges, start the workflow by hand and confirm that its pull
   request is authored by the App and its CI starts.

**Rolling back:** remove the entry and restore the previous workflow file. Keep
`ACTIONS_PUSH` until every workflow that uses it has moved.

## What the template does and does not limit

- The update job runs dependency tooling with read access and no way to mint. It
  passes a patch to a second job, which applies the patch and opens the pull
  request.
- The token covers the current repository and two permissions. It is not a job
  output or an artefact, it is masked in the log, and it is revoked when the job
  ends.
- **A trust policy cannot require those narrower permissions.** Any run that
  matches the policy can ask for everything the App's installation allows.
  Review changes to these workflow files as security changes, and keep the App's
  own permissions and repositories to the minimum.
- Never add mint authority to a job that checks out a pull request, runs on
  `pull_request_target`, or puts issue or branch text into a shell.

## Limits of federation

GitHub App federation is a public preview. As documented in December 2026:

- An App holds at most **10** trust policies. Each covers one top-level workflow
  file, repository and branch. A reusable workflow does not combine its callers.
  Setup refuses an eleventh federated entry. Use `environment` for the rest; do
  not create extra Apps to get around the limit.
- Only GitHub Actions can be the issuer, and a federated credential serves only
  the endpoints that read the App or an installation and create an installation
  token. An enterprise installation still needs a private key.
- The workers run outside Actions, so they cannot use it. They keep a private
  key, as below.

## The worker's own identity

With `github_app_required` the host is **managed**. The worker uses its GitHub
App or nothing. This section is the one full description of that mode.

```mermaid
flowchart TD
    K["App private key<br/>(worker only)"] --> M["Mint a token capped<br/>to one role and scope"]
    M -->|"verified"| U["gh and git use it"]
    M -->|"transient failure"| R["Retry, cool down,<br/>keep the held token while it lasts"]
    M -->|"permanent failure"| F["Refuse. No other login is tried"]
    R -->|"no usable token"| F
```

### Minimal configuration

```json
{
  "github_app_id": "123456",
  "github_app_installation_id": "789012",
  "github_app_private_key_path": "~/.vibe-coder/credentials/gh/github-app.pem",
  "github_app_required": true,
  "github_app_claim_assignee": "fleet-claims",
  "service_accounts": ["my-worker-app[bot]", "fleet-claims"],
  "github_app_coordination_repos": ["owner/learnings"]
}
```

| Key                                           | Needed | Meaning                                                                                  |
| --------------------------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `github_app_required`                         | yes    | Turns managed mode on                                                                    |
| `github_app_id`, `github_app_installation_id` | yes    | Identify the App and its installation                                                    |
| `github_app_private_key_path`                 | yes    | The key file. Only the worker's account may read it                                      |
| `github_app_claim_assignee`                   | yes    | The user account that holds claims (see [Claims](#claims))                               |
| `service_accounts`                            | yes    | Must list the App's login, `<app-slug>[bot]`, and the claim account, on every host       |
| `github_app_coordination_repos`               | no     | Extra `owner/repo` entries for work that has claimed nothing. `repos` is always included |

The configuration holds no secret value. The only secret is the key file.

- The path above is already mounted read-only in the container, and the agent's
  credential mask hides it (see the [limits](#known-limits)).
- One installation covers one account. A repository with another owner, or one
  the App is not installed on, is left out of the token and logged as
  `GITHUB_APP_REPOSITORY_NOT_INSTALLED`. Serve another owner from another
  installation on another host.
- `ssh_key_path` is not used. Git reaches GitHub over HTTPS as the App, and SSH
  is refused.

**App permissions the installation must grant** (readiness fails without them):
**Contents**, **Pull requests** and **Issues** write, and **Metadata** read.

**Useful permissions** (readiness warns, and the named feature stops):

| Permission           | Without it                                         |
| -------------------- | -------------------------------------------------- |
| Workflows write      | Pushes that change `.github/workflows` are refused |
| Actions write        | Cancelled CI runs cannot be re-run                 |
| Checks read          | Check-run results cannot be read                   |
| Commit statuses read | Commit statuses cannot be read                     |

The worker also asks for these at read level when the installation grants them:
Administration (rulesets and branch rules), code scanning alerts, Dependabot
alerts, secret scanning alerts, deployments, environments and organisation
members (for `exclusion_team`). Do not grant Administration write or any
organisation administration permission. Readiness warns if the App holds either.

### Credential roles

Every installation token lasts up to one hour. The worker checks each token it
mints for the roles in this table, and refuses and revokes one that is wider
than requested. The Fleet reviewer token is the exception: the review runner
checks it only for missing permissions. The short-lived read-only tokens used
only to list repositories and read manifests stay in the worker and are revoked
after use.

| Role                                          | Repositories                                                                                                                    | Permission ceiling                                                                                                                                                                                   | Lifetime and why                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Coordinator (the worker's own `gh` and `git`) | The claimed run's repositories, or the coordination repositories when nothing is claimed                                        | Contents, pull requests, issues, workflows, actions write. Checks, statuses, metadata, administration, code scanning, Dependabot and secret scanning alerts, deployments, environments, members read | Renewed 10 minutes before expiry. It claims, pushes, opens and merges pull requests                                    |
| Coordinator, read only                        | The whole installation, only when there are no coordination repositories                                                        | Contents, metadata, issues, pull requests read                                                                                                                                                       | The same. A token with no repository scope never writes                                                                |
| Coding agent (write)                          | The run's one target repository                                                                                                 | Contents, pull requests, issues, workflows write. Metadata, actions, checks, statuses read                                                                                                           | Refreshed during the run and revoked when it ends. It changes code and opens the pull request                          |
| Discussion agent (write)                      | The run's one target repository                                                                                                 | Issues write. Contents, pull requests, metadata, actions, checks, statuses read                                                                                                                      | The same. These runs never push                                                                                        |
| Agent read                                    | The target and its declared internal dependencies (see below)                                                                   | Contents, metadata, issues read                                                                                                                                                                      | The same. It lets an agent clone its family of repositories                                                            |
| Babysitter runner                             | The repositories the babysitter run covers                                                                                      | Contents, pull requests, issues, workflows, actions write. Checks, statuses, metadata read                                                                                                           | Renewed 10 minutes before expiry. It repairs and merges pull requests                                                  |
| Babysitter repair agent                       | The pull request's repository, plus same-owner dependencies it needs                                                            | Read only                                                                                                                                                                                            | One repair session                                                                                                     |
| Fleet reviewer (`pr_reviewer_app`)            | Its own installation                                                                                                            | Pull requests, issues, contents, workflows write. Checks, statuses, metadata read. Members read when granted                                                                                         | Minted by the review runner. It reviews and approves pull requests                                                     |
| GitHub Actions workflows                      | The workflow's own repository                                                                                                   | The workflow's `permissions:` block on the built-in `GITHUB_TOKEN`                                                                                                                                   | One job. See [workflow permissions](AGENT-ACCOUNTABILITY.md) and the [table above](#which-workflows-need-an-app-token) |

No role gets Administration above read, or organisation administration. A role
never gets more than the installation holds.

A launch that needs no GitHub at all (health probes, compaction, content
summaries, clarity assessment) runs with no GitHub credential. Any other agent
launch without a target repository is refused. A first mint that fails for a
transient reason is tried three times.

### What an agent can read

On a managed host the agent's read token covers the target repository and the
internal dependencies it declares, transitively, that the installation includes.
The declarations come from each repository's default branch on GitHub, not from
the working tree. More than 100 repositories, or a failed read, refuses the
launch. On an unmanaged host the read token still covers the whole installation.

### Failing closed

On a managed host the worker:

- removes `GH_TOKEN`, `GITHUB_TOKEN` and the enterprise token variables;
- uses an empty, private `GH_CONFIG_DIR`, never the shared `gh` login;
- refuses SSH;
- gives `git` calls to GitHub a credential helper that answers only through `gh`
  with the App token, and clears other helpers;
- gives `git` commands that may fetch missing files of a partial clone the same
  settings, and never asks an askpass program. If no token can be minted, such a
  command runs with no login, so a fetch of missing files fails;
- clears every inherited git HTTP header, whatever URL it is scoped to, and
  refuses to start while `~/.netrc` holds a GitHub login, because git would send
  it first;
- refuses a `git` call to a remote, naming the config key, when a git URL holds
  a GitHub login. This also covers `git` commands in a partial clone, and
  `gh repo clone|fork|sync` and `gh pr checkout`, which run `git` with the same
  settings;
- gives every coding agent's `git` the same settings, and does not launch the
  agent while a git URL holds a GitHub login;
- never re-stages `hosts.yml`. In the container it deletes the staged copy and
  writes the git helper and App identity itself, so `hosts.yml` is not needed.
  It deletes only a proven copy: a staged `hosts.yml` with no mounted source is
  kept, startup fails naming the file, and an operator removes it.

The `review-round` and `babysitter-repair` containers are the exception: each
uses only the scoped App token its launcher hands it as `GH_TOKEN`. It must be
an App installation token (`ghs_`); anything else, or none, is refused. These
processes hold no App settings, so they cannot mint another, and their agents
run on that token rather than a scoped pair. Their agents' `git` does not get
the settings above: it relies on the container's own git configuration, which
the host's git configuration does not reach.

The fleet review runner's `gate.ts` and `post.ts` also run `git` on the host.
When their config sets `github_app_required`, that `git` uses only the reviewer
App token in `GH_TOKEN`. Both scripts need an App installation token (`ghs_`)
there and refuse anything else, and refuse to run while `~/.netrc` holds a
GitHub login. A review round's `post.ts` reads a policy
snapshot without that key, so it is covered by the paragraph above.

If preparing this private environment fails, the process is left with no usable
GitHub login, never the ambient one. The same holds for a `.config.json` that
asks for managed mode but cannot be read or loaded, and the log says so with a
`[SECURITY]` line naming the file.

A failure shows as:

- `[SECURITY] [GITHUB_APP_AUTH_REQUIRED]` in the log, with the cause;
- a refused `gh` or `git` call, and a failed authentication check;
- `[SECURITY] [GITHUB_APP_NOT_READY]` and a skipped cycle, when readiness finds
  a permanent problem; the line names the cause;
- `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]` and no agent, when a run's tokens
  cannot be made;
- a failed credential preflight (`github-app-key-missing`) and a non-zero exit
  at start-up, when the key file is missing or empty, or a managed container
  cannot write its git configuration. That exit fires the
  [`host_failure`](CALLBACKS.md#host-level-failures--callbackshost_failure)
  hook.

At start-up the worker reads the installation's `workflows` permission and
records whether it may push `.github/workflows` changes. If the read fails,
nothing is recorded and GitHub decides at the push.

### Updating the worker's checkout

On a managed host `loop.sh` and `loop.ps1` update the worker's own checkout with
an anonymous HTTPS `git pull`, using no host login or SSH key, because VibeCoder
is public. A private fork's pull fails with a message each cycle. `run.sh` and
`run.ps1` also update the checkout at each launch, with an App token, so a
private fork is updated that way if the App installation can read it.

### Readiness

Run this from the checkout root:

```bash
deno run --allow-all worker/deno/mod.ts github-app-auth --operation readiness
```

It checks the settings, the key file, the installation and its permissions, the
repositories the installation reaches, and that the App's login is in
`service_accounts`. It changes nothing on GitHub. It exits non-zero for any
error, permanent or transient.

The same check runs at the worker's authentication check. A permanent problem
refuses the cycle. A check that could not run because of a transient fault is
logged as a warning and run again next cycle. If no token can be minted at all,
the cycle is refused either way.

### Renewal and recovery

- A token is renewed when it has under 10 minutes left.
- A renewal makes up to three attempts for a transient failure (network,
  timeout, rate limit or 5xx). It waits 1 second, then 4 seconds. A
  `retry-after` replaces the wait, capped at 10 seconds. A permanent failure is
  not retried.
- After a failed series the worker waits 60 seconds (transient) or 5 minutes
  (permanent) before trying again.
- Meanwhile the held token is used until 30 seconds before it expires
  (`GITHUB_APP_RENEWAL_DEFERRED`). After that calls are refused.
- Agent tokens are refreshed separately, as
  [CONTAINMENT.md](CONTAINMENT.md#the-agents-github-credential) describes.

| Log event                                | Meaning                                                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_AUTH_REQUIRED`               | No usable token; the call was refused                                                                |
| `GITHUB_APP_NOT_READY`                   | Readiness found a permanent problem; the cycle is skipped, and the cause is in the line              |
| `GITHUB_APP_RENEWAL_DEFERRED`            | Renewal failed; the current token is still in use                                                    |
| `GITHUB_APP_CREDENTIAL_ALERT`            | A permanent failure, or a transient streak of 3 failures or 15 minutes. A transient streak that turns permanent alerts at once. Repeats hourly while failing |
| `GITHUB_APP_CREDENTIAL_RECOVERED`        | A token was issued again                                                                             |
| `GITHUB_APP_CREDENTIAL_HEALTH_UNWRITTEN` | The health record could not be saved                                                                 |
| `GITHUB_APP_REPOSITORY_NOT_INSTALLED`    | A coordination repository was left out                                                               |
| `GITHUB_APP_TOKEN_REVOKE_FAILED`         | A token could not be revoked; it lapses within the hour                                              |

The work directory holds the health record,
`.github_app_credential_health.json`. It is kept per scope, in a `scopes` map
keyed `coordination`, `installation` or the claimed repositories, and records
each scope's current streak, its cause and last success. Entries older than 24
hours are dropped. Readiness reports it.

Agent-token failures show as refused launches in the run log, not in this
record.

For a permanent cause, fix it and run readiness again:

| Cause                                 | Operator action                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| A setting is missing                  | Set the key in `.config.json`                                                           |
| Key file missing, empty or unreadable | Restore the file, mode `600`                                                            |
| GitHub rejects the key (401)          | Check the App ID, the key and the host clock; [rotate](#rotating-the-app-key) if needed |
| Installation not found or suspended   | Check the installation ID; unsuspend or reinstall the App                               |
| Missing permission                    | Grant it on the App, then accept it on the installation                                 |
| Repository not reached                | Install the App on it, or remove it from the configuration                              |
| App login not listed                  | Add `<app-slug>[bot]` to `service_accounts` on every host                               |

### Moving a host to managed mode

Each host opts in separately. A mixed fleet is fine. The worker never falls back
by itself.

1. Create the App with the permissions above and install it on the repositories.
2. Add the App's login and the claim account to `service_accounts` on **every**
   host, as for any
   [identity switch](CONFIGURATION.md#-switching-the-worker-github-identity).
3. Put the key file on the host, mode `600`. Remove any login held in a git
   remote URL or `insteadOf` rule, because managed git refuses it.
4. Run readiness first, while the host is still unmanaged. It takes the settings
   as flags:

   ```bash
   deno run --allow-all worker/deno/mod.ts github-app-auth \
     --operation readiness --app-id 123456 --installation-id 789012 \
     --private-key-path ~/.vibe-coder/credentials/gh/github-app.pem \
     --claim-assignee fleet-claims
   ```

5. Set the keys and `github_app_required: true`, then restart the worker.
6. Run readiness again without flags.

Agents already running keep the tokens they have until their run ends. To roll
back, set `github_app_required` to `false` and restart the worker. Restore the
`gh` login first if you removed it.

Without the key nothing changes, including the
[documented fallback](../SECURITY.md#-github-app-auth-fallback).

### Known limits

- `./run.sh upgrade` cannot mint an App token (#6570).
- A worker token that GitHub revokes early is not noticed until it is renewed,
  at most about 50 minutes later.
- Setup's own `gh` calls use the operator's login (#6571).
- On native (non-container) Linux without user namespaces, the worker cannot
  hide the key from an agent. macOS has no such mask either.
- A child process that runs `git` on its own relies on the environment the
  worker gives it.
- `loop.sh` and `loop.ps1` skip the checkout pull, with a message, while
  `~/.netrc`, the remote URL (`insteadOf` rules applied) or a git HTTP header
  holds a login.
- Git configuration that an `includeIf "gitdir:"` rule adds only for a
  repository `git clone` is about to create is not read before that clone, so
  keep logins out of such files.
- The health record is written without a lock. Two scopes finishing at the same
  moment can lose one update. The next renewal corrects it. The log events are
  unaffected.

### Claims

The assignee is the claim lock that every host checks. GitHub's documentation
describes assignees as people, and the only App it says you may be able to
assign is its own Copilot. On 22 December 2026 GitHub's
[check whether a user can be assigned](https://docs.github.com/en/rest/issues/assignees#check-if-a-user-can-be-assigned)
answered "no" for an App that already comments on this repository.

So the App assigns a user account instead, named by `github_app_claim_assignee`:

- Use a dedicated service account with write access to the monitored
  repositories, never a person's: the worker assigns and unassigns it. No host
  needs its token. Do not use a login that a host still signs in with, because
  that host removes the assignment when it loses a race.
- Spell it as GitHub shows it and list it in `service_accounts` on every host,
  with the App's login, so hosts that still use a PAT honour the claim.
- Competing hosts are told apart by their claim comments, as they are today when
  they share a login. The earliest comment wins, and the loser leaves the
  assignment for the winner.
- After assigning, the worker reads the issue back. If the account is not there,
  or the read fails, the claim is dropped.
- With the setting missing, no issue is claimed.

### The App's login

An installation token cannot ask GitHub who is signed in. The worker answers
`gh api user` itself with `<app-slug>[bot]`, which it reads from the App with
the App's key. Commands such as `merge-if-checks-passed` and adding a repository
therefore work, and the App's own pull requests and comments are recognised as
the worker's. If the login cannot be read, the command fails.

A host that still uses a PAT recognises the App's pull requests, claims, labels
and edits from `service_accounts`. The exception is a comment read through
`gh ... --json comments`, which gives only the App's bare name. Such a host
ignores it, because a user could have that name. Its check for a run already in
the same milestone then relies on the assigned account alone.

`./setup.sh` is not changed. It runs with the operator's own `gh` login, which
holds the administration rights the App should not have.

### Check first on a disposable repository

This is tested against a simulated GitHub only. Before using it on a production
host, confirm with a real installation token that:

- the App can assign and unassign the account, and a second host is refused;
- a claim, a pull request and its merge complete, and a stopped run's claim is
  recovered;
- git reaches GitHub over HTTPS as the App.

## Rotating the App key

1. Generate a second key for the App. Both work until one is deleted.
2. **Workflows:** replace the `production` Environment secret, run each
   environment workflow by hand and confirm it opens or updates its pull
   request. Federated workflows have no key.
3. **Hosts:** on each host, write the new key to a new file with mode `600` and
   move it over the old one between runs. Tokens already minted last up to an
   hour.
4. Confirm that each host's next run has no `GITHUB_APP_AUTH_` or
   `GITHUB_APP_CREDENTIAL_ALERT` event in its log.
5. Delete the old key from the App, then delete any copies.

If a key may have leaked, delete it from the App first and accept that the
workers stop until step 3 is done. To stop federated minting, delete the trust
policy.
