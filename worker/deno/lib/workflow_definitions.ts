/**
 * GitHub Actions workflow specifications per language.
 *
 * Defines the expected workflows that the setup process checks for
 * and recommends. Each specification includes detection patterns for
 * auditing existing workflows and template YAML for creating new ones.
 *
 * Issue #1392: Define expected GitHub Actions workflow specifications per language.
 */

import { SHELLCHECK_TEMPLATE_SCAN } from "./shellcheck_template.ts";
import type { RepoVisibility } from "./repo_visibility.ts";
import {
  CANONICAL_MINIMUM_DEPENDENCY_AGE,
  INTERNAL_SCOPE_EXCLUDES,
} from "./deno_minimum_dependency_age.ts";
import { pinnedAction, SEMGREP_IMAGE } from "./pinned_actions.ts";
import { FLEET_NODE_VERSION } from "./node_runtime_policy.ts";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  EXPLOITED_COMMENT,
  EXPOSURE_SHOWN,
  TRACKING_LINES,
  WRITER_LINES,
} from "./advisory_lifecycle.ts";
import { KEV_CATALOGUE_URL } from "./advisory_exploitation.ts";
import { ubuntuSecurityFloorStep } from "./ubuntu_security_workflow.ts";
import {
  CONTAINER_DENO_VERSION,
  CONTAINER_RUST_VERSION,
  GITLEAKS_PIN,
  MARKDOWNLINT_CLI2_VERSION,
  NPM_PIN,
  SHELLCHECK_PIN,
} from "./workflow_tool_pins.ts";

// ---------------------------------------------------------------------------
// Shared hardening fragments (Issue #1639)
// ---------------------------------------------------------------------------
//
// The fleet's own GitHub Actions audit scans every repository it monitors,
// including the ones it has just provisioned. Before Issue #1639 only the
// gitleaks template (Issue #594) was shaped to pass that audit, so a freshly
// set-up repository immediately accrued a pile of audit issues against
// workflows the fleet itself had written. These fragments carry the audit's
// requirements into every template, and
// `worker/deno/tests/workflow_template_audit_conformance_test.ts` runs the
// audit's own native pre-filers over the rendered templates so the two
// cannot drift apart.

/**
 * Explicit `pull_request` target branches.
 *
 * A GitHub branch filter `*` never matches a `/`, so the former `["*"]` read
 * as "every branch" while silently skipping every `milestone/<slug>` PR
 * (Issue #1300) — the dominant merge path in this fleet. The targets are
 * listed explicitly instead, which is what the milestone-branch-filter
 * pre-filer requires.
 */
const PULL_REQUEST_BRANCHES = "[Develop, main, milestone/*]";

/**
 * `pull_request` activity types for the dependency-audit templates
 * (`cargo-audit`, `npm-audit`, `java-dependency-check`).
 *
 * GitHub's default types (opened, synchronize, reopened) leave out
 * `ready_for_review`, so a pull request opened as a draft and later marked
 * ready kept only the advisory result of its draft-time run, however old.
 * Listing it gives every non-draft pull request a fresh audit when it becomes
 * release-bound, unchanged lockfile included (Issue #5717). Drafts are still
 * audited rather than skipped: a skipped job reports success and could
 * satisfy a required check before the ready-time run starts.
 */
const PULL_REQUEST_AUDIT_TYPES =
  "[opened, synchronize, reopened, ready_for_review]";

/**
 * Cancelling concurrency group (audit check #4). Only the latest run for a
 * given ref matters, so cancellation stops rapid pushes — or overlapping
 * scheduled runs — spawning parallel, redundant work.
 */
const CONCURRENCY_BLOCK =
  `# Only the latest run for a given ref matters, so a per-ref group with
# cancellation stops rapid pushes (or overlapping scheduled runs)
# spawning parallel, redundant work.
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true`;

/**
 * Job timeout for scan and quality jobs (audit check #5). Without an
 * explicit timeout a wedged job holds a runner for GitHub's six-hour
 * default.
 */
const SCAN_TIMEOUT_MINUTES = 10;

/**
 * Job timeout for dependency-update jobs, which resolve the whole
 * dependency graph and then open a pull request.
 */
const DEPENDENCY_UPDATE_TIMEOUT_MINUTES = 20;

/**
 * Checkout `with:` block for a job that only reads the repository.
 *
 * By default `actions/checkout` writes the workflow's `GITHUB_TOKEN` into
 * `.git/config`, where any later step — including a compromised dependency —
 * can read it. A scan/build/lint job does not need that, so the credential is
 * not left on disk. The exception is the `semgrep` template, which keeps it
 * (Issue #6292).
 */
const CHECKOUT_NO_CREDENTIALS = `        with:
          # The checkout credential is not needed, so do not leave it in
          # .git/config where a later step could read it.
          persist-credentials: false`;

/**
 * Checkout `with:` block for a job that compares a pull request with its base.
 * The two commits are GitHub's test merge and its parents, so
 * {@link BASE_OF_MERGE_STEP} needs no second fetch.
 */
const CHECKOUT_MERGE_CANDIDATE =
  `${CHECKOUT_NO_CREDENTIALS}\n          fetch-depth: 2`;

/**
 * Checks the base out into `base/` on a pull request. It is the first parent of
 * the test merge being audited, not the event's `base.sha`: GitHub updates the
 * two separately, and an older base would blame the pull request for exposure
 * the base branch already has (Issue #5939).
 */
const BASE_OF_MERGE_STEP =
  `      # On a pull request the exact base of the test merge supplies what the
      # candidate is compared with (Issues #5717, #5939).
      - name: Check out the base
        if: github.event_name == 'pull_request'
        run: |
          set -euo pipefail
          if ! git rev-parse --quiet --verify 'HEAD^2' >/dev/null; then
            echo "::error::the candidate is not a merge commit, so its base is unknown" >&2
            exit 1
          fi
          git worktree add --detach base 'HEAD^1'`;

/**
 * Exact `cargo-audit` version installed by the cargo-audit template.
 *
 * A `run:` install is not a manifest, so no dependency manager governs it.
 * `--locked` makes cargo use the crate's own `Cargo.lock` instead of
 * re-resolving its dependency tree to the newest crates.io releases on every
 * run, which would otherwise land outside the 24h supply-chain quarantine.
 * Bump in lock-step with `.github/workflows/cargo-audit.yml`, which tests keep
 * equal to this constant, so bumps stay deliberate.
 */
const CARGO_AUDIT_VERSION = "0.23.0";

/**
 * setup-node pinned to the fleet's patched Node, then the effective runtime
 * asserted before any input is processed (Issue #6015).
 */
const SETUP_NODE_STEPS = `      - uses: ${pinnedAction("actions/setup-node")}
        with:
          node-version: "${FLEET_NODE_VERSION}"
      - name: Assert Node runtime
        run: test "$(node --version)" = "v${FLEET_NODE_VERSION}"
      - name: Install the fleet npm
        run: |
          set -euo pipefail
          workdir="$(mktemp -d)"
          trap 'rm -rf "$workdir"' EXIT
          archive="$workdir/npm.tgz"
          curl -fsSL --retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20 \\
            -o "$archive" "https://registry.npmjs.org/npm/-/npm-${NPM_PIN.version}.tgz"
          echo "${NPM_PIN.sha256.noarch}  $archive" | sha256sum -c -
          npm install -g --ignore-scripts "$archive"
          hash -r
          test "$(npm --version)" = "${NPM_PIN.version}"`;

/**
 * Exact `cargo-edit` version installed by the cargo-upgrade template.
 *
 * A `run:` install is not a manifest, so no dependency manager governs it.
 * `--locked` makes cargo use the crate's own `Cargo.lock` instead of
 * re-resolving its dependency tree to the newest crates.io releases on every
 * run, which would otherwise land outside the 24h supply-chain quarantine.
 * Bump in lock-step with `.github/workflows/cargo-upgrade.yml`, which tests keep
 * equal to this constant, so bumps stay deliberate.
 */
const CARGO_EDIT_VERSION = "0.13.14";
const CARGO_LLVM_COV_VERSION = "0.9.4";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Specification for a GitHub Actions workflow. */
export interface WorkflowSpec {
  /** Unique identifier, e.g. "gitleaks", "cargo-audit". */
  id: string;
  /** Template requires the separately provisioned Ubuntu advisory guard. */
  ubuntuSecurityGuard?: boolean;
  /** Human-readable name. */
  name: string;
  /** Which languages this applies to, or "universal" for all repos. */
  appliesTo: "universal" | string[];
  /** Root project files required by templates that run tools from the root. */
  rootProjectMarkers?: string[];
  /** Trigger events (e.g. "pull_request", "schedule"). */
  triggers: string[];
  /**
   * Groups of detection patterns. A workflow is considered "present" when
   * at least one pattern from EACH group matches the workflow content.
   *
   * Semantics: groups are AND-combined; patterns within a group are
   * OR-combined (i.e. alternative valid implementations of the same
   * capability). A spec that requires all of `[A, B, C]` should be modelled
   * as `[["A"], ["B"], ["C"]]`. A spec that accepts any one of `[A, B, C]`
   * as the implementation should be modelled as `[["A", "B", "C"]]`.
   */
  detectionPatternGroups: string[][];
  /**
   * Human-readable capability label per detection group. Same length as
   * `detectionPatternGroups`; `capabilities[i]` describes the capability
   * that `detectionPatternGroups[i]` verifies (e.g. "Linting" for the
   * group `["cargo clippy", "clippy"]`). When absent or shorter than the
   * groups array, the rendering layer falls back to the first pattern in
   * the group as the label.
   */
  capabilities?: string[];
  /** Suggested workflow filename. */
  suggestedFilename: string;
  /** Template YAML content. */
  template: string;
  /**
   * The same workflow authenticated with a GitHub App token, for repositories
   * the operator selected in `app_token_workflows` (Issue #5861). Absent where
   * the workflow does not need an App token.
   */
  appTokenTemplates?: Readonly<Record<AppCredentialPath, string>>;
  /** Category of the workflow. */
  category: "security" | "dependency-update" | "quality";
  /**
   * Repository visibilities for which this spec applies.
   *
   * - `"any"` (default when omitted) — apply to all repositories.
   * - `"public-only"` — apply only to public repositories. Specs that
   *   require a feature only available on public repos (e.g. GitHub
   *   Advanced Security's dependency-review action without a paid GHAS
   *   licence on private repos) should opt in to this scope so the
   *   workflow auditor does not raise issues against private repos.
   *
   * Issue #1753.
   */
  visibilityScope?: "any" | "public-only";
  /**
   * The template is a Dependabot configuration (`.github/dependabot.yml`),
   * not a GitHub Actions workflow. Dependabot reads it only from that path.
   *
   * Issue #4904.
   */
  dependabotConfig?: boolean;
  /**
   * Detection-pattern groups evaluated against `.github/dependabot.yml`
   * for a `dependabotConfig` spec, in place of `detectionPatternGroups`.
   * Tool-name patterns such as `dependabot` or `renovate` appear in almost
   * any Dependabot config (header comments, docs URLs), so the config is
   * matched only on its `package-ecosystem` entry. Falls back to
   * `detectionPatternGroups` when omitted.
   *
   * For a `dependabotConfig` spec the `package-ecosystem` entries belong only
   * here: `detectionPatternGroups` hold only patterns that mean real update
   * tooling in a workflow file (e.g. Renovate), because a Dependabot config
   * under `.github/workflows/` is never read.
   *
   * Issues #4904, #5026.
   */
  dependabotConfigPatternGroups?: string[][];
}

/** The repo-relative path Dependabot reads its configuration from (Issue #4904). */
export const DEPENDABOT_CONFIG_PATH = ".github/dependabot.yml";

/** The fallback path Dependabot also reads its configuration from (Issue #4904). */
export const DEPENDABOT_CONFIG_YAML_PATH = ".github/dependabot.yaml";

/**
 * The repo-relative path a spec's template belongs at: the Dependabot
 * configuration path for a `dependabotConfig` spec, otherwise the
 * workflow file under `.github/workflows/`.
 *
 * Issue #4904.
 */
export function specRepoPath(spec: WorkflowSpec): string {
  return spec.dependabotConfig
    ? DEPENDABOT_CONFIG_PATH
    : `.github/workflows/${spec.suggestedFilename}`;
}

// ---------------------------------------------------------------------------
// Universal workflows (all repos)
// ---------------------------------------------------------------------------

