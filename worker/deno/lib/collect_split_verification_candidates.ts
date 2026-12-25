/**
 * Collect post-release verification issues the worker split out itself
 * (Issue #5971, owner decision of 25 December 2026).
 *
 * The intake moves post-release criteria out of an approved coding issue into
 * a verification issue (`mixed_verification_intake.ts`). A worker may never
 * apply `work-on`, so that issue used to wait for the owner to approve text
 * they had already approved on the parent. The owner allowed one narrow
 * exception. An unlabelled issue is a candidate only when all of these hold:
 *
 *   - the worker's own intake recorded the filing in the tamper-evident audit
 *     chain, which it does only for a parent whose approval label a trusted
 *     person applied ({@link attestSplitVerification});
 *   - its title and body are still what that record covers, apart from the
 *     worker's own hold lines (`worker_record_block.ts`);
 *   - every issue it names in `Requires deployment of #N` is deployed.
 *
 * Anything else waits for a person's label, as before. No label is applied and
 * no label guard changes. The text is checked again just before the agent runs
 * (`pickup_content_integrity.ts`). Records are host-local, so only the host
 * that filed the issue starts it.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { WorkerConfig } from "../types.ts";
import { recordMutation, resolveRunId } from "./audit_journal.ts";
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import { SELF_DIAGNOSTIC_LABEL_INDEX } from "./collect_self_diagnostic_candidates.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { isFleetAuthor, resolveFleetAuthors } from "./fleet_authors.ts";
import { runGhCommand } from "./github.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
import { issueCommentsContainMarker } from "./issue_comment_pages.ts";
import type { IssueFetcher } from "./issue_dependencies.ts";
import type { FilterableIssue } from "./issue_filter.ts";
import {
  createOpenMilestoneLookup,
  deploymentPrerequisiteBlocker,
  type FindIssuesOptions,
} from "./issue_finder_common.ts";
import type { IssueCandidate } from "./issue_priority.ts";
import { wasLabelAddedByAllowedAuthor } from "./issue_query.ts";
import type { ClosedPR, OpenPR } from "./issue_query.ts";
import { extractMilestonePriority } from "./milestone_priority.ts";
import {
  buildNewWorkGateContext,
  filterNewWorkEligible,
} from "./new_work_eligibility.ts";
import {
  type AttestationOptions,
  type AttestationVerdict,
  recordSelfDiagnosticFiling,
  verifySelfDiagnosticFilings,
} from "./self_diagnostic_attestation.ts";
import { formatSelfScheduleMarker } from "./self_diagnostic_provenance.ts";
import { stripWorkerRecordBlocks } from "./worker_record_block.ts";

/** Family id of these filings in the audit chain. */
export const SPLIT_VERIFICATION_FAMILY_ID = "split-verification";

/** Audit-chain verb for the decision to start one. */
export const SPLIT_VERIFICATION_AUDIT_VERB = "self-schedule-verification";

/** The marker the intake's draft ends with. Recognition only, never proof. */
const SUCCESSOR_MARKER = "<!-- vibe-evidence-successor ";

/** Injectable seams so tests never touch the real audit directory. */
export interface SplitVerificationDeps {
  /** Where filing records are read and decisions written. */
  attestation?: AttestationOptions;
  /** Fleet identity for the announcement's dedup; defaults to the config's. */
  dedupAuthors?: AlertDedupAuthorOptions;
  log?: (message: string) => void;
}

/** The labels a trusted person approves new work with. */
function approvalLabels(config: WorkerConfig): string[] {
  return [
    ...(config.issueLabels ?? []),
    config.workOnLabel,
    config.lowPriorityLabel,
  ].filter((label) => typeof label === "string" && label !== "");
}

/** Whether a label route scheduled the issue, so an approval snapshot exists. */
export function hasSchedulingLabel(
  labels: readonly string[],
  config: WorkerConfig,
): boolean {
  const scheduled = new Set([...approvalLabels(config), IDLE_TASK_LABEL]);
  return labels.some((label) => scheduled.has(label));
}

/**
 * Whether the pickup check must rest on the filing record: the issue looks like
 * a split-out verification and no label route scheduled it.
 */
