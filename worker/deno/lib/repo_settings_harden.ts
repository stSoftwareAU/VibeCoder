/**
 * Repository-settings hardening — the write-side twin of the audit's
 * settings pre-filer (Issues #4397, #4398, #4401).
 *
 * The weekly `github-actions-audit` reports the settings drift; this module
 * closes it, deliberately and reversibly, through the same read-only-then-
 * write `gh api` surfaces:
 *
 *  - workflow token: `default_workflow_permissions: read`,
 *    `can_approve_pull_request_reviews: false` (GHA-PERM-002)
 *  - `sha_pinning_required: true` (GHA-PERM-003) — every `uses:` in the
 *    tree is already SHA-pinned (`workflow_definitions_test.ts`)
 *  - `allowed_actions: selected` with GitHub-owned actions implicit and one
 *    `<owner>/<repo>@*` pattern per third-party action the workflows use or
 *    the workflow-sync templates would bring (Issue #4448)
 *    (GHA-PERM-003 / GHA-HYGIENE-004)
 *  - secret scanning + push protection (GHA-MONITOR-004) — public
 *    repositories only: a private or internal repo needs the paid GitHub
 *    Secret Protection add-on, so the step is not planned there and the
 *    skip is printed rather than a write attempted and refused (Issue #2225)
 *  - CodeQL default setup (Issue #2704) — public repositories only, behind
 *    the same visibility gate ({@link needsPaidSecretProtection}): it is free
 *    there, and a private repository would need paid GitHub Code Security,
 *    so nothing about code scanning is even read. Written only when the
 *    state is `not-configured`, with the `default` query suite; a repository
 *    already configured, on either suite, is left as it is, and one that runs
 *    its own CodeQL workflow (advanced setup) is reported, never written.
 *  - private vulnerability reporting (Issue #3267) — public repositories
 *    only, behind the same visibility gate ({@link needsPaidSecretProtection})
 *    since GitHub offers it on public repositories only: read from
 *    `private-vulnerability-reporting` and turned on with a bare PUT only
 *    when it reads `enabled: false`; a 404 plans nothing, and a private or
 *    internal repository is not read and the skip is stated.
 *  - one approving review on the default branch (GHA-PERM-004, Issue #2680)
 *    — by default: fleet PRs wait for `/review-fleet-prs` or the owner to
 *    approve instead of auto-merging unreviewed. A pull_request rule below
 *    one is raised in the ruleset that carries it; with none, one is added to
 *    the worker's own {@link VIBE_RULESET_NAME} ruleset (created if absent),
 *    but never on a branch that takes direct pushes, where a pull_request
 *    rule would refuse every push — that is reported for the owner instead.
 *  - code-owner review **off** in every repository ruleset that requires it,
 *    except on a repository in {@link CODE_OWNER_REVIEW_REPOS} (VibeCoder,
 *    whose committed `infra/rulesets/main.json` requires it, Issue #5676).
 *    The fleet's reviewer is a GitHub App (`pr_reviewer_app`), and an App can
 *    never be a code owner, so while code-owner review is required its
 *    approval cannot merge anything a CODEOWNERS line covers. The reviewer's
 *    approval is the gate; it checks each removed or loosened test for
 *    evidence and holds a PR for the owner (a comment-only review, never an
 *    approval) only when a test change needs the owner's decision, or the
 *    repo is an owner override (Issue #4655).
 *    CODEOWNERS still routes review requests. Never turned on.
 *  - merge commits allowed (Issue #2690), so a milestone sync PR lands as a
 *    real merge commit and the milestone branch reads level afterwards,
 *    with the default branch kept squash-only by its own ruleset's
 *    `allowed_merge_methods: ["squash"]` — written first, and only into a
 *    ruleset that targets the default branch alone.
 *  - each fleet account (`fleetAccounts`) at write, never admin or
 *    maintain (Issue #2690); an organisation owner is left to the caller to
 *    report, since no repository setting can lower it.
 *  - Copilot code review as the host's `copilot_code_review` says (Issue
 *    #2701) — it is billed per review, so it is the operator's call:
 *    `off` removes the `copilot_code_review` rule from every repository
 *    ruleset (deleting a ruleset it leaves empty; an organisation ruleset is
 *    reported, never written), `on` makes sure one applies to the default
 *    branch (creating {@link COPILOT_RULESET_NAME} when none does), and
 *    `leave` — the default — plans nothing.
 *  - a deployment Environment (Issue #5860) — only on a repository whose
 *    default-branch workflows deploy (a job `isDeployJob` recognises as a
 *    publish, release or deploy, including one that reads no secret beyond
 *    `GITHUB_TOKEN`): the `production` Environment is created or
 *    restricted so its deployment-branch policy allows only the default
 *    branch, with no required reviewers and no wait timer. The secrets the
 *    deploy jobs read that still sit at repository or organisation level are
 *    reported by name only, for the owner to move; their values are never read.
 *
 * Every step is planned from the CURRENT settings (nothing is written that
 * already holds), shown in dry-run, and applied only under `--apply`.
 * `hardenRepo` runs the whole read-plan-apply pass for one repository and
 * never throws. A finding repair scoped to a ruleset-dependent step keeps a
 * ruleset or branch-rule 403/404 as failed evidence; the setup-wide pass and
 * other optional surfaces treat a 404 as absent (Issue #2626).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { parse as parseYaml } from "@std/yaml/parse";
// The ref pattern the fleet's milestone branches live under. Defined once,
// in repo_rulesets.ts: this module and the ruleset writer must agree on it
// byte-for-byte, and two literals that must agree are a drift waiting to
// happen. Re-exported because this module's name for it predates the move.
export { MILESTONE_REF_PATTERN } from "./repo_rulesets.ts";
import {
  isNotFoundError,
  isValidRepoSlug,
  MILESTONE_REF_PATTERN,
} from "./repo_rulesets.ts";
import { VIBE_RULESET_NAME } from "./default_branch_ruleset.ts";
import {
  assessBranchPushPolicy,
  type BranchPushPolicy,
} from "./branch_push_policy.ts";
import { getRepoDefaultBranch } from "./shell_helpers.ts";
import { extractUsesValue } from "./action_pin_scanner.ts";
import { classifyGitHubError, GitHubErrorCategory } from "./github_errors.ts";
import { workflowSyncActionReferences } from "./workflow_sync_actions.ts";
import {
  DEPLOY_ENVIRONMENT_NAME,
  deployJobSecretNames,
} from "./deploy_secret_environment_scanner.ts";
import {
  type BranchPolicyRead,
  customPoliciesOnly,
  type EnvironmentRead,
  isDefaultBranchPolicy,
  readEnvironmentPolicy,
} from "./deploy_environment_policy.ts";
import type { WorkflowFile } from "./workflow_scan_common.ts";
import type { CopilotCodeReviewMode, Result } from "../types.ts";

export type GhCommandFn = (args: string[]) => Promise<string>;

/** The `selected-actions` surface: what a "selected" allow-list permits. */
export interface SelectedActionsSnapshot {
  github_owned_allowed?: boolean;
  verified_allowed?: boolean;
  patterns_allowed?: string[];
}

/** The settings surfaces the planner reads. */
export interface RepoSettingsSnapshot {
  workflow?: {
    default_workflow_permissions?: string;
    can_approve_pull_request_reviews?: boolean;
  };
  actions?: {
    enabled?: boolean;
    allowed_actions?: string;
    sha_pinning_required?: boolean;
  };
  /**
   * Present when `allowed_actions` is "selected" (Issue #4424): lets the
   * planner extend an allow-list that is missing an action the workflows —
   * or the composite actions they call — need.
   */
  selectedActions?: SelectedActionsSnapshot;
  security?: Record<string, { status?: string } | undefined>;
  /**
   * The repository's visibility (`public`, `private`, `internal`) — read from
   * the same `repos/{repo}` response as `security` (Issue #2225). Secret
   * scanning and push protection are free only on a public repository, so the
   * step is not planned anywhere else.
   */
  visibility?: string;
  /** The boolean `private` flag, used when `visibility` is absent. */
  private?: boolean;
  /**
   * CodeQL default setup (`code-scanning/default-setup`, Issue #2704). Read
   * on a public repository only; absent, nothing about CodeQL is planned.
   */
  codeScanning?: { state?: string; query_suite?: string };
  /**
   * The default branch's workflow files that run CodeQL themselves (advanced
   * setup, Issue #2704). `undefined` when the workflows could not be read,
   * so advanced setup cannot be ruled out and nothing is written.
   */
  codeqlWorkflows?: string[];
  /**
   * Private vulnerability reporting (`private-vulnerability-reporting`,
   * Issue #3267). Read on a public repository only; absent, nothing is
   * planned, and a 404 leaves it absent.
   */
  privateVulnerabilityReporting?: { enabled?: boolean };
  /**
   * Immutable releases (`immutable-releases`, Issue #5677). Report-only: the
   * planner never writes it. `"not-found"` is GitHub's 404, its answer when
   * the setting is off (and to a token without admin read). Read only on a
   * repository that has published a release; absent, nothing is planned.
   */
  immutableReleases?: { enabled?: boolean } | "not-found";
  /**
   * The deployment Environment surface (Issue #5860). Present only when the
   * default branch's workflows deploy; absent, nothing about it is planned.
   */
  deployment?: {
    /** Secret names the default branch's deploy jobs read (names only). */
    secretNames: string[];
    /**
     * A deploy job reads the whole secrets context (`toJSON(secrets)` or
     * `secrets[...]`), so it can read any secret: every repository- and
     * organisation-level secret is then listed for the owner.
     */
    readsAllSecrets?: boolean;
    /** The `production` environment; absent when it does not exist (404). */
    environment?: EnvironmentRead;
    /** Its custom deployment-branch policies; [] when none were read. */
    branchPolicies: BranchPolicyRead[];
    /** Repository-level Actions secret names; undefined when not read. */
    repoSecretNames?: string[];
    /** Organisation secrets visible to the repository; undefined when not read. */
    orgSecretNames?: string[];
  };
  /** The default branch's effective rules (`rules/branches/{branch}`). */
  rules?: Array<{
    type?: string;
    parameters?: Record<string, unknown>;
    /** The ruleset the rule comes from (Issue #2680). */
    ruleset_id?: number;
  }>;
  /**
   * The repo's branch rulesets, each already expanded to its full object
   * (Issue #3912 follow-up). The full object is needed because the rulesets
   * API takes a whole ruleset on write, so a planned change has to hand back
   * everything it did not touch.
   */
  rulesets?: RulesetSnapshot[];
  /**
   * How the default branch is fed (Issue #2680). Read only when the branch
   * has no pull_request rule, since only then would one be added.
   */
  pushPolicy?: BranchPushPolicy;
  /**
   * The repository's `allow_merge_commit` (Issue #2690), from the same
   * `repos/{repo}` read as `security`. `undefined` when not read: nothing
   * about merge methods is planned then.
   */
  allowMergeCommit?: boolean;
  /**
   * Each fleet account's role on the repository (Issue #2690), from
   * `collaborators/{login}/permission` `.role_name`.
   */
  fleetPermissions?: FleetPermission[];
}

/** One fleet account's repository role (Issue #2690). */
export interface FleetPermission {
  login: string;
  /** `admin`, `maintain`, `write`, `triage`, `read` or `none`. */
  role: string;
}

/** One branch ruleset, as the rulesets API returns it. */
export interface RulesetSnapshot {
  id: number;
  name?: string;
  target?: string;
  enforcement?: string;
  /** `Repository` or `Organization`; only a repository ruleset is edited. */
  source_type?: string;
  /** Owning repository slug or organisation login from the ruleset list. */
  source?: string;
  // deno-lint-ignore no-explicit-any
  conditions?: any;
  // deno-lint-ignore no-explicit-any
  bypass_actors?: any;
  rules?: Array<{ type?: string; parameters?: Record<string, unknown> }>;
}

/** One planned write. */
export interface HardenStep {
  kind:
    | "workflow-token"
    | "sha-pinning-required"
    | "actions-allow-list"
    | "secret-scanning"
    | "codeql-default-setup"
    | "private-vulnerability-reporting"
    | "immutable-releases"
    | "deploy-environment"
    | "deploy-secret-migration"
    | "ruleset-reviews"
    | "default-branch-approval"
    | "default-branch-squash-only"
    | "merge-commit-allowed"
    | "fleet-account-write"
    | "milestone-branch-create"
    | "copilot-code-review";
  /** What the step closes. */
  title: string;
  method: "PUT" | "PATCH" | "POST" | "DELETE";
  /** `repos/{repo}/…` — the repo is filled in at apply time. */
  endpoint: string;
  body?: string;
  /** Operator-facing caveat, when the step changes how the fleet works. */
  warning?: string;
  /** A write that must precede `body` for it to take effect. */
  preWrite?: { method: "PUT" | "PATCH"; endpoint: string; body: string };
  /**
   * Set when the plan decided NOT to write (Issue #2680): the step is
   * reported with this status and detail, dry run or not, and nothing is
   * sent.
   */
  held?: {
    status: "skipped" | "failed";
    detail: string;
  };
  /**
   * Steps this one needs (Issue #2690): when any step of these kinds failed
   * or was held earlier in the run, this one is skipped, never written.
   */
  dependsOn?: readonly HardenStep["kind"][];
  /**
   * A write that puts back what an earlier step of this plan changed, sent
   * only when this step fails (Issue #5860 review), so a half-applied change
   * never leaves the repository worse than it was. `title` names what it
   * restores, for the report.
   */
  undo?: { method: "PUT"; endpoint: string; body: string; title: string };
}