const gitleaks: WorkflowSpec = {
  id: "gitleaks",
  name: "Gitleaks Secrets Detection",
  appliesTo: "universal",
  triggers: ["pull_request"],
  detectionPatternGroups: [["gitleaks/gitleaks-action", "gitleaks"]],
  capabilities: ["Secret scanning"],
  suggestedFilename: "gitleaks.yml",
  category: "security",
  // Use the container's verified CLI for licensed and licence-less PRs alike.
  // The full-range and merged-result scans mirror our local PR job.
  template: `name: Gitleaks

# No scanning-secrets environment or GITLEAKS_CONFIG is assumed in a new repo.
# The open-source CLI needs no licence and uses the container's verified pin.
on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read
  pull-requests: read

${CONCURRENCY_BLOCK}

jobs:
  gitleaks:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: ${pinnedAction("actions/checkout")}
        with:
          persist-credentials: false
          # Full history, so both ends of base..head resolve. On a pull
          # request checkout leaves HEAD at refs/pull/N/merge, the merged
          # result the last step scans.
          fetch-depth: 0
      - name: Install gitleaks
        env:
          GITLEAKS_VERSION: "${GITLEAKS_PIN.version}"
          GITLEAKS_SHA256: "${GITLEAKS_PIN.sha256.amd64}"
        run: |
          set -euo pipefail
          # Pinned by version and verified against a published SHA-256
          # checksum so a tampered release cannot run in CI.
          mkdir -p "$RUNNER_TEMP/bin"
          gl="gitleaks_\${GITLEAKS_VERSION}_linux_x64.tar.gz"
          curl -sSfL -o "$gl" \
            "https://github.com/gitleaks/gitleaks/releases/download/v\${GITLEAKS_VERSION}/\${gl}"
          echo "\${GITLEAKS_SHA256}  \${gl}" | sha256sum -c -
          tar -xzf "$gl" -C "$RUNNER_TEMP/bin" gitleaks
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
      - name: Scan every commit in the pull request (base..head)
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: |
          set -euo pipefail
          for sha in "$BASE_SHA" "$HEAD_SHA"; do
            if ! git cat-file -e "\${sha}^{commit}" 2>/dev/null; then
              echo "::error::commit \${sha} is not in the checkout, so \${BASE_SHA}..\${HEAD_SHA} cannot be scanned"
              exit 1
            fi
          done
          count="$(git rev-list --count "\${BASE_SHA}..\${HEAD_SHA}")"
          echo "Scanning \${count} commit(s): \${BASE_SHA}..\${HEAD_SHA}"
          gitleaks git \
            --redact --no-banner --exit-code 1 \
            --log-opts="--diff-merges=first-parent \${BASE_SHA}..\${HEAD_SHA}" .
      - name: Scan the merged result (refs/pull/N/merge)
        env:
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: |
          set -euo pipefail
          merge_sha="$(git rev-parse HEAD)"
          if ! second_parent="$(git rev-parse --verify --quiet "\${merge_sha}^2")" \
            || [ "$second_parent" != "$HEAD_SHA" ]; then
            echo "::error::HEAD \${merge_sha} is not the merge of the PR head \${HEAD_SHA}, so the merged result cannot be scanned"
            exit 1
          fi
          base_tip="$(git rev-parse "\${merge_sha}^1")"
          echo "Scanning the merged result: \${base_tip}..\${merge_sha}"
          # --first-parent diffs the merge against the base tip, the diff a
          # squash merge lands. \`-1 -p <merge>\` alone shows no diff for a
          # merge commit and scans nothing.
          gitleaks git \
            --redact --no-banner --exit-code 1 \
            --log-opts="--first-parent --diff-merges=first-parent -1 \${merge_sha}" .
`,
};

const semgrep: WorkflowSpec = {
  id: "semgrep",
  name: "Semgrep SAST Scanning",
  appliesTo: "universal",
  triggers: ["pull_request"],
  detectionPatternGroups: [["semgrep/semgrep-action", "semgrep"]],
  capabilities: ["SAST scanning"],
  suggestedFilename: "semgrep.yml",
  category: "security",
  // The container image is pinned to an immutable digest — identical to
  // this repository's own .github/workflows/semgrep.yml — so a hijacked
  // `latest` tag cannot run in CI (Issue #3645). No SEMGREP_APP_TOKEN is
  // passed: `semgrep ci` exits fatally when a token is combined with an
  // explicit `--config` (Issue #4341; semgrep v1.173.0
  // cli/src/semgrep/commands/ci.py), so the scan stays a plain p/default
  // scan like the local gate stage in semgrep_check.ts.
  // The checkout token stays: on a pull request `semgrep ci` runs
  // `git fetch origin`, which a private repo refuses without it. The trade-off
  // is a read-only `contents: read` token on disk while the digest-pinned
  // Semgrep image runs; without it a private repo has no scan (Issue #6292).
  template: `name: Semgrep

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  semgrep:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    container:
      image: ${SEMGREP_IMAGE}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
        with:
          # Keep the read-only job token: on a pull request semgrep ci runs
          # git fetch origin, which a private repository refuses without it.
          persist-credentials: true
      # Without --no-suppress-errors, semgrep ci exits 0 when the scan fails.
      - run: semgrep ci --config p/default --no-suppress-errors
`,
};

// actions/dependency-review-action runs free on public repos but requires
// GitHub Advanced Security (GHAS) on private repos. Marking this spec
// `visibilityScope: "public-only"` keeps workflow-sync from raising it
// against private repos where it would be a permanently failing check.
// (Issues #1656 — original removal; #1753 — visibility-aware filter;
//  #1754 — re-introduction as public-only.)
const dependencyReview: WorkflowSpec = {
  id: "dependency-review",
  name: "Dependency Review",
  appliesTo: "universal",
  visibilityScope: "public-only",
  triggers: ["pull_request"],
  detectionPatternGroups: [[
    "actions/dependency-review-action",
    "dependency-review-action",
  ]],
  capabilities: ["Dependency vulnerability and licence review"],
  suggestedFilename: "dependency-review.yml",
  category: "security",
  // Mirrors the canonical template documented in the archived
  // pr-summary-1634 — the detection patterns are unchanged, so workflow
  // files copied from that PR keep classifying as `present` — with the
  // actions pinned to commit SHAs (Issue #3645).
  template: `name: Dependency Review

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  dependency-review:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
      - uses: ${pinnedAction("actions/dependency-review-action")}
`,
};

// ---------------------------------------------------------------------------
// Rust workflows
// ---------------------------------------------------------------------------

/**
 * Renders the base-vs-candidate non-regression verdict of the fleet audit
 * templates (Issue #5717). This function is the single owner of that verdict:
 * it compares the advisory keys of the candidate lockfile with those of the
 * base branch's lockfile (`$base` and `$candidate`), writes the step summary
 * under `## ${heading}` (advisories the base already has are listed as tracked
 * at the same `${existingLabel}`; new ones as new exposure), and fails the step
 * only when the pull request adds exposure the base does not have.
 * `emptyMessage` is the summary line used when neither set has an advisory.
 * The text is indented for a `run: |` block and has no trailing newline, so
 * the caller supplies the line break after it.
 */
function nonRegressionVerdict(
  heading: string,
  existingLabel: string,
  emptyMessage: string,
): string {
  return `          new="$(comm -13 <(printf '%s\\n' "$base" | sed '/^$/d') <(printf '%s\\n' "$candidate" | sed '/^$/d'))"
          tracked="$(comm -12 <(printf '%s\\n' "$base" | sed '/^$/d') <(printf '%s\\n' "$candidate" | sed '/^$/d'))"
          {
            echo "## ${heading}"
            echo
            if [ -n "$tracked" ]; then
              echo "Advisory already on the base branch at the same ${existingLabel} (existing exposure, not a clean scan):"
              printf '%s\\n' "$tracked" | sed 's/^/- /'
            fi
            if [ -n "$new" ]; then
              echo "New or changed exposure in this pull request:"
              printf '%s\\n' "$new" | sed 's/^/- /'
            fi
            if [ -z "$tracked" ] && [ -z "$new" ]; then
              echo "${emptyMessage}"
            fi
          } >> "$GITHUB_STEP_SUMMARY"
          if [ -n "$new" ]; then
            echo "::error::this pull request adds advisory exposure the base branch does not have:"
            printf '%s\\n' "$new"
            exit 1
          fi`;
}

/**
 * Shell that sets `locks` to every lockfile called `name` in the checkout,
 * nested ones included, one relative path a line (Issue #5939). `withBase`
 * leaves out `base/`, where {@link BASE_OF_MERGE_STEP} put the base branch.
 */
function lockfilePaths(name: string, withBase: boolean): string {
  const base = withBase ? " -o -path ./base" : "";
  return `          # Every ${name} in the checkout, nested ones included.
          locks="$(find . \\( -name .git -o -name node_modules${base} \\) -prune -o -type f -name ${name} -print | sed 's|^\\./||' | sort)"`;
}

/**
 * Shell function `audit_tree`: the exposure keys of every lockfile in `locks`,
 * read under the prefix `$1` ("" for the candidate, "base/" for the base). A
 * nested lockfile's keys end in its path. The base may lack a lockfile, whose
 * exposure is then all new; every candidate lockfile must scan.
 */
function auditTree(name: string): string {
  return `          audit_tree() {
            local lock keys key
            while IFS= read -r lock; do
              [ -n "$lock" ] || continue
              if [ -n "$1" ] && [ ! -f "$1$lock" ]; then continue; fi
              keys="$(audit_keys "$1$lock" | sort -u)" || return 1
              [ -n "$keys" ] || continue
              if [ "$lock" = ${name} ]; then
                printf '%s\\n' "$keys"
              else
                while IFS= read -r key; do
                  printf '%s\\n' "$key in $lock"
                done <<< "$keys"
              fi
            done <<< "$locks"
          }`;
}

/**
 * jq function `exposuretext`: a path from the checkout as issue text. One with
 * unusual characters is not written at all.
 */
const EXPOSURE_TEXT_JQ =
  `def exposuretext: if test("^[A-Za-z0-9@._/+ -]{1,300}$") then . else "a path this workflow does not print" end;`;

/** Text as a jq string literal that is safe inside a single-quoted script. */
const jqText = (text: string): string =>
  JSON.stringify(text).replaceAll("'", "\\u0027");

/**
 * jq filter shared by the cargo-audit template's two jobs: a
 * `cargo audit --json` result is complete and agrees with the exit status
 * `$status` (1 exactly when it lists a vulnerability) (Issue #5717).
 */
const CARGO_AUDIT_RESULT_JQ =
  `(.vulnerabilities.list | type == "array") and ((.vulnerabilities.list | length > 0) == ($status == 1)) and all(.vulnerabilities.list[]; (.advisory.id | type == "string") and (.package.name | type == "string") and (.package.version | type == "string") and (.package.source == null or (.package.source | type == "string")))`;

/** Seconds a deferred tracking issue waits before its review date. */
const REVIEW_INTERVAL_SECONDS = DEFAULT_REVIEW_INTERVAL_HOURS * 3600;

/**
 * The ecosystem's own tracking-marker reader, exactly as it is rendered in the
 * template's jq (for example `vibe-advisory-track key=\"(?<key>npm:`). The
 * `track` job reads only its own ecosystem's markers, so this is also the
 * detection pattern that tells a workflow with no `track` job from one with it.
 * It does not change with the `tracker` field.
 */
function advisoryTrackingReader(ecosystem: string): string {
  const escapedEcosystem = ecosystem.replaceAll(".", "\\\\.");
  return `vibe-advisory-track key=\\"(?<key>${escapedEcosystem}:`;
}

/**
 * The single owner of tracking-issue reconciliation for the fleet audit
 * templates (Issue #5717). It runs in a step that has already set `issue()`,
 * `today` and a JSON array `$groups`, one element per advisory and dependency:
 * `{id, name, aliases: [..], versions: [..], details: [string lines, each
 * already starting with "- "], fix: {state: "actionable"|"deferred"|"unknown",
 * note: string, lead?: string}}` (the actionable line begins "suitable: "
 * unless `lead` replaces it). The tracking key is `<ecosystem>:<name>`. It files, updates,
 * promotes and closes issues to match, and fails the run on an unknown fix.
 * `tracker` is the spec id written into the marker; only issues naming it, or
 * older unnamed ones without an `advisory-track` body line, are touched.
 * `promoteComment` is the ecosystem-specific promotion comment; it is placed
 * inside a double-quoted shell string, so it must not contain double quotes,
 * backticks or `$`.
 */
