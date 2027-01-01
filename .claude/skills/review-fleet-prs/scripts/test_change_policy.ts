// Test-change policy for /review-fleet-prs (Issue #4655).
//
// Replaces the opt-in auto-release of issue-required test-change holds
// (Issue #3397). Every repo gets an evidence review: a removed or meaningfully
// changed test must say which old behaviour it checked, why that is obsolete,
// what covers the behaviour at the head, and what requires the change (a
// governing issue, quoted verbatim when the change is an expected value). A
// dependency-pin refresh the code verifies itself needs no issue (Issue #5968,
// `pin_refresh.ts`).
// `pr_reviewer_test_hold_repos` is the explicit owner override that keeps the
// owner-comment hold for every meaningful test change in a repo.
//
// Fail closed: a check that cannot run is a `retry`, never a pass, and a
// malformed note is a finding, never an approval. Comments are never read
// (they are untrusted text), and gh is always called with an argument array.

import {
  type Finding,
  HOLD_POLICY_VERSION,
  type TestChangeNote,
} from "./review_log.ts";
import type { TestCoverageRef } from "../../../../worker/deno/lib/fleet_review_log.ts";
import { resolveSuppressionExcludedLogins } from "../../../../worker/deno/lib/fleet_authors.ts";
import { LABEL_DEFAULTS } from "../../../../worker/deno/lib/config_defaults.ts";
import {
  buildCollaboratorsArgs,
  collaboratorFetchFailure,
  isCollaboratorAccessDenied,
  parseCollaboratorsPayload,
} from "../../../../worker/deno/lib/collaborator_permissions.ts";
import {
  isOrgTeamSlug,
  parseTeamMembersPayload,
  teamMembersArgs,
} from "../../../../worker/deno/lib/trust_exclusions.ts";
import { isExcludedFromDirecting } from "../../../../worker/deno/lib/derived_authors.ts";
import {
  fetchTimelineWithCache,
  getLabelLastAddInfoComplete,
  lastRemoveInfoFromTimeline,
  wasLabelAddedByAllowedAuthor,
} from "../../../../worker/deno/lib/issue_query.ts";
import { stripWorkerRecordBlocks } from "../../../../worker/deno/lib/worker_record_block.ts";
import {
  resolveLastIssueEditor,
  unsettledHistoryWindows,
} from "../../../../worker/deno/lib/issue_edit_actor.ts";
import type { RunGh } from "./needs_human.ts";
import {
  asRecord,
  firstLine,
  isNotFound,
  probeContents,
  validBaseRef,
} from "./gh_contents.ts";
import {
  protectedStatements,
  scanRemovedProtection,
  squash,
} from "./regression_scan.ts";
import { verifiedPinRefresh } from "./pin_refresh.ts";
import {
  changesStatedValue,
  predecessorsOf,
  type StatedReplacement,
  statedReplacements,
} from "./stated_value.ts";
import {
  codeSpan,
  isTestPath,
  protectionLossFindings,
} from "../../../../worker/deno/lib/test_protection_scan.ts";

import { MAX_GOVERNING_ISSUES } from "../../../../worker/deno/lib/governing_issue_limits.ts";

// Re-exported so existing importers keep one stable path.
export { codeSpan, isTestPath };

const DEFAULT_CONFIG = new URL("../../../../.config.json", import.meta.url);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const ISSUE_BRANCH = /^issue-(\d+)(?:-|$)/;
export const PART_OF_SAME = /^[ \t]*Part of #(\d+)[ \t]*\.?[ \t]*$/i;
export const PART_OF_OTHER =
  /^[ \t]*Part of ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)[ \t]*\.?[ \t]*$/i;
const PATH_PATTERN = /^[A-Za-z0-9_@.+\-\/ ()\[\]~]+$/;
const BOOLEAN_WORDS = /^(?:true|yes|ok|passes?|verified|n\/a|done)$/i;
const PART_OF_SCAN_LINES = 200;
const MAX_PATH_LENGTH = 300;
const FETCH_FAILED = "fetch failed:";

/** The mode a repo runs under; every repo is `evidence` unless held. */
export type TestMode = "evidence" | "hold-all";

export interface EffectiveTestPolicy {
  version: number; // HOLD_POLICY_VERSION
  mode: "evidence"; // the default for every repo
  holdAllRepos: string[]; // `pr_reviewer_test_hold_repos`: owner-comment hold for every meaningful test change
  legacyAutoRelease: string[]; // `pr_reviewer_auto_release`: tolerated but ignored since #4655
  // Fleet worker logins (this host, `fleet_pr_authors`, `service_accounts`):
  // never a trusted author, adder or editor of a governing issue (Issue #4763).
  fleetWorkerLogins: string[];
  // `exclusion_team` (`org/slug`), or "" when unset: its members are never
  // trusted either, as in the worker's derived set (Issue #6516).
  exclusionTeam: string;
}

/**
 * Who may direct work on a governing issue: the worker's own rule (Issue
 * #1066, #2734, #6516). Each repo's write, maintain or admin collaborators,
 * read from GitHub, minus the fleet logins, the `exclusion_team` members and
 * any bot. No `.config.json` list grants it.
 */
export type TrustPolicy = Pick<
  EffectiveTestPolicy,
  "fleetWorkerLogins" | "exclusionTeam"
>;

export interface GoverningIssue {
  repo: string;
  number: number;
  title: string;
  body: string;
  createdAt?: string; // the issue API's `created_at` (Issue #5692)
  source: "closing" | "worker-branch" | "part-of";
}

export interface GoverningIssues {
  issues: GoverningIssue[];
  // Same-repo links refused only because no trusted login has approved them
  // (Issue #6101); each is listed here and not in `problems`.
  awaitingApproval: { repo: string; number: number }[];
  problems: string[];
}

export interface ApprovedTestChange {
  file: string;
  line: number;
  kind: string;
  obsolete: string;
  remaining: string;
  coverage: string[];
  requirement: string;
  verification: string;
}

export interface TestChangeAssessment {
  checked: boolean; // false when there was nothing to assess
  findings: Finding[]; // blocking, to be appended to the review's findings
  ownerReasons: string[]; // from `owner` verdicts; non-empty means a comment-only hold
  approved: ApprovedTestChange[]; // the changes that passed every check
  retry?: string; // a check could not run: post nothing and retry next pass
  // The findings that wait only on a trusted person's approval of `issues`
  // (Issue #6316), when there are any.
  awaitingApproval?: {
    issues: { repo: string; number: number }[];
    findings: Finding[];
  };
}

/** The PR facts the assessor needs; `testChanges` comes from the diff. */
export interface AssessedPr {
  repo: string;
  number: number;
  headSha: string;
  kind: "fleet" | "dependabot";
  testChanges: { removed: string[]; edited: string[] };
  // The PR's base branch name. A `gone` coverage entry is checked against it;
  // missing or invalid, a `gone` entry cannot pass (it shows nothing was removed).
  baseRef?: string;
}

const isRepo = (v: unknown): v is string =>
  typeof v === "string" && REPO_PATTERN.test(v);
const isPositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export const normaliseWs = (s: string): string => s.replace(/\s+/g, " ").trim();

