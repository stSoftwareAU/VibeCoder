/**
 * A no-change run waiting on a required status check (Issue #6334).
 *
 * Some work ends at a setting only a repository administrator can change: a
 * check has to be required on the default branch. A run that finds nothing else
 * to do emits
 * `<!-- vibe-awaiting-required-check check="<name>" reason="<why>" -->`, and
 * the worker records the external-action hold (Issue #6094) for the issue
 * itself, naming the check. Discovery releases it once a read-only lookup shows
 * the check is required. Nothing here grants access or changes a setting.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { execMarkerOutsideCode, maskCodeSpans } from "./issue_dependencies.ts";
import { expectedNoPrOutcome, type RunOutcome } from "./run_outcome.ts";
import { releaseClaim as defaultReleaseClaim } from "./claim_release.ts";
import { buildExternalActionHoldLine } from "./external_action_hold.ts";
import {
  isRequiredCheckName,
  upsertWorkerRecordLine,
} from "./worker_record_block.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import type { GitHubClient, Logger } from "../types.ts";

/** Longest reason carried into the public comment. */
const MAX_REASON_LENGTH = 500;

const OPENER_RE = /<!--\s*vibe-awaiting-required-check(?![A-Za-z0-9_:-])/i;
const REQUEST_RE =
  /<!--\s*vibe-awaiting-required-check(?![A-Za-z0-9_:-])([^]*?)-->/i;
const CHECK_RE = /\bcheck\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const REASON_RE = /\breason\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** A validated request to hold the issue for a required check. */
export interface RequiredCheckWaitRequest {
  check: string;
  reason: string;
}

/** What the run's marker said. */
export type RequiredCheckWaitDetection =
  | { kind: "valid"; request: RequiredCheckWaitRequest }
  | { kind: "invalid"; why: string };

/** Redact before the cut, so a truncated secret cannot slip past redaction. */
function publishableReason(reason: string): string {
  return neutraliseAgentMarkers(redactSecrets(reason)).text
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_REASON_LENGTH);
}

/**
 * Detect a `vibe-awaiting-required-check` marker outside code spans.
 * `undefined` when there is none.
 */
export function detectRequiredCheckWait(
  output: string,
): RequiredCheckWaitDetection | undefined {
  // Linear guard: with no `-->` after the first opener, `REQUEST_RE` would
  // rescan to the end from every opener.
  const masked = maskCodeSpans(output);
  const opener = OPENER_RE.exec(masked);
  if (!opener || !masked.includes("-->", opener.index + opener[0].length)) {
    return undefined;
  }
  const marker = execMarkerOutsideCode(output, REQUEST_RE);
  if (!marker) return undefined;
  const attributes = marker[1] ?? "";
  const checkAttr = CHECK_RE.exec(attributes);
  const check = checkAttr?.[1] ?? checkAttr?.[2] ?? "";
  if (!check) return { kind: "invalid", why: "missing 'check'" };
  if (!isRequiredCheckName(check)) {
    return { kind: "invalid", why: "'check' is not a usable check name" };
  }
  if (redactSecrets(check) !== check) {
    return { kind: "invalid", why: "'check' looks like a secret" };
  }
  const reasonAttr = REASON_RE.exec(attributes);
  const reason = publishableReason(reasonAttr?.[1] ?? reasonAttr?.[2] ?? "");
  if (!reason) return { kind: "invalid", why: "missing 'reason'" };
  return { kind: "valid", request: { check, reason } };
}

/** The public comment announcing the hold. */
function buildWaitComment(
  issueNumber: number,
  request: RequiredCheckWaitRequest,
): string {
  // Redacted again here: this sink does not trust its caller.
  const reason = publishableReason(request.reason);
  const check = redactSecrets(request.check);
  return `## Awaiting a required check\n\n` +
    `No code changes: \`${check}\` is not required on the default ` +
    `branch, and only a repository administrator can make it so, keeping the ` +
    `other required checks and the bypass settings as they are. The worker ` +
    `holds this issue and checks that setting as it scans (this can take a ` +
    `few minutes to notice); once the check is required the issue resumes by ` +
    `itself, and nobody needs to edit it. A ` +
    `trusted maintainer can also release it by deleting the ` +
    `\`Awaiting external action from #${issueNumber}\` line from the worker ` +
    `record block at the end of the description.\n\n` +
    `**Reason given by the run:**\n\n> ${reason}`;
}

/** Options accepted by {@link holdForRequiredCheck}. */
export interface HoldForRequiredCheckOptions {
  ghClient: GitHubClient;
  repo: string;
  issueNumber: number;
  githubUser: string;
  request: RequiredCheckWaitRequest;
  logger: Logger;
  deps?: { releaseClaim?: typeof defaultReleaseClaim };
}

/**
 * Record the hold, say why, and release the claim. Returns `undefined`, having
 * done neither of the last two, when the hold line could not be written or the
 * issue body came back empty.
 */
export async function holdForRequiredCheck(
  options: HoldForRequiredCheckOptions,
): Promise<{ outcome: RunOutcome } | undefined> {
  const { ghClient, repo, issueNumber, githubUser, request, logger } = options;
  const releaseClaim = options.deps?.releaseClaim ?? defaultReleaseClaim;
  try {
    const issue = await ghClient.getIssue(repo, issueNumber);
    // A missing body arrives as "": writing it back would erase the description.
    if (!issue.body?.trim()) {
      throw new Error(
        "the issue body came back empty, so it was not rewritten",
      );
    }
    await ghClient.editIssue(repo, issueNumber, {
      body: upsertWorkerRecordLine(
        issue.body,
        buildExternalActionHoldLine(issueNumber, request.check),
      ),
    });
  } catch (err) {
    logger.error("Failed to record the required-check hold in the issue body", {
      repo,
      issueNumber,
      check: request.check,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }

  try {
    await ghClient.postComment(
      repo,
      issueNumber,
      buildWaitComment(issueNumber, request),
    );
  } catch (err) {
    logger.error("Failed to post the required-check hold comment", {
      repo,
      issueNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const outcome = expectedNoPrOutcome(
    "handle_no_changes",
    `deferred: awaiting required check \`${request.check}\``,
  );
  await releaseClaim(ghClient, repo, issueNumber, githubUser, logger, {
    outcome,
  });
  return { outcome };
}