function advisoryTrackingIssues(
  ecosystem: string,
  tracker: string,
  promoteComment: string,
): string {
  return `          # CVE ids CISA lists as exploited (Issue #5939). The catalogue is keyed
          # by CVE id only, and one that cannot be read in full fails the run
          # before anything is written.
          exploited='[]'
          if printf '%s' "$groups" | jq -e 'any(.[].aliases[]; startswith("CVE-"))' >/dev/null; then
            if ! exploited="$(curl --fail --silent --show-error --location --max-time 60 "${KEV_CATALOGUE_URL}" |
                jq -ce --argjson groups "$groups" 'if (.vulnerabilities | type == "array" and length > 0 and all(.[]; .cveID | type == "string")) and .count == (.vulnerabilities | length) then [.vulnerabilities[].cveID] as $all | [$groups[].aliases[] | select(startswith("CVE-"))] | unique | map(select(. as $id | $all | any(. == $id))) else error("incomplete catalogue") end')"; then
              echo "::error::the CISA exploited vulnerabilities catalogue could not be read; no tracking issue was changed" >&2
              exit 1
            fi
          fi
          # A public repository's issues never say how it is exposed.
          visibility="$(gh repo view "$REPO" --json visibility --jq .visibility)"
          case "$visibility" in
            PUBLIC) public=true ;;
            PRIVATE|INTERNAL) public=false ;;
            *) echo "::error::the repository's visibility could not be read; no tracking issue was changed" >&2; exit 1 ;;
          esac
          issues="$(issue list --state open --limit 1000 --json number,body,author)"
          if [ "$(printf '%s' "$issues" | jq 'length')" -ge 1000 ]; then
            echo "::error::too many open issues to find the tracking issues; no tracking issue was changed" >&2
            exit 1
          fi
          # Tracking issues of this ecosystem, by the first-line marker, from
          # the workflow's own author only. The marker names its tracker; an
          # older one without that is ours unless advisory-track wrote the body.
          tracked="$(printf '%s' "$issues" | jq -c '
            [.[]
              | select(.author.login == "app/github-actions"
                or .author.login == "github-actions[bot]"
                or .author.login == "github-actions")
              | . as $i
              | ($i.body | split("\\n")[0] | rtrimstr("\\r")
                | capture("^<!-- ${
    advisoryTrackingReader(ecosystem)
  }[^\\"]{0,200})\\" aliases=\\"(?<aliases>[^\\"]{0,200})\\" state=\\"(?<state>[^\\"]{0,200})\\" first-seen=\\"(?<first>[^\\"]{0,200})\\" recheck=\\"[^\\"]{0,200}\\"( tracker=\\"(?<tracker>[^\\"]{0,200})\\")? -->$")) as $m
              | select($m.tracker == "${tracker}" or ($m.tracker == null and
                  ($i.body | split("\\n") | any(startswith(${
    jqText(WRITER_LINES.advisoryTrack)
  })) | not)))
              | {number: $i.number, body: $i.body, key: $m.key,
                  aliases: ($m.aliases | split(",")), state: $m.state,
                  first: $m.first,
                  fixSince: ([$i.body | capture("\\n- Fix availability date: (?<d>[0-9]{4}-[0-9]{2}-[0-9]{2}) ") | .d] | first // "")}]')"
          actions="$(jq -nc --argjson groups "$groups" --argjson tracked "$tracked" --argjson exploited "$exploited" --argjson public "$public" --arg today "$today" '
            def key: "${ecosystem}:" + .name;
            def exploited: .aliases | any(. as $a | $exploited | any(. == $a));
            def exposure:
              if $public then ${jqText(TRACKING_LINES.exposureWithheld)}
              else (.exposure // []) as $e | "- Exposure: " + ($e[:${EXPOSURE_SHOWN}] | join(", "))
                + (if ($e | length) > ${EXPOSURE_SHOWN} then " and \\(($e | length) - ${EXPOSURE_SHOWN}) more" else "" end) end;
            def exploitation:
              if exploited then ${jqText(TRACKING_LINES.exploited)}
              elif (.aliases | any(startswith("CVE-"))) then ${
    jqText(TRACKING_LINES.notExploited)
  }
              else ${jqText(TRACKING_LINES.exploitationUnknown)} end;
            def handling: if $public then ${
    jqText(TRACKING_LINES.handlingPublic)
  } else ${jqText(TRACKING_LINES.handlingInternal)} end;
            def state: .fix.state;
            # A deferred advisory is reviewed again one review interval after
            # the scan day (the next weekly run); others carry no date.
            # Restates recheckFor (advisory_lifecycle.ts); parity tests keep the two in step.
            def recheck: if state == "deferred" then ($today + "T00:00:00Z" | fromdateiso8601 + ${REVIEW_INTERVAL_SECONDS} | todate) else "" end;
            def matches($g; $t):
              $t.key == ($g | key) and ($g.aliases | any(. as $x | $t.aliases | any(. == $x)));
            # The day a scan first found a suitable fix; it is kept while the
            # advisory stays actionable and dropped when no fix is verified.
            def fixdate($fixSince):
              if state == "actionable" then (if $fixSince == "" then $today else $fixSince end) + " (the first scan that found a suitable fix)"
              elif state == "deferred" then "none (no suitable fixed version is verified yet)"
              else "unknown (the fix could not be determined)" end;
            def body($first; $fixSince): [
              "<!-- vibe-advisory-track key=\\"" + key + "\\" aliases=\\"" + (.aliases | join(",")) + "\\" state=\\"" + state + "\\" first-seen=\\"" + $first + "\\" recheck=\\"" + recheck + "\\" tracker=\\"${tracker}\\" -->",
              "- Advisory aliases: " + (.aliases | join(", ")),
              "- Dependency: " + key,
              "- Affected resolved versions: " + (.versions | join(", ")),
              (.details[]),
              exposure,
              exploitation,
              handling,
              ${
    jqText(WRITER_LINES.template)
  } + (if state == "actionable" then (.fix.lead // "suitable: ") + .fix.note elif state == "deferred" then "deferred: " + .fix.note + " (a tracked risk; pull requests keep passing while exposure is unchanged)" else "unknown: " + .fix.note + "; the scheduled run fails until this is determined" end),
              "- Fix availability date: " + fixdate($fixSince),
              "- First seen: " + $first,
              "- Next review: " + (if state == "deferred" then recheck + " (every scheduled run still rechecks the fix and promotes this issue as soon as one is suitable)" else "every scheduled run of this workflow" end),
              "- Remediation deadline: none defined by this workflow",
              (if exploited then ${
    jqText(TRACKING_LINES.escalation)
  } else empty end)
            ] | join("\\n");
            ($groups[] as $g
              | [$tracked[] | select(matches($g; .))] | sort_by(.number) as $m
              | if ($m | length) == 0 then
                  {op: "create", title: ("Dependency advisory " + $g.id + " in " + ($g | key)), body: ($g | body($today; ""))}
                else
                  $m[0] as $k | ($g | body($k.first; $k.fixSince)) as $new
                  | (($g | exploited) and ($k.body | gsub("\\r"; "") | split("\\n") | any(. == ${
    jqText(TRACKING_LINES.exploited)
  }) | not)) as $escalate
                  # Editing a body notifies nobody, so the first run that
                  # finds the advisory exploited also comments.
                  | (if $escalate then {op: "escalate", number: $k.number} else empty end),
                    (if ($g | state) == "unknown" and ($escalate | not) then empty
                    elif $k.state != ($g | state) and ($g | state) == "actionable"
                      then {op: "promote", number: $k.number, body: $new}
                    elif ($k.body | gsub("\\r"; "") | rtrimstr("\\n")) != $new
                      then {op: "update", number: $k.number, body: $new}
                    else empty end),
                    ($m[1:][] | {op: "close-duplicate", number: .number, of: $k.number})
                end),
            ($tracked[] | select(. as $t | $groups | any(matches(.; $t)) | not)
              | {op: "close-resolved", number: .number})')"
          while IFS= read -r action; do
            [ -n "$action" ] || continue
            op="$(printf '%s' "$action" | jq -r '.op')"
            number="$(printf '%s' "$action" | jq -r '.number // empty')"
            case "$op" in
              create)
                printf '%s' "$action" | jq -j '.body' |
                  issue create --title "$(printf '%s' "$action" | jq -r '.title')" --body-file - ;;
              update|promote)
                printf '%s' "$action" | jq -j '.body' |
                  issue edit "$number" --body-file -
                if [ "$op" = "promote" ]; then
                  issue comment "$number" --body "${promoteComment}"
                fi ;;
              escalate)
                issue comment "$number" --body ${
    JSON.stringify(EXPLOITED_COMMENT)
  } ;;
              close-duplicate)
                issue close "$number" --comment "Duplicate of #$(printf '%s' "$action" | jq -r '.of')." ;;
              close-resolved)
                issue close "$number" --comment "The advisory is no longer reported for this lockfile." ;;
              *)
                echo "::error::unknown tracking action: $op" >&2
                exit 1 ;;
            esac
          done <<< "$actions"
          if printf '%s' "$groups" | jq -e 'any(.[]; .fix.state == "unknown")' >/dev/null; then
            echo "::error::the fix or aliases of an advisory could not be determined; its tracking issue was not promoted or closed" >&2
            exit 1
          fi`;
}

// An older audit workflow without the template's tracking job is PARTIAL, so
// workflow sync offers the current template (Issue #5717). The pattern is the
// ecosystem's own marker reader in the rendered jq (advisoryTrackingReader),
// not the explanatory YAML comment, so one ecosystem's template never
// satisfies the other spec's tracking group.
const ADVISORY_TRACKING_CAPABILITY =
  "Deduplicated advisory tracking issues (the template's `track` job)";