/** Options for {@link planRepoSettingsHardening}. */
export interface PlanOptions {
  /** `<owner>/<repo>@*` patterns for the third-party actions in use. */
  thirdPartyPatterns: readonly string[];
  defaultBranch: string;
  /**
   * Fleet logins that own the repository's organisation (Issue #2690): an
   * owner is admin everywhere and no repository write can lower that, so
   * they are reported once by the caller and never written here.
   */
  orgOwners?: readonly string[];
  /**
   * The login setup runs as (Issue #2690). Lowering it would take away the
   * admin the rest of the run needs, so it is reported instead.
   */
  setupLogin?: string;
  /**
   * The host's `copilot_code_review` (Issue #2701). Absent is `leave`:
   * nothing about Copilot code review is planned.
   */
  copilotCodeReview?: CopilotCodeReviewMode;
  /**
   * True leaves code-owner review as the rulesets have it (no "Stop requiring
   * code-owner review" step); absent or false keeps the fleet default of
   * turning it off (Issue #5676).
   */
  keepCodeOwnerReview?: boolean;
  /** A finding repair raises approvals alone, preserving merge policy. */
  approvalOnly?: boolean;
}

/**
 * Repositories that require code-owner review in their own committed ruleset
 * (VibeCoder's `infra/rulesets/main.json`, Issue #5676), so a PR touching a
 * path in `.github/CODEOWNERS` waits for a human code owner. Harden must not
 * turn it off there. Matched case-insensitively by {@link keepsCodeOwnerReview}.
 */
export const CODE_OWNER_REVIEW_REPOS: readonly string[] = [
  "stSoftwareAU/VibeCoder",
];

/** Whether `repo` (`owner/name`, any case) keeps code-owner review on. */
export function keepsCodeOwnerReview(repo: string): boolean {
  const wanted = repo.toLowerCase();
  return CODE_OWNER_REVIEW_REPOS.some((r) => r.toLowerCase() === wanted);
}

const GITHUB_OWNED = new Set(["actions", "github"]);

/** GitHub owner and repository names: letters, digits, `-`, `_` and `.`. */
const COORDINATE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Whether `owner`/`repo` is a real GitHub coordinate (Issue #1235).
 *
 * Coordinates are parsed out of third-party `action.yml` manifests fetched
 * over the network, so they are untrusted. A step whose `uses:` names a
 * wildcard owner and repo would make {@link buildAllowedActionPatterns} emit
 * an everything-pattern that the apply step writes into the allow-list,
 * disabling the very control this module enforces; a `uses: ../../victim@x`
 * step would normalise the `repos/{owner}/{repo}/contents/…` endpoint into an
 * arbitrary API GET with the fleet's token. Only owner/repo name characters
 * pass, and the `.` and `..` path segments are rejected outright.
 */
export function isValidActionCoordinate(
  owner: string,
  repo: string,
): boolean {
  return [owner, repo].every((segment) =>
    COORDINATE_SEGMENT.test(segment) && segment !== "." && segment !== ".."
  );
}

/** Third-party `<owner>/<repo>@*` patterns from a list of `uses:` coordinates. */
export function buildAllowedActionPatterns(
  coordinates: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const c of coordinates) {
    const [owner, repo] = c.split("/");
    if (!owner || !repo) continue;
    // Defence in depth: an invalid coordinate is dropped, never widened
    // into a pattern (Issue #1235). The resolver reports the rejection.
    if (!isValidActionCoordinate(owner, repo)) continue;
    if (GITHUB_OWNED.has(owner.toLowerCase())) continue;
    out.add(`${owner}/${repo}@*`);
  }
  return [...out].sort();
}

/**
 * Whether an allow-list pattern (GitHub glob: `owner/repo@*`, `owner/*`,
 * `owner/repo@v1*`) permits every ref of the action a required
 * `owner/repo@*` pattern names (Issue #4424). `*` matches any run of
 * characters; the comparison is against a concrete ref so `owner/repo@v1*`
 * does not count as covering `owner/repo@*`.
 */
export function allowListCovers(
  patternsAllowed: readonly string[],
  required: string,
): boolean {
  const coordinate = required.endsWith("@*") ? required.slice(0, -2) : required;
  const probe = `${coordinate}@0000000000000000000000000000000000000000`;
  return patternsAllowed.some((pattern) => globMatches(pattern, probe));
}

/**
 * `*`-glob match, done by scanning rather than by a constructed `RegExp`:
 * the patterns come from the repository's own allow-list, and a dynamic
 * regular expression over them is a ReDoS surface the SAST gate rejects.
 * `*` matches any run of characters, including none.
 */
function globMatches(pattern: string, text: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return text === pattern;
  const head = parts[0] ?? "";
  const tail = parts[parts.length - 1] ?? "";
  if (!text.startsWith(head) || !text.endsWith(tail)) return false;
  if (text.length < head.length + tail.length) return false;
  let cursor = head.length;
  const limit = text.length - tail.length;
  for (const middle of parts.slice(1, -1)) {
    const found = text.indexOf(middle, cursor);
    if (found < 0 || found + middle.length > limit) return false;
    cursor = found + middle.length;
  }
  return true;
}

/** Result of {@link resolveTransitiveActionCoordinates}. */
export interface TransitiveActionCoordinates {
  /** `owner/repo` for every action reachable from the given references. */
  coordinates: string[];
  /**
   * `owner/repo@ref: reason` for each manifest that could not be read for a
   * reason other than "no manifest" (a JavaScript/Docker action has no
   * `steps`; a 404 is expected and silent). A 403 or a network failure is
   * reported so an incomplete allow-list is never mistaken for a full one.
   */
  unreadable: string[];
}

/** Steps a composite action's manifest declares. */
interface ActionManifest {
  runs?: { using?: string; steps?: Array<{ uses?: unknown }> };
}

const MAX_TRANSITIVE_DEPTH = 4;

/**
 * Follow the `uses:` chain of composite actions (Issue #4424).
 *
 * `allowed_actions=selected` is enforced against every action that runs,
 * including the ones a composite action pulls in — `aquasecurity/trivy-action`
 * runs `aquasecurity/setup-trivy`, which no workflow names. Reading each
 * third-party action's `action.yml` at its pinned ref (raw, via `gh api`)
 * and collecting `runs.steps[].uses` recursively yields the complete set.
 * Local (`./`) and `docker://` steps are not repository actions; GitHub-owned
 * ones are collected but {@link buildAllowedActionPatterns} keeps them
 * implicit.
 */
export async function resolveTransitiveActionCoordinates(
  references: readonly string[],
  gh: GhCommandFn,
): Promise<TransitiveActionCoordinates> {
  const coordinates = new Set<string>();
  const unreadable: string[] = [];
  const visited = new Set<string>();

  const visit = async (reference: string, depth: number): Promise<void> => {
    const at = reference.indexOf("@");
    const path = at >= 0 ? reference.slice(0, at) : reference;
    const ref = at >= 0 ? reference.slice(at + 1) : "";
    const [owner, repo] = path.split("/");
    if (!owner || !repo) return;
    // A manifest is third-party data: a wildcard or traversal coordinate
    // neither widens the allow-list nor becomes an API path, and the
    // rejection is reported rather than dropped (Issue #1235).
    if (!isValidActionCoordinate(owner, repo)) {
      unreadable.push(`${reference}: not a valid owner/repo coordinate`);
      return;
    }
    coordinates.add(`${owner}/${repo}`);
    if (visited.has(reference) || depth >= MAX_TRANSITIVE_DEPTH) return;
    visited.add(reference);
    if (GITHUB_OWNED.has(owner.toLowerCase())) return;

    const manifest = await readActionManifest(gh, owner, repo, ref);
    if (manifest.kind === "error") {
      unreadable.push(`${reference}: ${manifest.reason}`);
      return;
    }
    if (manifest.kind === "none") return;
    for (const step of manifest.value.runs?.steps ?? []) {
      const uses = typeof step.uses === "string" ? step.uses.trim() : "";
      if (!uses || uses.startsWith(".") || uses.startsWith("docker://")) {
        continue;
      }
      await visit(uses, depth + 1);
    }
  };

  for (const reference of references) await visit(reference, 0);
  return {
    coordinates: [...coordinates].sort(),
    unreadable,
  };
}

type ManifestRead =
  | { kind: "manifest"; value: ActionManifest }
  | { kind: "none" }
  | { kind: "error"; reason: string };

/** Read `action.yml` (then `action.yaml`) at `ref`; 404 on both = none. */
async function readActionManifest(
  gh: GhCommandFn,
  owner: string,
  repo: string,
  ref: string,
): Promise<ManifestRead> {
  // The endpoint is built from untrusted coordinates: refuse loudly rather
  // than let `..` or a wildcard steer the API path (Issue #1235).
  if (!isValidActionCoordinate(owner, repo)) {
    return { kind: "error", reason: "not a valid owner/repo coordinate" };
  }
  let lastReason = "";
  for (const file of ["action.yml", "action.yaml"]) {
    const endpoint = `repos/${owner}/${repo}/contents/${file}` +
      (ref ? `?ref=${encodeURIComponent(ref)}` : "");
    try {
      const raw = await gh([
        "api",
        endpoint,
        "-H",
        "Accept: application/vnd.github.raw+json",
      ]);
      const parsed = parseYaml(raw);
      if (parsed && typeof parsed === "object") {
        return { kind: "manifest", value: parsed as ActionManifest };
      }
      return { kind: "none" };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!/\b404\b|Not Found/i.test(reason)) {
        return { kind: "error", reason };
      }
      lastReason = reason;
    }
  }
  return lastReason ? { kind: "none" } : { kind: "none" };
}

/**
 * The operator-facing note printed when the secret-scanning step is exempt
 * (Issue #2225) — the skip is stated, never left silent.
 */
export const SECRET_PROTECTION_SKIP_NOTE =
  "secret scanning / push protection: skipped — private repository needs " +
  "paid GitHub Secret Protection";

/**
 * True when secret scanning and push protection cost money on this
 * repository (Issue #2225): they are free on a public repository, and need
 * the paid GitHub Secret Protection add-on on a private or internal one.
 *
 * Decided by visibility alone — no licence lookup. An unreadable visibility
 * is never treated as exempt, so the check degrades to today's behaviour
 * rather than silently passing.
 */
export function needsPaidSecretProtection(
  visibility?: string,
  isPrivate?: boolean,
): boolean {
  const known = visibility?.toLowerCase();
  if (known === "private" || known === "internal") return true;
  if (known === "public") return false;
  return isPrivate === true;
}

/**
 * True when a secret-scanning step would have been planned but is exempt
 * because the repository is private or internal (Issue #2225). Shared by the
 * planner and the command so the plan and its note cannot disagree.
 */
export function isSecretScanningSkipped(
  snapshot: RepoSettingsSnapshot,
): boolean {
  const sec = snapshot.security;
  if (!sec) return false;
  const scanning = sec["secret_scanning"]?.status;
  const push = sec["secret_scanning_push_protection"]?.status;
  if (scanning === "enabled" && push === "enabled") return false;
  return needsPaidSecretProtection(snapshot.visibility, snapshot.private);
}

/**
 * The note printed for a private or internal repository (Issue #2704):
 * CodeQL default setup is skipped there, and says so.
 */
export const CODE_SECURITY_SKIP_NOTE =
  "code scanning default setup: skipped — private repository needs " +
  "paid GitHub Code Security";

/**
 * The note printed when private vulnerability reporting is exempt (Issue
 * #3267): GitHub offers it on public repositories only.
 */
export const PRIVATE_VULNERABILITY_REPORTING_SKIP_NOTE =
  "private vulnerability reporting: skipped — available on public " +
  "repositories only";

/** The endpoint for CodeQL default setup, under `repos/{repo}/`. */
const CODEQL_DEFAULT_SETUP = "code-scanning/default-setup";

/**
 * Turn CodeQL default setup on when it is `not-configured` (Issue #2704).
 * Configured on any suite is left alone; a repository that runs its own
 * CodeQL workflow, or whose workflows could not be read, is held — enabling
 * default setup there would fight the owner's advanced setup.
 */
function planCodeqlDefaultSetup(
  snapshot: RepoSettingsSnapshot,
): HardenStep[] {
  if (snapshot.codeScanning?.state !== "not-configured") return [];
  const step: HardenStep = {
    kind: "codeql-default-setup",
    title: "Turn on CodeQL default setup (default query suite)",
    method: "PATCH",
    endpoint: CODEQL_DEFAULT_SETUP,
    body: JSON.stringify({ state: "configured", query_suite: "default" }),
  };
  const workflows = snapshot.codeqlWorkflows;
  if (workflows === undefined) {
    step.held = {
      status: "skipped",
      detail: "the workflows could not be read, so advanced setup cannot " +
        "be ruled out; CodeQL default setup left alone",
    };
  } else if (workflows.length > 0) {
    step.held = {
      status: "skipped",
      detail: `advanced setup: ${workflows.join(", ")} runs CodeQL; ` +
        `left alone`,
    };
  }
  return [step];
}

