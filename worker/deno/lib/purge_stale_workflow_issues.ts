/**
 * Purge stale false-positive workflow-sync issues.
 *
 * Re-audits a repo and closes any open issue carrying a
 * `<!-- vibe-coder:workflow-sync:... -->` deduplication tag whose
 * underlying workflow is present, is public-only on a private repo, or
 * lacks its required root-project marker. Other partial or missing requests
 * remain open.
 *
 * Issue #1582: Add command to close stale false-positive workflow-sync
 * partial-match issues.
 *
 * The deduplication tag formats are defined in
 * `worker/deno/setup/workflow_sync.ts`:
 *   - `<!-- vibe-coder:workflow-sync:<specId> -->` for missing-workflow issues
 *   - `<!-- vibe-coder:workflow-sync:partial:<specId> -->` for partial-match issues
 *
 * **The tag is not evidence the fleet filed the issue.** The search is
 * `"<!-- vibe-coder:workflow-sync:" in:body`, and on a public repository a
 * body is text anyone who can open an issue may write. What this module
 * does with a match is `gh issue close`, with `dryRun` off by default — so
 * an unverified match is untrusted content driving a destructive write on
 * somebody else's issue. Every match is therefore author-verified against
 * the fleet identity (`alert_dedup_authors.ts`) before it can be closed.
 *
 * **The fail direction is "close nothing".** Where the alerting dedups
 * fail towards raising a duplicate — noise a human clears in a moment —
 * this one fails towards leaving a stale issue open. A stale issue is
 * tidied on the next pass once the fleet identity is configured; an issue
 * closed by mistake is the one outcome nobody can undo from here.
 *
 * The `enhancement` label the sync tries to apply is deliberately **not**
 * used as a second scope. It is generic, target repositories relabel these
 * issues (the VibeCoder copy carries `work-on` instead), and
 * `createWorkflowIssue` falls back to filing without any label when the
 * label does not exist — so a label requirement would silently stop the
 * purge working rather than narrow it. Authorship is the scope that holds.
 */

