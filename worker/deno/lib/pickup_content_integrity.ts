/**
 * Pickup-time content-integrity re-verification (Issue #3647).
 *
 * The scan-time control (Issue #1341) verifies a copy of the issue body it
 * fetches itself, then discards it — the body that actually reaches the Claude
 * prompt is an independent, later fetch that was never re-checked. Tens of
 * seconds to minutes of fleet-wide scanning separate the two, so an author who
 * edits the body inside that window has the agent implement a specification no
 * trusted author ever approved (CWE-367 TOCTOU).
 *
 * This module closes the window by re-verifying the exact title and body that
 * will be interpolated into the prompt, immediately before the prompt is built.
 * The snapshot is already on disk and the content is already in hand, so the
 * check costs one hash and no network call on the common path.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { WorkerConfig } from "../types.ts";
import type { ContentApprovalDeps } from "./content_approval_tracker.ts";
import type { TimelineCache } from "./timeline_cache.ts";
import { resolveContentIntegrity } from "./work_on_content_integrity.ts";
import { toUnixSeconds } from "./issue_edit_actor.ts";
import { runGhCommand } from "./github.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
import { idleTaskIntegrityConfig } from "./idle_task_trust.ts";
import {
  hasSchedulingLabel,
  isUnlabelledSplitVerification,
  verifySplitVerifications,
} from "./collect_split_verification_candidates.ts";
import {
  type AttestationOptions,
  type AttestationVerdict,
  verifySelfDiagnosticFilings,
} from "./self_diagnostic_attestation.ts";
import {
  isSelfDiagnosticRepo,
  recogniseSelfDiagnostic,
} from "./self_diagnostic_provenance.ts";

/** The issue content about to be handed to the prompt builder. */
export interface PickupContentIntegrityInput {
  repo: string;
  issueNumber: number;
  /** Exact title that will reach the model. */
  issueTitle: string;
  /** Exact body that will reach the model. */
  issueBody: string;
  /** Current labels — used to name the approval label in the escalation. */
  issueLabels: string[];
  /** Issue author login, if known. */
  issueAuthor?: string;
  /**
   * GitHub `updatedAt` (ISO-8601) from the same read as `issueTitle` and
   * `issueBody`, or null when that read carried none (Issue #5018). It is the
   * edit boundary a re-approval baseline is stamped with.
   */
  issueUpdatedAt: string | null;
  config: WorkerConfig;
  /**
   * This host's GitHub login (Issue #2944).
   *
   * Used to widen the trust set to the fleet's own logins when the approval
   * label resolves to `idle-task` — the one work-trigger label the worker
   * (and its fleet siblings) may self-apply, so its content-integrity check
   * must trust the same widened set the idle-task scan trusts.
   */
  githubUser: string;
}

/** Injectable seams. Defaults wire the production implementations. */
export interface PickupContentIntegrityDeps {
  ghFn?: (args: string[]) => Promise<string>;
  contentDeps?: ContentApprovalDeps;
  timelineCache?: TimelineCache;
  /** Where filing records are read; tests point it at a temporary directory. */
  attestation?: AttestationOptions;
}

/**
 * Outcome of the pickup check.
 *
 * `blocked: true` means the content changed after approval and the untrusted
 * modification has already been escalated (approval label removed,
 * `needs-human` applied, comment posted) — the caller must not build a prompt.
 */
export type PickupContentIntegrityOutcome =
  | { blocked: false }
  | { blocked: true; reason: string };

/**
 * Pick the approval label that gated this issue.
 *
 * The snapshot is keyed by repo and issue number only, so the label is needed
 * to name the approval in the escalation, to pick which label-add counts as a
 * trusted re-approval, and (Issue #2944) to select the widened idle-task
 * trust set. Priority labels are checked first because they outrank `work-on`
 * at pickup, and `idle-task` is checked last (Issue #2944): it is the lowest
 * work-trigger tier, so any higher-priority label present on the issue takes
 * precedence when naming which approval gated this run.
 */
export function resolveApprovalLabel(
  issueLabels: string[],
  config: WorkerConfig,
): string {
  const present = new Set(issueLabels);
  const candidates = [
    ...(config.issueLabels ?? []),
    config.workOnLabel,
    config.lowPriorityLabel,
    IDLE_TASK_LABEL,
  ];
  return candidates.find((label) => label && present.has(label)) ??
    config.workOnLabel;
}