export function isUnlabelledSplitVerification(
  body: string,
  labels: readonly string[],
  config: WorkerConfig,
): boolean {
  return body.includes(SUCCESSOR_MARKER) && !hasSchedulingLabel(labels, config);
}

/** Check issues against their filing records, one verdict per number. */
export function verifySplitVerifications(
  repo: string,
  issues: readonly { number: number; title: string; body?: string }[],
  opts: AttestationOptions = {},
): Promise<Map<number, AttestationVerdict>> {
  return verifySelfDiagnosticFilings(
    repo,
    issues.map(({ number, title, body }) => ({
      number,
      title,
      // The worker's own hold lines can only keep the issue waiting.
      body: stripWorkerRecordBlocks(body ?? ""),
      familyId: SPLIT_VERIFICATION_FAMILY_ID,
    })),
    opts,
  );
}

/** The verification issue the intake filed, and the parent it came from. */
export interface SplitVerificationFiling {
  repo: string;
  parentNumber: number;
  parentLabels: readonly string[];
  issueNumber: number;
  /** The exact title and body the filing posts. */
  title: string;
  body: string;
}

/**
 * Record that the intake filed this verification from an approved parent.
 *
 * Nothing is recorded, and `false` is returned, when the exception is off or no
 * trusted person applied the parent's approval label. A parent the worker
 * scheduled for itself therefore never passes an approval on. Never throws: a
 * failure is logged and the issue waits for a person's label.
 */
export async function attestSplitVerification(
  filing: SplitVerificationFiling,
  config: WorkerConfig,
  githubUser: string,
  ghFn: (args: string[]) => Promise<string>,
  opts: AttestationOptions = {},
): Promise<boolean> {
  if (config.selfScheduleVerificationsEnabled === false) return false;
  const log = opts.log ?? ((message: string) => console.error(message));
  const { repo, parentNumber, issueNumber, title, body } = filing;
  const target = `${repo}#${issueNumber}`;
  try {
    const workers = resolveFleetAuthors(githubUser, [], config.fleetPrAuthors);
    let approved = false;
    for (const label of approvalLabels(config)) {
      if (!filing.parentLabels.includes(label)) continue;
      approved = await wasLabelAddedByAllowedAuthor(
        repo,
        parentNumber,
        label,
        config.allowedAuthors,
        ghFn,
        undefined,
        workers,
      );
      if (approved) break;
    }
    if (!approved) {
      log(
        `[split-verification] ${target} waits for a person's label: no ` +
          `trusted person's approval label was found on #${parentNumber}`,
      );
      return false;
    }
    return await recordSelfDiagnosticFiling({
      repo,
      issueNumber,
      familyId: SPLIT_VERIFICATION_FAMILY_ID,
      title,
      body,
      filedBy: "worker/deno/lib/mixed_verification_intake.ts",
    }, opts);
  } catch (err) {
    log(
      `[split-verification] ${target} waits for a person's label: its filing ` +
        `could not be recorded: ${errorText(err)}`,
    );
    return false;
  }
}