const cargoAudit: WorkflowSpec = {
  id: "cargo-audit",
  ubuntuSecurityGuard: true,
  name: "Cargo Security Audit",
  appliesTo: ["Rust"],
  rootProjectMarkers: ["Cargo.toml"],
  triggers: ["pull_request", "schedule"],
  detectionPatternGroups: [
    ["cargo audit", "cargo-audit", "rustsec/audit-check"],
    [advisoryTrackingReader("crates.io")],
  ],
  capabilities: ["Cargo security audit", ADVISORY_TRACKING_CAPABILITY],
  suggestedFilename: "cargo-audit.yml",
  category: "security",
  template: `name: Cargo Audit

on:
  pull_request:
    types: ${PULL_REQUEST_AUDIT_TYPES}
    branches: ${PULL_REQUEST_BRANCHES}
  schedule:
    - cron: "0 6 * * 1"

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  audit:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_MERGE_CANDIDATE}
${BASE_OF_MERGE_STEP}
      # SHA-pinned, so the toolchain can no longer be read from the ref
      # name — it is named explicitly instead (Issue #3645).
      - uses: ${pinnedAction("dtolnay/rust-toolchain")}
        with:
          toolchain: "${CONTAINER_RUST_VERSION}"
      - run: cargo install --locked cargo-audit --version ${CARGO_AUDIT_VERSION}
      # A pull request fails only on advisory exposure the base branch does
      # not already have, at every severity: a new advisory, crate version,
      # crate source, or dependency edge on a path to a vulnerable crate.
      # Exposure unchanged from the base, or reduced, passes as existing
      # exposure, and a failed or unreadable scan fails (Issue #5717).
      # A scheduled run, or a repository with no committed Cargo.lock, runs
      # plain cargo audit and reports every finding.
      # Exposure is keyed per finding by advisory id, crate, the version and
      # source the lockfile records, and each dependency edge on a path to the
      # crate, so adding a new path to an already-vulnerable crate is new
      # exposure.
      - name: Audit dependencies
        env:
          EVENT_NAME: \${{ github.event_name }}
        run: |
          set -euo pipefail
          export LC_ALL=C
          # Prints every dependency edge "<parent> -> <child>" in lockfile $1
          # on a path that reaches crate $2 at version $3 from source $4,
          # directly or transitively. A package is identified by name, version
          # and source, as advisory-qualify's cargoExposure does, so a git
          # revision or registry change is a different package. It is printed
          # as "<crate>@<version>", with " (<source>)" unless the source is
          # crates.io's default index, or as the name alone for the
          # repository's own crates (no source), so bumping their version is
          # not new exposure. Keying edges, not just dependents, makes a new
          # path from a package that already reached the crate fail as
          # increased exposure.
          # Fails (2) when the lockfile does not hold that package, and (3)
          # when it repeats a package or names a dependency it cannot resolve
          # to exactly one package.
          lock_dependents() {
            awk -v wname="$2" -v wver="$3" -v wsrc="$4" -v dflt="$default_source" '
              BEGIN { D = "\\034" }
              function add() {
                if (name != "") {
                  n++; nm[n] = name; vr[n] = ver; sr[n] = src; dl[n] = deps
                  if ((name D ver D src) in byid) dup = 1
                  byid[name D ver D src] = n
                  at[name, ++cnt[name]] = n
                }
                name = ""; ver = ""; src = ""; deps = ""; inlist = 0
              }
              function item(s) {
                gsub(/["]/, "", s); gsub(/]/, "", s); gsub(/^ +| +$/, "", s)
                if (s != "") deps = deps D s
              }
              # The one package a dependency reference names, or 0. A source
              # in the reference matches without its "#<commit>" suffix.
              function resolve(s,   p, rs, qual, f, nf, k, i, h, ss, found, hit) {
                rs = ""; qual = 0
                p = index(s, " (")
                if (p) {
                  rs = substr(s, p + 2); sub(/\\)$/, "", rs); qual = 1
                  s = substr(s, 1, p - 1)
                }
                nf = split(s, f, " ")
                if (nf < 1 || nf > 2) return 0
                found = 0; hit = 0
                for (k = 1; k <= cnt[f[1]]; k++) {
                  i = at[f[1], k]
                  if (nf == 2 && vr[i] != f[2]) continue
                  if (qual) {
                    ss = sr[i]; h = index(ss, "#")
                    if (h && substr(ss, 1, 4) == "git+") ss = substr(ss, 1, h - 1)
                    if (ss != rs) continue
                  }
                  found++; hit = i
                }
                # Cargo omits a path package source even when a registry
                # package shares its name and version.
                if (found > 1 && nf == 2 && !qual) {
                  found = 0
                  for (k = 1; k <= cnt[f[1]]; k++) {
                    i = at[f[1], k]
                    if (vr[i] == f[2] && sr[i] == "") { found++; hit = i }
                  }
                }
                return found == 1 ? hit : 0
              }
              function label(i,   s) {
                if (sr[i] == "") return nm[i]
                s = nm[i] "@" vr[i]
                if (sr[i] != dflt) s = s " (" sr[i] ")"
                return s
              }
              substr($0, 1, 1) == "[" { add(); next }
              inlist {
                if (substr($0, 1, 1) == "]") { inlist = 0; next }
                m = split($0, a, ","); for (i = 1; i <= m; i++) item(a[i]); next
              }
              $1 == "name" && $2 == "=" { v = $3; gsub(/["]/, "", v); name = v; next }
              $1 == "version" && $2 == "=" { v = $3; gsub(/["]/, "", v); ver = v; next }
              $1 == "source" && $2 == "=" { v = $3; gsub(/["]/, "", v); src = v; next }
              $1 == "dependencies" && $2 == "=" {
                rest = substr($0, index($0, "[") + 1)
                if (index(rest, "]") == 0) inlist = 1
                m = split(rest, a, ","); for (i = 1; i <= m; i++) item(a[i]); next
              }
              END {
                add()
                if (dup) exit 3
                if (!((wname D wver D wsrc) in byid)) exit 2
                w = byid[wname D wver D wsrc]
                for (i = 1; i <= n; i++) {
                  m = split(dl[i], parts, D)
                  for (j = 1; j <= m; j++) {
                    if (parts[j] == "") continue
                    t = resolve(parts[j])
                    if (!t) exit 3
                    rev[t] = rev[t] D i
                  }
                }
                q[1] = w; seen[w] = 1; h = 1; t = 1
                while (h <= t) {
                  c = q[h++]
                  m = split(rev[c], ps, D)
                  for (j = 1; j <= m; j++) {
                    if (ps[j] == "") continue
                    print label(ps[j]) " -> " label(c)
                    if (ps[j] in seen) continue
                    seen[ps[j]] = 1; q[++t] = ps[j]
                  }
                }
              }' "$1"
          }
          # Source of a crates.io package in the default index, left out of a
          # printed package name (see lock_dependents).
          default_source="registry+https://github.com/rust-lang/crates.io-index"
          # Prints "<advisory> <crate>@<version> via <parent> -> <child>" for
          # each dependency edge on a path to a finding ("via none" for a
          # crate nothing depends on), or
          # fails when cargo audit could not scan the lockfile, its JSON is
          # unreadable, or the lockfile's dependency graph cannot be read.
          audit_keys() {
            local lock="$1" out status=0
            out="$(cargo audit --json --file "$lock")" || status=$?
            if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
              echo "::error::cargo audit could not scan $lock (exit $status)" >&2
              return 1
            fi
            if ! printf '%s' "$out" | jq -e --argjson status "$status" '${CARGO_AUDIT_RESULT_JQ}' >/dev/null 2>&1; then
              echo "::error::cargo audit gave no readable result for $lock (exit $status)" >&2
              return 1
            fi
            local findings adv crate ver src via suffix
            # audit_keys runs in a command substitution, where set -e is off,
            # so each step's status is checked explicitly.
            findings="$(printf '%s' "$out" | jq -r '.vulnerabilities.list[]
              | .advisory.id + " " + .package.name + " " + .package.version
              + " " + (.package.source // "")' | sort -u)" || return 1
            while read -r adv crate ver src; do
              [ -n "$adv" ] || continue
              suffix=""
              if [ -n "$src" ] && [ "$src" != "$default_source" ]; then
                suffix=" ($src)"
              fi
              if ! via="$(lock_dependents "$lock" "$crate" "$ver" "$src" | sort -u)"; then
                echo "::error::could not read the dependents of $crate@$ver$suffix from $lock" >&2
                return 1
              fi
              if [ -z "$via" ]; then
                echo "$adv $crate@$ver$suffix via none" || return 1
              else
                # A loop, not sed: the source can hold characters sed treats as syntax.
                printf '%s\\n' "$via" | while IFS= read -r edge; do
                  printf '%s\\n' "$adv $crate@$ver$suffix via $edge"
                done || return 1
              fi
            done <<< "$findings"
          }
${auditTree("Cargo.lock")}
${lockfilePaths("Cargo.lock", true)}
          # With no committed lockfile at the root there is no base to compare,
          # so plain cargo audit, which generates one, reports everything.
          if [ ! -f Cargo.lock ] && { [ -z "$locks" ] || [ -f Cargo.toml ]; }; then
            cargo audit
          fi
          # A scheduled run reports every advisory of every lockfile.
          if [ "$EVENT_NAME" != "pull_request" ]; then
            failed=0
            while IFS= read -r lock; do
              [ -n "$lock" ] || continue
              echo "== $lock"
              cargo audit --file "$lock" || failed=1
            done <<< "$locks"
            exit "$failed"
          fi
          candidate="$(audit_tree "" | sort -u)"
          base="$(audit_tree base/ | sort -u)"
${
    nonRegressionVerdict(
      "Cargo advisory qualification",
      "crate version and dependency path",
      "No advisories in Cargo.lock.",
    )
  }

  # Files, updates, promotes and closes one tracking issue per advisory and
  # dependency, so exposure the pull request job above passes as unchanged is
  # always tracked (Issue #5717). It runs only on the schedule, from the
  # default branch, and is the only job that can write; the pull request job
  # stays read-only.
  track:
    if: github.event_name == 'schedule'
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    permissions:
      contents: read
      issues: write
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}      - uses: ${
    pinnedAction("dtolnay/rust-toolchain")
  }
        with:
          toolchain: "${CONTAINER_RUST_VERSION}"
      - run: cargo install --locked cargo-audit --version ${CARGO_AUDIT_VERSION}
      # An advisory is tracked by marker "vibe-advisory-track" on the first
      # line of one open issue per advisory and crate for this workflow; issues
      # known to be another tracker's are left alone (Issue #6194). A repeated run
      # updates that issue (never a second one), a patched version appearing promotes
      # it to actionable, a duplicate is closed, and an advisory no longer
      # found closes its issue. A failed or unreadable scan changes nothing.
      # An issue is actionable only when a patched version cargo audit lists is
      # published and not yanked (crates.io sparse index) and is semver-
      # compatible with every affected resolved version. An advisory-named fix
      # is not held back by the minimum dependency age (Issue #5878). No listed
      # patched version is deferred; a missing or unreadable patched list, or
      # an index that does not answer, is unknown: the issue is created, an
      # existing one is left as it is, and the run fails.
      - name: Track advisories
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
        run: |
          set -euo pipefail
          export LC_ALL=C
          # Every issue call goes to this repository.
          issue() { local verb="$1"; shift; gh issue "$verb" "$@" --repo "$REPO"; }
          today="$(date -u +%Y-%m-%d)"
${lockfilePaths("Cargo.lock", false)}
          # With no committed root lockfile, plain cargo audit generates one.
          if [ ! -f Cargo.lock ] && { [ -z "$locks" ] || [ -f Cargo.toml ]; }; then
            locks="$(printf 'Cargo.lock\\n%s' "$locks")"
          fi
          # Every finding of every lockfile, one JSON object a line.
          findings="$(mktemp)"
          while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            args=(--file "$lock")
            [ -f "$lock" ] || args=()
            status=0
            out="$(cargo audit --json "\${args[@]}")" || status=$?
            if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
              echo "::error::cargo audit could not scan $lock (exit $status); no tracking issue was changed" >&2
              exit 1
            fi
            if ! printf '%s' "$out" | jq -e --argjson status "$status" '${CARGO_AUDIT_RESULT_JQ}' >/dev/null 2>&1; then
              echo "::error::cargo audit gave no readable result for $lock (exit $status); no tracking issue was changed" >&2
              exit 1
            fi
            printf '%s' "$out" | jq -c --arg lock "$lock" '.vulnerabilities.list[] | . + {lock: $lock}' >> "$findings"
          done <<< "$locks"
          # One group per advisory and crate. Every value that reaches an
          # issue is checked against an allow-list first, and a value outside
          # it fails the run instead of being written.
          if ! groups="$(jq -sce '
              def ident: type == "string" and test("^[A-Za-z0-9._-]{1,64}$");
              def alias: type == "string" and test("^[A-Za-z0-9-]{1,40}$");
              ${EXPOSURE_TEXT_JQ}
              group_by([.advisory.id, .package.name])
              | map({
                  id: .[0].advisory.id,
                  name: .[0].package.name,
                  aliases: ([.[0].advisory.id]
                    + ((.[0].advisory.aliases // []) | map(select(alias)))
                    | unique | .[0:6]),
                  versions: (map(.package.version) | unique),
                  exposure: (map(.package.version + " in " + (.lock | exposuretext)) | unique),
                  details: [],
                  severity: (.[0].advisory.cvss
                    | if type == "string" and test("^CVSS:[0-9.]{1,4}(/[A-Za-z]{1,3}:[A-Za-z]{1,3}){1,40}$")
                      then . else null end),
                  patched: (.[0].versions.patched
                    | if type == "array" and all(.[];
                      type == "string" and length > 0
                      and (test("[^0-9.<>=, ^]") | not))
                      then . else null end)
                })
              | if all(.[]; (.id | alias) and (.name | ident)
                  and all(.versions[]; ident))
                then . else error("unsafe advisory value") end' "$findings")"; then
            echo "::error::a cargo audit value is not safe to write into an issue; no tracking issue was changed" >&2
            exit 1
          fi
          # Published, non-yanked versions of each crate that lists a patched
          # version, from the crates.io sparse index. A crate whose index does
          # not answer or is unreadable has no entry, so its fix is unknown.
          registry='{}'
          for crate in $(printf '%s' "$groups" | jq -r '[.[] | select((.patched // []) | length > 0) | .name | ascii_downcase] | unique[]'); do
            case \${#crate} in
              1) path="1/$crate" ;;
              2) path="2/$crate" ;;
              3) path="3/\${crate:0:1}/$crate" ;;
              *) path="\${crate:0:2}/\${crate:2:2}/$crate" ;;
            esac
            if list="$(curl --fail --silent --show-error --location --max-time 30 "https://index.crates.io/$path" |
                jq -sce 'if length > 0 and all(.[]; (.vers | type == "string") and (.yanked | type == "boolean")) then [.[] | select(.yanked == false) | .vers] else error("unreadable index") end')"; then
              registry="$(printf '%s' "$registry" | jq -c --arg c "$crate" --argjson l "$list" '.[$c] = $l')"
            else
              echo "::warning::the crates.io index gave no readable versions of $crate; its fix is unknown" >&2
            fi
          done
          groups="$(printf '%s' "$groups" | jq -c --argjson registry "$registry" '
            def ver: if type == "string" and test("^[0-9]{1,9}\\\\.[0-9]{1,9}\\\\.[0-9]{1,9}$") then split(".") | map(tonumber) else null end;
            def cre: "^ *(?<op>>=|<=|>|<|=|\\\\^)? *(?<n>[0-9]{1,9}\\\\.[0-9]{1,9}\\\\.[0-9]{1,9}) *$";
            def readable: all(split(",")[]; test(cre));
            def sat($v; $c): ($c | capture(cre)) as $m | ($m.n | ver) as $b
              | if $m.op == ">=" then $v >= $b elif $m.op == ">" then $v > $b
                elif $m.op == "<=" then $v <= $b elif $m.op == "<" then $v < $b
                elif $m.op == "=" then $v == $b
                else $v >= $b and $v < (if $b[0] > 0 then [$b[0] + 1, 0, 0]
                  elif $b[1] > 0 then [0, $b[1] + 1, 0] else [0, 0, $b[2] + 1] end) end;
            def inrange($v; $r): all($r | split(",")[]; sat($v; .));
            def compat($a; $c): if $a[0] > 0 then $c[0] == $a[0]
              elif $a[1] > 0 then $c[0] == 0 and $c[1] == $a[1] else $c == $a end;
            def assess:
              if .patched == null then {state: "unknown", note: "cargo audit gave no readable list of patched versions"}
              elif (.patched | length) == 0 then {state: "deferred", note: "cargo audit lists no patched version, so there is no fix to adopt yet"}
              elif ((all(.patched[]; readable) and all(.versions[]; ver != null)) | not) then {state: "unknown", note: "a patched range or an affected version is not one this workflow can read"}
              elif $registry[.name | ascii_downcase] == null then {state: "unknown", note: "the crates.io index did not answer, so no fix can be verified"}
              else . as $g
                | [$g.versions[] | (ver) as $av
                  | [$registry[$g.name | ascii_downcase][] | (ver) as $cv
                    | select($cv != null and $cv > $av and compat($av; $cv)
                      and any($g.patched[]; inrange($cv; .)))]] as $per
                | if all($per[]; length > 0)
                  then {state: "actionable", note: (([$per[] | max_by(ver)] | unique | join(", ")) + " is published, not yanked and semver-compatible with every affected resolved version; an advisory-named fix is not held back by the minimum dependency age")}
                  else {state: "deferred", note: "no published, non-yanked patched version is semver-compatible with every affected resolved version"} end
              end;
            map(. + {fix: assess} | .details = [
                "- Severity (cargo audit CVSS vector): " + (.severity // "none given by the advisory"),
                "- Advisory: " + (if (.id | startswith("RUSTSEC-")) then "https://rustsec.org/advisories/" + .id + ".html" else "https://osv.dev/vulnerability/" + .id end),
                "- Patched versions published (cargo audit): " + (if .patched == null then "unknown" elif (.patched | length) > 0 then (.patched | join("; ")) else "none" end)] | del(.patched, .severity))')"
${
    advisoryTrackingIssues(
      "crates.io",
      "cargo-audit",
      "A patched version is now published for this advisory. Confirm resolver compatibility and integrity, then adopt the verified non-yanked advisory fix without waiting for the minimum-age window.",
    )
  }
`,
};

// ---------------------------------------------------------------------------
// Dependency-update workflows (Issue #5861)
// ---------------------------------------------------------------------------

/**
 * How a selected dependency-update workflow gets its GitHub App token
 * (Issue #5861).
 *
 * - `federated`: GitHub Actions' own OIDC token, checked against a trust policy
 *   on the App. No stored credential.
 * - `environment`: the App's private key, held by the default-branch-only
 *   `production` Environment. For a workflow no trust policy can cover.
 */
export type AppCredentialPath = "federated" | "environment";

/** What a dependency-update workflow does, whoever it authenticates as. */
interface DependencyUpdate {
  workflowName: string;
  jobId: string;
  /** The steps between the checkout and the pull request. */
  steps: string;
  title: string;
  branch: string;
  body: string;
}

function dependencyUpdateHeader(
  update: DependencyUpdate,
  permissions: string,
): string {
  return `name: ${update.workflowName}

on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:

permissions:
${permissions}

${CONCURRENCY_BLOCK}

jobs:`;
}

function pullRequestInputs(update: DependencyUpdate): string {
  return `          commit-message: "${update.title}"
          title: "${update.title}"
          branch: ${update.branch}
          body: "${update.body}"
`;
}

/** The default template: one job, authenticated with the organisation PAT. */
function dependencyUpdateTemplate(update: DependencyUpdate): string {
  return `${
    dependencyUpdateHeader(
      update,
      "  contents: write\n  pull-requests: write",
    )
  }
  ${update.jobId}:
    runs-on: ubuntu-latest
    timeout-minutes: ${DEPENDENCY_UPDATE_TIMEOUT_MINUTES}
    steps:
      # create-pull-request pushes with its own \`token\` input, so the checkout
      # credential is not needed and is not persisted.
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}${update.steps}      - uses: ${
    pinnedAction("peter-evans/create-pull-request")
  }
        with:
          # Org-level PAT (Issue #1636); falls back to GITHUB_TOKEN when
          # the secret is unset. Using the PAT ensures downstream PR
          # workflows fire on the resulting pull request.
          token: \${{ secrets.ACTIONS_PUSH || secrets.GITHUB_TOKEN }}
${pullRequestInputs(update)}`;
}

/**
 * The App-token template (Issue #5861).
 *
 * The update job runs dependency tooling and third-party code, so it holds no
 * mint authority: it hands a patch to a second job, which only applies it and
 * opens the pull request. There is no fallback token, so a refused mint fails
 * the run.
 */