/**
 * The filing-record verdict for an issue the worker may start without a label,
 * or null when the approval snapshot must decide.
 *
 * Such an issue has no approval, so no snapshot. The record the worker made
 * when it filed the issue covers the exact text instead: a verification it
 * split out (Issue #5971), or a diagnostic about itself (Issue #6199). A marker
 * only selects this check; it never passes it.
 */
async function filingRecordVerdict(
  input: PickupContentIntegrityInput,
  attestation: AttestationOptions | undefined,
): Promise<{ kind: string; verdict: AttestationVerdict | undefined } | null> {
  const { repo, config } = input;
  const issue = {
    number: input.issueNumber,
    title: input.issueTitle,
    body: input.issueBody,
  };
  if (
    config.selfScheduleVerificationsEnabled !== false &&
    isUnlabelledSplitVerification(issue.body, input.issueLabels, config)
  ) {
    const verdicts = await verifySplitVerifications(repo, [issue], attestation);
    return { kind: "split-verification", verdict: verdicts.get(issue.number) };
  }
  const family = recogniseSelfDiagnostic(issue.body);
  if (
    family !== null && config.selfScheduleDiagnosticsEnabled !== false &&
    isSelfDiagnosticRepo(repo) && !hasSchedulingLabel(input.issueLabels, config)
  ) {
    const verdicts = await verifySelfDiagnosticFilings(
      repo,
      [{ ...issue, familyId: family.id }],
      attestation,
    );
    return { kind: "self-diagnostic", verdict: verdicts.get(issue.number) };
  }
  return null;
}

/**
 * Re-verify issue content at the point of consumption (Issue #3647).
 *
 * Applies the same semantics as the scan-time collectors via the shared
 * `resolveContentIntegrity`: unchanged content proceeds, a trusted
 * re-approval or trusted author refreshes the snapshot and proceeds, and an
 * untrusted modification blocks and escalates. A missing snapshot blocks
 * without capturing one (Issue #3876) — nothing was approved, so there is
 * neither anything to verify against nor anything that may be blessed here.
 */
export async function verifyPickupContentIntegrity(
  input: PickupContentIntegrityInput,
  deps: PickupContentIntegrityDeps = {},
): Promise<PickupContentIntegrityOutcome> {
  const filed = await filingRecordVerdict(input, deps.attestation);
  if (filed !== null) {
    if (filed.verdict?.attested) return { blocked: false };
    const reason = `${filed.kind}-${filed.verdict?.reason ?? "unverified"}`;
    console.error(
      `[SECURITY] [PICKUP_CONTENT_UNVERIFIED] ${input.repo}#${input.issueNumber} ` +
        `failed pickup-time content verification (${reason}) — BLOCKED`,
    );
    return { blocked: true, reason };
  }

  const approvalLabel = resolveApprovalLabel(input.issueLabels, input.config);
  // Issue #2944: an idle-task issue is verified against the same widened
  // trust set the idle-task scan itself uses — plain `allowedAuthors` would
  // reject content the scan trusted purely because this check never widened.
  const config = approvalLabel === IDLE_TASK_LABEL
    ? idleTaskIntegrityConfig(input.config, input.repo, input.githubUser)
    : input.config;

  const verdict = await resolveContentIntegrity({
    repo: input.repo,
    issueNumber: input.issueNumber,
    issueAuthor: input.issueAuthor ?? "",
    currentTitle: input.issueTitle,
    currentBody: input.issueBody,
    config,
    ghFn: deps.ghFn ?? runGhCommand,
    approvalLabel,
    contentRevisionAt: toUnixSeconds(input.issueUpdatedAt),
    captureWhenMissing: false,
    contentDeps: deps.contentDeps,
    timelineCache: deps.timelineCache,
  });

  if (verdict.verdict === "blocked") {
    // Issue #3876: name the actual fault. Every block used to be reported as
    // a content modification, which hid the missing-baseline case the gate
    // now refuses to pass — the two need to be distinguishable in the logs.
    const marker = verdict.reason === "content-modified-after-approval"
      ? "PICKUP_CONTENT_MODIFIED"
      : "PICKUP_CONTENT_UNVERIFIED";
    console.error(
      `[SECURITY] [${marker}] ${input.repo}#${input.issueNumber} failed ` +
        `pickup-time content verification (${verdict.reason}) — BLOCKED`,
    );
    return { blocked: true, reason: verdict.reason };
  }

  return { blocked: false };
}