// Model text for a comment: no backticks, no angle brackets, one line.
function oneLine(text: string): string {
  return text
    .replace(/[<>]/g, " ")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// The same, capped.
function plain(text: string): string {
  return oneLine(text).slice(0, 300);
}

// Plain substring match, never a pattern built from the quote. No minimum
// length: the quote must simply be present in a resolved governing issue.
export function quoteFound(
  quote: string,
  issues: readonly { title: string; body: string }[],
): boolean {
  const q = normaliseWs(quote);
  if (q === "") return false;
  // The worker's own record block is bookkeeping, never a requirement.
  return issues.some((i) =>
    normaliseWs(i.title).includes(q) ||
    normaliseWs(stripWorkerRecordBlocks(i.body)).includes(q)
  );
}

const NEGATIVE_LEADING_WORD = /^(?:no|false|unknown)\b/;
const NEGATIVE_CONTAINS = [
  "does not fail",
  "doesn't fail",
  "passes without",
  "would pass",
  "not verified",
];

// Positive only: `true`, or a statement that is not led by no/false/unknown and
// does not say the test passes without the change. An `unknown` value or
// identifier later in a positive statement is fine.
function failsWithout(v: TestChangeNote["failsWithoutChange"]): boolean {
  if (v === true) return true;
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  if (s === "") return false;
  if (NEGATIVE_LEADING_WORD.test(s)) return false;
  return !NEGATIVE_CONTAINS.some((n) => s.includes(n));
}

// At least three words, and not a bare yes/true/passes-style claim.
function verificationOk(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const t = normaliseWs(v);
  if (t.split(" ").length < 3) return false;
  return !BOOLEAN_WORDS.test(t);
}

// Repo list from config: absent or null is empty; anything else must be a
// list of owner/repo strings, or the caller gets an error.
function repoList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every(isRepo)) return undefined;
  return v as string[];
}

/**
 * The only `.config.json` keys the policy reads. `scripts/run.sh` copies exactly
 * these into each round's `test-policy.json` snapshot (Issue #5174), and a runner
 * test fails when that snapshot drops one of them or carries another key.
 */
export const TEST_POLICY_CONFIG_KEYS = [
  "exclusion_team",
  "github_user",
  "fleet_pr_authors",
  "service_accounts",
  "pr_reviewer_test_hold_repos",
  "pr_reviewer_auto_release",
] as const;

/**
 * The effective policy from a parsed `.config.json`. Throws on a malformed
 * `pr_reviewer_test_hold_repos` or `exclusion_team`; a malformed `pr_reviewer_auto_release` is
 * reported as empty because it is ignored since #4655.
 */
export function effectiveTestPolicy(
  config: Record<string, unknown>,
): EffectiveTestPolicy {
  // Only the policy's own keys: a key outside the list can never affect it.
  const c: Record<string, unknown> = Object.fromEntries(
    TEST_POLICY_CONFIG_KEYS.filter((k) => k in config).map((
      k,
    ) => [k, config[k]]),
  );
  const holdAllRepos = repoList(c.pr_reviewer_test_hold_repos);
  if (holdAllRepos === undefined) {
    throw new Error(
      'pr_reviewer_test_hold_repos must be an array of "owner/repo" strings',
    );
  }
  return {
    version: HOLD_POLICY_VERSION,
    mode: "evidence",
    holdAllRepos,
    legacyAutoRelease: repoList(c.pr_reviewer_auto_release) ?? [],
    fleetWorkerLogins: resolveSuppressionExcludedLogins({
      githubUser: typeof c.github_user === "string" ? c.github_user : "",
      fleetPrAuthors: Array.isArray(c.fleet_pr_authors)
        ? c.fleet_pr_authors as string[]
        : [],
      serviceAccounts: Array.isArray(c.service_accounts)
        ? c.service_accounts as string[]
        : [],
    }),
    exclusionTeam: exclusionTeamOf(c.exclusion_team),
  };
}

// `exclusion_team`: absent, null or "" is off; anything else must be `org/slug`.
// A malformed value throws rather than drop the exclusion (Issue #6516).
function exclusionTeamOf(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string" && (v.trim() === "" || isOrgTeamSlug(v))) {
    return v.trim();
  }
  throw new Error('exclusion_team must be an "org/slug" string');
}

/**
 * Read the policy from `.config.json`. A missing file is an error, never the
 * defaults: a round given no policy would drop the trusted logins and the owner
 * holds (Issue #5174).
 */
export async function loadTestPolicy(
  configPath: string | URL = DEFAULT_CONFIG,
): Promise<EffectiveTestPolicy> {
  let text: string;
  try {
    text = await Deno.readTextFile(configPath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      const path = configPath instanceof URL
        ? decodeURIComponent(configPath.pathname)
        : configPath;
      throw new Error(
        `${path} not found: the test-change policy is never run on its defaults (Issue #5174)`,
      );
    }
    throw e;
  }
  return effectiveTestPolicy(JSON.parse(text));
}

/** Case-insensitive: `hold-all` only for a repo listed as an owner override. */
export function testModeFor(
  policy: EffectiveTestPolicy,
  repo: string,
): TestMode {
  return policy.holdAllRepos.some((r) => r.toLowerCase() === repo.toLowerCase())
    ? "hold-all"
    : "evidence";
}

/** One line for the log and the summary. */
export function describeTestPolicy(policy: EffectiveTestPolicy): string {
  const list = (xs: string[]) => xs.length === 0 ? "none" : xs.join(", ");
  return `test-change policy v${policy.version}: ${policy.mode} review; owner-hold repos: ${
    list(policy.holdAllRepos)
  }; ignored legacy pr_reviewer_auto_release: ${
    list(policy.legacyAutoRelease)
  }`;
}

const normaliseLogin = (login: string): string =>
  login.replace(/\[bot\]$/i, "").toLowerCase();

interface Candidate {
  repo: string;
  number: number;
  source: GoverningIssue["source"];
}

/** One repo's directing set, or why it could not be read. */
export type RepoTrust =
  | { ok: true; logins: ReadonlySet<string> }
  | { ok: false; accessDenied: boolean; error: string };

/** Per-call memo, so each repo's collaborators are listed once per pass. */
export type RepoTrustCache = Map<string, Promise<RepoTrust>>;

/**
 * The logins that may direct work in `repo` (Issue #6516): its write, maintain
 * or admin collaborators less the fleet logins, the `exclusion_team` members
 * and bots, through the worker's own parser and exclusion
 * (`collaborator_permissions.ts`, `derived_authors.ts`). Logins are lowercased.
 * A failed read is `ok: false` and never a smaller or static set;
 * `accessDenied` says GitHub refused the listing itself (403 or 404).
 */
export function repoTrust(
  repo: string,
  policy: TrustPolicy,
  runGh: RunGh,
  cache?: RepoTrustCache,
): Promise<RepoTrust> {
  const key = repo.toLowerCase();
  const hit = cache?.get(key);
  if (hit !== undefined) return hit;
  const result = readRepoTrust(repo, policy, runGh);
  cache?.set(key, result);
  return result;
}

async function readRepoTrust(
  repo: string,
  policy: TrustPolicy,
  runGh: RunGh,
): Promise<RepoTrust> {
  if (!isRepo(repo)) {
    return { ok: false, accessDenied: false, error: "invalid repository" };
  }
  let teamMembers: ReadonlySet<string> = new Set();
  if (policy.exclusionTeam !== "") {
    let raw: string;
    try {
      raw = await runGh(teamMembersArgs(policy.exclusionTeam));
    } catch (e) {
      return {
        ok: false,
        accessDenied: false,
        error: `exclusion_team ${policy.exclusionTeam} members: ${
          firstLine(e)
        }`,
      };
    }
    const team = parseTeamMembersPayload(raw);
    if (!team.ok) {
      return {
        ok: false,
        accessDenied: false,
        error: `exclusion_team ${policy.exclusionTeam} members: ${
          firstLine(team.error.message)
        }`,
      };
    }
    if (team.value.kind === "members") teamMembers = team.value.members;
  }
  let raw: string;
  try {
    raw = await runGh(buildCollaboratorsArgs(repo));
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    const failed = collaboratorFetchFailure(text, text);
    return {
      ok: false,
      accessDenied: isCollaboratorAccessDenied(failed),
      error: `${repo} collaborators: ${firstLine(text)}`,
    };
  }
  const fetched = parseCollaboratorsPayload(repo, raw);
  if (!fetched.ok) {
    return {
      ok: false,
      accessDenied: false,
      error: `${repo} collaborators: ${firstLine(fetched.detail)}`,
    };
  }
  const fleet = new Set(policy.fleetWorkerLogins.map((l) => l.toLowerCase()));
  const logins = new Set<string>();
  for (const c of fetched.value.collaborators) {
    if (!isExcludedFromDirecting(c.login, fleet, teamMembers)) {
      logins.add(c.login);
    }
  }
  return { ok: true, logins };
}