/**
 * The clobber conflict an operator must resolve before turning immutable
 * releases on (Issue #5677).
 */
export const IMMUTABLE_RELEASES_CLOBBER_NOTE =
  "Before turning immutable releases on, stop any workflow adding or replacing an asset on a release that is already published, because an immutable release refuses it; VibeCoder's `.github/workflows/release-tag.yml` does that with `gh release upload --clobber` when a release exists without its `tool-versions.json`, so that branch must be resolved first.";

/**
 * Report-only plan for immutable releases (Issue #5677). Absent plans
 * nothing; otherwise one held, `skipped` step says what was read and
 * names the `--clobber` conflict. The step is never sent, dry run or not.
 */
export function planImmutableReleasesReport(
  snapshot: RepoSettingsSnapshot,
): HardenStep[] {
  const value = snapshot.immutableReleases;
  if (value === undefined) return [];
  const state = value === "not-found"
    ? "immutable releases read as off (GitHub answered 404, which it also answers a token without admin read)"
    : value.enabled === true
    ? "immutable releases are on"
    : value.enabled === false
    ? "immutable releases are off"
    : "the immutable-releases response carried no boolean `enabled`";
  return [{
    kind: "immutable-releases",
    title: "Immutable releases (report-only — not changed)",
    method: "PUT",
    endpoint: "immutable-releases",
    held: {
      status: "skipped",
      detail:
        `${state} — report-only (Issue #5677), never written here. ${IMMUTABLE_RELEASES_CLOBBER_NOTE}`,
    },
  }];
}

/**
 * The protection an existing environment already has, in the shape the PUT
 * accepts (Issue #5860). Only fields present are carried; nothing is added.
 */
function carriedProtection(
  environment: NonNullable<RepoSettingsSnapshot["deployment"]>["environment"],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!environment) return out;
  const rules = Array.isArray(environment.protection_rules)
    ? environment.protection_rules
    : [];
  for (const rule of rules) {
    if (rule.type === "wait_timer" && typeof rule.wait_timer === "number") {
      out["wait_timer"] = rule.wait_timer;
    } else if (rule.type === "required_reviewers") {
      if (typeof rule.prevent_self_review === "boolean") {
        out["prevent_self_review"] = rule.prevent_self_review;
      }
      const reviewers: Array<{ type: string; id: number }> = [];
      for (const r of Array.isArray(rule.reviewers) ? rule.reviewers : []) {
        const id = r.reviewer?.id;
        if (typeof r.type === "string" && typeof id === "number") {
          reviewers.push({ type: r.type, id });
        }
      }
      if (reviewers.length > 0) out["reviewers"] = reviewers;
    }
  }
  if (typeof environment.can_admins_bypass === "boolean") {
    out["can_admins_bypass"] = environment.can_admins_bypass;
  }
  return out;
}

/**
 * Plan the deployment Environment (Issue #5860): `production` exists and its
 * deployment-branch policy allows only the default branch. Reviewers and a
 * wait timer are never added. GitHub's PUT may reset what the body omits, so
 * an existing environment's reviewers, wait timer, self-review prevention and
 * admin-bypass setting are re-sent unchanged. The default-branch policy is
 * added before any stray policy is deleted, so the default branch is never
 * without access mid-run. Secrets the deploy jobs read that still sit at
 * repository or organisation level are reported for the owner (names only,
 * never sent). When a deploy job reads the whole secrets context it can read
 * any of them, so every repository- and organisation-level secret is listed.
 */
export function planDeployEnvironment(
  snapshot: RepoSettingsSnapshot,
  defaultBranch: string,
): HardenStep[] {
  const deployment = snapshot.deployment;
  if (!deployment) return [];
  const steps: HardenStep[] = [];
  const environment = deployment.environment;
  const policy = environment?.deployment_branch_policy;
  const hadCustom = policy?.custom_branch_policies === true;
  const policyRight = environment !== undefined && customPoliciesOnly(policy);
  const base = `environments/${encodeURIComponent(DEPLOY_ENVIRONMENT_NAME)}`;
  // An existing environment that deploys today (all branches, or protected
  // branches) is put back as it was if the default-branch policy cannot be
  // added after the switch to custom policies (Issue #5860 review).
  const restore: HardenStep["undo"] = environment !== undefined && !hadCustom
    ? {
      method: "PUT",
      endpoint: base,
      body: JSON.stringify({
        deployment_branch_policy: policy
          ? {
            protected_branches: policy.protected_branches === true,
            custom_branch_policies: false,
          }
          : null,
        ...carriedProtection(environment),
      }),
      title:
        `the '${DEPLOY_ENVIRONMENT_NAME}' environment's previous deployment-branch policy`,
    }
    : undefined;
  if (!policyRight) {
    steps.push({
      kind: "deploy-environment",
      title: environment
        ? `Restrict the '${DEPLOY_ENVIRONMENT_NAME}' environment to deployments from ${defaultBranch} only`
        : `Create the '${DEPLOY_ENVIRONMENT_NAME}' environment, deploying from ${defaultBranch} only`,
      method: "PUT",
      endpoint: base,
      body: JSON.stringify({
        deployment_branch_policy: {
          protected_branches: false,
          custom_branch_policies: true,
        },
        ...carriedProtection(environment),
      }),
      warning:
        `A job that deploys from a tag or any branch other than ${defaultBranch} with \`environment: ${DEPLOY_ENVIRONMENT_NAME}\` is refused once this applies: the organisation rule is that deployments run only from the default branch.`,
    });
  }
  const isDefault = (p: BranchPolicyRead) =>
    isDefaultBranchPolicy(p, defaultBranch);
  const policies = hadCustom ? deployment.branchPolicies : [];
  if (!policies.some(isDefault)) {
    steps.push({
      kind: "deploy-environment",
      title:
        `Allow deployments from ${defaultBranch} only in '${DEPLOY_ENVIRONMENT_NAME}'`,
      method: "POST",
      endpoint: `${base}/deployment-branch-policies`,
      body: JSON.stringify({ name: defaultBranch, type: "branch" }),
      dependsOn: ["deploy-environment"],
      ...(restore ? { undo: restore } : {}),
    });
  }
  for (const p of policies) {
    if (isDefault(p)) continue;
    steps.push({
      kind: "deploy-environment",
      title: `Remove the '${
        p.name ?? p.id
      }' deployment-branch policy from '${DEPLOY_ENVIRONMENT_NAME}'`,
      method: "DELETE",
      endpoint: `${base}/deployment-branch-policies/${p.id}`,
      dependsOn: ["deploy-environment"],
    });
  }
  const readsAll = deployment.readsAllSecrets === true;
  const wanted = new Set(deployment.secretNames.map((n) => n.toUpperCase()));
  const matching = (names: string[] | undefined) =>
    (names ?? []).filter((n) => readsAll || wanted.has(n.toUpperCase()));
  const levels = [
    { level: "repository", names: matching(deployment.repoSecretNames) },
    { level: "organisation", names: matching(deployment.orgSecretNames) },
  ].filter((l) => l.names.length > 0);
  if (levels.length > 0) {
    steps.push({
      kind: "deploy-secret-migration",
      title: "Deployment secrets to move into the Environment (owner step)",
      method: "PUT",
      endpoint: "deploy-secret-migration",
      held: {
        status: "skipped",
        detail: `Owner step: move ${
          levels.map((l) => `${l.level}-level ${l.names.join(", ")}`).join(
            "; ",
          )
        } into the '${DEPLOY_ENVIRONMENT_NAME}' Environment, then delete the old ${
          levels.map((l) => l.level).join(" and ")
        }-level copy.${
          readsAll
            ? " A deploy job reads the whole secrets context (toJSON(secrets) or secrets[...]), so every repository- and organisation-level secret is listed: move only those the deploy jobs use."
            : ""
        } First make sure each deploy job that reads them declares \`environment: ${DEPLOY_ENVIRONMENT_NAME}\`: an Environment secret is invisible to a job that names no Environment. Keep a secret that is not a deployment credential where it is. A deployment credential that a non-deploy job or another repository also reads is not migrated until its repository- or organisation-level copy is deleted, because the Environment's default-branch-only policy cannot restrict a broad-scope copy that remains: move every deployment consumer to the Environment, or give the other consumers their own suitably scoped credential, then delete the broad-scope copy. Report the migration as incomplete until it is gone. Only the owner holds the values; the worker reads names only.`,
      },
    });
  }
  return steps;
}

/** Plan the writes that close each open setting; empty when hardened. */
export function planRepoSettingsHardening(
  current: RepoSettingsSnapshot,
  options: PlanOptions,
): HardenStep[] {
  // Copilot code review is planned first, and every later step plans from
  // the rulesets as they will be once it has run (Issue #2701): a step that
  // echoes a whole ruleset must not put back the rule this one removes.
  const copilot = planCopilotCodeReview(current, options.copilotCodeReview);
  const snapshot = copilot.snapshot;
  const steps: HardenStep[] = [...copilot.steps];
  const w = snapshot.workflow;
  if (
    w &&
    (w.default_workflow_permissions !== "read" ||
      w.can_approve_pull_request_reviews !== false)
  ) {
    steps.push({
      kind: "workflow-token",
      title:
        "Default GITHUB_TOKEN read-only; Actions may not create or approve pull requests",
      method: "PUT",
      endpoint: "actions/permissions/workflow",
      body: JSON.stringify({
        default_workflow_permissions: "read",
        can_approve_pull_request_reviews: false,
      }),
    });
  }
  const a = snapshot.actions;
  if (a && a.sha_pinning_required !== true) {
    // sha_pinning_required rides on the same endpoint as allowed_actions;
    // sending only the flag leaves allowed_actions as it is.
    steps.push({
      kind: "sha-pinning-required",
      title: "Require actions to be pinned to a full-length commit SHA",
      method: "PUT",
      endpoint: "actions/permissions",
      // allowed_actions is left exactly as it is: the allow-list is its
      // own step with its own caveat — flipping to "selected" here with no
      // list would block every third-party action.
      body: JSON.stringify({
        enabled: true,
        allowed_actions: a.allowed_actions ?? "all",
        sha_pinning_required: true,
      }),
    });
  }
  const selected = snapshot.selectedActions;
  if (a && a.allowed_actions === "selected" && selected) {
    const have = selected.patterns_allowed ?? [];
    const missing = options.thirdPartyPatterns.filter((p) =>
      !allowListCovers(have, p)
    );
    if (missing.length > 0) {
      const union = [...new Set([...have, ...missing])].sort();
      steps.push({
        kind: "actions-allow-list",
        title:
          `Extend the action allow-list with the action(s) the workflows, their composite steps or the workflow-sync templates use but the list omits: ${
            missing.join(", ")
          }`,
        method: "PUT",
        endpoint: "actions/permissions/selected-actions",
        body: JSON.stringify({
          github_owned_allowed: selected.github_owned_allowed ?? true,
          verified_allowed: selected.verified_allowed ?? false,
          patterns_allowed: union,
        }),
      });
    }
  }
  if (a && a.allowed_actions === "all") {
    steps.push({
      kind: "actions-allow-list",
      title:
        "Allow GitHub-owned actions plus the third-party actions the workflows or the workflow-sync templates use, nothing else",
      method: "PUT",
      endpoint: "actions/permissions/selected-actions",
      body: JSON.stringify({
        github_owned_allowed: true,
        verified_allowed: false,
        patterns_allowed: [...options.thirdPartyPatterns],
      }),
      // The list only takes effect under allowed_actions=selected: flip it
      // in the same step (keeping SHA-pin enforcement on) so an applied
      // list is never an empty one.
      preWrite: {
        method: "PUT",
        endpoint: "actions/permissions",
        body: JSON.stringify({
          enabled: true,
          allowed_actions: "selected",
          sha_pinning_required: true,
        }),
      },
      warning:
        "A workflow that later adds an action outside this list fails to run until the list is extended.",
    });
  }
  const sec = snapshot.security;
  if (sec && !isSecretScanningSkipped(snapshot)) {
    const scanning = sec["secret_scanning"]?.status;
    const push = sec["secret_scanning_push_protection"]?.status;
    if (scanning !== "enabled" || push !== "enabled") {
      steps.push({
        kind: "secret-scanning",
        title: "Enable secret scanning and push protection",
        method: "PATCH",
        endpoint: "",
        body: JSON.stringify({
          security_and_analysis: {
            secret_scanning: { status: "enabled" },
            secret_scanning_push_protection: { status: "enabled" },
          },
        }),
        warning:
          "A private repository needs GitHub Secret Protection for this; without the licence the write is refused.",
      });
    }
  }
  steps.push(...planCodeqlDefaultSetup(snapshot));
  if (snapshot.privateVulnerabilityReporting?.enabled === false) {
    steps.push({
      kind: "private-vulnerability-reporting",
      title: "Enable private vulnerability reporting",
      method: "PUT",
      endpoint: "private-vulnerability-reporting",
    });
  }
  steps.push(...planImmutableReleasesReport(snapshot));
  steps.push(...planDeployEnvironment(snapshot, options.defaultBranch));
  // The approval step comes first: when it adds the pull_request rule, the
  // code-owner step below re-reads the live ruleset and finds it there.
  const pullRequestSteps = planDefaultBranchPullRequest(
    snapshot,
    options.defaultBranch,
    options.approvalOnly,
  );
  steps.push(...pullRequestSteps);
  const mergeCommit = planMergeCommitAllowed(snapshot, pullRequestSteps);
  if (mergeCommit) steps.push(mergeCommit);
  // Code-owner review is turned off everywhere except a repository in
  // CODE_OWNER_REVIEW_REPOS (Issue #5676), and never turned on: the fleet
  // reviewer App cannot be a code owner, so while it is required the App's
  // approval cannot merge any path CODEOWNERS covers. Any pull_request rule on
  // the branch may carry it (VibeCoder's own main had two rulesets that both
  // did).
  if (
    !options.keepCodeOwnerReview &&
    snapshot.rules?.some((r) =>
      r.type === "pull_request" &&
      r.parameters?.require_code_owner_review === true
    )
  ) {
    steps.push({
      kind: "ruleset-reviews",
      title:
        `Stop requiring code-owner review on ${options.defaultBranch} (the fleet reviewer's approval is the gate; approval count unchanged)`,
      method: "PUT",
      endpoint: `rulesets/${options.defaultBranch}`,
      body: JSON.stringify({ require_code_owner_review: false }),
      warning:
        "A PR touching a path in .github/CODEOWNERS no longer waits for a human code owner: the fleet reviewer's approval merges it, and the reviewer decides whether a PR that removes or loosens tests keeps meaningful regression protection, holding it for the owner only where the product contract is unclear or the repo overrides that.",
    });
  }
  // A milestone ruleset that enforces its status checks on branch CREATION
  // makes the fleet's milestone branches impossible to open (Issue #3912).
  //
  // `required_status_checks` is evaluated against the pushed commit, and a
  // branch that does not exist yet has no check runs, so the push is declined
  // — observed on 2026-09-06 as "5 of 6 required status checks are expected
  // … push declined due to repository rule violations". The self-heal that
  // recreates a missing milestone branch cannot succeed at all, and only an
  // account with an admin bypass gets through, which is why this hides on
  // hosts that happen to run as one.
  //
  // The fix is one flag, not removing the rule. `do_not_enforce_on_create`
  // lets the branch be created while still requiring every check to MERGE,
  // and — the part that matters for throughput — keeps `required_status_checks`
  // present, which is exactly what `isBaseProtected` looks for when deciding
  // whether to arm auto-merge at PR creation. Dropping the rule instead would
  // make the base unprotected and silently disable auto-merge arming.
  for (const ruleset of snapshot.rulesets ?? []) {
    if (ruleset.target !== undefined && ruleset.target !== "branch") continue;
    const includes: string[] = ruleset.conditions?.ref_name?.include ?? [];
    if (!includes.includes(MILESTONE_REF_PATTERN)) continue;
    const checks = ruleset.rules?.find((r) =>
      r.type === "required_status_checks"
    );
    if (!checks) continue;
    if (checks.parameters?.do_not_enforce_on_create === true) continue;

    steps.push({
      kind: "milestone-branch-create",
      title:
        `Ruleset '${
          ruleset.name ?? ruleset.id
        }': allow milestone branches to be created ` +
        `(required checks still gate the merge)`,
      method: "PUT",
      endpoint: `rulesets/${ruleset.id}`,
      body: rulesetPutBody(
        ruleset,
        (ruleset.rules ?? []).map((rule) =>
          rule.type === "required_status_checks"
            ? {
              ...rule,
              parameters: {
                ...(rule.parameters ?? {}),
                do_not_enforce_on_create: true,
              },
            }
            : rule
        ),
      ),
    });
  }

  steps.push(...planFleetAccountWrite(snapshot, options));
  return steps;
}

