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
 * `decomposeBeforeAgentCall`.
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
import { decideSelfHealFromThread } from "./self_heal_recovery.ts";

/** What {@link fetchIssueClaimEvidence} found — and why, when it found nothing. */
export interface ClaimEvidenceLookup {
  evidence: IssueClaimEvidence;
  /** Set when the lookup could not complete; the caller must log it. */
  lookupError?: string;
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

  const decision = decideSelfHealFromThread({
    labels,
    comments: (parsed.comments ?? []).filter((comment) =>
      typeof comment?.body === "string"
    ) as Array<{ body: string; author?: { login?: unknown } }>,
    fleetAuthors: options.fleetAuthors,
    analysisOnly: hasAnalysisOnlyMarker(parsed.body),
    issueTitle: parsed.title,
    issueBody: parsed.body,
    branchCriteria: null,
    ...(options.longJobLabels ? { longJobLabels: options.longJobLabels } : {}),
  });

  return {
    evidence: {
      ...evidenceFromIssueSignals({
        labels,
        commentBodies,
        ...(options.longJobLabels
          ? { longJobLabels: options.longJobLabels }
          : {}),
      }),
      ...(decision.action === "decompose"
        ? { decomposeBeforeAgentCall: true }
        : {}),
    },
  };
}