// Exact, case-insensitive: a `[bot]` login never matches a human writer.
const isIn = (logins: ReadonlySet<string>, login: string): boolean =>
  login !== "" && logins.has(login.toLowerCase());

/**
 * The worker's own claim rule (Issue #4763), for a same-repo governing issue
 * whose author is not trusted. `trusted` is the repo's directing set
 * (`repoTrust`, Issue #6516), which already leaves out the fleet logins. A
 * trusted login must
 * have added `top-priority` or `work-on` (the worker's own pickup labels), and
 * no untrusted account may have edited the issue since that add. An edit whose
 * diff only touches the worker's record block (`Depends on #M`, `Deferred
 * until ...`) is routine bookkeeping that the worker's content gate ignores, so
 * it does not count; and, as in the worker's `findTrustedReapproval`, a
 * `needs-human` removal by a trusted non-fleet login after the newest counted
 * edit re-approves it. Returns null when the claim holds,
 * `{ awaitingApproval: true }` when no trusted login has added an approving
 * label, otherwise `{ problem }`. Any gh failure is a `fetch failed:` problem,
 * so the caller retries rather than raising a finding.
 */
async function workerClaimProblem(
  repo: string,
  number: number,
  trusted: ReadonlySet<string>,
  policy: TrustPolicy,
  runGh: RunGh,
): Promise<{ awaitingApproval: true } | { problem: string } | null> {
  const ref = `${repo}#${number}`;
  const fleet = new Set(policy.fleetWorkerLogins.map(normaliseLogin));
  const labels = [LABEL_DEFAULTS.topPriorityLabel, LABEL_DEFAULTS.workOnLabel];
  try {
    let label: string | undefined;
    for (const candidate of labels) {
      const byTrusted = await wasLabelAddedByAllowedAuthor(
        repo,
        number,
        candidate,
        [...trusted],
        runGh,
        undefined,
        policy.fleetWorkerLogins,
      );
      if (byTrusted) {
        label = candidate;
        break;
      }
    }
    if (label === undefined) {
      return { awaitingApproval: true };
    }
    const added = await getLabelLastAddInfoComplete(repo, number, label, runGh);
    if (added === null) {
      return {
        problem:
          `${ref} is not by a trusted author: its approving label time cannot be read; it is ignored`,
      };
    }
    const lookup = await resolveLastIssueEditor(repo, number, runGh, {
      includeDiff: true,
    });
    if (!lookup.ok) {
      return {
        problem:
          `${FETCH_FAILED} linked issue ${ref} edit history could not be read: ${
            firstLine(lookup.error)
          }`,
      };
    }
    if (unsettledHistoryWindows(lookup, added.addedAt).length > 0) {
      return {
        problem:
          `${ref} has incomplete edit history since its ${label} label was added; it is ignored`,
      };
    }
    const untrustedEdits = lookup.actors.filter((a) => {
      if (a.editedAt < added.addedAt) return false;
      // Compare adjacent GitHub body snapshots; a missing predecessor counts.
      if (
        a.source === "content-edit" && a.diff !== undefined &&
        a.previousDiff !== undefined &&
        stripWorkerRecordBlocks(a.diff) ===
          stripWorkerRecordBlocks(a.previousDiff)
      ) {
        return false;
      }
      return !isIn(trusted, a.login) || fleet.has(normaliseLogin(a.login));
    });
    if (untrustedEdits.length > 0) {
      const newestEdit = Math.max(...untrustedEdits.map((a) => a.editedAt));
      const timeline = await fetchTimelineWithCache(repo, number, runGh);
      if (timeline === null) {
        return {
          problem:
            `${FETCH_FAILED} linked issue ${ref} timeline could not be read`,
        };
      }
      const removal = lastRemoveInfoFromTimeline(
        timeline,
        LABEL_DEFAULTS.needsHumanLabel,
      );
      const reapproved = removal !== null && removal.removedAt >= newestEdit &&
        isIn(trusted, removal.removedBy) &&
        !fleet.has(normaliseLogin(removal.removedBy));
      if (!reapproved) {
        return {
          problem:
            `${ref} was edited by an untrusted account after its ${label} label was added; it is ignored`,
        };
      }
    }
    return null;
  } catch (e) {
    return {
      problem:
        `${FETCH_FAILED} linked issue ${ref} approval could not be read: ${
          firstLine(e)
        }`,
    };
  }
}

/**
 * Whether a trusted person has now approved a linked issue that a change
 * request waited on (Issue #6316), by the same claim rule
 * `resolveGoverningIssues` uses. Any failure to read it is `false`, so the
 * review stands and the next pass asks again.
 */
export async function issueApprovedNow(
  issue: { repo: string; number: number },
  policy: TrustPolicy,
  runGh: RunGh,
): Promise<boolean> {
  const trust = await repoTrust(issue.repo, policy, runGh);
  if (!trust.ok) return false;
  return await workerClaimProblem(
    issue.repo,
    issue.number,
    trust.logins,
    policy,
    runGh,
  ) === null;
}

/**
 * The issues that govern a PR: closing references, the worker's own issue
 * (fleet branches only) and anchored `Part of #N` lines. Each candidate must be
 * an issue (not a PR) by a trusted author, or (Issue #4763) a same-repo issue
 * that passes the worker's claim rule (`workerClaimProblem`). Trusted means in
 * the issue's own repo's directing set (`repoTrust`, Issue #6516), the set the
 * worker obeys. A same-repo issue no trusted login approved is listed in
 * `awaitingApproval`; anything else unusable is a problem string. A trusted
 * author excludes fleet service accounts (Issue #5686): their issues need the
 * claim rule. A `fetch failed:` problem means the links or the collaborators
 * could not be read: retry, not a finding.
 */
