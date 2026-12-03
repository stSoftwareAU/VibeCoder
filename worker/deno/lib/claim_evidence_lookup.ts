/**
 * Claim-time evidence lookup for the adaptive runway floor (Issue #245).
 *
 * `claim_runway_evidence.ts` decides; this fetches what it decides on. One
 * `gh issue view --json labels,comments,body,title` per candidate answers
 * every evidence source: the labels carry the size label, the fleet's own
 * release comments carry the preserved-WIP marker and the collapsed attempt
 * tally naming a prior `timeout` in `execute`, and together with the issue body
 * (analysis-only marker, clarity size signal) and title they give the
 * self-heal verdict (Issue #5726). A `decompose` verdict means the next run
 * hands off to planning before any agent call, so it is reported as
 * `decomposeBeforeAgentCall`. Only that verdict costs two more calls: the
 * exact issue branch and its PR summary, so a branch whose summary records
 * every assessed criterion met narrows (and keeps the floor) here exactly as
 * it does in the execute phase.
 *
 * Only **fleet-authored** comments are read. Those markers are worker-written,
 * so a comment from an untrusted author that spelled one out would otherwise
 * be able to keep an issue from ever being claimed late in a cycle.
 *
 * A failed lookup is reported, never swallowed: the caller receives
 * `lookupError` and logs it, and the claim proceeds exactly as it did before
 * this gate existed — the gate only ever *refuses* claims, so failing open
 * cannot invent a skip from a `gh` outage.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  evidenceFromIssueSignals,
  type IssueClaimEvidence,
} from "./claim_runway_evidence.ts";
import { hasAnalysisOnlyMarker } from "./analysis_only.ts";
import {
  type BranchCriteria,
  branchCriteriaFromSummary,
  decideSelfHealFromThread,
} from "./self_heal_recovery.ts";
import { isIssueBranchRef } from "./stranded_issue_branch.ts";
import { prSummaryCandidatePaths } from "./pr_summary_loader.ts";

/** What {@link fetchIssueClaimEvidence} found — and why, when it found nothing. */
export interface ClaimEvidenceLookup {
  evidence: IssueClaimEvidence;
  /** Set when the lookup could not complete; the caller must log it. */
  lookupError?: string;
  /**
   * Set when the issue branch's PR summary could not be read: the evidence
   * stands without `decomposeBeforeAgentCall`, so the runway floor stays.
   * The caller must log it (Issue #5726).
   */
  warning?: string;
}

/** Outcome of reading the issue branch's PR summary at claim time. */
type BranchSummaryRead =
  | { criteria: BranchCriteria | null }
  | { error: string };

const isNotFound = (message: string) => /\b404\b|Not Found/i.test(message);

/**
 * The acceptance criteria the issue branch's PR summary assesses (Issue
 * #5726). `null` when the issue has no branch or the branch has no summary
 * yet; an error for any other failure, which the caller reports.
 */