/** The comment posted once, when the worker first starts a verification. */
export function buildSplitVerificationAnnouncement(
  parents: readonly number[],
): string {
  const deployed = parents.map((n) => `#${n}`).join(", ");
  return [
    formatSelfScheduleMarker(SPLIT_VERIFICATION_FAMILY_ID),
    "",
    `**Starting this check without a \`work-on\` label.** The worker split it ` +
    `out of an issue the owner approved, its text has not changed since, and ` +
    `${deployed} is now deployed (Issue #5971).`,
    "",
    "To stop it, close this issue or add `needs-human`. To make every " +
    "split-out check wait for a label again, set " +
    "`self_schedule_verifications_enabled: false` in `.config.json`.",
  ].join("\n");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The split-out verification issues in `repo` that may start now. */
export async function collectSplitVerificationCandidates(
  repo: string,
  config: WorkerConfig,
  options: FindIssuesOptions,
  repoPRs: OpenPR[],
  repoAllIssues: FilterableIssue[],
  fetcher: IssueFetcher,
  repoClosedPRs: ClosedPR[],
  deps: SplitVerificationDeps = {},
): Promise<IssueCandidate[]> {
  if (config.selfScheduleVerificationsEnabled === false) return [];

  const ghFn = options.ghCommandFn ?? runGhCommand;
  const diag = options.diagnostics;
  const log = deps.log ?? ((message: string) => console.error(message));
  const refuse = (issue: FilterableIssue, detail: string) => {
    log(
      `[split-verification] refused ${repo}#${issue.number}: ${detail}; it ` +
        `waits for a person's label`,
    );
    diag?.logIssueSkipped(repo, issue.number, "self-schedule-refused", detail);
  };

  const workers = resolveFleetAuthors(
    options.githubUser,
    [],
    config.fleetPrAuthors,
  );
  const marked = repoAllIssues.filter((issue) =>
    isFleetAuthor(issue.author, workers) &&
    isUnlabelledSplitVerification(issue.body ?? "", issue.labels, config)
  );
  if (marked.length === 0) return [];

  const verdicts = await verifySplitVerifications(
    repo,
    marked,
    deps.attestation,
  );
  const attested = marked.filter((issue) => {
    const verdict = verdicts.get(issue.number);
    if (verdict?.attested) return true;
    if (verdict?.reason === "no-attestation") {
      // Usual on every host but the one that filed it, so not a log line.
      diag?.logIssueSkipped(
        repo,
        issue.number,
        "self-schedule-refused",
        verdict.detail,
      );
    } else {
      refuse(
        issue,
        verdict ? `${verdict.reason}: ${verdict.detail}` : "no verdict",
      );
    }
    return false;
  });
  if (attested.length === 0) return [];

  // The gates every PR-producing label route applies.
  const { eligible } = await filterNewWorkEligible(
    attested,
    config.workOnLabel,
    {
      ...await buildNewWorkGateContext(repo, config, options, ghFn),
      repoPRs,
      repoClosedPRs,
      repoAllIssues,
      fetcher,
    },
  );

  const isMilestoneOpen = createOpenMilestoneLookup(repo, options.cache, ghFn);
  const candidates: IssueCandidate[] = [];
  for (const issue of eligible) {
    // `isDependencyBlocked` above releases an issue when a read fails. Nobody
    // labelled this one, so the deployment is confirmed here on its own.
    const parents = extractDeploymentPrerequisites(issue.body ?? "");
    let waiting = parents.length === 0;
    for (const parent of parents) {
      waiting ||= await deploymentPrerequisiteBlocker(
        repo,
        parent,
        fetcher,
        undefined,
        { candidateMilestone: issue.milestone, isMilestoneOpen },
      ) !== undefined;
    }
    if (waiting) {
      diag?.logIssueSkipped(repo, issue.number, "dependency-blocked");
      continue;
    }

    // Recorded and announced before it can start, once per issue.
    try {
      const marker = formatSelfScheduleMarker(SPLIT_VERIFICATION_FAMILY_ID);
      const announced = await issueCommentsContainMarker(
        repo,
        issue.number,
        marker,
        ghFn,
        deps.dedupAuthors,
        log,
      );
      if (!announced) {
        const { env, baseDir, workerId, date } = deps.attestation ?? {};
        const recorded = await recordMutation({
          runId: resolveRunId(env),
          repo,
          target: `#${issue.number}`,
          verb: SPLIT_VERIFICATION_AUDIT_VERB,
          outcome: "success",
          caller: "worker/deno/lib/collect_split_verification_candidates.ts",
        }, {
          ...(env ? { env } : {}),
          ...(baseDir ? { baseDir } : {}),
          ...(workerId ? { workerId } : {}),
          ...(date ? { date } : {}),
        });
        if (!recorded.ok) throw recorded.error;
        await ghFn([
          "issue",
          "comment",
          String(issue.number),
          "--repo",
          repo,
          "--body",
          buildSplitVerificationAnnouncement(parents),
        ]);
      }
    } catch (err) {
      refuse(
        issue,
        `the decision could not be recorded or announced: ${errorText(err)}`,
      );
      continue;
    }

    candidates.push({
      repo,
      number: issue.number,
      url: issue.url,
      title: issue.title,
      milestone: issue.milestone,
      createdAt: issue.createdAt,
      labelIndex: SELF_DIAGNOSTIC_LABEL_INDEX,
      source: "split-verification",
      milestonePriority: extractMilestonePriority(issue.labels),
    });
  }
  return candidates;
}