export async function resolveGoverningIssues(
  pr: { repo: string; number: number; kind: "fleet" | "dependabot" },
  policy: TrustPolicy,
  runGh: RunGh,
): Promise<GoverningIssues> {
  if (!isRepo(pr.repo) || !isPositiveInt(pr.number)) {
    return {
      issues: [],
      awaitingApproval: [],
      problems: ["pull request reference is not a valid owner/repo and number"],
    };
  }
  let view: Record<string, unknown> | undefined;
  try {
    view = asRecord(
      JSON.parse(
        await runGh([
          "pr",
          "view",
          String(pr.number),
          "-R",
          pr.repo,
          "--json",
          "closingIssuesReferences,headRefName,body",
        ]),
      ),
    );
  } catch (e) {
    return {
      issues: [],
      awaitingApproval: [],
      problems: [
        `${FETCH_FAILED} pull request view could not be read: ${firstLine(e)}`,
      ],
    };
  }
  if (view === undefined) {
    return {
      issues: [],
      awaitingApproval: [],
      problems: [
        `${FETCH_FAILED} pull request view could not be read: response is not an object`,
      ],
    };
  }

  const problems: string[] = [];
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (repo: string, number: number, source: Candidate["source"]) => {
    if (!isRepo(repo) || !isPositiveInt(number)) return;
    const key = `${repo.toLowerCase()}#${number}`;
    if (seen.has(key) || candidates.length >= MAX_GOVERNING_ISSUES) return;
    seen.add(key);
    candidates.push({ repo, number, source });
  };

  const refs = Array.isArray(view.closingIssuesReferences)
    ? view.closingIssuesReferences
    : [];
  for (const ref of refs) {
    const r = asRecord(ref);
    const repository = asRecord(r?.repository);
    const owner = asRecord(repository?.owner);
    const repo = typeof owner?.login === "string" &&
        typeof repository?.name === "string"
      ? `${owner.login}/${repository.name}`
      : "";
    const number = r?.number;
    if (!isRepo(repo) || !isPositiveInt(number)) {
      problems.push("a closing reference names no valid issue and is ignored");
      continue;
    }
    add(repo, number, "closing");
  }

  if (pr.kind === "fleet" && typeof view.headRefName === "string") {
    const m = ISSUE_BRANCH.exec(view.headRefName);
    if (m) add(pr.repo, Number(m[1]), "worker-branch");
  }

  // Only anchored lines count: `Part of #N` inside a sentence is prose.
  const body = typeof view.body === "string" ? view.body : "";
  for (const raw of body.split("\n").slice(0, PART_OF_SCAN_LINES)) {
    const line = raw.replace(/\r$/, "");
    const same = PART_OF_SAME.exec(line);
    if (same) {
      add(pr.repo, Number(same[1]), "part-of");
      continue;
    }
    const other = PART_OF_OTHER.exec(line);
    if (other) {
      problems.push(
        `Part of ${other[1]}#${
          other[2]
        } is ignored: a Part of line names an issue in this repo as #N`,
      );
    }
  }

  const fleet = new Set(policy.fleetWorkerLogins.map(normaliseLogin));
  const trustCache: RepoTrustCache = new Map();
  const issues: GoverningIssue[] = [];
  const awaitingApproval: GoverningIssues["awaitingApproval"] = [];
  for (const c of candidates) {
    const ref = `${c.repo}#${c.number}`;
    let x: Record<string, unknown> | undefined;
    try {
      x = asRecord(
        JSON.parse(
          await runGh(["api", `repos/${c.repo}/issues/${c.number}`]),
        ),
      );
    } catch (e) {
      if (isNotFound(e)) {
        problems.push(`linked issue ${ref} is not readable: Not Found`);
      } else {
        problems.push(
          `${FETCH_FAILED} linked issue ${ref} could not be read: ${
            firstLine(e)
          }`,
        );
      }
      continue;
    }
    if (x === undefined) {
      problems.push(
        `${FETCH_FAILED} linked issue ${ref} could not be read: response is not an object`,
      );
      continue;
    }
    if (x.pull_request !== undefined && x.pull_request !== null) {
      problems.push(`${ref} is a pull request, not an issue; it is ignored`);
      continue;
    }
    const login = asRecord(x.user)?.login;
    const sameRepo = c.repo.toLowerCase() === pr.repo.toLowerCase();
    // Issue #6516: trust is the issue's own repo's directing set, never
    // `author_association` or a `.config.json` list.
    const trust = await repoTrust(c.repo, policy, runGh, trustCache);
    if (!trust.ok) {
      // A cross-repo issue whose repo will not list its collaborators can
      // never be shown trusted; anything else is retried, never a finding.
      problems.push(
        !sameRepo && trust.accessDenied
          ? `${ref} is not by a trusted author: its repository's collaborators cannot be listed; it is ignored`
          : `${FETCH_FAILED} linked issue ${ref} trusted authors could not be read: ${trust.error}`,
      );
      continue;
    }
    // Issue #5686: fleet service accounts are never trusted authors.
    const fleetAuthor = typeof login === "string" &&
      fleet.has(normaliseLogin(login));
    const byAuthor = !fleetAuthor && typeof login === "string" &&
      isIn(trust.logins, login);
    if (!byAuthor) {
      // A label cannot make a cross-repo issue usable.
      const refusal = sameRepo
        ? await workerClaimProblem(
          c.repo,
          c.number,
          trust.logins,
          policy,
          runGh,
        )
        : { problem: `${ref} is not by a trusted author; it is ignored` };
      if (refusal !== null) {
        if ("problem" in refusal) problems.push(refusal.problem);
        else awaitingApproval.push({ repo: c.repo, number: c.number });
        continue;
      }
    }
    issues.push({
      repo: c.repo,
      number: c.number,
      title: typeof x.title === "string" ? x.title : "",
      body: typeof x.body === "string" ? x.body : "",
      ...(typeof x.created_at === "string" ? { createdAt: x.created_at } : {}),
      source: c.source,
    });
  }
  return { issues, awaitingApproval, problems };
}

// A repo-relative path a coverage entry may name; null when it is allowed.
function coveragePathProblem(path: string): string | null {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
    return "is empty or longer than 300 characters";
  }
  if (!PATH_PATTERN.test(path)) return "has characters outside the allowed set";
  if (path.startsWith("/")) return "is absolute";
  if (path.includes("\\")) return "contains a backslash";
  if (path.split("/").some((seg) => seg === "." || seg === "..")) {
    return "contains a . or .. segment";
  }
  if (path.includes("//")) return "contains //";
  return null;
}

interface Problem {
  problem: string;
  fix: string;
  /** From `awaitingApprovalProblem`: no push clears it (Issue #6316). */
  awaitingApproval?: true;
}

interface NoteOutcome {
  problems: Problem[];
  owner?: string;
  approved?: ApprovedTestChange;
  retry?: string;
}

interface Context {
  pr: AssessedPr;
  governing: GoverningIssues;
  runGh: RunGh;
  // The files that carry the same dependency-pin move as this note's file, or
  // undefined when its edit is anything else (Issue #5968).
  pinRefresh?: string[];
}

// Kinds that are never accepted as a test change, whatever the rest says.
const BLOCKED_KINDS: ReadonlySet<string> = new Set([
  "added-skip",
  "weakened-assertion",
  "threshold-reduced",
]);
// Kinds that must cite a governing issue (every kind not blocked must).
const REQUIREMENT_KINDS: ReadonlySet<string> = new Set([
  "expected-value",
  "replaced",
  "removed-case",
  "removed-file",
  "other",
]);

function notFileOrUnreadable(
  where: string,
  state: "not-file" | "unreadable" | "absent" | "present",
  label: string,
  at = "the head",
): Problem {
  return state === "not-file"
    ? {
      problem:
        `${label} ${where} is not a file at ${at} (a directory or other non-file)`,
      fix: `Cite a file, not a directory, that exists at ${at}`,
    }
    : {
      problem: `${label} ${where} could not be read as text at ${at}`,
      fix: `Cite a UTF-8 text file that exists at ${at}`,
    };
}

// A `gone` entry must name something that existed at the base ref: an
// invented path or symbol shows nothing was removed.
function neverExisted(where: string, fix?: string): Problem {
  return {
    problem:
      `gone coverage ${where} never existed at the base ref, so it does not show anything was removed`,
    fix: fix ??
      "Cite functionality that existed at the base ref and is gone at the head",
  };
}