export async function readBranchCriteria(options: {
  repo: string;
  issueNumber: number;
  ghCommandFn: (args: string[]) => Promise<string>;
}): Promise<BranchSummaryRead> {
  const { repo, issueNumber, ghCommandFn } = options;
  const message = (err: unknown) =>
    err instanceof Error ? err.message : String(err);
  let refs: string;
  try {
    refs = await ghCommandFn([
      "api",
      `repos/${repo}/git/matching-refs/heads/issue-${issueNumber}`,
      "--jq",
      ".[].ref",
    ]);
  } catch (err) {
    return { error: `could not list the issue branches: ${message(err)}` };
  }
  const branches = refs.split("\n").map((l) => l.trim())
    .filter((ref) => ref.length > 0 && isIssueBranchRef(ref, issueNumber))
    .map((ref) => ref.replace(/^refs\/heads\//, ""));
  if (branches.length === 0) return { criteria: null };
  if (branches.length > 1) {
    return {
      error: `${branches.length} issue branches (${
        branches.join(", ")
      }), so the exact branch is ambiguous`,
    };
  }
  // The execute phase's precedence, so the two readers cannot drift apart:
  // the first non-empty candidate wins; a missing one (HTTP 404) is skipped.
  const branch = branches[0]!;
  for (const path of prSummaryCandidatePaths(issueNumber)) {
    let summary: string;
    try {
      summary = await ghCommandFn([
        "api",
        "-H",
        "Accept: application/vnd.github.raw",
        `repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`,
      ]);
    } catch (err) {
      if (isNotFound(message(err))) continue;
      return {
        error: `could not read \`${path}\` on \`${branch}\`: ${message(err)}`,
      };
    }
    if (summary.trim().length > 0) {
      return { criteria: branchCriteriaFromSummary(summary) };
    }
  }
  return { criteria: null };
}

/** Fetch an issue's claim-time evidence. Never throws. */
export async function fetchIssueClaimEvidence(options: {
  repo: string;
  issueNumber: number;
  ghCommandFn: (args: string[]) => Promise<string>;
  /** Logins whose comments are trusted as worker output. */
  fleetAuthors: readonly string[];
  /** Configured long-job labels; defaults apply when absent. */
  longJobLabels?: readonly string[];
}): Promise<ClaimEvidenceLookup> {
  const { repo, issueNumber, ghCommandFn } = options;
  let raw: string;
  try {
    raw = await ghCommandFn([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      repo,
      "--json",
      "labels,comments,body,title",
    ]);
  } catch (err) {
    return {
      evidence: {},
      lookupError: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed: {
    labels?: Array<{ name?: unknown }>;
    comments?: Array<{ body?: unknown; author?: { login?: unknown } }>;
    body?: unknown;
    title?: unknown;
  };
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      evidence: {},
      lookupError: `unparseable \`gh issue view\` output: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  // `gh issue view --json body` guarantees the key: a reply without it is
  // malformed, so fail loud (the caller logs it and claims on the plain floor).
  if (typeof parsed?.body !== "string") {
    return {
      evidence: {},
      lookupError: "`gh issue view` reply has no `body` string",
    };
  }

  if (typeof parsed.title !== "string") {
    return {
      evidence: {},
      lookupError: "`gh issue view` reply has no `title` string",
    };
  }

  const { body, title } = parsed;
  const fleet = new Set(
    options.fleetAuthors.map((author) => author.trim().toLowerCase()).filter(
      (author) => author.length > 0,
    ),
  );
  const labels = (parsed.labels ?? [])
    .map((label) => label?.name)
    .filter((name): name is string => typeof name === "string");
  const commentBodies = (parsed.comments ?? [])
    .filter((comment) => {
      const login = comment?.author?.login;
      return typeof login === "string" && fleet.has(login.trim().toLowerCase());
    })
    .map((comment) => comment?.body)
    .filter((body): body is string => typeof body === "string");

  const decide = (branchCriteria: BranchCriteria | null) =>
    decideSelfHealFromThread({
      labels,
      comments: (parsed.comments ?? []).filter((comment) =>
        typeof comment?.body === "string"
      ) as Array<{ body: string; author?: { login?: unknown } }>,
      fleetAuthors: options.fleetAuthors,
      analysisOnly: hasAnalysisOnlyMarker(body),
      issueTitle: title,
      issueBody: body,
      branchCriteria,
      ...(options.longJobLabels
        ? { longJobLabels: options.longJobLabels }
        : {}),
    });

  // The thread alone cannot see the branch's PR summary. Before a decompose
  // verdict drops the runway floor, read the exact issue branch's summary, as
  // the execute phase does: an all-met branch narrows to closing work and
  // keeps the floor (Issue #5726). Only a decompose verdict needs the read.
  let decision = decide(null);
  let warning: string | undefined;
  if (decision.action === "decompose") {
    const read = await readBranchCriteria(options);
    if ("error" in read) {
      warning = `${read.error} — keeping the runway floor (Issue #5726)`;
    } else if (read.criteria) {
      decision = decide(read.criteria);
    }
  }

  return {
    ...(warning ? { warning } : {}),
    evidence: {
      ...evidenceFromIssueSignals({
        labels,
        commentBodies,
        ...(options.longJobLabels
          ? { longJobLabels: options.longJobLabels }
          : {}),
      }),
      ...(decision.action === "decompose" && !warning
        ? { decomposeBeforeAgentCall: true }
        : {}),
    },
  };
}