type RulesetRule = NonNullable<RulesetSnapshot["rules"]>[number];

/**
 * The full-document PUT body for `ruleset` with `rules` in place of its
 * own: the rulesets API replaces the whole ruleset, so everything the change
 * does not touch — name, conditions, enforcement, bypass actors — is echoed.
 */
function rulesetPutBody(
  ruleset: RulesetSnapshot,
  rules: readonly RulesetRule[],
): string {
  return JSON.stringify({
    name: ruleset.name,
    target: ruleset.target ?? "branch",
    enforcement: ruleset.enforcement ?? "active",
    bypass_actors: ruleset.bypass_actors ?? [],
    conditions: ruleset.conditions,
    rules,
  });
}

/**
 * The pull_request rule the approval step adds (Issue #2680): one approval
 * and nothing else. Code-owner review stays off in this rule (see the file
 * header); on VibeCoder GitHub applies the strictest of the branch's rules, so
 * its committed ruleset's `true` still holds. The other flags are GitHub's
 * required fields, set to their permissive values.
 */
const APPROVAL_PULL_REQUEST_RULE: RulesetRule = {
  type: "pull_request",
  parameters: {
    required_approving_review_count: 1,
    dismiss_stale_reviews_on_push: false,
    require_code_owner_review: false,
    require_last_push_approval: false,
    required_review_thread_resolution: false,
  },
};

function approvalCount(parameters: Record<string, unknown> | undefined) {
  const n = parameters?.required_approving_review_count;
  return typeof n === "number" ? n : 0;
}

/**
 * Why a pull_request rule may not be added, or `undefined` on a PR-only
 * branch (Issue #2680). A direct-push or opted-out branch is a skip for the
 * owner to decide; an unread or unreadable policy is a failure.
 */
function holdForPushPolicy(
  policy: BranchPushPolicy | undefined,
): HardenStep["held"] {
  if (policy?.kind === "pr-only") return undefined;
  if (!policy || policy.kind === "unknown") {
    return {
      status: "failed",
      detail: `push policy unknown (${
        policy?.detail ?? "not read"
      }) — no pull_request rule added on uncertainty`,
    };
  }
  return {
    status: "skipped",
    detail: `direct-push branch (${policy.detail}) — a pull_request rule ` +
      "would refuse every direct push; the owner decides",
  };
}

const APPROVAL_WARNING =
  "Every PR into the default branch — the fleet's included — now waits for an approving review (/review-fleet-prs or the owner) before it merges (Issue #2680).";

/**
 * Plan the default branch's pull_request rule (Issues #2680, #2690): one
 * required approving review, and — once merge commits are allowed on the
 * repository, or about to be — squash as the only merge method, so the
 * milestone sync's merge commits never reach the default branch.
 *
 * Nothing is planned when the branch already needs an approval (the
 * strictest pull_request rule decides, as GitHub does) and is already
 * squash-only, or when the rules or rulesets could not be read. Otherwise,
 * in order of preference, the change goes into:
 *
 *  1. the repository ruleset whose pull_request rule the branch already
 *     carries (the worker's own first), echoing everything else;
 *  2. the worker's own ruleset, gaining a pull_request rule;
 *  3. a new worker ruleset holding just that rule. It shares
 *     {@link VIBE_RULESET_NAME} with the default-branch ruleset sync, which
 *     carries a rule it does not model through its updates and never
 *     creates a second ruleset of that name — so the two never fight.
 *
 * Squash-only is written only into a ruleset that targets the default
 * branch alone (Issue #2690): a pull_request rule that also covers the
 * milestone branches would refuse the sync's merge commits there. When the
 * approval and the squash-only change land in one ruleset they are one
 * write, so neither overwrites the other.
 *
 * Adding a pull_request rule where there was none refuses every direct push,
 * so that is held unless {@link RepoSettingsSnapshot.pushPolicy} says the
 * branch is PR-only: a direct-push or opted-out branch is a reported skip,
 * and an unreadable policy a failure — never a lock on uncertainty. A human
 * ruleset without a pull_request rule is never given one.
 */
export function planDefaultBranchPullRequest(
  snapshot: RepoSettingsSnapshot,
  defaultBranch: string,
  approvalOnly = false,
): HardenStep[] {
  const { rules, rulesets } = snapshot;
  if (!rules || !rulesets) return [];
  const pullRequests = rules.filter((r) => r.type === "pull_request");
  const needApproval = !pullRequests.some((r) =>
    approvalCount(r.parameters) >= 1
  );
  const needSquash = !approvalOnly && snapshot.allowMergeCommit !== undefined &&
    !pullRequests.some((r) => isSquashOnly(r.parameters));
  if (!needApproval && !needSquash) return [];

  const editable = rulesets.filter((r) =>
    (r.source_type === undefined || r.source_type === "Repository") &&
    (r.target === undefined || r.target === "branch")
  );
  const ours = editable.find((r) => r.name === VIBE_RULESET_NAME);
  const carrying = new Set(pullRequests.map((r) => r.ruleset_id));
  const carriers = [
    ...new Set(
      [ours, ...editable].filter((r): r is RulesetSnapshot =>
        r !== undefined && carrying.has(r.id) &&
        (r.rules ?? []).some((rule) => rule.type === "pull_request")
      ),
    ),
  ];
  const approvalTarget = needApproval ? carriers[0] ?? ours ?? null : undefined;
  const squashTarget = needSquash
    ? carriers.find((r) => targetsOnlyDefaultBranch(r, defaultBranch)) ??
      (ours && targetsOnlyDefaultBranch(ours, defaultBranch) ? ours : null)
    : undefined;

  // A pull_request rule already refuses direct pushes, so changing one
  // changes nothing about how the branch is fed. Adding the first one does,
  // so only then does the push policy decide.
  const held = pullRequests.length > 0
    ? undefined
    : holdForPushPolicy(snapshot.pushPolicy);

  // One write per ruleset; `null` is the worker ruleset still to be created.
  const edits = new Map<
    RulesetSnapshot | null,
    { approval: boolean; squash: boolean }
  >();
  if (approvalTarget !== undefined) {
    edits.set(approvalTarget, { approval: true, squash: false });
  }
  if (squashTarget !== undefined) {
    const edit = edits.get(squashTarget) ?? { approval: false, squash: false };
    edits.set(squashTarget, { ...edit, squash: true });
  }
  return [...edits].map(([target, edit]) => {
    const step = pullRequestStep(target, edit, defaultBranch, held);
    if (edit.squash) SQUASH_STEPS.add(step);
    return step;
  });
}

/** The steps that make the default branch squash-only (Issue #2690). */
const SQUASH_STEPS = new WeakSet<HardenStep>();

/** The one write that makes `edit` true of `target` (`null`: create ours). */
function pullRequestStep(
  target: RulesetSnapshot | null,
  edit: { approval: boolean; squash: boolean },
  defaultBranch: string,
  held: HardenStep["held"],
): HardenStep {
  const wants = [
    ...(edit.approval ? ["one approving review"] : []),
    ...(edit.squash ? ["squash-only merges"] : []),
  ].join(" and ");
  const common = {
    kind: edit.approval
      ? "default-branch-approval" as const
      : "default-branch-squash-only" as const,
    ...(edit.approval ? { warning: APPROVAL_WARNING } : {}),
    ...(held ? { held } : {}),
  };
  const newRule: RulesetRule = {
    ...APPROVAL_PULL_REQUEST_RULE,
    parameters: {
      ...APPROVAL_PULL_REQUEST_RULE.parameters,
      ...(edit.squash ? SQUASH_ONLY : {}),
    },
  };
  if (target) {
    const rules = target.rules ?? [];
    const raise = rules.some((rule) => rule.type === "pull_request");
    return {
      ...common,
      title: `Require ${wants} on ${defaultBranch} (ruleset '${
        target.name ?? target.id
      }': ${
        raise ? "update its pull_request rule" : "add a pull_request rule"
      })`,
      method: "PUT",
      endpoint: `rulesets/${target.id}`,
      body: rulesetPutBody(
        target,
        raise
          ? rules.map((rule) =>
            rule.type === "pull_request"
              ? {
                ...rule,
                parameters: {
                  ...(rule.parameters ?? {}),
                  ...(edit.approval
                    ? { required_approving_review_count: 1 }
                    : {}),
                  ...(edit.squash ? SQUASH_ONLY : {}),
                },
              }
              : rule
          )
          : [...rules, newRule],
      ),
    };
  }
  return {
    ...common,
    title:
      `Require ${wants} on ${defaultBranch} (create ruleset '${VIBE_RULESET_NAME}')`,
    method: "POST",
    endpoint: "rulesets",
    body: JSON.stringify({
      name: VIBE_RULESET_NAME,
      target: "branch",
      enforcement: "active",
      // GitHub's alias keeps the rule on the default branch if it is renamed.
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [newRule],
    }),
  };
}

/** The pull_request parameter that keeps a branch squash-only (#2690). */
const SQUASH_ONLY = { allowed_merge_methods: ["squash"] };

/**
 * Whether a pull_request rule allows squash alone (Issue #2690). GitHub
 * applies the strictest of the rules on a branch, so one such rule is
 * enough.
 */