// Coverage: every `replacement` and `existing` entry must resolve at the head
// (the `name` is matched as literal text in the file's source).
// A gone entry naming a test file shows nothing was removed, so it never
// counts as proof. It is reported only when no other entry in the note passes
// (an extra renamed-test entry beside verified coverage does not fail the note).
async function checkCoverage(
  note: TestChangeNote,
  ctx: Context,
  problems: Problem[],
): Promise<{ passed: TestCoverageRef[]; retry?: string }> {
  const passed: TestCoverageRef[] = [];
  const goneTestProblems: Problem[] = [];
  const coverage = note.coverage ?? [];
  if (!SHA_PATTERN.test(ctx.pr.headSha)) {
    problems.push({
      problem:
        "coverage cannot be checked: the head commit id is not a full 40-character sha",
      fix: "Re-run the review on a pushed head commit",
    });
    return { passed };
  }
  for (const ref of coverage) {
    const pathProblem = coveragePathProblem(ref.path);
    if (pathProblem !== null) {
      problems.push({
        problem: `coverage path ${
          plain(ref.path)
        } is not an allowed repo-relative path: it ${pathProblem}`,
        fix:
          "Name a repo-relative test file path with no leading slash, backslash, empty segment or . or .. segment",
      });
      continue;
    }
    const name = ref.name?.trim() ?? "";
    const where = name === ""
      ? plain(ref.path)
      : `${plain(ref.path)}::${plain(name)}`;
    if (ref.role === "gone" && isTestPath(ref.path)) {
      goneTestProblems.push({
        problem:
          `gone coverage ${where} is a test file, so it does not show any functionality was removed`,
        fix:
          "Cite the removed production file or symbol, not a test the PR deletes or edits",
      });
      continue;
    }
    if (ref.role !== "gone" && ctx.pr.testChanges.removed.includes(ref.path)) {
      problems.push({
        problem:
          `coverage ${where} is a removed test file, so it cannot cover the behaviour`,
        fix: "Point the coverage at a test that exists at the head",
      });
      continue;
    }
    if (
      ref.role !== "gone" && ref.role !== "replacement" &&
      ref.role !== "existing"
    ) {
      problems.push({
        problem: `coverage ${where} has an unknown role`,
        fix: "Set the role to replacement, existing or gone",
      });
      continue;
    }
    const probe = await probeContents(
      ctx.pr.repo,
      ref.path,
      ctx.pr.headSha,
      ctx.runGh,
    );
    if (probe.state === "error") return { passed, retry: plain(probe.message) };
    if (ref.role === "gone") {
      // Gone at the head: absent, or (with a name) the name is missing.
      const goneAtHead = probe.state === "absent" ||
        (probe.state === "present" && name !== "" &&
          !probe.text.includes(name));
      if (!goneAtHead) {
        if (probe.state === "present") {
          problems.push(
            name === ""
              ? {
                problem:
                  `gone coverage ${where} still exists at the head, so it does not show the behaviour is removed`,
                fix:
                  "Name the removed test or symbol in coverage, or drop the gone entry",
              }
              : {
                problem:
                  `gone coverage ${where} still names a symbol present at the head`,
                fix:
                  "Remove the symbol, or cite coverage that exists at the head",
              },
          );
        } else {
          problems.push(
            notFileOrUnreadable(where, probe.state, "gone coverage"),
          );
        }
        continue;
      }
      // It must have existed at the base ref, or nothing was removed.
      const base = validBaseRef(ctx.pr.baseRef);
      if (base === undefined) {
        problems.push(neverExisted(
          where,
          "The review has no valid base branch name for this PR, so the removal cannot be checked",
        ));
        continue;
      }
      const baseProbe = await probeContents(
        ctx.pr.repo,
        ref.path,
        base,
        ctx.runGh,
      );
      if (baseProbe.state === "error") {
        return { passed, retry: plain(baseProbe.message) };
      }
      if (baseProbe.state === "absent") {
        problems.push(neverExisted(where));
      } else if (
        baseProbe.state === "not-file" || baseProbe.state === "unreadable"
      ) {
        problems.push(
          notFileOrUnreadable(
            where,
            baseProbe.state,
            "gone coverage",
            "the base ref",
          ),
        );
      } else if (name !== "" && !baseProbe.text.includes(name)) {
        problems.push(neverExisted(where));
      } else {
        passed.push(ref);
      }
      continue;
    }
    if (probe.state === "absent") {
      problems.push({
        problem: `coverage ${where} is absent at the head`,
        fix: "Cite a test that exists at the head that covers the behaviour",
      });
    } else if (probe.state === "not-file" || probe.state === "unreadable") {
      problems.push(notFileOrUnreadable(where, probe.state, "coverage"));
    } else if (name !== "" && !probe.text.includes(name)) {
      problems.push({
        problem: `coverage name ${where} is not in the file at the head`,
        fix: "Cite a test or symbol name that appears in the file at the head",
      });
    } else {
      passed.push(ref);
    }
  }
  if (passed.length === 0) problems.push(...goneTestProblems);
  return { passed };
}

// The PR links these issues but no trusted login approved them (Issue #6101):
// ask for the label, not a relink. `why` says why any other link was not used.
function awaitingApprovalProblem(
  awaiting: GoverningIssues["awaitingApproval"],
  why: string,
): Problem {
  const names = awaiting.map((i) => `#${i.number}`).join(", ");
  const labels =
    `${LABEL_DEFAULTS.workOnLabel} or ${LABEL_DEFAULTS.topPriorityLabel}`;
  const one = awaiting.length === 1;
  const problem = one
    ? `the linked issue ${names} was filed by an account that is not a trusted author, and no trusted person has approved it`
    : `the linked issues ${names} were filed by accounts that are not trusted authors, and no trusted person has approved any of them`;
  return {
    awaitingApproval: true,
    problem: why === "" ? problem : `${problem}. Other links not used: ${why}`,
    fix: one
      ? `A trusted person must add ${labels} to ${names}. The link is correct: do not relink it or file another issue, and no push clears this`
      : `A trusted person must add ${labels} to whichever of ${names} requires this test change. The links are correct: do not relink them or file another issue, and no push clears this`,
  };
}