function appTokenTemplate(
  update: DependencyUpdate,
  path: AppCredentialPath,
): string {
  const federated = path === "federated";
  return `${dependencyUpdateHeader(update, "  contents: read")}
  ${update.jobId}:
    runs-on: ubuntu-latest
    timeout-minutes: ${DEPENDENCY_UPDATE_TIMEOUT_MINUTES}
    outputs:
      changed: \${{ steps.patch.outputs.changed }}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}${update.steps}      - name: Save the update as a patch
        id: patch
        run: |
          set -euo pipefail
          git add --all
          git diff --cached --binary > "$RUNNER_TEMP/dependency-update.patch"
          if [ -s "$RUNNER_TEMP/dependency-update.patch" ]; then
            echo "changed=true" >> "$GITHUB_OUTPUT"
          fi
      - uses: ${pinnedAction("actions/upload-artifact")}
        if: steps.patch.outputs.changed == 'true'
        with:
          name: dependency-update
          path: \${{ runner.temp }}/dependency-update.patch
          if-no-files-found: error
          retention-days: 1

  # The only job that can mint the App token. It runs no dependency tooling
  # and nothing from the patch, and only ever on the default branch.
  propose:
    needs: ${update.jobId}
    if: needs.${update.jobId}.outputs.changed == 'true' && (github.event_name == 'schedule' || github.ref_name == github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: ${DEPENDENCY_UPDATE_TIMEOUT_MINUTES}
${
    federated
      ? `    permissions:
      contents: read
      id-token: write`
      : `    # Default-branch-only Environment that holds the App's private key.
    environment: production
    permissions:
      contents: read`
  }
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}      - uses: ${
    pinnedAction("actions/download-artifact")
  }
        with:
          name: dependency-update
          path: \${{ runner.temp }}
      - run: git apply --binary "$RUNNER_TEMP/dependency-update.patch"
      # No fallback: a refused mint fails here and no other token is tried.
      # The action revokes the token when the job ends.
      - uses: ${pinnedAction("actions/create-github-app-token")}
        id: app-token
        with:
          client-id: \${{ vars.DEPENDENCY_UPDATE_APP_CLIENT_ID }}
${
    federated
      ? ""
      : "          private-key: ${{ secrets.DEPENDENCY_UPDATE_APP_PRIVATE_KEY }}\n"
  }          repositories: \${{ github.repository }}
          permission-contents: write
          permission-pull-requests: write
      # An App's pull request starts the required CI; GITHUB_TOKEN's does not.
      - uses: ${pinnedAction("peter-evans/create-pull-request")}
        with:
          token: \${{ steps.app-token.outputs.token }}
${pullRequestInputs(update)}`;
}

function appTokenTemplates(
  update: DependencyUpdate,
): Record<AppCredentialPath, string> {
  return {
    federated: appTokenTemplate(update, "federated"),
    environment: appTokenTemplate(update, "environment"),
  };
}

const cargoUpgradeUpdate: DependencyUpdate = {
  workflowName: "Cargo Dependency Updates",
  jobId: "upgrade",
  steps:
    `      # SHA-pinned, so the toolchain can no longer be read from the ref
      # name — it is named explicitly instead (Issue #3645).
      - uses: ${pinnedAction("dtolnay/rust-toolchain")}
        with:
          toolchain: "${CONTAINER_RUST_VERSION}"
      - run: cargo install --locked cargo-edit --version ${CARGO_EDIT_VERSION}
      - run: cargo upgrade
      - run: cargo update
`,
  title: "chore: update Cargo dependencies",
  branch: "chore/cargo-upgrade",
  body: "Automated Cargo dependency update via cargo-edit.",
};

const cargoUpgrade: WorkflowSpec = {
  id: "cargo-upgrade",
  ubuntuSecurityGuard: true,
  name: "Cargo Dependency Updates",
  appliesTo: ["Rust"],
  rootProjectMarkers: ["Cargo.toml"],
  triggers: ["schedule", "workflow_dispatch"],
  detectionPatternGroups: [["cargo upgrade", "cargo-edit", "cargo update"]],
  capabilities: ["Cargo dependency update"],
  suggestedFilename: "cargo-upgrade.yml",
  category: "dependency-update",
  template: dependencyUpdateTemplate(cargoUpgradeUpdate),
  appTokenTemplates: appTokenTemplates(cargoUpgradeUpdate),
};

const cargoQuality: WorkflowSpec = {
  id: "cargo-quality",
  ubuntuSecurityGuard: true,
  name: "Cargo Format and Clippy",
  appliesTo: ["Rust"],
  rootProjectMarkers: ["Cargo.toml"],
  triggers: ["pull_request"],
  detectionPatternGroups: [
    ["cargo fmt", "rustfmt"],
    ["cargo clippy", "clippy"],
  ],
  capabilities: [
    "Format check (cargo fmt or rustfmt)",
    "Lint check (cargo clippy or clippy)",
  ],
  suggestedFilename: "cargo-quality.yml",
  category: "quality",
  template: `name: Cargo Quality

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  quality:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}      # SHA-pinned, so the toolchain can no longer be read from the ref
      # name — it is named explicitly instead (Issue #3645).
      - uses: ${pinnedAction("dtolnay/rust-toolchain")}
        with:
          toolchain: "${CONTAINER_RUST_VERSION}"
          components: rustfmt, clippy
      - run: cargo fmt --check
      - run: cargo clippy -- -D warnings
      # Run tests with coverage and upload to Codecov (Issue #1636).
      # SHA-pinned, so the tool is named explicitly rather than read from
      # the ref name (Issue #3645).
      - uses: ${pinnedAction("taiki-e/install-action")}
        with:
          tool: cargo-llvm-cov@${CARGO_LLVM_COV_VERSION}
      # Written as a path: the secret scan reads a bare dotted word such as
      # \`lcov.info\` as a network host (Issue #6344).
      - run: cargo llvm-cov --lcov --output-path ./lcov.info
      - uses: ${pinnedAction("codecov/codecov-action")}
        with:
          files: ./lcov.info
          token: \${{ secrets.CODECOV_TOKEN }}
          fail_ci_if_error: false
`,
};

// ---------------------------------------------------------------------------
// Deno workflows
// ---------------------------------------------------------------------------

const denoOutdatedUpdate: DependencyUpdate = {
  workflowName: "Deno Dependency Updates",
  jobId: "outdated",
  steps: `      - uses: ${pinnedAction("denoland/setup-deno")}
        with:
          deno-version: "${CONTAINER_DENO_VERSION}"
      # Supply-chain quarantine via native Deno tooling (Issues #2540, #2539):
      # external Deno deps must be at least 24h old (${CANONICAL_MINIMUM_DEPENDENCY_AGE} floor),
      # but the floor is passed only where the repo configures no age of its own.
      # Internal stSoftwareAU scopes (${INTERNAL_SCOPE_EXCLUDES.join(", ")})
      # update immediately (0h) — exempt via this repo's deno.json
      # minimumDependencyAge.exclude list. No custom quarantine script.
      - name: Update Deno dependencies outside the minimum-age window
        run: |
          set -euo pipefail
          # The repo's own minimumDependencyAge wins; the canonical floor applies
          # only where deno.json / deno.jsonc sets none (Issue #5751).
          mode=$(deno eval --no-config --no-lock '
            let source;
            for (const path of ["deno.json", "deno.jsonc"]) {
              try {
                source = Deno.readTextFileSync(path);
                break;
              } catch (error) {
                if (!(error instanceof Deno.errors.NotFound)) throw error;
              }
            }
            const withoutComments = (source ?? "{}").replace(
              /"(?:\\\\.|[^"\\\\])*"|\\/\\/[^\\r\\n]*|\\/\\*[\\s\\S]*?\\*\\//g,
              token => token.startsWith("\\"") ? token : " ",
            );
            const config = JSON.parse(withoutComments.replace(
              /"(?:\\\\.|[^"\\\\])*"|,(?=\\s*[}\\]])/g,
              token => token === "," ? "" : token,
            ));
            const value = config.minimumDependencyAge;
            const age = typeof value === "object" && value !== null ? value.age : value;
            console.log(typeof age === "string" && age.length > 0 ||
              typeof age === "number" ? "configured" : "default");
          ')
          if [ "$mode" = configured ]; then
            deno outdated --update --latest
          else
            deno outdated --update --latest --minimum-dependency-age=${CANONICAL_MINIMUM_DEPENDENCY_AGE}
          fi
`,
  title: "chore: update Deno dependencies",
  branch: "chore/deno-outdated",
  body: "Automated Deno dependency update via deno outdated.",
};

const denoOutdated: WorkflowSpec = {
  id: "deno-outdated",
  ubuntuSecurityGuard: true,
  name: "Deno Dependency Updates",
  appliesTo: ["Deno"],
  rootProjectMarkers: ["deno.json", "deno.jsonc"],
  triggers: ["schedule", "workflow_dispatch"],
  detectionPatternGroups: [["deno outdated", "deno-outdated"]],
  capabilities: ["Deno outdated dependency check"],
  suggestedFilename: "deno-outdated.yml",
  category: "dependency-update",
  template: dependencyUpdateTemplate(denoOutdatedUpdate),
  appTokenTemplates: appTokenTemplates(denoOutdatedUpdate),
};

/**
 * The VibeCoder commit whose advisory commands the Deno audit template runs.
 * It must contain `advisory-qualify --base-root`, `advisory-track --locks-root`
 * and the marker's `tracker` field (Issue #6194), without which it closes other
 * templates' tracking issues. Move it when either command's behaviour, or a
 * dependency it loads, needs a fix there. No test runs this commit, because
 * test checkouts are shallow: before moving it, run the rendered `track` step
 * against the new commit.
 */
export const DENO_ADVISORY_TOOL_COMMIT =
  "127b2f7daa9443a93753da9e7109a63c486cbcec";

/** Checks the audited repository and the pinned VibeCoder out side by side. */
function denoAdvisoryCheckouts(guarded: boolean): string {
  return `      # The repository goes in its own directory, so its lockfiles are never
      # mixed with those of the tool below. ${
    guarded ? "Only its provisioned guard is run." : "Nothing in it is run."
  }
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_MERGE_CANDIDATE}
          path: candidate
${
    guarded
      ? ubuntuSecurityFloorStep("candidate/")
      : ""
  }      # The advisory commands, from one reviewed commit of a public repository.
      - uses: ${pinnedAction("actions/checkout")}
        with:
          repository: stSoftwareAU/VibeCoder
          ref: ${DENO_ADVISORY_TOOL_COMMIT}
          persist-credentials: false
          path: vibecoder
      - uses: ${pinnedAction("denoland/setup-deno")}
        with:
          deno-version: "${CONTAINER_DENO_VERSION}"`;
}

const DENO_ADVISORY_RUN =
  `deno run --frozen --config vibecoder/worker/deno/deno.json \\
            --lock=vibecoder/worker/deno/deno.lock`;

const denoAudit: WorkflowSpec = {
  id: "deno-audit",
  ubuntuSecurityGuard: true,
  name: "Deno Security Audit",
  appliesTo: ["Deno"],
  rootProjectMarkers: ["deno.json", "deno.jsonc"],
  triggers: ["pull_request", "schedule", "workflow_dispatch"],
  detectionPatternGroups: [
    ["deno audit", "deno-audit", "deno task audit", "advisory-qualify"],
    ["mod.ts advisory-track"],
  ],
  capabilities: ["Deno security audit", ADVISORY_TRACKING_CAPABILITY],
  suggestedFilename: "deno-audit.yml",
  category: "security",
  template: `name: Deno Audit

on:
  pull_request:
    types: ${PULL_REQUEST_AUDIT_TYPES}
    branches: ${PULL_REQUEST_BRANCHES}
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  audit:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
${denoAdvisoryCheckouts(false)}
      # The base is the first parent of the test merge being audited, not the
      # event's older base commit (Issue #5939).
      - name: Check out the base
        run: |
          set -euo pipefail
          if ! git -C candidate rev-parse --quiet --verify 'HEAD^2' >/dev/null; then
            echo "::error::the candidate is not a merge commit, so its base is unknown" >&2
            exit 1
          fi
          git -C candidate worktree add --detach "$PWD/base" 'HEAD^1'
      # Fails only on advisory exposure the base does not have, in any
      # deno.lock of the repository. A repository with no deno.lock, and a scan
      # that cannot finish, also fail.
      - name: Audit dependencies
        run: |
          set -euo pipefail
          ${DENO_ADVISORY_RUN} \\
            --allow-net=api.osv.dev,registry.npmjs.org \\
            --allow-read --allow-write="$GITHUB_STEP_SUMMARY" --allow-env \\
            vibecoder/worker/deno/mod.ts advisory-qualify \\
            --base-root base --candidate-root candidate \\
            --summary-file "$GITHUB_STEP_SUMMARY"

  # Files, updates and closes one issue per advisory and package. Only this job
  # can write issues; it runs on the schedule, or by hand from the default
  # branch.
  track:
    # && binds tighter than ||, so the branch check applies to the manual run.
    if: >-
      github.event_name == 'schedule' ||
      github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' &&
      github.ref_name == github.event.repository.default_branch
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    permissions:
      contents: read
      issues: write
    steps:
${denoAdvisoryCheckouts(true)}
      - name: Track advisories
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
        run: |
          set -euo pipefail
          ${DENO_ADVISORY_RUN} \\
            --allow-net=api.osv.dev,registry.npmjs.org,raw.githubusercontent.com \\
            --allow-run=gh --allow-read --allow-env \\
            vibecoder/worker/deno/mod.ts advisory-track \\
            --repo "$REPO" --locks-root candidate
`,
};

