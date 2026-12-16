/**
 * Detect an issue that a worker structurally cannot resolve because its fix is
 * a repository-admin action (Issue #53).
 *
 * `repo_settings_scanner.ts` files `BP-REPO-*` findings — ruleset review not
 * required, secret scanning off, default token read-write, … — whose suggested
 * fix is always "Repository admin action — the worker cannot change repository
 * settings." When a human bulk-triages such a finding to `work-on`, the worker
 * claims it, runs an agent that (correctly) changes nothing, and the completion
 * phase fails "no commits ahead". Because the claim releases as `no_pr`, the
 * still-`work-on` issue goes straight back into the pool: a permanent, futile
 * loop burning agent minutes every cycle for an issue no worker can close.
 *
 * This is the detection used up front in `issue_worker.ts` — recognise the
 * finding from its body before cloning the repo or running Claude — and the
 * repair that follows it: the worker applies the setting itself through
 * `repo_settings_harden.ts` and closes the finding, or records the refusal on
 * the normal `failed-once` ladder when its token cannot (Issue #4298). It never
 * hands the finding to a human.
 *
 * The repair is read-first (Issue #5727): a read-only plan, a read-only check
 * of the token's role, a lookup of the blocker the worker already recorded on
 * the finding, then the write, then a fresh read-only plan to verify it. A
 * refusal is diagnosed with read-only GETs into one precise, deduplicated
 * blocker record, and the identical write is never repeated until the planned
 * write, diagnosed reads or the token's role changes, or the record is
 * {@link ADMIN_REPAIR_BLOCKER_RECHECK_DAYS} days old.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import { roleFromPermissions } from "./collaborator_permissions.ts";
import { RULESET_CAPABLE } from "./worker_token_privilege_scanner.ts";
import { escapeRegExp } from "./regexp_escape.ts";
import { REPO_ADMIN_ACTION } from "./repo_settings_scanner.ts";
import { classifyGitHubError, GitHubErrorCategory } from "./github_errors.ts";
import { explainRulesetFailure } from "./ruleset_failure.ts";
import {
  type HardenRepoOutcome,
  type HardenResult,
  type HardenStep,
  readRulesetSummaries,
  rulesetReadEndpoint,
  type RulesetSnapshot,
} from "./repo_settings_harden.ts";

/**
 * The `BP-REPO-*` finding-id marker every repo-settings finding body carries.
 * The single definition: the admin-only hand-off below and setup's close-out
 * of fixed findings (Issue #2629) both read it through
 * {@link parseRepoSettingsFindingId}.
 */
const REPO_SETTINGS_FINDING_MARKER =
  /<!--\s*finding-id:\s*(BP-REPO-[A-Z0-9-]+)\s*-->/i;

/**
 * Strip markdown that only *quotes* text rather than asserting it: inline
 * code spans, fenced code blocks and blockquotes. An issue that merely talks
 * about the scanner — e.g. "the scanner files `<!-- finding-id: ... -->` on
 * each finding" — quotes the marker or the admin-action prose inside one of
 * these constructs; a real scanner body carries the marker as a raw HTML
 * comment and the prose as plain text, so neither is removed (Issue #3295).
 *
 * Linear-time by construction: fences and blockquotes are recognised a line
 * at a time, and the inline-code-span strip below never scans past the next backtick.
 */