function isSquashOnly(parameters: Record<string, unknown> | undefined) {
  const methods = parameters?.allowed_merge_methods;
  return Array.isArray(methods) && methods.length > 0 &&
    methods.every((m) => m === "squash");
}

/**
 * Whether `ruleset` targets the default branch and nothing else (Issue
 * #2690): only there may squash-only go, or it would refuse the milestone
 * sync's merge commits on whatever else the ruleset covers.
 */
function targetsOnlyDefaultBranch(
  ruleset: RulesetSnapshot,
  defaultBranch: string,
): boolean {
  const include: unknown = ruleset.conditions?.ref_name?.include;
  if (!Array.isArray(include) || include.length === 0) return false;
  return include.every((ref) =>
    ref === "~DEFAULT_BRANCH" || ref === `refs/heads/${defaultBranch}`
  );
}

/**
 * Allow merge commits on the repository (Issue #2690), so a milestone sync
 * PR lands as a real merge commit and the milestone branch reads level
 * afterwards. A squashed sync leaves the default branch outside the
 * milestone branch's history for ever; only an admin bypass ever levelled
 * one.
 *
 * Planned only while the default branch stays squash-only: it runs after
 * the step that makes it so and is skipped when that step failed. When the
 * default branch cannot be made squash-only (a direct-push branch the owner
 * has not decided on), merge commits stay off and the reason is reported.
 */
function planMergeCommitAllowed(
  snapshot: RepoSettingsSnapshot,
  pullRequestSteps: readonly HardenStep[],
): HardenStep | undefined {
  if (snapshot.allowMergeCommit !== false) return undefined;
  const squash = pullRequestSteps.find((s) => SQUASH_STEPS.has(s));
  const alreadySquashOnly = (snapshot.rules ?? []).some((r) =>
    r.type === "pull_request" && isSquashOnly(r.parameters)
  );
  const step: HardenStep = {
    kind: "merge-commit-allowed",
    title:
      "Allow merge commits, so milestone sync PRs land as merge commits (the default branch stays squash-only)",
    method: "PATCH",
    endpoint: "",
    body: JSON.stringify({ allow_merge_commit: true }),
  };
  if (squash?.held || (!squash && !alreadySquashOnly)) {
    return {
      ...step,
      held: {
        status: "skipped",
        detail: "merge commits left off: the default branch cannot be " +
          `kept squash-only${
            squash?.held ? ` (${squash.held.detail})` : ""
          }, so milestone sync PRs still squash`,
      },
    };
  }
  return squash ? { ...step, dependsOn: [squash.kind] } : step;
}

/** The rule type GitHub gives Copilot code review in a ruleset. */
const COPILOT_RULE_TYPE = "copilot_code_review";

/**
 * The ruleset `on` creates when no Copilot review rule applies to the
 * default branch (Issue #2701). Its own ruleset, apart from
 * {@link VIBE_RULESET_NAME}, so turning the review off again deletes it
 * whole and leaves the default-branch ruleset untouched.
 */
export const COPILOT_RULESET_NAME = "Vibe Coder Copilot review";

/**
 * The rule `on` writes (Issue #2701): one review when a pull request is
 * opened, none per push and none on drafts — each review is billed.
 */
const COPILOT_RULE: RulesetRule = {
  type: COPILOT_RULE_TYPE,
  parameters: { review_on_push: false, review_draft_pull_requests: false },
};

const COPILOT_BILLING_WARNING =
  "Every automatic Copilot review is billed to the PR author's Copilot plan, or to the organisation — never free, even on a public repository (Issue #2701).";

/** Whether setup may edit `ruleset`: only a repository ruleset. */
function isRepositoryRuleset(ruleset: RulesetSnapshot): boolean {
  return ruleset.source_type === undefined ||
    ruleset.source_type === "Repository";
}

/** `'name'`, or the id when the ruleset has no name. */
function rulesetLabel(ruleset: RulesetSnapshot): string {
  return `'${ruleset.name ?? ruleset.id}'`;
}

/**
 * Plan Copilot code review as the host asked (Issue #2701), returning the
 * steps and the snapshot as it will read once they have run. Nothing is
 * planned from a surface that could not be read.
 */
function planCopilotCodeReview(
  snapshot: RepoSettingsSnapshot,
  mode: CopilotCodeReviewMode | undefined,
): { snapshot: RepoSettingsSnapshot; steps: HardenStep[] } {
  if (mode === "off") return planCopilotOff(snapshot);
  if (mode === "on") return { snapshot, steps: planCopilotOn(snapshot) };
  return { snapshot, steps: [] };
}

/**
 * `off`: take the Copilot rule out of every repository ruleset that carries
 * it, deleting a ruleset left with no rules. An organisation ruleset cannot
 * be edited from the repository, so it is reported for the owner.
 */
function planCopilotOff(
  snapshot: RepoSettingsSnapshot,
): { snapshot: RepoSettingsSnapshot; steps: HardenStep[] } {
  if (!snapshot.rulesets) return { snapshot, steps: [] };
  const steps: HardenStep[] = [];
  const after: RulesetSnapshot[] = [];
  for (const ruleset of snapshot.rulesets) {
    const rules = ruleset.rules ?? [];
    if (!rules.some((rule) => rule.type === COPILOT_RULE_TYPE)) {
      after.push(ruleset);
      continue;
    }
    const label = rulesetLabel(ruleset);
    if (!isRepositoryRuleset(ruleset)) {
      after.push(ruleset);
      steps.push({
        kind: "copilot-code-review",
        title: `Remove Copilot code review from ruleset ${label}`,
        method: "PUT",
        endpoint: `rulesets/${ruleset.id}`,
        held: {
          status: "skipped",
          detail: `Copilot code review comes from organisation ruleset ` +
            `${label}, which a repository cannot edit — turn it off in the ` +
            `organisation's rulesets`,
        },
      });
      continue;
    }
    const remaining = rules.filter((rule) => rule.type !== COPILOT_RULE_TYPE);
    if (remaining.length === 0) {
      // Deleted, so no later step can pick it as a target.
      steps.push({
        kind: "copilot-code-review",
        title: `Turn off Copilot code review: delete ruleset ${label}, ` +
          `which held nothing else`,
        method: "DELETE",
        endpoint: `rulesets/${ruleset.id}`,
      });
      continue;
    }
    after.push({ ...ruleset, rules: remaining });
    steps.push({
      kind: "copilot-code-review",
      title: `Turn off Copilot code review: remove its rule from ruleset ` +
        label,
      method: "PUT",
      endpoint: `rulesets/${ruleset.id}`,
      body: rulesetPutBody(ruleset, remaining),
    });
  }
  return { snapshot: { ...snapshot, rulesets: after }, steps };
}

/**
 * `on`: make sure a Copilot review rule applies to the default branch. The
 * branch's effective rules decide — whatever ruleset, repository or
 * organisation, carries it. With none, {@link COPILOT_RULESET_NAME} is
 * created, or re-enabled when it exists but no longer applies.
 */
function planCopilotOn(snapshot: RepoSettingsSnapshot): HardenStep[] {
  const { rules, rulesets } = snapshot;
  if (!rules || !rulesets) return [];
  if (rules.some((rule) => rule.type === COPILOT_RULE_TYPE)) return [];
  const ours = rulesets.find((r) =>
    isRepositoryRuleset(r) && r.name === COPILOT_RULESET_NAME
  );
  if (ours) {
    return [{
      kind: "copilot-code-review",
      title: `Turn on Copilot code review on the default branch (ruleset ` +
        `${rulesetLabel(ours)}: enforce it with the review rule)`,
      method: "PUT",
      endpoint: `rulesets/${ours.id}`,
      body: rulesetPutBody({ ...ours, enforcement: "active" }, [
        ...(ours.rules ?? []).filter((r) => r.type !== COPILOT_RULE_TYPE),
        COPILOT_RULE,
      ]),
      warning: COPILOT_BILLING_WARNING,
    }];
  }
  return [{
    kind: "copilot-code-review",
    title: `Turn on Copilot code review on the default branch (create ` +
      `ruleset '${COPILOT_RULESET_NAME}')`,
    method: "POST",
    endpoint: "rulesets",
    body: JSON.stringify({
      name: COPILOT_RULESET_NAME,
      target: "branch",
      enforcement: "active",
      // GitHub's alias keeps the rule on the default branch if it is renamed.
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [COPILOT_RULE],
    }),
    warning: COPILOT_BILLING_WARNING,
  }];
}

/** A GitHub login: letters, digits and hyphens, at most 39. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** Whether `login` is safe to put in an API path (Issue #2690). */
export function isGitHubLogin(login: string): boolean {
  return GITHUB_LOGIN.test(login);
}

/** Roles above write, which a fleet account must not hold (Issue #2690). */
const ABOVE_WRITE = new Set(["admin", "maintain"]);

/**
 * Set each fleet account's repository role to write (Issue #2690): the
 * fleet opens branches, pushes, labels and merges through PRs, all of
 * which write allows, and an admin fleet account bypasses the very rulesets
 * that keep its work reviewed.
 *
 * An organisation owner is admin on every repository whatever its
 * repository role says, so it is never written here — the caller reports it
 * once with the organisation setting to change. The login setup runs as is
 * never lowered mid-run. An account below write is not written either: the
 * collaborator precheck reports and invites it (Issue #2326).
 */
function planFleetAccountWrite(
  snapshot: RepoSettingsSnapshot,
  options: PlanOptions,
): HardenStep[] {
  const owners = new Set(
    (options.orgOwners ?? []).map((l) => l.toLowerCase()),
  );
  const steps: HardenStep[] = [];
  for (const { login, role } of snapshot.fleetPermissions ?? []) {
    if (!ABOVE_WRITE.has(role) || owners.has(login.toLowerCase())) continue;
    const step: HardenStep = {
      kind: "fleet-account-write",
      title: `Set fleet account ${login} to write (was ${role})`,
      method: "PUT",
      endpoint: `collaborators/${login}`,
      body: JSON.stringify({ permission: "push" }),
    };
    steps.push(
      login.toLowerCase() === options.setupLogin?.toLowerCase()
        ? {
          ...step,
          held: {
            status: "skipped",
            detail: `${login} is the login setup runs as — lowering it ` +
              "would take away the admin this run needs; run setup as " +
              "another admin",
          },
        }
        : step,
    );
  }
  return steps;
}

/** Outcome of one step. */
export interface HardenResult {
  step: HardenStep;
  /** `skipped`: deliberately not attempted; `detail` says why (Issue #2626). */
  status: "planned" | "applied" | "failed" | "skipped";
  detail?: string;
  /** The actual failed request, including a nested ruleset read or write. */
  request?: { method: "GET" | HardenStep["method"]; endpoint: string };
  /**
   * Set on a `failed` result that is a refusal from outside this repository's
   * own settings (Issue #4442): an organisation ruleset the repository cannot
   * edit, or a role a team or the organisation grants. Absent on every other
   * failure, including the worker's own faults.
   */
  refusal?: "organisation-ruleset" | "inherited-role";
}

/** Options for {@link applyRepoSettingsPlan}. */
export interface ApplyOptions {
  apply: boolean;
  ghCommandFn: GhCommandFn;
}

/** Dry-run (report) or apply each step; a failed write is a result, not a throw. */
export async function applyRepoSettingsPlan(
  repo: string,
  plan: readonly HardenStep[],
  options: ApplyOptions,
): Promise<HardenResult[]> {
  const out: HardenResult[] = [];
  for (const step of plan) {
    if (step.held) {
      out.push({
        step,
        status: step.held.status,
        detail: step.held.detail,
      });
      continue;
    }
    const unmet = out.find((r) =>
      step.dependsOn?.includes(r.step.kind) &&
      r.status !== "applied" && r.status !== "planned"
    );
    if (unmet) {
      out.push({
        step,
        status: "skipped",
        detail: `not attempted: ${unmet.step.kind} did not apply`,
      });
      continue;
    }
    if (!options.apply) {
      out.push({ step, status: "planned" });
      continue;
    }
    if (step.kind === "ruleset-reviews") {
      // Rulesets are updated by id, not by branch: resolve the ruleset that
      // targets the default branch and PUT its pull_request rule.
      out.push(await applyRulesetReviews(repo, step, options.ghCommandFn));
      continue;
    }
    if (step.kind === "fleet-account-write") {
      out.push(await applyFleetAccountWrite(repo, step, options.ghCommandFn));
      continue;
    }
    const endpoint = step.endpoint
      ? `repos/${repo}/${step.endpoint}`
      : `repos/${repo}`;
    let request: NonNullable<HardenResult["request"]> = {
      method: step.method,
      endpoint,
    };
    try {
      if (step.preWrite) {
        request = {
          method: step.preWrite.method,
          endpoint: `repos/${repo}/${step.preWrite.endpoint}`,
        };
        await ghWrite(
          options.ghCommandFn,
          step.preWrite.method,
          `repos/${repo}/${step.preWrite.endpoint}`,
          step.preWrite.body,
        );
      }
      request = { method: step.method, endpoint };
      await ghWrite(options.ghCommandFn, step.method, endpoint, step.body);
      out.push({ step, status: "applied" });
    } catch (err) {
      // GitHub refuses default setup where advanced setup is on (Issue
      // #2704): that is the owner's own workflow, reported, not failed.
      if (
        step.kind === "codeql-default-setup" &&
        /advanced setup/i.test(errorMessage(err))
      ) {
        out.push({
          step,
          status: "skipped",
          detail: `advanced setup: ${errorMessage(err)}; left alone`,
        });
        continue;
      }
      out.push({
        step,
        status: "failed",
        request,
        detail: await undoAfterFailure(
          repo,
          step,
          errorMessage(err),
          options.ghCommandFn,
        ),
      });
    }
  }
  return out;
}