const denoQuality: WorkflowSpec = {
  id: "deno-quality",
  ubuntuSecurityGuard: true,
  name: "Deno Lint and Format",
  appliesTo: ["Deno"],
  rootProjectMarkers: ["deno.json", "deno.jsonc"],
  triggers: ["pull_request"],
  detectionPatternGroups: [["deno lint"], ["deno fmt"], ["deno check"]],
  capabilities: ["Linting", "Formatting", "Type checking"],
  suggestedFilename: "deno-quality.yml",
  category: "quality",
  template: `name: Deno Quality

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  quality:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}      - uses: ${pinnedAction("denoland/setup-deno")}
        with:
          deno-version: "${CONTAINER_DENO_VERSION}"
      - run: deno lint
      - run: deno fmt --check
      - run: deno check .
      # Run tests with coverage and upload to Codecov (Issue #1636).
      # The codecov-action is a no-op when no test files are found.
      - run: deno test --allow-read --allow-env --coverage=cov_profile
      - run: deno coverage cov_profile --lcov --output=coverage.lcov
      - uses: ${pinnedAction("codecov/codecov-action")}
        with:
          files: coverage.lcov
          token: \${{ secrets.CODECOV_TOKEN }}
          fail_ci_if_error: false
`,
};

// ---------------------------------------------------------------------------
// Node workflows
// ---------------------------------------------------------------------------

/**
 * jq filter for the npm-audit template's `npm audit --json --package-lock-only`
 * result: a complete report that agrees with the exit status `$status` (0 when
 * it lists nothing, otherwise a listed vulnerability). A registry failure
 * prints `{"message", "error"}` with no `auditReportVersion`, so it is not a
 * readable result. At `--audit-level=low` an info-only finding can exit 0 while
 * still being listed, hence the test on `$status == 0 or` (Issue #5717). Every
 * vulnerability must list at least one node and at least one `via` entry,
 * since NPM_AUDIT_KEYS_JQ keys each finding by its nodes and `via` entries and
 * a finding with none would otherwise pass silently (Issue #5717).
 */
const NPM_AUDIT_RESULT_JQ =
  `(.error == null) and (.auditReportVersion == 2) and (.vulnerabilities | type == "object") and ($status == 0 or (.vulnerabilities | length > 0)) and all(.vulnerabilities[]; (.name | type == "string") and (.nodes | type == "array") and (.nodes | length > 0) and all(.nodes[]; type == "string") and (.via | type == "array") and (.via | length > 0) and all(.via[]; type == "string" or ((.url | type == "string") and (.url | test("/(GHSA-[0-9a-z-]+)$")))))`;

/**
 * jq filter that turns a readable npm-audit-result (see NPM_AUDIT_RESULT_JQ)
 * into one key per exposure, run with the lockfile slurped as `$lock`. An
 * exposure is an advisory (its GHSA id) or a package npm reports as exposed
 * through a vulnerable dependency (a string in `via`, keyed "<package>@<version>
 * at <node> via <dependency>"), at a node (install location) with the version
 * the lockfile records there, in a scope, through one ancestor. The scope is
 * "prod" or "dev": a node the lockfile marks `dev`/`devOptional` is reachable
 * only from development dependencies and has the key "dev"; any other node is
 * installed in production and has both keys, because production exposure
 * includes development exposure (moving a vulnerable package from production
 * to development is reduced exposure, the reverse is new exposure). A
 * dependent is a lockfile package ("" is the project root) that reaches the
 * node directly or transitively: a package whose dependencies,
 * optionalDependencies, peerDependencies or devDependencies name a package
 * that resolves, by Node's lookup up the `node_modules` tree, to the node, or
 * to a node that is itself reached. Each such ancestor is one key, so a new
 * path to an already-installed vulnerable package, whether a new direct
 * dependent or a new package above an existing one (root -> feature ->
 * consumer -> minimist), is a new key, while a removed path only drops keys.
 * A node the lockfile does not record a version for (including a
 * lockfileVersion 1 lockfile, which has no `packages` map), and a node no
 * dependent reaches, fail the filter, so the step fails
 * closed (Issue #5717).
 */
const NPM_AUDIT_KEYS_JQ =
  `def parent: sub("(^|/)node_modules/(@[^/]+/)?[^/]+$"; ""); def resolve($pk; $from; $name): ((if $from == "" then "" else $from + "/" end) + "node_modules/" + $name) as $loc | if $pk[$loc] != null then $loc elif $from == "" then null else resolve($pk; ($from | parent) as $up | if $up == $from then "" else $up end; $name) end; def reverse($pk): reduce ($pk | to_entries[] | . as $e | ((($e.value.dependencies // {}) + ($e.value.optionalDependencies // {}) + ($e.value.peerDependencies // {}) + ($e.value.devDependencies // {})) | keys[]) as $d | resolve($pk; $e.key; $d) as $t | select($t != null) | {t: $t, f: $e.key}) as $x ({}; .[$x.t] += [$x.f]); def ancestors($rev; $n): def go($seen; $front): ([$front[] | ($rev[.] // []) | .[]] | unique - $seen) as $next | if ($next | length) == 0 then $seen else go($seen + $next; $next) end; go([]; [$n]) | if length > 0 then (sort | .[] | if . == "" then "(root)" else . end) else error("no dependency path") end; $lock[0].packages as $pk | reverse($pk) as $rev | .vulnerabilities[] as $v | $v.nodes[] as $n | ($pk[$n].version | if type == "string" then . else error("no version recorded") end) as $ver | (if $pk[$n].dev == true or $pk[$n].devOptional == true then ["dev"] else ["prod", "dev"] end)[] as $scope | ancestors($rev; $n) as $dep | $v.via[] | (if type == "object" then (.url | capture("/(?<id>GHSA-[0-9a-z-]+)$").id) + " " + $v.name + "@" + $ver + " at " + $n else $v.name + "@" + $ver + " at " + $n + " via " + . end) + " (" + $scope + ") from " + $dep`;

