# 🪪 GitHub App Identity Instead of Shared PATs

How to move dependency-update workflows and the worker's own GitHub calls from
a shared personal access token (PAT) to a GitHub App (Issue #5861).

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

| Workflow | Runs on | Needs | Token |
| --- | --- | --- | --- |
| `cargo-upgrade.yml` | `schedule`, `workflow_dispatch` on the default branch | Push a branch and open a pull request whose CI starts | App token |
| `deno-outdated.yml` | `schedule`, `workflow_dispatch` on the default branch | The same | App token |
| Every other template | Pull requests and scans | Read the repository, or write its own issues | `GITHUB_TOKEN` |

A pull request opened with `GITHUB_TOKEN` does not start other workflows, so
its required checks never run. That is the only reason these two need more.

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
  output or an artefact, it is masked in the log, and it is revoked when the
  job ends.
- **A trust policy cannot require those narrower permissions.** Any run that
  matches the policy can ask for everything the App's installation allows.
  Review changes to these workflow files as security changes, and keep the
  App's own permissions and repositories to the minimum.
- Never add mint authority to a job that checks out a pull request, runs on
  `pull_request_target`, or puts issue or branch text into a shell.

## Limits of federation

GitHub App federation is a public preview. As documented in December 2026:

- An App holds at most **10** trust policies. Each covers one top-level workflow
  file, repository and branch. A reusable workflow does not combine its callers.
  Setup refuses an eleventh federated entry. Use `environment` for the rest;
  do not create extra Apps to get around the limit.
- Only GitHub Actions can be the issuer, and a federated credential serves only
  the endpoints that read the App or an installation and create an installation
  token. An enterprise installation still needs a private key.
- The workers run outside Actions, so they cannot use it. They keep a private
  key, as below.

## The worker's own identity

With `github_app_required` the worker uses its GitHub App or nothing:

```json
{
  "github_app_id": "123456",
  "github_app_installation_id": "789012",
  "github_app_private_key_path": "~/.vibe-coder/credentials/gh/github-app.pem",
  "github_app_required": true
}
```

- The key must be a file only the worker's account can read. The path above is
  already mounted read-only in the container, and the agent's credential mask
  hides it.
- Each `gh` call, and each `git` call that may contact a remote over HTTPS, gets
  a token limited to the run's repositories.
- If the App is not fully configured, or GitHub refuses the token, the call is
  refused, the startup check fails and no agent starts. The log shows
  `[SECURITY] [GITHUB_APP_AUTH_REQUIRED]`. The shared login is not tried.
- Add the App's login, `<app-slug>[bot]`, to `service_accounts` on every host
  first, as for any [identity switch](CONFIGURATION.md#-switching-the-worker-github-identity).

Without the key nothing changes, including the
[documented fallback](../SECURITY.md#-github-app-auth-fallback).

**Not ready for a production host.** These have not been proven with an
installation token and must be checked on a disposable repository first:

- Claiming an issue assigns the worker's login to it. GitHub may not accept an
  App as an assignee.
- A few commands still ask GitHub for the signed-in user, which an installation
  token cannot answer: `merge-if-checks-passed`, adding a repository, and some
  pull request comment and linking checks. They fail; they do not use another
  login.
- Git over SSH on the host (`ssh_key_path`) uses the SSH key, not the App.

## Rotating the App key

1. Generate a second key for the App. Both work until one is deleted.
2. **Workflows:** replace the `production` Environment secret, run each
   environment workflow by hand and confirm it opens or updates its pull
   request. Federated workflows have no key.
3. **Hosts:** on each host, write the new key to a new file with mode `600` and
   move it over the old one between runs. Tokens already minted last up to an
   hour.
4. Confirm that each host's next run has no `GITHUB_APP_AUTH_` event in its log.
5. Delete the old key from the App, then delete any copies.

If a key may have leaked, delete it from the App first and accept that the
workers stop until step 3 is done. To stop federated minting, delete the trust
policy.