function stripQuotedMarkdown(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar !== null) {
      const closer = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      const closerRun = closer?.[1];
      if (
        closerRun && closerRun.charAt(0) === fenceChar &&
        closerRun.length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue; // drop every line while inside the fence, including closer
    }

    const opener = line.match(/^ {0,3}(`{3,}|~{3,})/);
    const openerRun = opener?.[1];
    if (openerRun) {
      fenceChar = openerRun.charAt(0);
      fenceLen = openerRun.length;
      continue; // drop the opening fence line itself
    }

    if (/^ {0,3}>/.test(line)) {
      continue; // drop blockquote lines
    }

    // `[^`]*` cannot cross a backtick, so each attempt scans no further than
    // the next backtick and the strip stays linear-time (Issue #3295); the
    // lookarounds pair whole backtick runs, as CommonMark does.
    // SIMPLE-ON-PURPOSE: code spans are matched within one line — upgrade when a scanner-quoting issue wraps the marker across lines inside one span.
    kept.push(
      line.replace(/(?<!`)(`+)(?!`)[^`]*\1(?!`)/g, ""),
    );
  }

  return kept.join("\n");
}

/**
 * The `BP-REPO-*` finding id an issue body's marker names (upper-cased, e.g.
 * `BP-REPO-DEFAULT-TOKEN-WRITE`), or `null` when the body carries no such
 * marker. Any other finding family — `BP-WORKER-*`, `BP-LINTER-*`, `SEC-*` —
 * is `null`: only repo-settings findings are parsed here. A marker quoted
 * only in a code span, code fence or blockquote is ignored, so setup's
 * close-out of fixed findings (Issue #2629) never closes an issue that
 * merely quotes a finding id (Issue #3295).
 */
export function parseRepoSettingsFindingId(issueBody: string): string | null {
  if (!issueBody) return null;
  const match = REPO_SETTINGS_FINDING_MARKER.exec(
    stripQuotedMarkdown(issueBody),
  );
  return match?.[1] ? match[1].toUpperCase() : null;
}

/**
 * The scanner's full suggested-fix sentence, lead-in included — a second,
 * independent signal in case the structural marker is ever absent (e.g. a body
 * a human re-typed). Derived from `REPO_ADMIN_ACTION` so the two cannot drift;
 * whitespace runs tolerate line wraps. A fragment quoted in prose or plain
 * quotes no longer counts (Issue #3360).
 */
const REPO_ADMIN_ACTION_PROSE = new RegExp(
  escapeRegExp(REPO_ADMIN_ACTION).replace(/ +/g, "\\s+"),
  "i",
);

/**
 * `BP-REPO-*` ids whose fix is ordinary repo work (committing a file), so the
 * worker can resolve them with a normal PR (Issue #3266). A finding in this
 * set is admin-only only when its body also carries the scanner's full
 * admin-action sentence.
 */
export const WORKER_FIXABLE_REPO_FINDINGS: ReadonlySet<string> = new Set([
  "BP-REPO-SECURITY-POLICY-MISSING",
]);

/**
 * True when the issue body identifies a repository-admin finding the worker
 * cannot action (a `BP-REPO-*` finding, or the scanner's full admin-action
 * sentence).
 * Either signal only counts when it appears as real body text: quoted inside
 * a code span, code fence or blockquote, it is ignored (Issue #3295). A
 * worker-fixable finding id (`WORKER_FIXABLE_REPO_FINDINGS`) is not admin-only
 * on its marker alone; the full admin-action sentence still makes it so.
 */
export function isAdminOnlyRepoSettingsIssue(issueBody: string): boolean {
  if (!issueBody) return false;
  const findingId = parseRepoSettingsFindingId(issueBody);
  const markerIsAdminOnly = findingId !== null &&
    !WORKER_FIXABLE_REPO_FINDINGS.has(findingId);
  return markerIsAdminOnly ||
    REPO_ADMIN_ACTION_PROSE.test(stripQuotedMarkdown(issueBody));
}

/**
 * The hardening step kind that fixes each `BP-REPO-*` finding the scanner
 * files. A finding id absent from this map has no automatic fix: setup never
 * closes it (Issue #2629), and the issue lane cannot apply it (Issue #4298).
 */
export const FINDING_STEP_KIND: Readonly<Record<string, HardenStep["kind"]>> = {
  "BP-REPO-DEFAULT-TOKEN-WRITE": "workflow-token",
  "BP-REPO-ACTIONS-MAY-APPROVE-PRS": "workflow-token",
  "BP-REPO-ACTIONS-ALLOW-ALL": "actions-allow-list",
  "BP-REPO-ACTIONS-ALLOW-LIST-INCOMPLETE": "actions-allow-list",
  "BP-REPO-SHA-PIN-NOT-ENFORCED": "sha-pinning-required",
  "BP-REPO-RULESET-NO-REVIEW": "default-branch-approval",
  "BP-REPO-SECRET-SCANNING-OFF": "secret-scanning",
  "BP-REPO-PUSH-PROTECTION-OFF": "secret-scanning",
  "BP-REPO-PVR-OFF": "private-vulnerability-reporting",
};

/**
 * A repository-admin finding with no automatic fix mapped (Issue #4442).
 *
 * A worker defect: the finding is missing from `FINDING_STEP_KIND`, so the run
 * stays a `worker-crash`.
 */
export class NoAutomaticFixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoAutomaticFixError";
  }
}

/**
 * A repository-admin setting the repository or the worker's token refused
 * (Issue #4442): every result that kept the setting from applying is a
 * {@link isRepoRefusal} refusal. Only this error is classed `repo-config`;
 * any other failure stays a `worker-crash`.
 */
export class RepoAdminRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoAdminRefusalError";
  }
}

/**
 * Whether one result that kept the setting from applying is a repository or
 * token refusal rather than a worker fault (Issue #4442).
 *
 * A refusal is a deliberate skip (the plan held the step, a dependency did not
 * apply, or the owner's own setup), a 403 or 404 from GitHub, an organisation
 * ruleset or a role the repository cannot lower. Everything else is the
 * worker's to fix and stays a `worker-crash`: `hardenRepo`'s catch-all for an
 * exception in its own planning code, a 422 for a body the worker built, a 5xx,
 * a rate limit or a local fault such as a temp-file write.
 */
export function isRepoRefusal(result: HardenResult): boolean {
  if (result.status === "skipped") return true;
  if (result.status !== "failed") return false;
  if (result.refusal !== undefined) return true;
  const category = classifyGitHubError(result.detail ?? "").category;
  return category === GitHubErrorCategory.Permission ||
    category === GitHubErrorCategory.NotFound;
}

/**
 * Why the worker cannot apply a repository-admin setting (Issue #5727).
 * Each kind is a precise, read-only-diagnosed cause, not a retry hint.
 */
export type AdminRepairBlockerKind =
  // read-only role check: the token's repo permission is below what the step needs; no write sent
  | "token-lacks-admin"
  // the ruleset is an organisation ruleset
  | "ruleset-inherited"
  // a detail read is NotFound and a fresh complete list confirms the id is absent
  | "stale-ruleset-id"
  // GitHub explicitly identifies a plan limitation; 403/404 alone is not evidence
  | "rulesets-unsupported"
  // creation was refused and a fresh complete list confirms no rulesets exist
  | "ruleset-missing"
  // the read-only plan itself was refused (a surface read failed 403/404, or the
  // finding's own step was held), or verification could not observe the setting
  | "read-refused"
  // any other repository or token refusal
  | "write-refused";

const BLOCKER_KINDS: readonly AdminRepairBlockerKind[] = [
  "token-lacks-admin",
  "ruleset-inherited",
  "stale-ruleset-id",
  "rulesets-unsupported",
  "ruleset-missing",
  "read-refused",
  "write-refused",
];

/**
 * How long a recorded blocker suppresses the identical write. The fingerprint
 * covers the finding, token role and planned writes or diagnosed reads, so a
 * change the plan cannot see (rulesets becoming available on the plan, an
 * organisation ruleset removed) is rechecked with one write at most weekly.
 */
export const ADMIN_REPAIR_BLOCKER_RECHECK_DAYS = 7;

/** Whether a recorded admin-repair blocker posted at `createdAt` is still inside the recheck window at `nowMs`; an undated or unparseable record is not (Issue #5972 moved this from issue_worker.ts). */
export function adminRepairBlockerIsCurrent(
  createdAt: string | undefined,
  nowMs: number,
): boolean {
  const postedAt = Date.parse(createdAt ?? "");
  if (Number.isNaN(postedAt)) return false;
  return nowMs - postedAt <= ADMIN_REPAIR_BLOCKER_RECHECK_DAYS * 86_400_000;
}

/** A diagnosed reason the worker cannot apply a finding's setting. */
export interface AdminRepairBlocker {
  kind: AdminRepairBlockerKind;
  findingId: string;
  detail: string;
  /** SHA-256 hex of the finding, token role and planned writes or diagnosed reads. */
  fingerprint: string;
}

/**
 * A diagnosed blocker (Issue #5727). `unchanged` is true when the worker had
 * already recorded this very blocker and sent no write this time.
 */
export class RepoAdminBlockedError extends RepoAdminRefusalError {
  constructor(
    readonly blocker: AdminRepairBlocker,
    readonly unchanged: boolean,
  ) {
    super(`${blocker.kind}: ${blocker.detail}`);
    this.name = "RepoAdminBlockedError";
  }
}

/** The part of a blocker the worker reads back from its own comment. */
export interface RecordedAdminRepairBlocker {
  fingerprint: string;
  kind: AdminRepairBlockerKind;
}

/** Seams for {@link repairAdminOnlyFinding}. */
export interface AdminRepairDeps {
  /** Runs hardenRepo for these kinds; `apply: false` is a read-only plan. */
  harden: (
    repo: string,
    kinds: readonly HardenStep["kind"][],
    apply: boolean,
  ) => Promise<HardenRepoOutcome>;
  /** Read-only `gh api` GET of a full endpoint (e.g. `repos/o/r`): parsed JSON, or an error whose message is gh's error text. */
  readGitHub: (endpoint: string) => Promise<Result<unknown>>;
  /** Blockers this worker already recorded on the finding issue. */
  knownBlockers: readonly RecordedAdminRepairBlocker[];
}

/**
 * The first line of the blocker comment. Non-overlapping pieces: fixed text,
 * 64 hex digits, a quoted word and a fixed closer, so matching is linear.
 */
const BLOCKER_MARKER_LINE =
  /^<!-- vibe-admin-repair-blocker fingerprint="([0-9a-f]{64})" kind="([a-z-]+)" -->$/;

/** The comment that records a blocker once on the finding issue. */
export function adminRepairBlockerComment(
  blocker: AdminRepairBlocker,
): string {
  return `<!-- vibe-admin-repair-blocker fingerprint="${blocker.fingerprint}" kind="${blocker.kind}" -->\n` +
    `## Repository-admin setting blocked\n\n` +
    `- Finding: ${blocker.findingId}\n` +
    `- Blocker: ${blocker.kind}\n` +
    `- Detail: ${blocker.detail}\n\n` +
    `The worker will not repeat this write until the planned write, diagnosed read evidence or the token's role changes (it re-plans read-only on each claim) or this record is ${ADMIN_REPAIR_BLOCKER_RECHECK_DAYS} days old. A newly diagnosed blocker still steps the failed-once ladder.`;
}

/**
 * Read a recorded blocker from a comment body. The marker counts only as the
 * exact first line, so prose or a code span that quotes it records nothing.
 */
export function parseAdminRepairBlocker(
  body: string,
): RecordedAdminRepairBlocker | null {
  const firstLine = body.split(/\r?\n/, 1)[0] ?? "";
  const match = BLOCKER_MARKER_LINE.exec(firstLine);
  const fingerprint = match?.[1];
  const kind = BLOCKER_KINDS.find((k) => k === match?.[2]);
  if (!fingerprint || !kind) return null;
  return { fingerprint, kind };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function refusalMessage(
  findingId: string,
  refused: readonly HardenResult[],
): string {
  return `could not apply ${findingId}: ` +
    refused.map((r) =>
      `${r.step.kind}: ${r.step.title}${
        r.request ? ` (${r.request.method} ${r.request.endpoint})` : ""
      }${r.detail ? ` — ${r.detail}` : ""}`
    ).join("; ");
}

/** Diagnose planning and write refusals from the same read-only evidence. */
async function diagnoseRefusal(
  repo: string,
  refusal: HardenResult,
  deps: AdminRepairDeps,
  planning = false,
): Promise<{ kind: AdminRepairBlockerKind; note: string }> {
  const endpoint = refusal.request?.endpoint ??
    (refusal.step.endpoint.startsWith("repos/") ||
        refusal.step.endpoint.startsWith("orgs/")
      ? refusal.step.endpoint
      : `repos/${repo}/${refusal.step.endpoint}`);
  const readOnly = planning || refusal.request?.method === "GET" ||
    refusal.step.endpoint.startsWith("repos/");
  const fallback = refusal.refusal === "organisation-ruleset"
    ? "ruleset-inherited"
    : readOnly
    ? "read-refused"
    : "write-refused";
  const relative = endpoint.startsWith(`repos/${repo}/`)
    ? endpoint.slice(`repos/${repo}/`.length)
    : endpoint;
  const inherited = async (ruleset: RulesetSnapshot) => {
    const path = rulesetReadEndpoint(repo, ruleset);
    const read = await deps.readGitHub(path);
    return {
      kind: "ruleset-inherited" as const,
      note: `; inherited ruleset ${ruleset.id}; GET ${path}: ${
        read.ok
          ? "readable — change it at the organisation"
          : read.error.message
      }`,
    };
  };
  if (
    endpoint.startsWith("orgs/")
  ) {
    return {
      kind: "ruleset-inherited",
      note: `; inherited setting at ${endpoint}`,
    };
  }
  const idMatch = /^rulesets\/(\d+)$/.exec(relative);
  if (
    (relative === "rulesets" || idMatch) &&
    explainRulesetFailure({ repo, error: refusal.detail ?? "" }).kind ===
      "plan-required"
  ) {
    return {
      kind: "rulesets-unsupported",
      note: "; GitHub explicitly identified a rulesets plan limitation",
    };
  }
  if (idMatch) {
    const path = `repos/${repo}/rulesets/${idMatch[1]}`;
    const read = await deps.readGitHub(path);
    if (read.ok) {
      const ruleset = read.value as RulesetSnapshot | null;
      if (ruleset?.source_type && ruleset.source_type !== "Repository") {
        return await inherited({ ...ruleset, id: Number(idMatch[1]) });
      }
      return {
        kind: fallback,
        note:
          `; diagnosed by GET ${path}: a repository ruleset that reads fine`,
      };
    }
    const list = await readRulesetSummaries(repo, deps.readGitHub);
    if (list.ok) {
      const entry = list.value.find((r) => r.id === Number(idMatch[1]));
      if (entry?.source_type && entry.source_type !== "Repository") {
        return await inherited(entry);
      }
      if (
        !entry &&
        classifyGitHubError(read.error.message).category ===
          GitHubErrorCategory.NotFound
      ) {
        return {
          kind: "stale-ruleset-id",
          note:
            `; diagnosed by GET ${path}: ${read.error.message}; a fresh complete rulesets list no longer contains ${
              idMatch[1]
            }`,
        };
      }
    }
    return {
      kind: fallback,
      note: `; GET ${path}: ${read.error.message}; ${
        list.ok
          ? "the fresh list still contains this id; access or availability is unknown"
          : `rulesets list unreadable: ${list.error.message}; access or availability is unknown`
      }`,
    };
  }
  if (relative === "rulesets") {
    const path = `repos/${repo}/rulesets`;
    const list = await readRulesetSummaries(repo, deps.readGitHub);
    if (!list.ok) {
      // 403/404 alone cannot distinguish plan support from token visibility.
      const unsupported =
        explainRulesetFailure({ repo, error: list.error.message }).kind ===
          "plan-required";
      return {
        kind: unsupported ? "rulesets-unsupported" : fallback,
        note:
          `; GET ${path}: ${list.error.message}; access or availability is unknown`,
      };
    }
    return {
      kind: list.value.length === 0 && !readOnly ? "ruleset-missing" : fallback,
      note:
        `; diagnosed by GET ${path}: ${list.value.length} rulesets observed`,
    };
  }
  return { kind: fallback, note: "" };
}

/**
 * Read the worker token's role on `repo` read-only (Issue #5727). A payload
 * that maps to no known role fails closed as the lowest role, `read`.
 */
async function readTokenRole(
  repo: string,
  deps: AdminRepairDeps,
): Promise<Result<{ role: string; mappedRole: string | null }>> {
  const repoRead = await deps.readGitHub(`repos/${repo}`);
  if (!repoRead.ok) {
    return {
      ok: false,
      error: new Error(
        `could not read the worker token's permission on ${repo}: ${repoRead.error.message}`,
      ),
    };
  }
  const permissions = (repoRead.value as { permissions?: unknown } | null)
    ?.permissions;
  if (
    typeof permissions !== "object" || permissions === null ||
    Array.isArray(permissions)
  ) {
    return {
      ok: false,
      error: new Error(
        `could not read the worker token's permission on ${repo}: the repository payload carried no permissions`,
      ),
    };
  }
  const mappedRole = roleFromPermissions(
    permissions as Record<string, unknown>,
  );
  return { ok: true, value: { role: mappedRole ?? "read", mappedRole } };
}

/** The blocker the worker already recorded with `fingerprint`, as unchanged. */
function unchangedBlocker(
  findingId: string,
  fingerprint: string,
  deps: AdminRepairDeps,
): RepoAdminBlockedError | null {
  const known = deps.knownBlockers.find((b) => b.fingerprint === fingerprint);
  return known
    ? new RepoAdminBlockedError({
      kind: known.kind,
      findingId,
      detail: "unchanged since the worker recorded it — no write sent",
      fingerprint,
    }, true)
    : null;
}

/**
 * A read-only plan the repository or token refused (Issue #5727): every
 * refused result is an {@link isRepoRefusal} refusal, so missing authority
 * shows up before any write. It is recorded as one blocker, fingerprinted over
 * the finding, the token's role and the refused reads, so an unchanged refusal
 * is skipped rather than re-planned into the same failure. A token below the
 * needed role is `token-lacks-admin`; ruleset evidence can identify inheritance,
 * a vanished id or explicit plan limitations. Ambiguous access stays refused.
 */
async function planRefusalBlocker(
  repo: string,
  findingId: string,
  capable: readonly string[],
  refused: readonly HardenResult[],
  message: string,
  deps: AdminRepairDeps,
  afterWrite = false,
): Promise<RepoAdminBlockedError> {
  const roleRead = await readTokenRole(repo, deps);
  const role = roleRead.ok ? roleRead.value.role : "unreadable";
  const diagnoses = await Promise.all(
    refused.map((r) => diagnoseRefusal(repo, r, deps, true)),
  );
  const fingerprint = await sha256Hex(JSON.stringify({
    findingId,
    role,
    diagnoses,
    refused: refused.map((r) => [
      r.status,
      r.step.method,
      r.step.endpoint,
      r.refusal ?? "",
      r.detail ?? "",
    ]),
  }));
  const known = unchangedBlocker(findingId, fingerprint, deps);
  if (known && !afterWrite) return known;
  const roleNote = roleRead.ok
    ? `the worker's token has the ${role} permission on ${repo}`
    : roleRead.error.message;
  const lacksRole = roleRead.ok && !capable.includes(role);
  return new RepoAdminBlockedError({
    kind: diagnoses.find((d) => d.kind === "ruleset-inherited")?.kind ??
      (lacksRole
        ? "token-lacks-admin"
        : diagnoses.find((d) => d.kind === "rulesets-unsupported")?.kind ??
          diagnoses[0]?.kind ?? "read-refused"),
    findingId,
    detail: `the read-only plan was refused — ${message}${
      diagnoses.map((d) => d.note).join("")
    }; ${roleNote}${
      lacksRole ? `; ${findingId} needs ${capable.join(" or ")}` : ""
    }. ${afterWrite ? "The write was not verified." : "No write was sent."}`,
    fingerprint,
  }, false);
}

/**
 * Apply the setting a repository-admin finding asks for (Issue #4298), read
 * first (Issue #5727): read-only plan, capability check, dedup, write, verify.
 *
 * 1. A read-only plan. Nothing to change means the setting already holds. A
 *    refused plan is a deduplicated blocker ({@link planRefusalBlocker}) and
 *    no write is sent.
 * 2. A read-only check of the token's permission on the repository. A role
 *    below what the step needs is a `token-lacks-admin` blocker and no write
 *    is sent.
 * 3. A fingerprint of the finding, the role and the planned writes. When the
 *    worker already recorded a blocker with it, nothing changed since, so no
 *    write is sent ({@link RepoAdminBlockedError} with `unchanged`).
 * 4. The write. A refusal is diagnosed with read-only GETs into a precise
 *    {@link AdminRepairBlocker} for the caller to record once.
 * 5. A fresh read-only plan confirms nothing is left to change.
 *
 * Only the finding's own steps are run, so fixing one finding never rewrites
 * an unrelated setting. Success returns the applied steps for the closing
 * comment. A failure whose every refused result is a {@link isRepoRefusal}
 * refusal is a {@link RepoAdminBlockedError}; an unmapped finding is a
 * {@link NoAutomaticFixError}; any other failure, such as a fault in the
 * hardener itself, is a plain `Error` and stays a worker defect (Issue #4442).
 */
export async function repairAdminOnlyFinding(
  repo: string,
  issueBody: string,
  deps: AdminRepairDeps,
): Promise<Result<string>> {
  const findingId = parseRepoSettingsFindingId(issueBody);
  const kind = findingId ? FINDING_STEP_KIND[findingId] : undefined;
  if (!findingId || !kind) {
    return {
      ok: false,
      error: new NoAutomaticFixError(
        `no automatic fix is mapped for ${
          findingId ?? "this repository-admin finding"
        } — add it to FINDING_STEP_KIND in admin_only_finding.ts`,
      ),
    };
  }
  const kinds = [kind];
  // A failure on any surface means the plan may have been built blind, so
  // "nothing to do" cannot be trusted; a skip of the finding's own step means
  // the setting was not written.
  const refusedOf = (outcome: HardenRepoOutcome): HardenResult[] =>
    outcome.results.filter((r) =>
      r.status === "failed" ||
      (r.status === "skipped" && kinds.includes(r.step.kind))
    );
  const refusalError = (refused: readonly HardenResult[]): Error => {
    const message = refusalMessage(findingId, refused);
    return refused.every(isRepoRefusal)
      ? new RepoAdminRefusalError(message)
      : new Error(message);
  };

  const capable: readonly string[] = kind === "default-branch-approval"
    ? RULESET_CAPABLE
    : ["admin"];

  const unverified = async (afterWrite: boolean): Promise<Result<string>> => {
    const fingerprint = await sha256Hex(
      JSON.stringify([findingId, "unverified", afterWrite]),
    );
    const detail = `The ${kind} read ${
      afterWrite ? "after the write" : "before repair"
    } did not confirm the required setting for ${findingId}.`;
    return {
      ok: false,
      error: (!afterWrite && unchangedBlocker(findingId, fingerprint, deps)) ||
        new RepoAdminBlockedError({
          kind: "read-refused",
          findingId,
          fingerprint,
          detail,
        }, false),
    };
  };
  const plan = await deps.harden(repo, kinds, false);
  const planRefused = refusedOf(plan);
  if (planRefused.length > 0) {
    const error = refusalError(planRefused);
    if (!(error instanceof RepoAdminRefusalError)) {
      return { ok: false, error };
    }
    return {
      ok: false,
      error: await planRefusalBlocker(
        repo,
        findingId,
        capable,
        planRefused,
        error.message,
        deps,
      ),
    };
  }
  const planned = plan.results.filter((r) =>
    kinds.includes(r.step.kind) && r.status === "planned"
  );
  if (planned.length === 0) {
    if (!plan.verifiedFindings?.includes(findingId)) {
      return await unverified(false);
    }
    return {
      ok: true,
      value:
        `The setting ${findingId} reports already holds — confirmed by reading the current setting.`,
    };
  }

  const roleRead = await readTokenRole(repo, deps);
  if (!roleRead.ok) {
    const category = classifyGitHubError(roleRead.error.message).category;
    if (
      category !== GitHubErrorCategory.Permission &&
      category !== GitHubErrorCategory.NotFound
    ) return roleRead;
    const fingerprint = await sha256Hex(
      JSON.stringify({
        findingId,
        role: "unreadable",
        steps: planned.map((
          r,
        ) => [r.step.method, r.step.endpoint, r.step.body ?? ""]),
      }),
    );
    return {
      ok: false,
      error: unchangedBlocker(findingId, fingerprint, deps) ??
        new RepoAdminBlockedError({
          kind: "read-refused",
          findingId,
          fingerprint,
          detail: roleRead.error.message + ". No write was sent.",
        }, false),
    };
  }
  const { role, mappedRole } = roleRead.value;

  const fingerprint = await sha256Hex(JSON.stringify({
    findingId,
    role,
    steps: planned.map((
      r,
    ) => [r.step.method, r.step.endpoint, r.step.body ?? ""]),
  }));
  const known = unchangedBlocker(findingId, fingerprint, deps);
  if (known) return { ok: false, error: known };

  if (!capable.includes(role)) {
    const needed = capable.join(" or ");
    return {
      ok: false,
      error: new RepoAdminBlockedError({
        kind: "token-lacks-admin",
        findingId,
        detail: `the worker's token ${
          mappedRole === null
            ? "permissions payload mapped to no known role (treated as read)"
            : `has the ${role} permission`
        } on ${repo}; ${findingId} needs ${needed} for: ${
          planned.map((r) => r.step.title).join("; ")
        }. No write was sent.`,
        fingerprint,
      }, false),
    };
  }

  const applied = await deps.harden(repo, kinds, true);
  const appliedRefused = refusedOf(applied);
  if (appliedRefused.length > 0) {
    const error = refusalError(appliedRefused);
    if (!(error instanceof RepoAdminRefusalError)) {
      return { ok: false, error };
    }
    const first = appliedRefused.find((r) => kinds.includes(r.step.kind)) ??
      appliedRefused[0]!;
    const diagnosis = await diagnoseRefusal(repo, first, deps);
    return {
      ok: false,
      error: new RepoAdminBlockedError({
        kind: diagnosis.kind,
        findingId,
        detail: error.message + diagnosis.note,
        fingerprint,
      }, false),
    };
  }

  const verify = await deps.harden(repo, kinds, false);
  const left = verify.results.filter((r) =>
    r.status === "failed" ||
    (kinds.includes(r.step.kind) &&
      (r.status === "planned" || r.status === "skipped"))
  );
  if (left.length > 0) {
    if (left.every((r) => r.status !== "planned" && isRepoRefusal(r))) {
      return {
        ok: false,
        error: await planRefusalBlocker(
          repo,
          findingId,
          capable,
          left,
          refusalMessage(findingId, left),
          deps,
          true,
        ),
      };
    }
    return {
      ok: false,
      error: new Error(
        `applied ${findingId} but a fresh read-only plan still finds: ${
          left.map((r) =>
            `[${r.status}] ${r.step.title}${r.detail ? ` — ${r.detail}` : ""}`
          ).join("; ")
        }`,
      ),
    };
  }
  if (!verify.verifiedFindings?.includes(findingId)) {
    return await unverified(true);
  }
  const appliedLines = applied.results.filter((r) =>
    kinds.includes(r.step.kind)
  );
  return {
    ok: true,
    value: appliedLines.map((r) => `- [${r.status}] ${r.step.title}`).join(
      "\n",
    ) + "\n\nVerified by a fresh read-only plan: nothing left to change.",
  };
}