const npmAudit: WorkflowSpec = {
  id: "npm-audit",
  ubuntuSecurityGuard: true,
  name: "NPM Security Audit",
  appliesTo: ["Node", "React/Web"],
  rootProjectMarkers: ["package.json"],
  triggers: ["pull_request", "schedule"],
  detectionPatternGroups: [
    ["npm audit", "npm-audit", "audit-ci"],
    [advisoryTrackingReader("npm")],
  ],
  capabilities: ["NPM security audit", ADVISORY_TRACKING_CAPABILITY],
  suggestedFilename: "npm-audit.yml",
  category: "security",
  template: `name: NPM Audit

on:
  pull_request:
    types: ${PULL_REQUEST_AUDIT_TYPES}
    branches: ${PULL_REQUEST_BRANCHES}
  schedule:
    - cron: "0 6 * * 1"

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  audit:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_MERGE_CANDIDATE}
${BASE_OF_MERGE_STEP}
${SETUP_NODE_STEPS}
      - run: npm ci
      # A pull request fails only on advisory exposure the base branch does
      # not already have, at every severity: a new advisory, package version,
      # install location, or package npm reports as exposed through a
      # vulnerable dependency. Exposure unchanged from the base passes as
      # existing exposure, and a failed or unreadable scan fails (Issue #5717).
      # A scheduled run runs plain npm audit at high severity, as before.
      # Exposure is keyed per finding by GHSA id, package, the version the
      # lockfile records, the install location npm reports, the scope and each
      # package that reaches it, directly or transitively. A new path to an
      # already-installed vulnerable package, even through an existing
      # dependent, is therefore new exposure; a removed path is not.
      - name: Audit dependencies
        env:
          EVENT_NAME: \${{ github.event_name }}
        run: |
          set -euo pipefail
          export LC_ALL=C
          # Prints one key per exposure in the package-lock.json at path $1:
          # "<GHSA> <package>@<version> at <node> (<scope>) from <ancestor>"
          # for each advisory, and "<package>@<version> at <node> via
          # <dependency> (<scope>) from <ancestor>" for each package npm
          # reports as exposed through a vulnerable dependency. A failed scan,
          # an error JSON or an unreadable result, a node whose version the
          # lockfile does not record, and a node no dependent reaches, all
          # fail. So does a directory with a package-lock.json but no
          # package.json, where npm would audit the enclosing project instead,
          # and a finding with no node or no advisory, which would otherwise
          # produce no key.
          audit_keys() {
            local dir=. out status=0 keys nested=()
            case "$1" in */*) dir="\${1%/*}" ;; esac
            # npm would audit a nested workspace member through the root.
            case "$dir" in .|base) ;; *) nested=(--workspaces=false) ;; esac
            if [ ! -f "$dir/package.json" ]; then
              echo "::error::$dir has package-lock.json but no package.json, so npm audit cannot scan it" >&2
              return 1
            fi
            out="$(cd "$dir" && npm audit --json --package-lock-only --audit-level=low "\${nested[@]}")" || status=$?
            if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
              echo "::error::npm audit could not scan $dir/package-lock.json (exit $status)" >&2
              return 1
            fi
            if ! printf '%s' "$out" | jq -e --argjson status "$status" '${NPM_AUDIT_RESULT_JQ}' >/dev/null 2>&1; then
              echo "::error::npm audit gave no readable result for $dir/package-lock.json (exit $status)" >&2
              return 1
            fi
            # audit_keys runs in a command substitution, where set -e is off,
            # so the status of the pipeline is checked explicitly.
            if ! keys="$(printf '%s' "$out" | jq -r --slurpfile lock "$dir/package-lock.json" '${NPM_AUDIT_KEYS_JQ}' | sort -u)"; then
              echo "::error::could not read the package versions for the npm audit findings from $dir/package-lock.json" >&2
              return 1
            fi
            if [ -n "$keys" ]; then
              printf '%s\\n' "$keys"
            fi
          }
${auditTree("package-lock.json")}
${lockfilePaths("package-lock.json", true)}
          # A scheduled run reports everything of high severity.
          if [ "$EVENT_NAME" != "pull_request" ]; then
            failed=0
            npm audit --audit-level=high || failed=1
            while IFS= read -r lock; do
              case "$lock" in */*) ;; *) continue ;; esac
              echo "== $lock"
              (cd "\${lock%/*}" && npm audit --package-lock-only --audit-level=high --workspaces=false) || failed=1
            done <<< "$locks"
            exit "$failed"
          fi
          # The root is always audited, so a missing root lockfile fails.
          locks="$(printf 'package-lock.json\\n%s\\n' "$locks" | sort -u)"
          candidate="$(audit_tree "" | sort -u)"
          base="$(audit_tree base/ | sort -u)"
${
    nonRegressionVerdict(
      "npm advisory qualification",
      "package version, install location, scope and dependency path",
      "No advisories in package-lock.json.",
    )
  }

  # Files, updates, promotes and closes one tracking issue per advisory and
  # package, so exposure the pull request job above passes as unchanged is
  # always tracked (Issue #5717). It runs only on the schedule, from the
  # default branch, and is the only job that can write; the pull request job
  # stays read-only.
  track:
    if: github.event_name == 'schedule'
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    permissions:
      contents: read
      issues: write
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${ubuntuSecurityFloorStep()}${SETUP_NODE_STEPS}
      # An advisory is tracked by marker "vibe-advisory-track" on the first
      # line of one open issue per advisory and package for this workflow;
      # issues known to be another tracker's are left alone (Issue #6194). A repeated
      # run updates that issue (never a second one), a suitable fix promotes it to
      # actionable, a duplicate is closed, and an advisory no longer found
      # closes its issue. A failed or unreadable scan changes nothing. The
      # scan is lockfile-only, so no install is needed. An issue is actionable
      # only when npm audit reports a semver-compatible fix that moves the
      # vulnerable package itself (npm audit reports fixAvailable true for a
      # package with a non-empty effects list when only a parent can move, and
      # names the package itself when the root pins it too: Issue #5900) and
      # a patched version the advisory names (the GitHub advisory database) is published and not deprecated (npm
      # registry) and is semver-compatible with every affected resolved
      # version. An advisory-named fix is not held back by the minimum
      # dependency age (Issue #5878). A semver-major or absent fix, a fix that
      # moves only another package (a release no advisory names, whose age
      # this workflow cannot judge), or an advisory with no suitable published
      # patched version is deferred; an unreadable fix availability, or an
      # advisory or registry lookup that does not answer, is unknown: the
      # issue is created, an existing one is left as it is, and the run fails.
      # Every advisory is looked up in the GitHub advisory database, which
      # also gives its CVE id (or none), recorded as an alias beside the
      # GHSA id; a lookup that does not answer or is unreadable makes that
      # advisory unknown in the same way.
      - name: Track advisories
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
        run: |
          set -euo pipefail
          export LC_ALL=C
          # Every issue call goes to this repository.
          issue() { local verb="$1"; shift; gh issue "$verb" "$@" --repo "$REPO"; }
          today="$(date -u +%Y-%m-%d)"
${lockfilePaths("package-lock.json", false)}
          # The root is always audited, so a missing root lockfile fails.
          locks="$(printf 'package-lock.json\\n%s\\n' "$locks" | sort -u)"
          # Every finding of every lockfile, one JSON object a line.
          findings="$(mktemp)"
          while IFS= read -r lock; do
            [ -n "$lock" ] || continue
            dir=. nested=()
            # npm would audit a nested workspace member through the root.
            case "$lock" in */*) dir="\${lock%/*}" nested=(--workspaces=false) ;; esac
            for f in "$lock" "\${lock%package-lock.json}package.json"; do
              if [ ! -f "$f" ]; then
                echo "::error::$f is missing, so npm audit cannot scan it; no tracking issue was changed" >&2
                exit 1
              fi
            done
            status=0
            out="$(cd "$dir" && npm audit --json --package-lock-only --audit-level=low "\${nested[@]}")" || status=$?
            if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
              echo "::error::npm audit could not scan $lock (exit $status); no tracking issue was changed" >&2
              exit 1
            fi
            if ! printf '%s' "$out" | jq -e --argjson status "$status" '${NPM_AUDIT_RESULT_JQ}' >/dev/null 2>&1; then
              echo "::error::npm audit gave no readable result for $lock (exit $status); no tracking issue was changed" >&2
              exit 1
            fi
            if ! printf '%s' "$out" | jq -c --arg lock "$lock" --slurpfile lockfile "$lock" '
                $lockfile[0].packages as $pk
                | .vulnerabilities[] as $v | $v.via[] | select(type == "object") as $a
                | {id: ($a.url | capture("/(?<id>GHSA-[^/]*)$").id),
                    name: $a.name,
                    severity: $a.severity,
                    range: $a.range,
                    versions: [$v.nodes[] | ($pk[.].version | if type == "string" then . else error("no version recorded") end)],
                    where: [$v.nodes[] | . + " in " + $lock],
                    effects: $v.effects,
                    fixAvailable: $v.fixAvailable}' >> "$findings"; then
              echo "::error::could not read the npm audit findings from $lock; no tracking issue was changed" >&2
              exit 1
            fi
          done <<< "$locks"
          # One group per advisory and package. Every value that reaches an
          # issue is checked against an allow-list first, and a value outside
          # it fails the run instead of being written.
          if ! groups="$(jq -sce '
              def safe($re): type == "string" and test($re);
              def okid: safe("^GHSA(-[0-9a-z]{4}){3}$");
              def okname: safe("^(@[a-z0-9][a-z0-9._~-]{0,63}/)?[a-z0-9][a-z0-9._~-]{0,213}$");
              def okver: safe("^[0-9A-Za-z.+-]{1,64}$");
              def oksev: . as $s | ["info", "low", "moderate", "high", "critical"] | any(. == $s);
              def okrange: safe("^[0-9A-Za-z.<>=|*^~ -]{1,200}$");
              def fixof($effects):
                (. == true or (type == "object" and .isSemVerMajor == false)) as $compatible
                | if $compatible and $effects == null then
                  {state: "unknown", note: "npm audit gave no readable list of the packages the vulnerable package affects"}
                elif $compatible and ($effects | length) > 0 and (type != "object" or ((.name | okname) and (.version | okver))) then
                  {state: "candidate", moved: {name: "a parent package", version: null}, note: "npm audit reports a compatible fix (npm audit fix) that moves only a parent of the vulnerable package, which the installed parent can reach only vulnerable versions of"}
                elif . == true then
                  {state: "candidate", moved: null, note: "npm audit reports a compatible fix (npm audit fix)"}
                elif . == false then
                  {state: "deferred", note: "npm audit found no fix it can apply to the current tree; a patched release may still exist behind the version range of a parent package"}
                elif type == "object" and (.name | okname) and (.version | okver) and .isSemVerMajor == false then
                  {state: "candidate", moved: {name: .name, version: .version}, note: ("npm audit reports a compatible fix, updating " + .name + " to " + .version)}
                elif type == "object" and (.name | okname) and (.version | okver) and .isSemVerMajor == true then
                  {state: "deferred", note: ("the only fix npm audit reports, updating " + .name + " to " + .version + ", is a semver-major update, so it is not a compatible fix")}
                else
                  {state: "unknown", note: "npm audit gave no readable fix availability"}
                end;
              ${EXPOSURE_TEXT_JQ}
              # Lockfiles can differ in what fixes them; the least certain
              # answer stands for all of them.
              def worst: sort_by(if .state == "unknown" then 0 elif .state == "deferred" then 1 elif .moved != null then 2 else 3 end) | first;
              group_by([.id, .name])
              | map(. as $g | {
                  id: $g[0].id,
                  name: $g[0].name,
                  aliases: [$g[0].id],
                  versions: ([$g[].versions[]] | unique),
                  exposure: ([$g[].where[] | exposuretext] | unique),
                  severity: $g[0].severity,
                  range: $g[0].range,
                  fix: ([$g[] | .effects as $effects | .fixAvailable
                    | fixof(if ($effects | type == "array" and all(.[]; type == "string")) then $effects else null end)] | worst)
                })
              | if all(.[]; (.id | okid) and (.name | okname) and all(.versions[]; okver)
                  and (.severity | oksev) and (.range | okrange))
                then map(. + {details: [
                    "- Severity (npm audit): " + .severity,
                    "- Vulnerable range (npm audit): " + .range,
                    "- Advisory: https://github.com/advisories/" + .id
                  ]} | del(.severity, .range))
                else error("unsafe advisory value") end' "$findings")"; then
            echo "::error::an npm audit value is not safe to write into an issue; no tracking issue was changed" >&2
            exit 1
          fi
          # The CVE id and the patched versions each advisory names, from the
          # GitHub advisory database, for every advisory found. An advisory
          # that does not answer or is unreadable has no entry, so it is
          # unknown: its issue is created, an existing one is left as it is,
          # and the run fails.
          advisories='{}'
          for id in $(printf '%s' "$groups" | jq -r '[.[].id] | unique[]'); do
            if list="$(gh api "advisories/$id" |
                jq -ce --arg id "$id" 'if .ghsa_id == $id and has("cve_id") and (.cve_id == null or (.cve_id | type == "string" and test("^CVE-[0-9]{4}-[0-9]{4,7}$"))) and (.vulnerabilities | type == "array") and all(.vulnerabilities[]; (.package.name | type == "string") and (.package.ecosystem | type == "string") and has("first_patched_version") and (.first_patched_version == null or (.first_patched_version | type == "string"))) then {cve: .cve_id, vulns: [.vulnerabilities[] | select(.package.ecosystem == "npm") | {name: (.package.name | ascii_downcase), patched: .first_patched_version}]} else error("unreadable advisory") end')"; then
              advisories="$(printf '%s' "$advisories" | jq -c --arg i "$id" --argjson l "$list" '.[$i] = $l')"
            else
              echo "::warning::the GitHub advisory database gave no readable record of $id; its aliases and fix are unknown" >&2
            fi
          done
          # Published, non-deprecated versions of each package whose advisory
          # names a patched version, from the npm registry (abbreviated
          # metadata). A package whose registry does not answer or is
          # unreadable has no entry, so its fix is unknown.
          registry='{}'
          for pkg in $(printf '%s' "$groups" | jq -r --argjson adv "$advisories" '[.[] | select(.fix.state == "candidate" and (.fix.moved == null or .fix.moved.name == .name)) | . as $g | select(($adv[$g.id].vulns // []) | any(.name == $g.name and .patched != null)) | .name] | unique[]'); do
            if list="$(curl --fail --silent --show-error --location --max-time 30 --header "Accept: application/vnd.npm.install-v1+json" "https://registry.npmjs.org/\${pkg//\\//%2F}" |
                jq -ce 'if (.versions | type == "object" and length > 0) and all(.versions[]; ((.deprecated // "") | type) == "string") then [.versions | to_entries[] | select((.value.deprecated // "") == "") | .key] else error("unreadable registry") end')"; then
              registry="$(printf '%s' "$registry" | jq -c --arg p "$pkg" --argjson l "$list" '.[$p] = $l')"
            else
              echo "::warning::the npm registry gave no readable versions of $pkg; its fix is unknown" >&2
            fi
          done
          groups="$(printf '%s' "$groups" | jq -c --argjson adv "$advisories" --argjson registry "$registry" '
            def ver: if type == "string" and test("^[0-9]{1,9}\\\\.[0-9]{1,9}\\\\.[0-9]{1,9}$") then split(".") | map(tonumber) else null end;
            def compat($a; $c): if $a[0] > 0 then $c[0] == $a[0]
              elif $a[1] > 0 then $c[0] == 0 and $c[1] == $a[1] else $c == $a end;
            def assess:
              if $adv[.id] == null then {state: "unknown", note: "the GitHub advisory database did not answer, so the advisory\\u0027s aliases and fix cannot be verified"}
              elif .fix.state != "candidate" then .fix
              elif .fix.moved != null and .fix.moved.name != .name then
                {state: "deferred", note: (.fix.note + ", a release that no advisory names and whose age this workflow cannot judge, so it is not adopted until npm audit reports a fix that moves " + .name + " itself")}
              else . as $g
                | ([$adv[$g.id].vulns[] | select(.name == $g.name)]) as $e
                | ([$e[].patched | select(. != null)]) as $patched
                | if ($e | length) == 0 then {state: "unknown", note: ("the advisory lists no npm package named " + $g.name)}
                  elif ($patched | length) == 0 then {state: "deferred", note: ($g.fix.note + ", but the advisory names no patched version, so there is no fix to adopt yet")}
                  elif (($patched | all(.[]; ver != null)) and ($g.versions | all(.[]; ver != null)) | not) then {state: "unknown", note: "a patched version or an affected version is not one this workflow can read"}
                  elif $registry[$g.name] == null then {state: "unknown", note: "the npm registry did not answer, so no fix can be verified"}
                  else
                    [$g.versions[] | (ver) as $av
                      | [$patched[] | . as $p | (ver) as $pv
                        | select($pv > $av and compat($av; $pv) and ($registry[$g.name] | any(. == $p)))]] as $per
                    | if all($per[]; length > 0)
                      then {state: "actionable", note: ($g.fix.note + "; " + ([$per[] | max_by(ver)] | unique | join(", ")) + " is a patched version the advisory names, published, not deprecated and semver-compatible with every affected resolved version, so the repair adopts it straight away without waiting for the minimum dependency age (Issue #5878); the issue stays open until a fresh scan of the default branch no longer reports it")}
                      else {state: "deferred", note: ($g.fix.note + ", but no published, non-deprecated patched version the advisory names is semver-compatible with every affected resolved version")} end
                  end
              end;
            map(. + {
              fix: assess,
              aliases: ([.id] + (if $adv[.id].cve then [$adv[.id].cve] else [] end)),
              details: (.details + [
                if $adv[.id] == null then "- CVE id: unknown (the GitHub advisory database did not answer)"
                elif $adv[.id].cve then "- CVE id: " + $adv[.id].cve
                else "- CVE id: none assigned in the GitHub advisory database" end
              ])
            })')"
${
    advisoryTrackingIssues(
      "npm",
      "npm-audit",
      "npm audit now reports a fix for this advisory, and a patched version the advisory names is published and not deprecated. Adopt straight away a non-yanked release that the advisory names as its fix, verified through quarantine_exemption.ts (Issue #5878), and confirm it is compatible.",
    )
  }
`,
};

const npmDependencyUpdates: WorkflowSpec = {
  id: "npm-dependency-updates",
  name: "NPM Dependency Updates",
  appliesTo: ["Node", "React/Web"],
  rootProjectMarkers: ["package.json"],
  triggers: ["schedule"],
  // Bare `dependabot`/`ncu` removed: they match `concurrency:` and fleet-template comments (Issue #4903).
  // `package-ecosystem` entries are matched only in the Dependabot config, because Dependabot never reads a file under .github/workflows/ (Issue #5026).
  detectionPatternGroups: [[
    "renovate",
    "npm-check-updates",
    "npx ncu",
    "ncu -u",
    "ncu --upgrade",
  ]],
  dependabotConfigPatternGroups: [[
    "package-ecosystem: npm",
    'package-ecosystem: "npm"',
    "package-ecosystem: 'npm'",
  ]],
  capabilities: ["Automated dependency updates"],
  suggestedFilename: "dependabot.yml",
  dependabotConfig: true,
  category: "dependency-update",
  template: `# Dependabot configuration (place in .github/dependabot.yml)
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    labels:
      - dependencies
`,
};

const eslintQuality: WorkflowSpec = {
  id: "eslint-quality",
  name: "ESLint Code Quality",
  appliesTo: ["Node", "React/Web"],
  rootProjectMarkers: ["package.json"],
  triggers: ["pull_request"],
  detectionPatternGroups: [["eslint", "npx eslint", "npm run lint"]],
  capabilities: ["ESLint linting"],
  suggestedFilename: "eslint.yml",
  category: "quality",
  template: `name: ESLint

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${SETUP_NODE_STEPS}
      - run: npm ci
      - run: npx eslint .
`,
};

// ---------------------------------------------------------------------------
// Java workflows
// ---------------------------------------------------------------------------

/** Exact maven-dependency-plugin the java-dependency-check template runs. */
const MAVEN_DEPENDENCY_PLUGIN_VERSION = "3.9.0";

/** Minutes for the Java check, which builds and scans both sides. */
const JAVA_CHECK_TIMEOUT_MINUTES = 45;

/**
 * Step that builds the Maven and Gradle projects under `dir` and puts their
 * dependency jars beside them. Dependency-Check reads jars, not build files, so
 * a plain checkout holds nothing for it to scan (Issue #5939).
 */
function collectJarsStep(name: string, dir: string, onlyIf = ""): string {
  return `      - name: ${name}
${onlyIf}        run: |
          set -euo pipefail
          cd ${dir}
          # Build files under src/ are test fixtures, not projects.
          projects() { find . \\( -name .git -o -name node_modules -o -name src \\) -prune -o -type f \\( "$@" \\) -print | awk -F/ '{print NF "\\t" $0}' | sort -n | cut -f2-; }
          # Outermost first. A build that has already covered a nested project
          # leaves its output there, so only separate builds run again.
          while IFS= read -r file; do
            [ -n "$file" ] || continue
            [ ! -d "\${file%/*}/target" ] || continue
            echo "== $file"
            mvn -B -q -f "$file" -DskipTests package \\
              org.apache.maven.plugins:maven-dependency-plugin:${MAVEN_DEPENDENCY_PLUGIN_VERSION}:copy-dependencies </dev/null
          done <<< "$(projects -name pom.xml)"
          cat > "$RUNNER_TEMP/advisory-jars.gradle" <<'GRADLE'
          allprojects {
            tasks.register("advisoryJars", Copy) {
              duplicatesStrategy = DuplicatesStrategy.EXCLUDE
              from { configurations.findAll { it.canBeResolved && it.name in ["runtimeClasspath", "testRuntimeClasspath"] } }
              into "$buildDir/advisory-jars"
            }
          }
          GRADLE
          while IFS= read -r file; do
            [ -n "$file" ] || continue
            [ ! -d "\${file%/*}/build/advisory-jars" ] || continue
            echo "== $file"
            (
              cd "\${file%/*}"
              gradle=gradle
              [ ! -f gradlew ] || gradle="sh gradlew"
              $gradle --no-daemon -q -I "$RUNNER_TEMP/advisory-jars.gradle" advisoryJars </dev/null
            )
          done <<< "$(projects -name build.gradle -o -name build.gradle.kts -o -name settings.gradle -o -name settings.gradle.kts)"`;
}