import type { Result } from "../types.ts";
import {
  ALERT_DEDUP_JSON_FIELDS,
  type AlertDedupAuthorOptions,
  type AlertDedupRow,
  parseIssueViewCommentRows,
  selectFleetAuthoredComments,
  selectFleetAuthoredMatches,
} from "./alert_dedup_authors.ts";
import {
  detectRepoLanguages,
  type LanguageDetectorOptions,
  type RepoLanguages,
} from "./language_detector.ts";
import { getRepoVisibility, type RepoVisibility } from "./repo_visibility.ts";
import {
  auditRepoWorkflows,
  type WorkflowAuditOptions,
  type WorkflowAuditResult,
} from "./workflow_auditor.ts";
import { WORKFLOW_SPECS } from "./workflow_definitions.ts";
import { spawnGh } from "./gh_spawn.ts";
import { runGitArgv } from "./git_timeout.ts";
import {
  DIRECT_COMMAND_TIMEOUT_MS,
  runDirectCommand,
} from "./subprocess_timeout.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Output from a shell command. */
export interface CommandOutput {
  success: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Options for the purge operation.
 *
 * Extends {@link AlertDedupAuthorOptions}, so `fleetAuthors` (tests) or the
 * configured fleet identity (production) decides whose workflow-sync tag
 * may drive a close.
 */
export interface PurgeOptions extends AlertDedupAuthorOptions {
  /** Override for command execution (testing). */
  runCommand?: (cmd: string[]) => Promise<CommandOutput>;
  /** Custom gh config directory (from .config.json gh_config_dir). */
  ghConfigDir?: string;
  /** When true, report what would be closed without invoking gh issue close. */
  dryRun?: boolean;
  /** Sink for the author-verification diagnostics. Defaults to `console.warn`. */
  log?: (message: string) => void;
}

/** Issue kind, derived from the deduplication tag. */
export type IssueTagKind = "missing" | "partial";

/** Information about a candidate issue carrying a workflow-sync tag. */
export interface CandidateIssue {
  number: number;
  specId: string;
  kind: IssueTagKind;
}

/** Result of purging a single repo. */
export interface PurgeResult {
  repo: string;
  /** Issues that were (or would be, in dry-run) closed because the spec is now present. */
  closed: CandidateIssue[];
  /** Issues left open because the spec is still partial or missing. */
  kept: CandidateIssue[];
  /**
   * Issues that were (or would be, in dry-run) closed because the underlying
   * spec is not applicable to this repository — for example, a `public-only`
   * spec on a private repo or a root-project template without its marker.
   */
  notApplicable: CandidateIssue[];
  /** Issues that could not be checked or closed. */
  failures: CandidateIssue[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Default command runner using Deno.Command with optional gh config.
 *
 * Issue #3703: a `gh` command is delegated to the shared chokepoint so the
 * issue-close mutation is allowlist-checked and journalled; any other binary
 * is spawned directly.
 */
function createDefaultRunCommand(
  ghConfigDir?: string,
): (cmd: string[]) => Promise<CommandOutput> {
  const extraEnv = ghConfigDir ? { GH_CONFIG_DIR: ghConfigDir } : undefined;
  return async (cmd: string[]): Promise<CommandOutput> => {
    // Issue #1553: a `git` argv is delegated too, so a caller handing this
    // generic runner one keeps the timeout, the journal and the work-volume
    // detector rather than losing all three to a direct spawn.
    if (cmd[0] === "git") {
      return await runGitArgv(cmd, extraEnv ? { env: extraEnv } : {});
    }
    if (cmd[0] === "gh") {
      const result = await spawnGh(
        cmd.slice(1),
        extraEnv ? { env: extraEnv } : {},
      );
      return {
        success: result.success,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      };
    }
    return await runDirectCommand(
      cmd,
      DIRECT_COMMAND_TIMEOUT_MS,
      extraEnv ? { ...Deno.env.toObject(), ...extraEnv } : undefined,
    );
  };
}

/**
 * Tag prefix used to discover all workflow-sync issues in a repo.
 *
 * Matches both `<!-- vibe-coder:workflow-sync:<specId> -->` and
 * `<!-- vibe-coder:workflow-sync:partial:<specId> -->`.
 */
const TAG_SEARCH_PREFIX = "<!-- vibe-coder:workflow-sync:";

/**
 * Extract the spec ID and kind (partial vs missing) from an issue body.
 *
 * Partial tags are checked first because they share the missing-tag prefix
 * but are strictly more specific.
 *
 * @returns `{ specId, kind }` if a tag is found, otherwise `null`.
 */
export function extractSpecIdFromIssueBody(
  body: string,
): { specId: string; kind: IssueTagKind } | null {
  const partial = body.match(
    /<!--\s*vibe-coder:workflow-sync:partial:([^\s>]+)\s*-->/,
  );
  if (partial) return { specId: partial[1]!, kind: "partial" };

  const missing = body.match(
    /<!--\s*vibe-coder:workflow-sync:([^\s>]+)\s*-->/,
  );
  if (missing) return { specId: missing[1]!, kind: "missing" };

  return null;
}

/** One tag-matching issue, with the author that makes the match verifiable. */
interface PurgeCandidateRow extends AlertDedupRow {
  body: string;
}

/**
 * Fetch open workflow-sync issues from a repo via `gh issue list`.
 *
 * Requests the author alongside the body: a tag match that cannot be
 * attributed is not a candidate for closing.
 */
async function listWorkflowSyncIssues(
  repo: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
): Promise<Result<PurgeCandidateRow[], string>> {
  const result = await runner([
    "gh",
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--search",
    `"${TAG_SEARCH_PREFIX}" in:body`,
    "--json",
    ALERT_DEDUP_JSON_FIELDS,
    "--limit",
    "200",
  ]);

  if (!result.success) {
    return {
      ok: false,
      error: `gh issue list failed for ${repo}: ${
        result.stderr || "unknown error"
      }`,
    };
  }

  try {
    const parsed = JSON.parse(result.stdout) as PurgeCandidateRow[];
    return { ok: true, value: parsed };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Failed to parse gh issue list output: ${message}`,
    };
  }
}

/** Reason used when building a closing comment. */
export type CloseReason =
  | "now-present"
  | "not-applicable"
  | "missing-root-project";

/** Idempotency marker embedded in the not-applicable closing comment. */
function notApplicableMarker(specId: string): string {
  return `<!-- vibe-coder:purge-not-applicable:${specId} -->`;
}

/** Phrase unique to the private-repo not-applicable closing comment. */
export const PRIVATE_REPO_CLOSURE_PHRASE =
  "is not applicable to this repository";

/** Phrase unique to the missing-root-project closing comment. */
export const MISSING_ROOT_CLOSURE_PHRASE =
  "requires a root project marker that is absent";

/**
 * Phrase unique to the now-present closing comment. Comments posted before
 * Issue #6567 carry no hidden marker, so the phrase is what identifies them.
 */
export const NOW_PRESENT_CLOSURE_PHRASE =
  "this issue is no longer applicable under the updated workflow detection logic";

/** Whether a fleet-authored comment on the issue satisfies `isClosure`. */
async function hasFleetClosureComment(
  repo: string,
  number: number,
  isClosure: (body: string) => boolean,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  options: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<boolean> {
  const view = await runner([
    "gh",
    "issue",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "comments",
  ]);
  if (!view.success) {
    throw new Error(`Could not read comments on #${number}: ${view.stderr}`);
  }
  const parsed: unknown = JSON.parse(view.stdout);
  if (
    !parsed || typeof parsed !== "object" ||
    !Array.isArray((parsed as Record<string, unknown>).comments)
  ) {
    throw new Error(`Missing comments on #${number}`);
  }
  const comments = parseIssueViewCommentRows(
    (parsed as Record<string, unknown>).comments,
  )
    .filter((comment) => isClosure(comment.body));
  return (await selectFleetAuthoredComments(
    comments,
    `workflow-sync ${repo} #${number}`,
    options,
    log,
  )).length > 0;
}

/** An applicability closure: the spec's marker beside one of `phrases`. */
function isApplicabilityClosureBody(
  body: string,
  specId: string,
  phrases: string[],
): boolean {
  return body.includes(notApplicableMarker(specId)) &&
    phrases.some((phrase) => body.includes(phrase));
}

/**
 * Verify whether a fleet closure retired this request for any applicability
 * reason: a missing root marker, or a public-only spec on a private repo
 * (Issue #4887). Workflow-sync stops counting such a closed request as a
 * filing dedup hit, so it can be re-filed once the spec applies again.
 */
export function hasApplicabilityClosure(
  repo: string,
  number: number,
  specId: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  options: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<boolean> {
  return hasFleetClosureComment(
    repo,
    number,
    (body) =>
      isApplicabilityClosureBody(body, specId, [
        MISSING_ROOT_CLOSURE_PHRASE,
        PRIVATE_REPO_CLOSURE_PHRASE,
      ]),
    runner,
    options,
    log,
  );
}

/**
 * Whether the fleet has already closed this request automatically, for any
 * reason. An OPEN request with such a comment was reopened by someone, and no
 * automatic close may undo that (Issue #6567).
 *
 * @throws when the comments cannot be read.
 */
function wasClosedAutomatically(
  repo: string,
  number: number,
  specId: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  options: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<boolean> {
  return hasFleetClosureComment(
    repo,
    number,
    (body) =>
      body.includes(NOW_PRESENT_CLOSURE_PHRASE) ||
      isApplicabilityClosureBody(body, specId, [
        MISSING_ROOT_CLOSURE_PHRASE,
        PRIVATE_REPO_CLOSURE_PHRASE,
      ]),
    runner,
    options,
    log,
  );
}

/** Build the closing comment posted on a stale workflow-sync issue. */
export function buildClosingComment(
  candidate: CandidateIssue,
  reason: CloseReason,
  closedBy = "purge-stale-workflow-issues",
): string {
  if (reason === "not-applicable") {
    return `Closing automatically: the \`${candidate.specId}\` workflow is not applicable to this repository — it requires features (such as GitHub Advanced Security for \`dependency-review\`) that are unavailable on private repos. See issue #1750 for context.

${notApplicableMarker(candidate.specId)}

*Closed by \`purge-stale-workflow-issues\` (Issue #1755).*`;
  }
  if (reason === "missing-root-project") {
    return `Closing automatically: the \`${candidate.specId}\` workflow template requires a root project marker that is absent. Nested source files do not make this root-project workflow applicable. No workflow files were changed.

${notApplicableMarker(candidate.specId)}

*Closed by \`${closedBy}\` (Issue #4693).*`;
  }

  const detectionReason = candidate.kind === "partial"
    ? `Re-audit detected a valid implementation of \`${candidate.specId}\` that the original detector flagged as a partial match.`
    : `Re-audit detected the \`${candidate.specId}\` workflow is now present.`;
  return `${detectionReason}

Closing automatically: ${NOW_PRESENT_CLOSURE_PHRASE}. See umbrella issue #1577 for context.

*Closed by \`purge-stale-workflow-issues\` (Issue #1582).*`;
}

/** Reconcile trusted generated issues excluded by root-project applicability. */
export async function reconcileInapplicableWorkflowIssues(
  repo: string,
  specIds: string[],
  options: PurgeOptions & { closedBy?: "setup workflow-sync" } = {},
): Promise<
  Result<{
    closed: CandidateIssue[];
    failures: CandidateIssue[];
    failureReasons: string[];
  }, string>
> {
  if (specIds.length === 0) {
    return {
      ok: true,
      value: { closed: [], failures: [], failureReasons: [] },
    };
  }
  const runner = options.runCommand ??
    createDefaultRunCommand(options.ghConfigDir);
  const log = options.log ?? ((message: string) => console.warn(message));
  const listed = await listWorkflowSyncIssues(repo, runner);
  if (!listed.ok) return listed;

  const known = new Set(specIds);
  const tagged = listed.value.filter((issue) => {
    const tag = extractSpecIdFromIssueBody(issue.body);
    return tag !== null && known.has(tag.specId);
  });
  const trusted = await selectFleetAuthoredMatches(
    tagged,
    `workflow-sync applicability ${repo}`,
    options,
    log,
    "no issue is closed — an unverifiable workflow-sync tag must not drive a destructive write",
  );
  const closed: CandidateIssue[] = [];
  const failures: CandidateIssue[] = [];
  const failureReasons: string[] = [];
  for (const issue of trusted) {
    // The tagged filter already proved this is a known, parseable request.
    const tag = extractSpecIdFromIssueBody(issue.body)!;
    const candidate = {
      number: issue.number,
      specId: tag.specId,
      kind: tag.kind,
    };
    try {
      if (
        await wasClosedAutomatically(
          repo,
          issue.number,
          tag.specId,
          runner,
          options,
          log,
        )
      ) {
        log(`Skipping reopened workflow request #${issue.number} in ${repo}`);
        continue;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Skipping workflow request #${issue.number} in ${repo}: ${reason}`);
      failures.push(candidate);
      failureReasons.push(
        `#${candidate.number} ${candidate.specId}: ${reason}`,
      );
      continue;
    }
    if (options.dryRun) {
      closed.push(candidate);
    } else {
      const outcome = await closeIssue(
        repo,
        candidate,
        "missing-root-project",
        runner,
        options.closedBy,
      );
      if (outcome.success) closed.push(candidate);
      else {
        failures.push(candidate);
        failureReasons.push(
          `#${candidate.number} ${candidate.specId}: ${outcome.error}`,
        );
      }
    }
  }
  return { ok: true, value: { closed, failures, failureReasons } };
}

/** Where one automatic close ended up. */
type CloseOutcome =
  | { state: "closed" }
  | { state: "reopened" }
  | { state: "failed"; error: string };

/**
 * Close a request unless it was reopened after an earlier automatic close. An
 * unreadable comment list is a failure, never permission to close.
 */
async function closeUnlessReopened(
  repo: string,
  candidate: CandidateIssue,
  reason: CloseReason,
  options: PurgeOptions,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  log: (message: string) => void,
): Promise<CloseOutcome> {
  try {
    if (
      await wasClosedAutomatically(
        repo,
        candidate.number,
        candidate.specId,
        runner,
        options,
        log,
      )
    ) {
      log(`Skipping reopened workflow request #${candidate.number} in ${repo}`);
      return { state: "reopened" };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(
      `Skipping workflow request #${candidate.number} in ${repo}: ${message}`,
    );
    return { state: "failed", error: message };
  }
  if (options.dryRun) return { state: "closed" };
  const outcome = await closeIssue(repo, candidate, reason, runner);
  return outcome.success
    ? { state: "closed" }
    : { state: "failed", error: outcome.error };
}

/** Close an issue with a comment via the gh CLI. */
async function closeIssue(
  repo: string,
  candidate: CandidateIssue,
  reason: CloseReason,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  closedBy?: "setup workflow-sync",
): Promise<{ success: boolean; error: string }> {
  const result = await runner([
    "gh",
    "issue",
    "close",
    String(candidate.number),
    "--repo",
    repo,
    "--comment",
    buildClosingComment(candidate, reason, closedBy),
  ]);
  return {
    success: result.success,
    error: result.success ? "" : result.stderr || "unknown error",
  };
}

/**
 * Build a set of spec IDs whose visibility scope is `public-only`.
 *
 * Used on private repos to identify candidate issues whose underlying spec
 * is not applicable and should be closed (Issue #1755).
 */
function buildPublicOnlySpecIds(): Set<string> {
  const ids = new Set<string>();
  for (const spec of WORKFLOW_SPECS) {
    if (spec.visibilityScope === "public-only") {
      ids.add(spec.id);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Purge stale false-positive workflow-sync issues for a single repo.
 *
 * Steps:
 * 1. List open issues whose body contains a workflow-sync tag.
 * 2. Re-audit the repo's workflows using the current detection logic.
 * 3. Close a candidate if its spec is now `present` or is no longer
 *    applicable (private repo, or required root-project marker absent), unless
 *    the fleet already closed it once and somebody reopened it.
 *
 * @param repo - Repository in `owner/repo` form.
 * @param options - Optional configuration.
 * @returns `Result<PurgeResult, string>` — error is surfaced for fatal
 *   failures (issue listing, language detection, audit). Per-issue check and
 *   close failures are recorded in `failures` rather than aborting the run.
 */
export async function purgeStaleWorkflowIssuesForRepo(
  repo: string,
  options: PurgeOptions = {},
): Promise<Result<PurgeResult, string>> {
  const runner = options.runCommand ??
    createDefaultRunCommand(options.ghConfigDir);
  const log = options.log ?? ((message: string) => console.warn(message));

  // 1. List candidate issues.
  const issuesResult = await listWorkflowSyncIssues(repo, runner);
  if (!issuesResult.ok) {
    return { ok: false, error: issuesResult.error };
  }

  // 2. Parse spec IDs from issue bodies, keeping only the tags a fleet
  // account actually wrote. A tag anybody can type must never reach
  // `gh issue close`, and an unresolvable fleet closes nothing at all.
  const tagged = issuesResult.value.filter((issue) =>
    extractSpecIdFromIssueBody(issue.body) !== null
  );
  const verified = await selectFleetAuthoredMatches(
    tagged,
    `workflow-sync purge ${repo}`,
    options,
    log,
    "no issue is closed — an unverifiable match must never drive a " +
      "destructive write, and a stale issue left open is recoverable " +
      "where a wrongly closed one is not",
  );
  const candidates: CandidateIssue[] = [];
  for (const issue of verified) {
    const tag = extractSpecIdFromIssueBody(issue.body)!;
    candidates.push({
      number: issue.number,
      specId: tag.specId,
      kind: tag.kind,
    });
  }

  // Short-circuit: nothing to do.
  if (candidates.length === 0) {
    return {
      ok: true,
      value: {
        repo,
        closed: [],
        kept: [],
        notApplicable: [],
        failures: [],
      },
    };
  }

  // 3. Determine repository visibility so we can detect candidates whose
  // spec is not applicable to this repo (e.g. dependency-review on a
  // private repo). An unreadable visibility stays unknown (Issue #6567):
  // assuming "private" would close public-only requests on a guess.
  let visibility: RepoVisibility | undefined;
  let visibilityError = "";
  try {
    const visResult = await getRepoVisibility(repo, {
      runCommand: runner,
      ghConfigDir: options.ghConfigDir,
    });
    if (visResult.ok) {
      visibility = visResult.value;
    } else {
      visibilityError = visResult.error;
    }
  } catch (error) {
    visibilityError = error instanceof Error ? error.message : String(error);
  }

  const closed: CandidateIssue[] = [];
  const kept: CandidateIssue[] = [];
  const notApplicable: CandidateIssue[] = [];
  const failures: CandidateIssue[] = [];

  const settle = async (
    candidate: CandidateIssue,
    reason: CloseReason,
    onClosed: CandidateIssue[],
  ) => {
    const { state } = await closeUnlessReopened(
      repo,
      candidate,
      reason,
      options,
      runner,
      log,
    );
    if (state === "closed") onClosed.push(candidate);
    else if (state === "reopened") kept.push(candidate);
    else failures.push(candidate);
  };

  // 4. Settle public-only candidates: closed on a private repo, left open and
  // reported when visibility is unknown. Either way they skip the audit, whose
  // own visibility fallback must not be able to close them.
  let auditCandidates: CandidateIssue[] = candidates;
  if (visibility !== "public") {
    const publicOnlySpecIds = buildPublicOnlySpecIds();
    const remaining: CandidateIssue[] = [];
    for (const candidate of candidates) {
      if (!publicOnlySpecIds.has(candidate.specId)) {
        remaining.push(candidate);
        continue;
      }
      if (visibility === undefined) {
        failures.push(candidate);
        continue;
      }
      await settle(candidate, "not-applicable", notApplicable);
    }
    auditCandidates = remaining;
    if (visibility === undefined && failures.length > 0) {
      const numbers = failures.map((c) => `#${c.number}`).join(", ");
      log(`Leaving ${numbers} open in ${repo}: ${visibilityError}`);
    }
  }

  // Short-circuit: if every candidate was handled by the visibility filter,
  // skip the language detection + audit entirely.
  if (auditCandidates.length === 0) {
    return {
      ok: true,
      value: { repo, closed, kept, notApplicable, failures },
    };
  }

  // 5. Re-audit the repo to learn the current classification.
  const langOpts: LanguageDetectorOptions = {
    runCommand: runner,
    ghConfigDir: options.ghConfigDir,
  };
  const auditOpts: WorkflowAuditOptions = {
    runCommand: runner,
    ghConfigDir: options.ghConfigDir,
  };

  const langResult = await detectRepoLanguages(repo, langOpts);
  if (!langResult.ok) {
    return {
      ok: false,
      error: `Language detection failed: ${langResult.error}`,
    };
  }
  const languages: RepoLanguages = langResult.value;

  const auditResult = await auditRepoWorkflows(repo, languages, auditOpts);
  if (!auditResult.ok) {
    return { ok: false, error: `Workflow audit failed: ${auditResult.error}` };
  }
  const audit: WorkflowAuditResult = auditResult.value;

  const presentSpecIds = new Set(audit.present.map((m) => m.spec.id));
  const inapplicableSpecIds = new Set(
    audit.notApplicable.map((spec) => spec.id),
  );

  // 6. Decide and act per remaining candidate.
  for (const candidate of auditCandidates) {
    if (inapplicableSpecIds.has(candidate.specId)) {
      await settle(candidate, "missing-root-project", notApplicable);
    } else if (presentSpecIds.has(candidate.specId)) {
      await settle(candidate, "now-present", closed);
    } else {
      kept.push(candidate);
    }
  }

  return { ok: true, value: { repo, closed, kept, notApplicable, failures } };
}

/**
 * Purge stale workflow-sync issues across multiple repos.
 *
 * Iterates each repo in turn and aggregates results. A failure on one
 * repo does not abort the others — its error string is captured per-repo.
 */
export async function purgeStaleWorkflowIssuesForAllRepos(
  repos: string[],
  options: PurgeOptions = {},
): Promise<{ repo: string; result: Result<PurgeResult, string> }[]> {
  const out: { repo: string; result: Result<PurgeResult, string> }[] = [];
  for (const repo of repos) {
    if (!repo) continue;
    const result = await purgeStaleWorkflowIssuesForRepo(repo, options);
    out.push({ repo, result });
  }
  return out;
}