// Every check for one note, collecting all its problems.
async function checkNote(
  note: TestChangeNote,
  ctx: Context,
): Promise<NoteOutcome> {
  const problems: Problem[] = [];
  const kind = note.kind ?? "";

  if (BLOCKED_KINDS.has(kind)) {
    return {
      problems: [{
        problem:
          "a skipped test, a weakened assertion or a lowered threshold is never accepted as a test change: restore it",
        fix: "Restore the original test and fix the code instead",
      }],
    };
  }

  if (note.verdict === "owner") {
    const question = normaliseWs(note.ownerQuestion ?? "");
    if (question === "") {
      return {
        problems: [{
          problem:
            "owner verdict without a question: say what the owner has to decide in ownerQuestion",
          fix:
            "Set ownerQuestion to the product-contract question the owner must answer",
        }],
      };
    }
    return {
      problems: [],
      // Whole: the owner decides on it, and reviewBody bounds it (Issue #6130).
      owner: `\`${plain(note.file)}:${note.line}\`: ${oneLine(question)}`,
    };
  }

  if (note.verdict !== "justified") {
    problems.push(
      note.verdict === "unjustified"
        ? {
          problem:
            "the test change loses protection that nothing replaces, and the verdict is unjustified: restore the protection or replace it",
          fix: "Restore the test, or add a replacement and justify the change",
        }
        : {
          problem:
            "no justified verdict: the test change must be marked justified with its evidence",
          fix: "Set verdict to justified only when every check is met",
        },
    );
  }

  const obsolete = normaliseWs(note.obsolete ?? "");
  if (obsolete === "") {
    problems.push({
      problem:
        "no obsolete statement: say which old behaviour the test checked and why it is no longer required",
      fix: "Set obsolete to the old behaviour and why it is obsolete",
    });
  }

  const remaining = normaliseWs(note.remaining ?? "");
  const coverage = note.coverage ?? [];
  const allGone = coverage.length > 0 &&
    coverage.every((c) => c.role === "gone");
  if (remaining === "" && !allGone) {
    problems.push({
      problem:
        "no remaining statement: say what behaviour still holds after the change",
      fix:
        "Set remaining to the behaviour still covered, or give gone coverage for removed functionality",
    });
  }

  const cov = await checkCoverage(note, ctx, problems);
  if (cov.retry !== undefined) return { problems, retry: cov.retry };
  if (SHA_PATTERN.test(ctx.pr.headSha) && cov.passed.length === 0) {
    problems.push({
      problem:
        "no coverage: no listed test at the head covers the behaviour, and no gone entry shows it removed",
      fix:
        "Cite an existing or replacement test at the head, or a gone entry for removed functionality",
    });
  }

  const quote = normaliseWs(note.requirementQuote ?? "") !== ""
    ? normaliseWs(note.requirementQuote ?? "")
    : normaliseWs(note.criterionQuote ?? "");
  const issues = ctx.governing.issues;
  const awaiting = ctx.governing.awaitingApproval;
  // A verified pin refresh needs no issue to restate the bump (Issue #5968). An
  // unapproved linked issue still blocks: the refresh does not stand in for it.
  const pinRefresh = kind === "expected-value" ? ctx.pinRefresh : undefined;
  if (
    issues.length === 0 && (pinRefresh === undefined || awaiting.length > 0)
  ) {
    const why = ctx.governing.problems.map(plain).join("; ");
    problems.push(
      awaiting.length > 0 ? awaitingApprovalProblem(awaiting, why) : {
        problem:
          `no usable governing issue: link the issue this change serves with "Closes #N", or with "Part of #N" on a line with no other text${
            why === "" ? "" : `. Why none was usable: ${why}`
          }`,
        fix: "Link the issue that requires this test change",
      },
    );
  }
  if (quote !== "") {
    // With no usable issue there is no text to search; the finding above blocks.
    if (issues.length > 0 && !quoteFound(quote, issues)) {
      problems.push({
        problem:
          `requirement quote is not found in a linked issue (comments never count): ${
            plain(quote)
          }`,
        fix:
          "Quote the acceptance text verbatim from a linked issue's title or body",
      });
    }
  } else if (
    kind === "expected-value" && pinRefresh === undefined && issues.length > 0
  ) {
    problems.push({
      problem:
        "expected-value change needs a requirement quote: quote the linked issue text that requires the new value verbatim",
      fix: "Set requirementQuote to the verbatim text of the linked issue",
    });
  }
  if (!REQUIREMENT_KINDS.has(kind)) {
    problems.push({
      problem:
        "kind is missing or unknown: say what sort of test change this is",
      fix: "Set kind to one of the allowed kinds",
    });
  }

  const needsVerification = kind === "expected-value" || kind === "replaced" ||
    coverage.some((c) => c.role === "replacement");
  if (needsVerification && !failsWithout(note.failsWithoutChange)) {
    problems.push({
      problem:
        "the edited test is not shown to fail without the code change: state the observed failure with the change reverted",
      fix:
        "Revert the code change, run the test, and set failsWithoutChange to the observed failure",
    });
  }
  // When every coverage entry is `gone`, nothing at the head covers the
  // behaviour, so the reviewer must show the production code is really gone
  // (callers searched, build run) rather than assert it.
  if ((needsVerification || allGone) && !verificationOk(note.verification)) {
    problems.push({
      problem:
        "a boolean or vacuous claim is not proof: give the command or mutation run and its observed result in verification",
      fix:
        "Set verification to the command or mutation you ran and the result you observed",
    });
  }

  if (problems.length > 0) return { problems };

  const ids = issues.map((i) =>
    i.repo.toLowerCase() === ctx.pr.repo.toLowerCase()
      ? `#${i.number}`
      : `${i.repo}#${i.number}`
  );
  const verification = normaliseWs(note.verification ?? "");
  return {
    problems: [],
    approved: {
      file: note.file,
      line: note.line,
      kind,
      obsolete,
      remaining,
      coverage: cov.passed.map((c) =>
        `${c.role}: ${plain(c.path)}${
          c.name && c.name.trim() !== "" ? `::${plain(c.name)}` : ""
        }`
      ),
      requirement: pinRefresh !== undefined && quote === ""
        ? `dependency pin refresh, the same change as ${
          pinRefresh.map((f) => codeSpan(f)).join(", ")
        }`
        : `${ids.join(", ")}${quote === "" ? "" : ` — "${plain(quote)}"`}`,
      verification: verification === "" ? "existing coverage" : verification,
    },
  };
}

const SUPERSEDED_FIX =
  "Restore the newer expectation and the behaviour it asserts, deliver the rest of the issue, and record that part as missing in the pull request because the later base change conflicts with it. If the value is not the one the issue states but a figure the current rules compute, say in the pull request which rule moves it, so the review quotes that rule";

const SCAN_READ_FIX =
  "Retry the review after resolving the reported comparison or file-read problem; the existing test-change note cannot substitute for that check";

// A superseded problem names the replaced statement when it is a conflict.
interface SupersededProblem extends Problem {
  statement?: string;
}

interface SupersededOutcome {
  problems: SupersededProblem[];
  retry?: string;
}

const MAX_RENAMES = 3;
const MAX_COMMITS = 100;

interface BaseCommit {
  sha: string;
  date: string;
  parent: string;
  message: string;
  path: string;
  // The file's path at the commit's parent (the old name for a rename).
  beforePath: string;
}

// Whether a commit message cites the issue: `#N` for an issue in the PR's repo,
// `owner/repo#N` for any. The number must end there (`#12` is not `#123`).
export function citesIssue(
  message: string,
  issue: { repo: string; number: number },
  prRepo: string,
): boolean {
  const refs = [`${issue.repo}#${issue.number}`];
  if (issue.repo === prRepo) refs.push(`#${issue.number}`);
  for (const ref of refs) {
    for (
      let at = message.indexOf(ref);
      at >= 0;
      at = message.indexOf(ref, at + 1)
    ) {
      const before = message[at - 1] ?? "";
      const after = message[at + ref.length] ?? "";
      if (/\d/.test(after)) continue;
      if (ref.startsWith("#") && /[\w/]/.test(before)) continue;
      return true;
    }
  }
  return false;
}