/**
 * jq filter: a Dependency-Check JSON report is a complete scan. It read at
 * least one dependency, no analyser failed, and every finding is named.
 */
const JAVA_CHECK_RESULT_JQ =
  `(.dependencies | type == "array" and length > 0) and ((.scanInfo.analysisExceptions // []) | length == 0) and all(.dependencies[]; (.fileName | type == "string") and ((.vulnerabilities // []) | type == "array" and all(.[]; .name | type == "string")))`;

/** jq filter: one "<advisory> <package>" key per finding of a report. */
const JAVA_CHECK_KEYS_JQ =
  `.dependencies[] | ([(.packages // [])[].id | strings] | sort | first) as $id | .fileName as $file | (.vulnerabilities // [])[] | .name + " " + ($id // $file) | gsub("[[:cntrl:]]"; " ")`;

const javaDependencyCheck: WorkflowSpec = {
  id: "java-dependency-check",
  name: "Java Dependency Security Check",
  appliesTo: ["Java"],
  triggers: ["pull_request", "schedule"],
  detectionPatternGroups: [
    ["owasp", "dependency-check", "mvn dependency:check", "org.owasp"],
  ],
  capabilities: ["Dependency vulnerability scan"],
  suggestedFilename: "java-dependency-check.yml",
  category: "security",
  template: `name: Java Dependency Check

on:
  pull_request:
    types: ${PULL_REQUEST_AUDIT_TYPES}
    branches: ${PULL_REQUEST_BRANCHES}
  schedule:
    - cron: "0 6 * * 1"

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  dependency-check:
    runs-on: ubuntu-latest
    timeout-minutes: ${JAVA_CHECK_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_MERGE_CANDIDATE}
      - uses: ${pinnedAction("actions/setup-java")}
        with:
          distribution: temurin
          java-version: "21"
${collectJarsStep("Collect the dependency jars", ".")}
      - name: OWASP Dependency Check
        uses: ${pinnedAction("dependency-check/Dependency-Check_Action")}
        with:
          project: \${{ github.repository }}
          path: .
          format: JSON
          out: reports/candidate
      # After the candidate scan, so the base is not scanned as part of it.
${BASE_OF_MERGE_STEP}
${
    collectJarsStep(
      "Collect the base's dependency jars",
      "base",
      "        if: github.event_name == 'pull_request'\n",
    )
  }
      - name: OWASP Dependency Check of the base
        if: github.event_name == 'pull_request'
        uses: ${pinnedAction("dependency-check/Dependency-Check_Action")}
        with:
          project: \${{ github.repository }}
          path: base
          format: JSON
          out: reports/base
      # A pull request fails only on a finding the base does not have, by
      # advisory and package version. A scheduled run fails on any finding. A
      # report that is missing, unreadable, incomplete or covers no dependency
      # at all is a failed scan, never a clean one (Issue #5939).
      - name: Compare the reports
        env:
          EVENT_NAME: \${{ github.event_name }}
        run: |
          set -euo pipefail
          export LC_ALL=C
          finding_keys() {
            local report="reports/$1/dependency-check-report.json"
            if ! jq -e '${JAVA_CHECK_RESULT_JQ}' "$report" >/dev/null; then
              echo "::error::Dependency-Check gave no complete $1 report: it must read at least one dependency and have no analysis exception" >&2
              return 1
            fi
            jq -r '${JAVA_CHECK_KEYS_JQ}' "$report"
          }
          candidate="$(finding_keys candidate | sort -u)"
          if [ "$EVENT_NAME" != "pull_request" ]; then
            if [ -n "$candidate" ]; then
              echo "::error::Dependency-Check reports vulnerable dependencies:"
              printf '%s\\n' "$candidate"
              exit 1
            fi
            exit 0
          fi
          base="$(finding_keys base | sort -u)"
${
    nonRegressionVerdict(
      "Java dependency qualification",
      "package version",
      "No advisories in the Java dependencies.",
    )
  }
      - uses: ${pinnedAction("actions/upload-artifact")}
        if: always()
        with:
          name: dependency-check-report
          path: reports/
`,
};

// Maven and Gradle are split into separate specs so each one is keyed to its
// own root build file and matches only its own Dependabot ecosystem entry. A
// repo with both build files needs both `updates` entries in the one
// .github/dependabot.yml. Their `package-ecosystem` entries are matched only in
// that config, never in a workflow file, because Dependabot never reads one
// under .github/workflows/ (Issue #5026).
const javaDependencyUpdates: WorkflowSpec = {
  id: "java-dependency-updates",
  name: "Java Maven Dependency Updates",
  appliesTo: ["Java"],
  rootProjectMarkers: ["pom.xml"],
  triggers: ["schedule"],
  detectionPatternGroups: [[
    "renovate",
    "versions-maven-plugin",
  ]],
  dependabotConfigPatternGroups: [[
    "package-ecosystem: maven",
    'package-ecosystem: "maven"',
    "package-ecosystem: 'maven'",
  ]],
  capabilities: ["Automated dependency updates"],
  suggestedFilename: "java-dependabot.yml",
  dependabotConfig: true,
  category: "dependency-update",
  template:
    `# Dependabot configuration for Maven (place in .github/dependabot.yml)
version: 2
updates:
  - package-ecosystem: maven
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    labels:
      - dependencies
`,
};

const javaGradleDependencyUpdates: WorkflowSpec = {
  id: "java-gradle-dependency-updates",
  name: "Java Gradle Dependency Updates",
  appliesTo: ["Java"],
  rootProjectMarkers: ["build.gradle", "build.gradle.kts"],
  triggers: ["schedule"],
  detectionPatternGroups: [[
    "renovate",
    "gradle-versions-plugin",
  ]],
  dependabotConfigPatternGroups: [[
    "package-ecosystem: gradle",
    'package-ecosystem: "gradle"',
    "package-ecosystem: 'gradle'",
  ]],
  capabilities: ["Automated dependency updates"],
  suggestedFilename: "java-gradle-dependabot.yml",
  dependabotConfig: true,
  category: "dependency-update",
  template:
    `# Dependabot configuration for Gradle (place in .github/dependabot.yml)
version: 2
updates:
  - package-ecosystem: gradle
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    labels:
      - dependencies
`,
};

// ---------------------------------------------------------------------------
// Universal Markdown workflows
// ---------------------------------------------------------------------------

const markdownLint: WorkflowSpec = {
  id: "markdown-lint",
  name: "Markdown Lint",
  appliesTo: "universal",
  // Issue #1639 — pull-request only. Re-running the gate on the post-merge
  // push duplicates the PR run with no enforcement value, and the audit's
  // trigger pre-filer files it as a finding against the fleet's own template.
  triggers: ["pull_request"],
  detectionPatternGroups: [["markdownlint-cli2", "markdownlint"]],
  capabilities: ["Markdown structural linting"],
  suggestedFilename: "markdown-lint.yml",
  category: "quality",
  // Pins third-party actions to commit SHAs (Issue #1686) so a hijacked tag
  // cannot inject code into CI, and `markdownlint-cli2` to an exact version
  // (Issue #1639) so the install sits inside the supply-chain quarantine.
  // Reuses the same `.markdownlint-cli2.jsonc` configuration that local
  // `quality.sh` consumes — single source of truth, no drift.
  template: `name: Markdown Lint

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  markdownlint:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      # checkout and setup-node run on the Node 24 runtime (Issues #2316,
      # #2317); the v4 line ran on Node 20, deprecated for forced upgrade
      # 2026-06-02 and full removal 2026-09-16.
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
${SETUP_NODE_STEPS}
      # Pinned to an exact version so the install sits inside the 24h
      # dependency quarantine — a \`run:\` install is not a manifest, so no
      # dependency manager governs it. \`--ignore-scripts\` keeps
      # install-time lifecycle scripts from the dependency tree off the
      # runner.
      - name: Install markdownlint-cli2
        run: npm install -g --ignore-scripts markdownlint-cli2@${MARKDOWNLINT_CLI2_VERSION}
      - name: Run markdownlint-cli2
        run: markdownlint-cli2
`,
};

// ---------------------------------------------------------------------------
// Bash workflows
// ---------------------------------------------------------------------------

const shellcheck: WorkflowSpec = {
  id: "shellcheck",
  name: "ShellCheck Lint",
  appliesTo: ["Bash"],
  triggers: ["pull_request"],
  detectionPatternGroups: [[
    "shellcheck",
    "koalaman/shellcheck",
    "ludeeus/action-shellcheck",
  ]],
  capabilities: ["Shell script linting"],
  suggestedFilename: "shellcheck.yml",
  category: "quality",
  template: `name: ShellCheck

on:
  pull_request:
    branches: ${PULL_REQUEST_BRANCHES}

permissions:
  contents: read

${CONCURRENCY_BLOCK}

jobs:
  shellcheck:
    runs-on: ubuntu-latest
    timeout-minutes: ${SCAN_TIMEOUT_MINUTES}
    steps:
      - uses: ${pinnedAction("actions/checkout")}
${CHECKOUT_NO_CREDENTIALS}
      - name: Install ShellCheck
        env:
          SHELLCHECK_VERSION: "${SHELLCHECK_PIN.version}"
          SHELLCHECK_SHA256: "${SHELLCHECK_PIN.sha256.amd64}"
        run: |
          set -euo pipefail
          archive="$RUNNER_TEMP/shellcheck.tar.xz"
          curl -fsSL --retry 8 -o "$archive" \\
            "https://github.com/koalaman/shellcheck/releases/download/v\${SHELLCHECK_VERSION}/shellcheck-v\${SHELLCHECK_VERSION}.linux.x86_64.tar.xz"
          echo "\${SHELLCHECK_SHA256}  \${archive}" | sha256sum -c -
          mkdir -p "$RUNNER_TEMP/bin"
          tar -xJf "$archive" -C "$RUNNER_TEMP/bin" --strip-components=1 "shellcheck-v\${SHELLCHECK_VERSION}/shellcheck"
          "$RUNNER_TEMP/bin/shellcheck" --version | grep -Fx "version: \${SHELLCHECK_VERSION}"
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
      - name: Run ShellCheck
        run: |
${
    SHELLCHECK_TEMPLATE_SCAN.split("\n").map((line) => `          ${line}`)
      .join("\n")
  }
`,
};

// ---------------------------------------------------------------------------
// Exported catalogue
// ---------------------------------------------------------------------------

/** Complete catalogue of all workflow specifications. */
export const WORKFLOW_SPECS: ReadonlyArray<WorkflowSpec> = [
  // Universal
  gitleaks,
  semgrep,
  dependencyReview,
  markdownLint,
  // Rust
  cargoAudit,
  cargoUpgrade,
  cargoQuality,
  // Deno
  denoAudit,
  denoOutdated,
  denoQuality,
  // Node (also covers React/Web)
  npmAudit,
  npmDependencyUpdates,
  eslintQuality,
  // Java
  javaDependencyCheck,
  javaDependencyUpdates,
  javaGradleDependencyUpdates,
  // Bash
  shellcheck,
];

/**
 * Resolve a human-readable capability label for a detection-pattern group.
 *
 * Looks up the matching `capabilities[i]` entry in the spec when the group
 * appears in `spec.detectionPatternGroups`. Falls back to the first pattern
 * in the group when no explicit label is configured, so older specs that
 * predate the `capabilities` field still produce a readable bullet rather
 * than an empty string.
 */
export function capabilityLabelForGroup(
  spec: WorkflowSpec,
  group: string[],
): string {
  const idx = spec.detectionPatternGroups.findIndex(
    (g) => g.length === group.length && g.every((p, i) => p === group[i]),
  );
  if (idx >= 0 && spec.capabilities && spec.capabilities[idx]) {
    return spec.capabilities[idx]!;
  }
  return group[0] ?? "Detection pattern";
}

// ---------------------------------------------------------------------------
// Query functions
// ---------------------------------------------------------------------------

/**
 * Return workflow specs relevant to the given languages.
 *
 * Always includes universal specs. Language-specific specs are included
 * when at least one of the spec's `appliesTo` languages matches the
 * requested set.
 */
export function getWorkflowsForLanguages(
  languages: string[],
): WorkflowSpec[] {
  const langSet = new Set(languages);
  const seen = new Set<string>();
  const result: WorkflowSpec[] = [];

  for (const spec of WORKFLOW_SPECS) {
    if (seen.has(spec.id)) continue;

    if (spec.appliesTo === "universal") {
      seen.add(spec.id);
      result.push(spec);
      continue;
    }

    // Language-specific: include if any of the spec's languages match.
    const matches = spec.appliesTo.some((lang) => langSet.has(lang));
    if (matches) {
      seen.add(spec.id);
      result.push(spec);
    }
  }

  return result;
}

/**
 * Return workflow specs relevant to the given languages, filtered by
 * repository visibility.
 *
 * Delegates to {@link getWorkflowsForLanguages} and then drops any spec
 * marked `visibilityScope: "public-only"` when `visibility === "private"`.
 * Specs without an explicit `visibilityScope` are treated as `"any"` and
 * always pass the filter.
 *
 * Issue #1753.
 */
export function getWorkflowsForLanguagesAndVisibility(
  languages: string[],
  visibility: RepoVisibility,
): WorkflowSpec[] {
  const specs = getWorkflowsForLanguages(languages);
  if (visibility === "public") {
    return specs;
  }
  return specs.filter((s) => s.visibilityScope !== "public-only");
}