/**
 * A failed step's detail, after sending its `undo` when it has one (Issue
 * #5860 review). The detail says whether the earlier change was put back.
 */
async function undoAfterFailure(
  repo: string,
  step: HardenStep,
  failure: string,
  gh: GhCommandFn,
): Promise<string> {
  const undo = step.undo;
  if (!undo) return failure;
  try {
    await ghWrite(gh, undo.method, `repos/${repo}/${undo.endpoint}`, undo.body);
    return `${failure}; restored ${undo.title}`;
  } catch (err) {
    const why = errorMessage(err);
    return `${failure}; restoring ${undo.title} also failed: ${why}`;
  }
}

/**
 * `gh api --method M endpoint --input <file>`: the body goes through a temp
 * file because the gh seam is argv-only (no stdin) and nested JSON does not
 * fit `-f` fields.
 */
async function ghWrite(
  gh: GhCommandFn,
  method: HardenStep["method"],
  endpoint: string,
  body: string | undefined,
): Promise<void> {
  const args = ["api", "--method", method, endpoint];
  if (body === undefined) {
    await gh(args);
    return;
  }
  const file = await Deno.makeTempFile({
    prefix: "vibe-settings-",
    suffix: ".json",
  });
  try {
    await Deno.writeTextFile(file, body);
    await gh([...args, "--input", file]);
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

/**
 * Set a fleet account to write, then read its role back (Issue #2690). A
 * repository write cannot lower admin that a team or the organisation
 * grants, so a role still above write is a failure naming where to look,
 * never an "applied" that did nothing.
 */
async function applyFleetAccountWrite(
  repo: string,
  step: HardenStep,
  gh: GhCommandFn,
): Promise<HardenResult> {
  const login = step.endpoint.replace(/^collaborators\//, "");
  try {
    await ghWrite(gh, step.method, `repos/${repo}/${step.endpoint}`, step.body);
    const after = JSON.parse(
      await gh(["api", `repos/${repo}/collaborators/${login}/permission`]),
    ) as { role_name?: unknown };
    const role = String(after.role_name ?? "unknown");
    if (ABOVE_WRITE.has(role)) {
      return {
        step,
        status: "failed",
        refusal: "inherited-role",
        detail: `${login} is still ${role} after the write: the role comes ` +
          `from a team or the organisation (Settings → Collaborators and ` +
          `teams on ${repo}, or the organisation's People page), so change ` +
          `it there`,
      };
    }
    return { step, status: "applied" };
  } catch (err) {
    return {
      step,
      status: "failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function applyRulesetReviews(
  repo: string,
  step: HardenStep,
  gh: GhCommandFn,
): Promise<HardenResult> {
  const branch = step.endpoint.replace(/^rulesets\//, "");
  let request: NonNullable<HardenResult["request"]> = {
    method: "GET",
    endpoint: `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
  };
  try {
    // Every ruleset that puts a pull_request rule on the branch, read live:
    // a name never decides it (Issue #2685), and more than one may carry it.
    const rules = JSON.parse(
      await gh([
        "api",
        `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
      ]),
    ) as RepoSettingsSnapshot["rules"];
    const carriers = [
      ...new Set(
        (rules ?? []).filter((r) => r.type === "pull_request")
          .map((r) => r.ruleset_id)
          .filter((id): id is number => typeof id === "number"),
      ),
    ];
    const desired = JSON.parse(step.body ?? "{}") as Record<string, unknown>;
    const needing: RulesetSnapshot[] = [];
    for (const id of carriers) {
      request = { method: "GET", endpoint: `repos/${repo}/rulesets/${id}` };
      const ruleset = JSON.parse(
        await gh(["api", `repos/${repo}/rulesets/${id}`]),
      ) as RulesetSnapshot;
      const pr = (ruleset.rules ?? []).find((r) => r.type === "pull_request");
      if (
        pr &&
        Object.entries(desired).some(([k, v]) => pr.parameters?.[k] !== v)
      ) {
        needing.push(ruleset);
      }
    }
    if (needing.length === 0) {
      return {
        step,
        status: "skipped",
        detail: `no ruleset on ${branch} needs this change any more`,
      };
    }
    const blocked: number[] = [];
    for (const ruleset of needing) {
      if (
        ruleset.source_type !== undefined &&
        ruleset.source_type !== "Repository"
      ) {
        blocked.push(ruleset.id);
        continue;
      }
      const updated = (ruleset.rules ?? []).map((r) =>
        r.type === "pull_request"
          ? { ...r, parameters: { ...(r.parameters ?? {}), ...desired } }
          : r
      );
      request = {
        method: "PUT",
        endpoint: `repos/${repo}/rulesets/${ruleset.id}`,
      };
      await ghWrite(
        gh,
        "PUT",
        `repos/${repo}/rulesets/${ruleset.id}`,
        JSON.stringify({ rules: updated }),
      );
    }
    if (blocked.length > 0) {
      return {
        step,
        status: "failed",
        refusal: "organisation-ruleset",
        detail: `ruleset ${blocked.join(", ")} on ${branch} is not this ` +
          "repository's to edit (an organisation ruleset); an owner must " +
          "change it there",
      };
    }
    return { step, status: "applied" };
  } catch (err) {
    return {
      step,
      status: "failed",
      request,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Where the workflows live, as `readWorkflowFiles` reads them. */
const WORKFLOWS_DIR = ".github/workflows";
/** Where local composite actions live (`<dir>/**\/action.{yml,yaml}`). */
const LOCAL_ACTIONS_DIR = ".github/actions";
/** How deep under {@link LOCAL_ACTIONS_DIR} the walk goes. */
const MAX_LOCAL_ACTION_DEPTH = 4;

/** One entry of a contents-API directory listing. */
interface ContentsEntry {
  type?: string;
  name?: string;
  path?: string;
}

/**
 * A contents-API path with each segment encoded. A listing's `path` comes
 * back from GitHub, so a `.` or `..` segment is refused rather than let it
 * steer the endpoint (Issue #1235's rule for untrusted coordinates).
 */
function contentsPath(path: string): string {
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`refusing an unsafe repository path: ${path}`);
  }
  return segments.map(encodeURIComponent).join("/");
}

/**
 * The workflow files and local composite-action manifests on `branch`, read
 * through the contents API (Issue #2685) — the same set `readWorkflowFiles`
 * reads from a checkout, so no clone is needed. A 404 is an absent
 * directory; any other failure throws.
 */
async function listActionFiles(
  repo: string,
  branch: string,
  gh: GhCommandFn,
): Promise<string[]> {
  const ref = `?ref=${encodeURIComponent(branch)}`;
  const list = async (dir: string): Promise<ContentsEntry[]> => {
    try {
      const value = JSON.parse(
        await gh(["api", `repos/${repo}/contents/${contentsPath(dir)}${ref}`]),
      );
      return Array.isArray(value) ? value : [];
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  };
  // Only a child of the directory asked for is followed.
  const childOf = (
    dir: string,
    e: ContentsEntry,
  ): e is ContentsEntry & { path: string } =>
    typeof e.path === "string" && e.path.startsWith(`${dir}/`);

  const files: string[] = [];
  for (const entry of await list(WORKFLOWS_DIR)) {
    if (
      entry.type === "file" && childOf(WORKFLOWS_DIR, entry) &&
      /\.ya?ml$/.test(entry.path)
    ) files.push(entry.path);
  }
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await list(dir)) {
      if (!childOf(dir, entry)) continue;
      if (entry.type === "file" && /^action\.ya?ml$/.test(entry.name ?? "")) {
        files.push(entry.path);
      } else if (entry.type === "dir" && depth < MAX_LOCAL_ACTION_DEPTH) {
        await walk(entry.path, depth + 1);
      }
    }
  };
  await walk(LOCAL_ACTIONS_DIR, 0);
  return files.sort();
}

/**
 * Every repository `uses:` reference in the default branch's workflows and
 * local composite actions, with its ref (`owner/repo@sha`), so composite
 * manifests can be read at the pinned revision (Issue #4424). Read through
 * the API at `branch` (Issue #2685): setup hosts keep no clones, and a clone
 * on a feature branch is not what the allow-list must admit. Local and docker
 * steps are not repository actions.
 */
export async function collectUsesReferences(
  repo: string,
  branch: string,
  gh: GhCommandFn,
): Promise<string[]> {
  return (await scanActionFiles(repo, branch, gh)).references;
}

/** What {@link scanActionFiles} found on the default branch. */
interface ActionFileScan {
  /** Every repository `uses:` reference, as {@link collectUsesReferences}. */
  references: string[];
  /** The files that run CodeQL themselves: advanced setup (Issue #2704). */
  codeqlWorkflows: string[];
  /** Deploy detection over the workflows (Issue #5860). */
  deployment: ReturnType<typeof deployJobSecretNames>;
  /** Workflow files whose YAML did not parse (Issue #5860). */
  unparsedWorkflows: string[];
}

/**
 * The CodeQL steps that make a workflow advanced setup (Issue #2704).
 * `upload-sarif` alone is not: other scanners use it to publish results.
 */
const CODEQL_ANALYSIS_ACTION = /^github\/codeql-action\/(init|analyze)(@|$)/;

/**
 * One read of the default branch's workflows and local actions, giving
 * both the allow-list's references and the files that run CodeQL — by name
 * (`*codeql*`) or by calling `github/codeql-action/init` or `analyze`.
 */
async function scanActionFiles(
  repo: string,
  branch: string,
  gh: GhCommandFn,
): Promise<ActionFileScan> {
  const ref = `?ref=${encodeURIComponent(branch)}`;
  const out = new Set<string>();
  const codeql: string[] = [];
  const workflowFiles: WorkflowFile[] = [];
  const unparsedWorkflows: string[] = [];
  for (const file of await listActionFiles(repo, branch, gh)) {
    const rawText = await gh([
      "api",
      `repos/${repo}/contents/${contentsPath(file)}${ref}`,
      "-H",
      "Accept: application/vnd.github.raw+json",
    ]);
    if (file.startsWith(`${WORKFLOWS_DIR}/`)) {
      let parsed: unknown = null;
      try {
        parsed = parseYaml(rawText);
      } catch {
        parsed = null;
      }
      if (
        parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
      ) {
        unparsedWorkflows.push(file);
        parsed = null;
      }
      workflowFiles.push({
        path: file,
        rawText,
        parsed: parsed as WorkflowFile["parsed"],
        kind: "workflow",
      });
    }
    let runsCodeql = /codeql/i.test(file.split("/").pop() ?? "");
    for (const line of rawText.split("\n")) {
      const value = extractUsesValue(line);
      if (!value || value.startsWith(".") || value.startsWith("docker://")) {
        continue;
      }
      if (CODEQL_ANALYSIS_ACTION.test(value)) runsCodeql = true;
      const at = value.indexOf("@");
      const path = at >= 0 ? value.slice(0, at) : value;
      const [owner, repo] = path.split("/");
      if (owner && repo) out.add(value);
    }
    if (runsCodeql) codeql.push(file);
  }
  return {
    references: [...out].sort(),
    codeqlWorkflows: codeql,
    deployment: deployJobSecretNames(workflowFiles),
    unparsedWorkflows,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type SurfaceRead<T> =
  | { ok: true; value: T | undefined }
  | { ok: false; detail: string };

/**
 * One settings read: a 404 on an optional surface reads as absent; any other
 * failure is a failed read.
 */
async function readSurface<T>(
  gh: GhCommandFn,
  endpoint: string,
): Promise<SurfaceRead<T>> {
  try {
    return { ok: true, value: JSON.parse(await gh(["api", endpoint])) as T };
  } catch (err) {
    if (isNotFoundError(err)) {
      return { ok: true, value: undefined };
    }
    return {
      ok: false,
      detail: `could not read ${endpoint}: ${errorMessage(err)}`,
    };
  }
}

/** Supported detail endpoint; an organisation source never becomes a repository write. */
export function rulesetReadEndpoint(
  repo: string,
  ruleset: RulesetSnapshot,
): string {
  return ruleset.source_type === "Organization" &&
      typeof ruleset.source === "string" && isGitHubLogin(ruleset.source)
    ? `orgs/${ruleset.source}/rulesets/${ruleset.id}`
    : `repos/${repo}/rulesets/${ruleset.id}`;
}

type RulesRead<T> =
  | { ok: true; value: T[] }
  | { ok: false; error: Error; endpoint: string };

/** Bounded complete reads: a partial rules response cannot justify a repair. */
async function readRulePages<T>(
  path: string,
  read: (endpoint: string) => Promise<Result<unknown>>,
  valid: (entry: T) => boolean,
  expected: string,
): Promise<RulesRead<T>> {
  const entries: T[] = [];
  for (let page = 1; page <= 20; page++) {
    const endpoint = path + (page === 1 ? "" : `?per_page=30&page=${page}`);
    const response = await read(endpoint);
    if (!response.ok) {
      return {
        ok: false,
        error: new Error(`GET ${endpoint}: ${response.error.message}`),
        endpoint,
      };
    }
    if (!Array.isArray(response.value) || !response.value.every(valid)) {
      return {
        ok: false,
        endpoint,
        error: new Error(`GET ${endpoint}: expected ${expected}`),
      };
    }
    entries.push(...response.value);
    if (response.value.length < 30) return { ok: true, value: entries };
  }
  return {
    ok: false,
    endpoint: `${path}?per_page=30&page=20`,
    error: new Error(`GET ${path}: exceeded 20 pages; list is incomplete`),
  };
}

/** Read the complete list before concluding that an id is absent. */
export function readRulesetSummaries(
  repo: string,
  read: (endpoint: string) => Promise<Result<unknown>>,
): Promise<RulesRead<RulesetSnapshot>> {
  return readRulePages<RulesetSnapshot>(
    `repos/${repo}/rulesets`,
    read,
    (r) =>
      r !== null && typeof r === "object" && Number.isSafeInteger(r.id) &&
      r.id > 0,
    "a rulesets array with positive ids",
  );
}

function readBranchRules(
  repo: string,
  branch: string,
  read: (endpoint: string) => Promise<Result<unknown>>,
): Promise<RulesRead<NonNullable<RepoSettingsSnapshot["rules"]>[number]>> {
  return readRulePages(
    `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
    read,
    (r) => r !== null && typeof r === "object" && typeof r.type === "string",
    "a branch rules array with rule types",
  );
}

/** A failed result standing in for a surface that could not be read. */
function readFailure(
  kind: HardenStep["kind"],
  endpoint: string,
  detail: string,
): HardenResult {
  return {
    step: { kind, title: `Read ${endpoint}`, method: "PUT", endpoint },
    status: "failed",
    request: { method: "GET", endpoint },
    detail,
  };
}

/**
 * Read CodeQL default setup (Issue #2704). A 403 or 404 — code scanning
 * unavailable to this login or on this repository — is a `skipped` result
 * naming the endpoint, reported on the repository's line; any other error
 * is `failed`, like every other unreadable surface.
 */
async function readCodeScanning(
  repo: string,
  gh: GhCommandFn,
): Promise<
  { value: RepoSettingsSnapshot["codeScanning"] } | { result: HardenResult }
> {
  const endpoint = `repos/${repo}/${CODEQL_DEFAULT_SETUP}`;
  try {
    return { value: JSON.parse(await gh(["api", endpoint])) };
  } catch (err) {
    const category = classifyGitHubError(errorMessage(err)).category;
    const unavailable = category === GitHubErrorCategory.NotFound ||
      category === GitHubErrorCategory.Permission;
    const result = readFailure(
      "codeql-default-setup",
      endpoint,
      `could not read ${endpoint}: ${errorMessage(err)}`,
    );
    return {
      result: unavailable ? { ...result, status: "skipped" } : result,
    };
  }
}

/** Options for {@link hardenRepo}. */
export interface HardenRepoOptions {
  apply: boolean;
  ghCommandFn: GhCommandFn;
  /** Operator-vouched `owner/repo` coordinates (`--allow-action`). */
  extraCoordinates?: readonly string[];
  /** Test seam: the default-branch disk cache (defaults to the worker's). */
  defaultBranchCachePath?: string;
  /**
   * Fleet logins (`fleet_pr_authors` ∪ `service_accounts`) to hold at write
   * (Issue #2690). Absent: no fleet account is read or written.
   */
  fleetAccounts?: readonly string[];
  /** Fleet logins that own the organisation: reported by the caller. */
  orgOwners?: readonly string[];
  /** The login setup runs as, never lowered mid-run. */
  setupLogin?: string;
  /** The host's `copilot_code_review` (Issue #2701); absent is `leave`. */
  copilotCodeReview?: CopilotCodeReviewMode;
  /**
   * Run only these steps (Issue #4298): the issue lane fixes one
   * repository-admin finding without rewriting any other setting. Absent runs
   * the whole plan, as `setup` does.
   */
  onlyKinds?: readonly HardenStep["kind"][];
}

/** What {@link hardenRepo} found and did. */
export interface HardenRepoOutcome {
  /** Findings whose desired value was observed in this read of GitHub. */
  verifiedFindings?: string[];
  results: HardenResult[];
  /** {@link SECRET_PROTECTION_SKIP_NOTE} when that step was exempted. */
  skipNote?: string;
  /** {@link CODE_SECURITY_SKIP_NOTE} on a private repository (Issue #2704). */
  codeqlSkipNote?: string;
  /**
   * {@link PRIVATE_VULNERABILITY_REPORTING_SKIP_NOTE} on a private or
   * internal repository (Issue #3267).
   */
  pvrSkipNote?: string;
  /** The allow-list's action coordinates (empty when the workflows were unreadable). */
  coordinates: string[];
  /**
   * How many default-branch workflow `uses:` references fed the allow-list
   * (the workflow-sync templates' references are counted apart, in
   * {@link HardenRepoOutcome.templateReferenceCount}).
   */
  referenceCount: number;
  /** How many workflow-sync template `uses:` references fed the allow-list (Issue #4448). */
  templateReferenceCount: number;
  /**
   * Why the workflow-sync templates could not be read, naming the cause
   * (Issue #4448); absent when they were read. The allow-list may be short.
   * Kept apart from {@link HardenRepoOutcome.unreadable}, which names action
   * manifests, so each is reported as what it is.
   */
  templateFault?: string;
  /** Actions whose manifest could not be read (allow-list may be short). */
  unreadable: string[];
}

/** The outcome's skip notes, in order: secret scanning, CodeQL, then PVR. */
export function outcomeSkipNotes(
  outcome: Pick<
    HardenRepoOutcome,
    "skipNote" | "codeqlSkipNote" | "pvrSkipNote"
  >,
): string[] {
  return [outcome.skipNote, outcome.codeqlSkipNote, outcome.pvrSkipNote]
    .filter((note): note is string => note !== undefined);
}

/**
 * Snapshot, plan and (under `apply`) write one repository's settings
 * hardening (Issue #2626). Never throws: every fault — an unknown default
 * branch, an unreadable surface, a refused write — is a `failed` result, and
 * nothing is planned from a surface that could not be read.
 */
export async function hardenRepo(
  repo: string,
  options: HardenRepoOptions,
): Promise<HardenRepoOutcome> {
  const outcome: HardenRepoOutcome = {
    results: [],
    coordinates: [],
    referenceCount: 0,
    templateReferenceCount: 0,
    unreadable: [],
  };
  try {
    await hardenRepoInto(repo, options, outcome);
  } catch (err) {
    outcome.results.push(
      readFailure("ruleset-reviews", `repos/${repo}`, errorMessage(err)),
    );
  }
  return outcome;
}

async function hardenRepoInto(
  repo: string,
  options: HardenRepoOptions,
  outcome: HardenRepoOutcome,
): Promise<void> {
  const gh = options.ghCommandFn;
  const results = outcome.results;
  if (!isValidRepoSlug(repo)) {
    results.push(
      readFailure("ruleset-reviews", `repos/${repo}`, "invalid repo name"),
    );
    return;
  }
  const defaultBranch = await getRepoDefaultBranch(
    repo,
    gh,
    options.defaultBranchCachePath,
  );
  if (!defaultBranch.ok) {
    results.push(
      readFailure(
        "ruleset-reviews",
        `repos/${repo}`,
        `default branch unknown: ${defaultBranch.error.message}`,
      ),
    );
    return;
  }
  const branch = defaultBranch.value;
  // Only the finding-repair path reads rulesets strictly: the setup-wide pass
  // (no onlyKinds) keeps a 404 as an absent surface (Issue #2626).
  const strictRulesets = options.onlyKinds !== undefined &&
    options.onlyKinds.some((kind) =>
      kind === "default-branch-approval" || kind === "ruleset-reviews" ||
      kind === "default-branch-squash-only" ||
      kind === "milestone-branch-create" || kind === "copilot-code-review"
    );

  // Reads each surface; a failure is recorded and the surface left undefined.
  const read = async <T>(
    kind: HardenStep["kind"],
    endpoint: string,
  ): Promise<T | undefined> => {
    const r = await readSurface<T>(gh, endpoint);
    if (r.ok) return r.value;
    results.push(readFailure(kind, endpoint, r.detail));
    return undefined;
  };

  const readApi = async (endpoint: string): Promise<Result<unknown>> => {
    try {
      return { ok: true, value: JSON.parse(await gh(["api", endpoint])) };
    } catch (error) {
      return {
        ok: false,
        error: new Error(errorMessage(error)),
      };
    }
  };
  const branchRules = async (): Promise<RepoSettingsSnapshot["rules"]> => {
    const response = await readBranchRules(repo, branch, readApi);
    if (response.ok) return response.value;
    if (strictRulesets || !isNotFoundError(response.error)) {
      results.push(
        readFailure(
          "ruleset-reviews",
          response.endpoint,
          response.error.message,
        ),
      );
    }
    return undefined;
  };

  // One read of the repository serves both the security settings and the
  // visibility that decides whether hardening them is free (Issue #2225).
  const repoInfo = await read<{
    security_and_analysis?: RepoSettingsSnapshot["security"];
    visibility?: string;
    private?: boolean;
    allow_merge_commit?: boolean;
  }>("secret-scanning", `repos/${repo}`);
  const snapshot: RepoSettingsSnapshot = {
    workflow: await read(
      "workflow-token",
      `repos/${repo}/actions/permissions/workflow`,
    ),
    actions: await read(
      "sha-pinning-required",
      `repos/${repo}/actions/permissions`,
    ),
    security: repoInfo?.security_and_analysis,
    visibility: repoInfo?.visibility,
    private: repoInfo?.private,
    // Only an admin read carries it; anything else plans no merge change.
    ...(typeof repoInfo?.allow_merge_commit === "boolean"
      ? { allowMergeCommit: repoInfo.allow_merge_commit }
      : {}),
    rules: await branchRules(),
  };
  // Expand branch rulesets: writes must preserve the complete protection.
  // A vanished id can be a stale list. Refresh the references and effective
  // branch rules once, before deciding which protection may be changed.
  const expand = async (entries: RulesetSnapshot[]) => {
    const expanded: RulesetSnapshot[] = [];
    const failures: HardenResult[] = [];
    for (const entry of entries) {
      if (entry.target !== undefined && entry.target !== "branch") continue;
      const endpoint = rulesetReadEndpoint(repo, entry);
      const repoEndpoint = `repos/${repo}/rulesets/${entry.id}`;
      let full = await readApi(endpoint);
      if (!full.ok && endpoint !== repoEndpoint) {
        // The repository endpoint also serves rulesets inherited from the
        // organisation, so a refused organisation read may fall back to it.
        // Reads only: nothing is ever written to an organisation endpoint.
        const fallback = await readApi(repoEndpoint);
        full = fallback.ok ? fallback : {
          ok: false,
          error: new Error(
            `${full.error.message}; GET ${repoEndpoint}: ${fallback.error.message}`,
          ),
        };
      }
      if (!full.ok) {
        failures.push(
          readFailure("milestone-branch-create", endpoint, full.error.message),
        );
        continue;
      }
      const detail = full.value as RulesetSnapshot | null;
      if (!detail || detail.id !== entry.id || !Array.isArray(detail.rules)) {
        failures.push(
          readFailure(
            "milestone-branch-create",
            endpoint,
            `GET ${endpoint}: malformed ruleset detail`,
          ),
        );
        continue;
      }
      expanded.push({
        ...detail,
        source_type: entry.source_type ?? detail.source_type,
        source: entry.source ?? detail.source,
      });
    }
    return { expanded, failures };
  };
  let listed = await readRulesetSummaries(repo, readApi);
  if (listed.ok) {
    let details = await expand(listed.value);
    if (details.failures.some((r) => isNotFoundError(r.detail))) {
      listed = await readRulesetSummaries(repo, readApi);
      if (listed.ok) {
        snapshot.rules = await branchRules();
        details = await expand(listed.value);
      }
    }
    if (listed.ok && details.failures.length === 0) {
      snapshot.rulesets = details.expanded;
    } else {
      results.push(
        ...details.failures.filter((r) =>
          strictRulesets || !isNotFoundError(r.detail)
        ),
      );
    }
  }
  if (!listed.ok && (strictRulesets || !isNotFoundError(listed.error))) {
    results.push(
      readFailure(
        "milestone-branch-create",
        listed.endpoint,
        listed.error.message,
      ),
    );
  }
  // Only a branch with no pull_request rule would gain one, so only then is
  // its push history read (Issue #2680).
  if (
    snapshot.rules && snapshot.rulesets &&
    !snapshot.rules.some((r) => r.type === "pull_request")
  ) {
    snapshot.pushPolicy = await assessBranchPushPolicy(repo, branch, gh);
  }
  if (snapshot.actions?.allowed_actions === "selected") {
    snapshot.selectedActions = await read(
      "actions-allow-list",
      `repos/${repo}/actions/permissions/selected-actions`,
    );
  }

  // CodeQL default setup (Issue #2704) and private vulnerability reporting
  // (Issue #3267): both read on a public repository only — a private or
  // internal one would need paid Code Security, and GitHub offers private
  // vulnerability reporting on public repositories only, so neither is
  // even asked there.
  if (repoInfo) {
    if (needsPaidSecretProtection(repoInfo.visibility, repoInfo.private)) {
      outcome.codeqlSkipNote = CODE_SECURITY_SKIP_NOTE;
      outcome.pvrSkipNote = PRIVATE_VULNERABILITY_REPORTING_SKIP_NOTE;
    } else {
      const codeql = await readCodeScanning(repo, gh);
      if ("value" in codeql) snapshot.codeScanning = codeql.value;
      else results.push(codeql.result);
      snapshot.privateVulnerabilityReporting = await read(
        "private-vulnerability-reporting",
        `repos/${repo}/private-vulnerability-reporting`,
      );
    }
  }

  // Immutable releases (Issue #5677): report-only, read on every visibility
  // (the setting is not paid) and only on a repository that has published a
  // release. readSurface is used directly because it maps a 404 to undefined
  // and the 404 must be kept as "not-found".
  if (
    options.onlyKinds === undefined ||
    options.onlyKinds.includes("immutable-releases")
  ) {
    const releasesEndpoint = `repos/${repo}/releases?per_page=1`;
    const releases = await readSurface<unknown[]>(gh, releasesEndpoint);
    if (!releases.ok) {
      results.push(
        readFailure("immutable-releases", releasesEndpoint, releases.detail),
      );
    } else if (Array.isArray(releases.value) && releases.value.length > 0) {
      const endpoint = `repos/${repo}/immutable-releases`;
      const setting = await readSurface<{ enabled?: boolean }>(gh, endpoint);
      if (!setting.ok) {
        results.push(
          readFailure("immutable-releases", endpoint, setting.detail),
        );
      } else {
        snapshot.immutableReleases = setting.value ?? "not-found";
      }
    }
  }

  // Each fleet account's role (Issue #2690). A login that is not a GitHub
  // login never reaches an API path.
  if (options.fleetAccounts && options.fleetAccounts.length > 0) {
    const permissions: FleetPermission[] = [];
    for (const login of new Set(options.fleetAccounts)) {
      const endpoint = `repos/${repo}/collaborators/${login}/permission`;
      if (!GITHUB_LOGIN.test(login)) {
        results.push(
          readFailure(
            "fleet-account-write",
            `collaborators/${JSON.stringify(login)}`,
            "not a GitHub login — refusing to put it in an API path",
          ),
        );
        continue;
      }
      const value = await read<{ role_name?: unknown }>(
        "fleet-account-write",
        endpoint,
      );
      if (typeof value?.role_name === "string") {
        permissions.push({ login, role: value.role_name });
      }
    }
    snapshot.fleetPermissions = permissions;
  }

  // The allow-list is built from the default branch's workflows, read
  // through the API (Issue #2685), so no checkout is needed, and from the
  // third-party actions of the workflow-sync templates this repository would
  // be filed with (Issue #4448).
  let allowListFault: string | undefined;
  let references: string[] = [];
  let deployScan: ActionFileScan["deployment"] | undefined;
  let unparsedWorkflows: string[] = [];
  try {
    const scan = await scanActionFiles(repo, branch, gh);
    references = scan.references;
    deployScan = scan.deployment;
    unparsedWorkflows = scan.unparsedWorkflows;
    snapshot.codeqlWorkflows = scan.codeqlWorkflows;
  } catch (err) {
    // An unreadable workflow tree fails the allow-list alone — never an
    // empty list written in its place.
    allowListFault = `could not read the workflows on ${branch}: ${
      errorMessage(err)
    }`;
  }
  // The deployment Environment (Issue #5860): read only where the default
  // branch deploys. An unreadable environment plans nothing for it.
  const deployKindsWanted = options.onlyKinds === undefined ||
    options.onlyKinds.includes("deploy-environment") ||
    options.onlyKinds.includes("deploy-secret-migration");
  if (unparsedWorkflows.length > 0 && deployKindsWanted) {
    results.push(readFailure(
      "deploy-environment",
      unparsedWorkflows[0] ?? "workflows",
      `could not parse ${
        unparsedWorkflows.join(", ")
      }: whether the default branch deploys is unknown, so the deployment Environment was not judged`,
    ));
  }
  if (deployScan?.deploys && deployKindsWanted) {
    const deployment = await readDeployment(
      repo,
      deployScan,
      gh,
      results,
    );
    if (deployment) snapshot.deployment = deployment;
  }
  if (!allowListFault) {
    // A template the fleet files must run under this allow-list too, so its
    // actions join the references the default branch already contributes.
    const sync = await workflowSyncActionReferences(repo, gh);
    const transitive = await resolveTransitiveActionCoordinates(
      [...references, ...sync.references],
      gh,
    );
    outcome.referenceCount = references.length;
    outcome.templateReferenceCount = sync.references.length;
    outcome.unreadable = transitive.unreadable;
    if (sync.fault) outcome.templateFault = sync.fault;
    outcome.coordinates = [
      ...new Set([
        ...transitive.coordinates,
        ...(options.extraCoordinates ?? []),
      ]),
    ].sort();
  }
  // An empty plan also occurs for absent or unsupported API surfaces. Record
  // affirmative observations for the repair caller before applying any write.
  const verified: string[] = [];
  if (snapshot.workflow?.default_workflow_permissions === "read") {
    verified.push("BP-REPO-DEFAULT-TOKEN-WRITE");
  }
  if (snapshot.workflow?.can_approve_pull_request_reviews === false) {
    verified.push("BP-REPO-ACTIONS-MAY-APPROVE-PRS");
  }
  if (snapshot.actions?.sha_pinning_required === true) {
    verified.push("BP-REPO-SHA-PIN-NOT-ENFORCED");
  }
  const mode = snapshot.actions?.allowed_actions;
  if (mode === "selected" || mode === "local_only") {
    verified.push("BP-REPO-ACTIONS-ALLOW-ALL");
  }
  const patterns = snapshot.selectedActions?.patterns_allowed;
  if (
    mode === "local_only" || (mode === "selected" && Array.isArray(patterns) &&
      !allowListFault && !outcome.templateFault &&
      outcome.unreadable.length === 0 &&
      buildAllowedActionPatterns(outcome.coordinates).every((p) =>
        allowListCovers(patterns, p)
      ))
  ) {
    verified.push("BP-REPO-ACTIONS-ALLOW-LIST-INCOMPLETE");
  }
  if (
    snapshot.rules?.some((r) =>
      r.type === "pull_request" && approvalCount(r.parameters) >= 1
    )
  ) verified.push("BP-REPO-RULESET-NO-REVIEW");
  if (snapshot.security?.secret_scanning?.status === "enabled") {
    verified.push("BP-REPO-SECRET-SCANNING-OFF");
  }
  if (
    snapshot.security?.secret_scanning_push_protection?.status === "enabled"
  ) verified.push("BP-REPO-PUSH-PROTECTION-OFF");
  if (snapshot.privateVulnerabilityReporting?.enabled === true) {
    verified.push("BP-REPO-PVR-OFF");
  }
  outcome.verifiedFindings = verified;
  const plan = planRepoSettingsHardening(snapshot, {
    thirdPartyPatterns: buildAllowedActionPatterns(outcome.coordinates),
    defaultBranch: branch,
    keepCodeOwnerReview: keepsCodeOwnerReview(repo),
    approvalOnly: options.onlyKinds?.length === 1 &&
      options.onlyKinds[0] === "default-branch-approval",
    ...(options.orgOwners ? { orgOwners: options.orgOwners } : {}),
    ...(options.setupLogin ? { setupLogin: options.setupLogin } : {}),
    ...(options.copilotCodeReview
      ? { copilotCodeReview: options.copilotCodeReview }
      : {}),
  });
  const wanted = (kind: HardenStep["kind"]): boolean =>
    options.onlyKinds === undefined || options.onlyKinds.includes(kind);
  const allowListStep = plan.find((s) => s.kind === "actions-allow-list");
  const runnable = plan.filter((s) =>
    wanted(s.kind) && !(allowListFault && s.kind === "actions-allow-list")
  );
  results.push(
    ...await applyRepoSettingsPlan(repo, runnable, {
      apply: options.apply,
      ghCommandFn: gh,
    }),
  );
  if (allowListFault && wanted("actions-allow-list")) {
    results.push({
      step: allowListStep ?? {
        kind: "actions-allow-list",
        title: "Allow-list the actions the workflows use",
        method: "PUT",
        endpoint: "actions/permissions/selected-actions",
      },
      status: "failed",
      detail: allowListFault,
    });
  }
  // The exempted step is stated in the output, never silently absent.
  if (isSecretScanningSkipped(snapshot)) {
    outcome.skipNote = SECRET_PROTECTION_SKIP_NOTE;
  }
}

/**
 * Read the deployment Environment surface (Issue #5860). Undefined (a failed
 * result recorded) when the environment or its policies cannot be read, so
 * nothing is planned from a guess. A secret-list failure only leaves that
 * list unread. Secret values are never requested: names only.
 */
async function readDeployment(
  repo: string,
  scan: { secretNames: string[]; readsAllSecrets: boolean },
  gh: GhCommandFn,
  results: HardenResult[],
): Promise<RepoSettingsSnapshot["deployment"] | undefined> {
  const read = await readEnvironmentPolicy(repo, DEPLOY_ENVIRONMENT_NAME, gh);
  if (!read.ok) {
    results.push(readFailure("deploy-environment", read.endpoint, read.detail));
    return undefined;
  }
  const names = async (path: string): Promise<string[] | undefined> => {
    const endpoint = `repos/${repo}/actions/${path}?per_page=100`;
    const r = await readSurface<
      { total_count?: unknown; secrets?: Array<{ name?: unknown }> }
    >(
      gh,
      endpoint,
    );
    if (!r.ok) {
      results.push(readFailure("deploy-secret-migration", endpoint, r.detail));
      return undefined;
    }
    const read = (r.value?.secrets ?? []).map((s) => s.name).filter((
      n,
    ): n is string => typeof n === "string");
    const total = r.value?.total_count;
    if (typeof total === "number" && total > read.length) {
      results.push(readFailure(
        "deploy-secret-migration",
        endpoint,
        `${total} secrets, only the first ${read.length} were read; the owner list may be incomplete`,
      ));
    }
    return read;
  };
  // A deploy job that reads no secret (OIDC or GITHUB_TOKEN only) has no
  // secret for the lists to match, so they are not read (Issue #5860).
  const readsSecrets = scan.secretNames.length > 0 || scan.readsAllSecrets;
  return {
    secretNames: scan.secretNames,
    ...(scan.readsAllSecrets ? { readsAllSecrets: true } : {}),
    ...(read.environment ? { environment: read.environment } : {}),
    branchPolicies: read.branchPolicies,
    repoSecretNames: readsSecrets ? await names("secrets") : undefined,
    orgSecretNames: readsSecrets
      ? await names("organization-secrets")
      : undefined,
  };
}

/** Where a repo's CODEOWNERS file is, as read from its default branch. */
export type CodeownersLocation =
  | { state: "present"; path: string }
  | { state: "absent" }
  | { state: "error"; message: string };

/** Where a file was found on a repo's default branch (Issue #3269). */
export type FileLocation = CodeownersLocation;

/** The locations GitHub reads CODEOWNERS from, in its precedence order. */
const CODEOWNERS_PATHS = [
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

/** The locations GitHub recognises a security policy at (Issue #3269). */
export const SECURITY_POLICY_PATHS = [
  "SECURITY.md",
  ".github/SECURITY.md",
  "docs/SECURITY.md",
] as const;

/**
 * Find the first of `paths` that exists on the default branch (Issue #3269).
 * Only a 404 at every location is `absent`; any other error is `error`, so a
 * flaky read is never mistaken for a missing file.
 */
export async function findFileOnDefaultBranch(
  repo: string,
  ghCommandFn: GhCommandFn,
  paths: readonly string[],
): Promise<FileLocation> {
  if (!isValidRepoSlug(repo)) {
    return { state: "error", message: `invalid repo name: ${repo}` };
  }
  for (const path of paths) {
    try {
      await ghCommandFn(["api", `repos/${repo}/contents/${path}`]);
      return { state: "present", path };
    } catch (err) {
      if (isNotFoundError(err)) continue;
      return {
        state: "error",
        message: `could not read ${path}: ${errorMessage(err)}`,
      };
    }
  }
  return { state: "absent" };
}

/** Find the CODEOWNERS file on the default branch (Issue #2626). */
export function findCodeownersOnDefaultBranch(
  repo: string,
  ghCommandFn: GhCommandFn,
): Promise<CodeownersLocation> {
  return findFileOnDefaultBranch(repo, ghCommandFn, CODEOWNERS_PATHS);
}
