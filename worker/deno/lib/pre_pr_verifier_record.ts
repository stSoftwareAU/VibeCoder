/**
 * What the pre-PR verifier did on a run, for the public run-stats comment
 * (Issue #6277).
 *
 * The verifier's outcome used to reach only the host's private log. When the
 * fleet reviewer then sent back a PR the verifier had passed, nothing on
 * GitHub said whether the verifier had run, on which provider and model, at
 * what effort, whether it ran any command, or what it returned, so a miss
 * could not be attributed. This record carries those facts to the run-stats
 * comment, one line per run.
 *
 * Only worker-written text is published: a not-checked reason is cut at its
 * first colon, so the stderr or error text some reasons carry after it never
 * reaches the comment.
 *
 * Australian English throughout.
 *
 * @module
 */

import type { PrePrVerifierResult } from "./pre_pr_verifier.ts";

/** The verifier's outcome on one run, as the run-stats comment shows it. */
export interface PrePrVerifierRecord {
  /** `skipped` when the worker never started the verifier. */
  readonly status: "checked" | "not_checked" | "skipped";
  /** Blocking findings in a `checked` reply, the deterministic floors included. */
  readonly findings?: number;
  /**
   * Checklist items a `checked` reply reported `missing`, which block too
   * (`prePrVerifierBlocked`) though they add no finding.
   */
  readonly missingItems?: number;
  /** The worker's own reason, cut at its first colon. */
  readonly reason?: string;
  readonly provider?: string;
  readonly requestedModel?: string;
  readonly servedModels?: readonly string[];
  readonly effort?: string;
  /** Shell commands the verifier ran; absent when the run reported no tools. */
  readonly shellCommands?: number;
}

/** The bullet prefix of the run-stats line. */
export const PRE_PR_VERIFIER_STATS_PREFIX = "- **Pre-PR verifier:**";

const MAX_REASON = 120;

/** A reason's stable, worker-written head: up to its first colon, one line. */
export function publicReason(reason: string): string {
  const head = reason.split(":")[0]!.replace(/[\r\n`]+/g, " ").trim();
  return head.length > MAX_REASON ? `${head.slice(0, MAX_REASON - 1)}…` : head;
}

/** Build the record for a verifier result, or for a run that skipped it. */
export function recordPrePrVerifier(
  result: PrePrVerifierResult | { status: "skipped"; reason: string },
): PrePrVerifierRecord {
  if (result.status === "skipped") {
    return { status: "skipped", reason: publicReason(result.reason) };
  }
  const stats = result.run?.runStats;
  const tools = stats?.toolCallCounts;
  const run: Omit<PrePrVerifierRecord, "status"> = {
    ...(stats?.provider ? { provider: stats.provider } : {}),
    ...(stats?.requestedModel ? { requestedModel: stats.requestedModel } : {}),
    ...(stats?.servedModels && stats.servedModels.length > 0
      ? { servedModels: [...stats.servedModels] }
      : {}),
    ...(stats?.effort ? { effort: stats.effort } : {}),
    ...(tools ? { shellCommands: tools["Bash"] ?? 0 } : {}),
  };
  if (result.status === "not_checked") {
    return {
      status: "not_checked",
      reason: publicReason(result.reason),
      ...run,
    };
  }
  return {
    status: "checked",
    findings: result.review.findings.length,
    missingItems:
      result.review.checklist.filter((c) => c.verdict === "missing").length,
    ...run,
  };
}

const code = (s: string) => `\`${s.replace(/`/g, "")}\``;

/** The run-stats line, or `""` when the run never reached the verifier. */
export function buildPrePrVerifierStatsLine(
  record?: PrePrVerifierRecord,
): string {
  if (!record) return "";
  const missing = record.missingItems ?? 0;
  const head = record.status === "checked"
    ? `checked, ${record.findings ?? 0} blocking finding(s)${
      missing > 0 ? ` and ${missing} missing checklist item(s)` : ""
    }`
    : `${record.status === "skipped" ? "skipped" : "not checked"} — ${
      record.reason ?? "no reason recorded"
    }`;
  const parts = [head];
  if (record.provider) parts.push(`provider ${code(record.provider)}`);
  if (record.requestedModel) {
    parts.push(`requested ${code(record.requestedModel)}`);
  }
  if (record.servedModels) {
    parts.push(`served ${record.servedModels.map(code).join(", ")}`);
  }
  if (record.effort) parts.push(`effort ${code(record.effort)}`);
  if (record.shellCommands !== undefined) {
    parts.push(`shell commands ${record.shellCommands}`);
  }
  return `${PRE_PR_VERIFIER_STATS_PREFIX} ${parts.join(" · ")}`;
}