// Reports a demonstrated override only (Issue #5786): the head puts a value the
// quote states where a later base commit, not citing the issue, had changed it
// to another. A commit's date alone shows nothing: a figure (a count, a rendered
// sentence) an unrelated change re-measured is computed from every rule in
// force, so the review's note judges it. A base commit that cites a governing
// issue holding the quote served that issue (an earlier PR of the same issue),
// so it is not a newer contract. A base rename since the issue is followed to
// the previous path, up to MAX_RENAMES times.
async function checkSuperseded(
  note: TestChangeNote,
  lost: readonly string[],
  mergeBase: string,
  basePath: string,
  texts: { base: string; head: string },
  ctx: Context,
): Promise<SupersededOutcome> {
  const quote = normaliseWs(note.requirementQuote ?? "") !== ""
    ? normaliseWs(note.requirementQuote ?? "")
    : normaliseWs(note.criterionQuote ?? "");
  const holding = ctx.governing.issues.filter((i) => quoteFound(quote, [i]));
  if (holding.length === 0) return { problems: [] };
  // A figure the issue does not state is the note's to justify, not a conflict.
  const conflicts = statedReplacements(lost, texts, quote, basePath);
  if (conflicts.length === 0) return { problems: [] };
  if (holding.some((i) => i.createdAt === undefined)) {
    return {
      problems: [{
        problem:
          "the superseded-contract check could not run: a governing issue holding the quote has no creation time",
        fix: SUPERSEDED_FIX,
      }],
    };
  }
  const newest = holding.reduce((a, b) =>
    Date.parse(b.createdAt!) > Date.parse(a.createdAt!) ? b : a
  );
  const issueTime = newest.createdAt!;
  const issueRef = `${newest.repo}#${newest.number}`;
  const cannotRun = (why: string): SupersededOutcome => ({
    problems: [{
      problem: `the superseded-contract check could not run: ${why}`,
      fix: SUPERSEDED_FIX,
    }],
  });
  // File texts already read, by "sha:path".
  const reads = new Map<string, string>();
  const readAt = async (
    sha: string,
    path: string,
  ): Promise<{ text?: string; absent?: true; retry?: string; bad?: true }> => {
    const key = `${sha}:${path}`;
    const known = reads.get(key);
    if (known !== undefined) return { text: known };
    const probe = await probeContents(ctx.pr.repo, path, sha, ctx.runGh);
    if (probe.state === "error") return { retry: plain(probe.message) };
    if (probe.state === "absent") return { absent: true };
    if (probe.state !== "present") return { bad: true };
    reads.set(key, probe.text);
    return { text: probe.text };
  };

  // Walk the base history since the issue, newest first, following renames.
  const all: BaseCommit[] = [];
  let path = basePath;
  let ref = mergeBase;
  for (let segment = 0;; segment++) {
    const encodedPath = path.split("/").map((x) => encodeURIComponent(x))
      .join("/");
    let reply: unknown;
    try {
      reply = JSON.parse(
        await ctx.runGh([
          "api",
          `repos/${ctx.pr.repo}/commits?sha=${ref}&path=${encodedPath}&since=${
            encodeURIComponent(issueTime)
          }&per_page=${MAX_COMMITS}`,
          "--jq",
          "[.[] | {sha, date: .commit.committer.date, parent: .parents[0].sha, message: .commit.message}]",
        ]),
      );
    } catch (e) {
      return { problems: [], retry: plain(firstLine(e)) };
    }
    if (!Array.isArray(reply)) {
      return { problems: [], retry: "base commit list is not a list" };
    }
    if (all.length + reply.length >= MAX_COMMITS) {
      return {
        problems: [{
          problem:
            "too many base changes since the issue to check: the superseded-contract check cannot finish",
          fix: SUPERSEDED_FIX,
        }],
      };
    }
    if (reply.length === 0) break;
    for (const raw of reply) {
      const r = asRecord(raw);
      const sha = typeof r?.sha === "string" ? r.sha : "";
      if (!/^[0-9a-f]{40}$/.test(sha)) {
        return { problems: [], retry: "base commit list has an invalid sha" };
      }
      all.push({
        sha,
        date: typeof r?.date === "string" ? r.date : "unknown date",
        parent: typeof r?.parent === "string" ? r.parent : "",
        message: typeof r?.message === "string" ? r.message : "",
        path,
        beforePath: path,
      });
    }
    // Did the file exist under this path before the oldest commit here?
    const oldest = all[all.length - 1]!;
    if (!/^[0-9a-f]{40}$/.test(oldest.parent)) break; // a root commit
    const before = await readAt(oldest.parent, path);
    if (before.retry !== undefined) {
      return { problems: [], retry: before.retry };
    }
    if (before.absent !== true) break;
    // Absent: created or renamed in by that commit. Follow a rename.
    let files: unknown;
    try {
      files = JSON.parse(
        await ctx.runGh([
          "api",
          `repos/${ctx.pr.repo}/commits/${oldest.sha}`,
          "--jq",
          "[.files[] | {filename, status, previous_filename}]",
        ]),
      );
    } catch (e) {
      return { problems: [], retry: plain(firstLine(e)) };
    }
    const entry = (Array.isArray(files) ? files : []).map(asRecord).find((f) =>
      f?.filename === path
    );
    const previous = entry?.status === "renamed" &&
        typeof entry.previous_filename === "string"
      ? entry.previous_filename
      : undefined;
    if (previous === undefined) break; // created after the issue
    if (segment + 1 >= MAX_RENAMES) {
      return cannotRun(
        `the test file was renamed more than ${MAX_RENAMES} times since the issue`,
      );
    }
    oldest.beforePath = previous;
    path = previous;
    ref = oldest.parent;
  }

  // Attribute the current statement to its actual introduction, walking
  // back through parent snapshots. An unrelated older change is not proof
  // of supersession; a same-issue delivery may have introduced the statement.
  const foreign = all.filter((c) =>
    !holding.some((i) => citesIssue(c.message, i, ctx.pr.repo))
  );
  if (foreign.length === 0) return { problems: [] };
  // One base statement can be replaced in several tests, by different values.
  // A trail is the statement being attributed, in the text `after` that holds
  // it: a commit that left the stated value alone hands on to its predecessor.
  const grouped = Map.groupBy(conflicts, (c) => squash(c.statement));
  grouped.delete("");
  let trails = [...grouped.values()].map((replaced) => ({
    replaced,
    statement: replaced[0]!.statement,
    after: texts.base,
  }));
  const reported = new Set<StatedReplacement[]>();
  const problems: SupersededProblem[] = [];
  for (const commit of all) {
    if (trails.length === 0) break;
    let parentText = "";
    if (/^[0-9a-f]{40}$/.test(commit.parent)) {
      const before = await readAt(commit.parent, commit.beforePath);
      if (before.retry !== undefined) {
        return { problems: [], retry: before.retry };
      }
      if (before.bad === true) {
        return cannotRun(
          "the file could not be read as text before a base change since the issue",
        );
      }
      parentText = before.text ?? "";
    }
    const present = new Set(
      protectedStatements(parentText, commit.beforePath).map(squash),
    );
    // Keyed by statement, so duplicates cannot multiply commit after commit.
    const older = new Map<string, (typeof trails)[number]>();
    const follow = (trail: (typeof trails)[number]) =>
      older.set(
        JSON.stringify([
          squash(trail.replaced[0]!.statement),
          squash(trail.statement),
        ]),
        trail,
      );
    for (const trail of trails) {
      if (present.has(squash(trail.statement))) {
        // Older commits are compared with what they left, not with this one's
        // other edits.
        follow({ ...trail, after: parentText });
        continue;
      }
      // This is the most recent introduction of the traced expectation.
      // A formatting-only commit leaves the squashed statement present.
      if (holding.some((i) => citesIssue(commit.message, i, ctx.pr.repo))) {
        continue;
      }
      const predecessors = predecessorsOf(
        trail.statement,
        parentText,
        trail.after,
        commit.beforePath,
        new Set(trail.replaced.flatMap((c) => c.positions)),
      );
      const changed = (c: StatedReplacement, statement: string) =>
        changesStatedValue(c, statement, commit.beforePath);
      // One that holds the stated values: the commit left them alone.
      const unchanged = predecessors.filter((p) =>
        !trail.replaced.some((c) => changed(c, p))
      );
      for (const statement of unchanged) {
        follow({ replaced: trail.replaced, statement, after: parentText });
      }
      // No predecessor at all is an added assertion, not a newer contract.
      const conflict = unchanged.length > 0 ? undefined : trail.replaced.find(
        (c) => predecessors.some((p) => changed(c, p)),
      );
      if (conflict === undefined || reported.has(trail.replaced)) continue;
      reported.add(trail.replaced);
      problems.push({
        problem:
          `the test change replaces an expectation the base branch set after ${issueRef} was filed (${issueTime}), introduced by ${
            commit.sha.slice(0, 7)
          } (${commit.date}), one of ${foreign.length} base commits since that do not cite it, with the older value that issue states (${
            codeSpan(conflict.replacement)
          }): issue text alone does not authorise replacing a newer contract — ${
            codeSpan(conflict.statement)
          }`,
        fix: SUPERSEDED_FIX,
        statement: conflict.statement,
      });
    }
    trails = [...older.values()].filter((t) => !reported.has(t.replaced));
  }
  return { problems };
}

/**
 * Assess the test changes of one PR. Not applicable (`checked: false`) unless
 * the review says the test changes are meaningful, a test file was removed, or
 * the regression scan (Issue #5692) found an edited test file that lost
 * declarations or assertions at the head.
 */
export async function assessTestChanges(
  pr: AssessedPr,
  review: {
    testChanges: "none" | "trivial" | "tightened" | "meaningful";
    testChangeNotes: TestChangeNote[];
  },
  policy: EffectiveTestPolicy,
  runGh: RunGh,
): Promise<TestChangeAssessment> {
  const removed = pr.testChanges.removed;
  const edited = pr.testChanges.edited;
  const quiet = review.testChanges !== "meaningful" && removed.length === 0;
  if (quiet && edited.length === 0) {
    return { checked: false, findings: [], ownerReasons: [], approved: [] };
  }
  if (!isRepo(pr.repo) || !isPositiveInt(pr.number)) {
    throw new Error(
      "assessTestChanges needs a valid owner/repo and a positive PR number",
    );
  }
  const notes = review.testChangeNotes;
  const retryOf = (retry: string): TestChangeAssessment => ({
    checked: true,
    findings: [],
    ownerReasons: [],
    approved: [],
    retry,
  });

  const scan = await scanRemovedProtection(pr, runGh);
  if (scan.retry !== undefined) return retryOf(plain(scan.retry));
  const hasNote = (file: string) => notes.some((n) => n.file === file);
  const scanFindings: Finding[] = protectionLossFindings(
    scan.files,
    notes,
    review.testChanges,
  );
  for (const n of scan.notScanned) {
    if (hasNote(n.file)) continue;
    scanFindings.push({
      file: n.file,
      line: 0,
      problem:
        `test protection could not be scanned for this edited test file: ${
          plain(n.reason)
        }`,
      fix:
        "Say in the pull request what changed in this file and which test still covers it, so the review records a test-change note",
    });
  }
  if (
    quiet && scanFindings.length === 0 &&
    !notes.some((n) => scan.files.has(n.file))
  ) {
    return { checked: false, findings: [], ownerReasons: [], approved: [] };
  }

  const noNotes: Finding[] = review.testChanges === "meaningful" &&
      notes.length === 0 && removed.length === 0
    ? [{
      file: pr.testChanges.edited[0] ?? removed[0] ?? "",
      line: 0,
      problem:
        "meaningful test change has no review note: say what old behaviour is obsolete and what covers the required behaviour",
      fix:
        "Add a testChangeNotes entry for each meaningfully changed test file with file, kind, verdict, obsolete, remaining and coverage",
    }]
    : [];
  const needsIssues = removed.length > 0 ||
    notes.some((n) =>
      !BLOCKED_KINDS.has(n.kind ?? "") && n.verdict !== "owner"
    );
  const governing: GoverningIssues = needsIssues
    ? await resolveGoverningIssues(pr, policy, runGh)
    : { issues: [], awaitingApproval: [], problems: [] };
  const fetchProblem = governing.problems.find((p) =>
    p.startsWith(FETCH_FAILED)
  );
  if (fetchProblem !== undefined) return retryOf(plain(fetchProblem));

  const findings: Finding[] = [...noNotes, ...scanFindings];
  for (const file of removed) {
    if (!notes.some((n) => n.file === file)) {
      findings.push({
        file,
        line: 0,
        problem:
          "removed test file has no review note: say what old behaviour is obsolete and what covers the required behaviour",
        fix:
          "Add a testChangeNotes entry for this file with obsolete, remaining and coverage",
      });
    }
  }

  const ctx: Context = { pr, governing, runGh };
  const awaitingFindings: Finding[] = [];
  const ownerReasons: string[] = [];
  const approved: ApprovedTestChange[] = [];
  // A superseded statement is reported once per file, whatever the notes say.
  const reportedSuperseded = new Set<string>();
  for (const note of notes) {
    const noteTexts = scan.texts.get(note.file);
    const pin = note.kind === "expected-value" && noteTexts !== undefined &&
        scan.mergeBase !== undefined
      ? await verifiedPinRefresh(noteTexts, scan.production, {
        repo: pr.repo,
        mergeBase: scan.mergeBase,
        headSha: pr.headSha,
      }, runGh)
      : {};
    if (pin.retry !== undefined) return retryOf(plain(pin.retry));
    const outcome = await checkNote(note, { ...ctx, pinRefresh: pin.files });
    if (outcome.retry !== undefined) return retryOf(outcome.retry);
    for (const p of outcome.problems) {
      const finding: Finding = {
        file: note.file,
        line: note.line,
        problem: p.problem,
        fix: p.fix,
      };
      findings.push(finding);
      if (p.awaitingApproval) awaitingFindings.push(finding);
    }
    const lost = scan.files.get(note.file)?.lost;
    const texts = scan.texts.get(note.file);
    let superseded = false;
    const unscanned = scan.notScanned.find((n) => n.file === note.file);
    if (
      note.kind === "expected-value" && unscanned !== undefined &&
      note.verdict !== "owner" && !BLOCKED_KINDS.has(note.kind)
    ) {
      findings.push({
        file: note.file,
        line: note.line,
        problem: `the superseded-contract check could not run: ${
          plain(unscanned.reason)
        }`,
        fix: SCAN_READ_FIX,
      });
      superseded = true;
    }
    if (
      note.kind === "expected-value" && lost !== undefined &&
      texts !== undefined && scan.mergeBase !== undefined &&
      note.verdict !== "owner" && !BLOCKED_KINDS.has(note.kind)
    ) {
      const s = await checkSuperseded(
        note,
        lost,
        scan.mergeBase,
        scan.basePaths.get(note.file) ?? note.file,
        texts,
        ctx,
      );
      if (s.retry !== undefined) return retryOf(s.retry);
      for (const p of s.problems) {
        const key = JSON.stringify([
          note.file,
          p.statement === undefined ? p.problem : squash(p.statement),
        ]);
        if (!reportedSuperseded.has(key)) {
          reportedSuperseded.add(key);
          findings.push({
            file: note.file,
            line: 0,
            problem: p.problem,
            fix: p.fix,
          });
        }
      }
      superseded = superseded || s.problems.length > 0;
    }
    if (outcome.owner !== undefined) ownerReasons.push(outcome.owner);
    if (outcome.approved !== undefined && !superseded) {
      approved.push(outcome.approved);
    }
  }
  return {
    checked: true,
    findings,
    ownerReasons,
    approved,
    ...(awaitingFindings.length > 0
      ? {
        awaitingApproval: {
          issues: governing.awaitingApproval,
          findings: awaitingFindings,
        },
      }
      : {}),
  };
}
