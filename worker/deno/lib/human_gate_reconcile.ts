/**
 * Pick a pull request back up once the person it waited on has acted
 * (Issue #5895).
 *
 * A check that declares a human gate (`vibe-human-gate:`) keeps its red
 * verdict after the approval lands, because GitHub does not re-run it. The
 * fleet holds such a PR with `needs-human`, so nothing looked at it again: an
 * approved, passing PR sat until a person re-ran the job by hand.
 *
 * Each pass answers one question per waiting PR:
 *
 * - **Approved since the gate failed** — re-run the failed jobs on the same
 *   head. The gate decides for itself whether the approval counts, so this
 *   module never judges who may approve.
 * - **Gate green** — remove `needs-human`, but only when the fleet put it
 *   there and no other hold is on the thread. The ordinary lanes then refresh
 *   the branch and let auto-merge finish.
 * - **Anything else** — keep waiting, and spend no repair attempt.
 *
 * There is no re-run counter to keep. A re-run finishes after the approval
 * that asked for it, so the same approval can never ask twice, and while it
 * runs the check is pending rather than red.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import {
  buildCiHumanGateMarker,
  collectFleetCiFixMarkers,
  isHumanGateParkedAt,
} from "./ci_fix_attempt_markers.ts";
import { classifyCiFailure } from "./ci_failure_classifier.ts";
import { BABYSITTER_HANDOFF_MARKER } from "./babysitter_retry_state.ts";
import { HISTORY_REWRITE_ESCALATION_MARKER_PREFIX } from "./blocking_pr_stall_detector.ts";
import { isFleetAuthor } from "./fleet_authors.ts";
import { fetchGithubActionsLogExcerpt } from "./github_actions_log_fetcher.ts";
import { redChecksBeyondHumanGates } from "./human_gate_checks.ts";
import { buildDedupMarker } from "./needs_human_escalation.ts";
import type { JobNeedsMap } from "./workflow_job_needs.ts";

/** Opens every fleet escalation's dedup marker. */
const ESCALATION_MARKER_PREFIX = buildDedupMarker("x").slice(
  0,
  -"x -->".length,
);

/** One entry of `statusCheckRollup`, as far as this module reads it. */
export interface GateRollupCheck {
  name?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  completedAt?: string;
  detailsUrl?: string;
}

/** The pull request to look at. */
export interface GatedPr {
  number: number;
  headRefOid: string;
  statusCheckRollup: GateRollupCheck[];
  labels?: { name: string }[];
}

/** What a pass found. */
export type HumanGateOutcome =
  /** Something other than a human gate is red, or no gate was ever recorded. */
  | "not-gated"
  /** Waiting on the person, or on a re-run that is already going. */
  | "waiting"
  /** The failed jobs were re-run on the same head. */
  | "rerun"
  /** The fleet's own hold was removed. */
  | "released";

export interface HumanGateReconcileOptions {
  repo: string;
  pr: GatedPr;
  fleetAuthors: readonly string[];
  jobNeeds: JobNeedsMap | null;
  gh: (args: string[]) => Promise<string>;
  /** The hold label. */
  needsHumanLabel: string;
  /** Text of other fleet holds that an approval does not settle. */
  otherHoldMarkers?: readonly string[];
  /** Log reader override (tests). */
  actionsLogFn?: typeof fetchGithubActionsLogExcerpt;
  log: (line: string) => void;
}

interface Comment {
  id: number;
  author: string;
  body: string;
}

const RED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED"]);

function isRed(check: GateRollupCheck): boolean {
  return RED_CONCLUSIONS.has((check.conclusion ?? "").toUpperCase()) ||
    check.state === "FAILURE" || check.state === "ERROR";
}

/** The Actions run and job a check came from, or null for any other check. */
function actionsJobOf(
  check: GateRollupCheck,
): { runId: string; jobId: string } | null {
  const match = check.detailsUrl?.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
  return match ? { runId: match[1]!, jobId: match[2]! } : null;
}

/** Every page of a list endpoint. Throws on anything that is not one. */
async function readPages(
  gh: (args: string[]) => Promise<string>,
  path: string,
): Promise<Record<string, unknown>[]> {
  const pages: unknown = JSON.parse(
    await gh(["api", path, "--paginate", "--slurp"]),
  );
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error(`Invalid response from ${path}`);
  }
  return pages.flat().filter((entry) =>
    typeof entry === "object" && entry !== null
  );
}

function loginOf(value: unknown): string {
  const login = (value as { login?: unknown } | null | undefined)?.login;
  return typeof login === "string" ? login : "";
}

async function readComments(
  options: Pick<HumanGateReconcileOptions, "repo" | "pr" | "gh">,
): Promise<Comment[]> {
  const raw = await readPages(
    options.gh,
    `repos/${options.repo}/issues/${options.pr.number}/comments`,
  );
  return raw.map((comment) => ({
    id: Number(comment.id ?? 0),
    author: loginOf(comment.user),
    body: typeof comment.body === "string" ? comment.body : "",
  }));
}

/**
 * The red checks that declared a human gate, or null when any red check is a
 * failure a code change could clear. A gate the fleet has already recorded on
 * this head is taken from its marker; any other red check's own log is read,
 * and an unreadable log is never a gate.
 */
export async function findDeclaredGates(
  options:
    & Pick<
      HumanGateReconcileOptions,
      "repo" | "pr" | "fleetAuthors" | "jobNeeds" | "gh" | "actionsLogFn"
    >
    & { comments?: readonly Comment[] },
): Promise<GateRollupCheck[] | null> {
  const { repo, pr, gh } = options;
  const red = pr.statusCheckRollup.filter(isRed);
  if (red.length === 0) return [];
  // A commit status has no job to re-run and no log to read.
  if (red.some((check) => !check.name || actionsJobOf(check) === null)) {
    return null;
  }
  const markers = collectFleetCiFixMarkers(
    options.comments ?? await readComments(options),
    options.fleetAuthors,
    () => {},
  );
  const names = red.map((check) => check.name!);
  const gates = new Set(
    names.filter((name) => isHumanGateParkedAt(markers, name, pr.headRefOid)),
  );
  const beyond = () =>
    new Set(
      redChecksBeyondHumanGates(
        names,
        (name) => gates.has(name),
        options.jobNeeds,
      ),
    );
  const isAggregate = (name: string) =>
    (options.jobNeeds?.get(name) ?? []).some((need) => names.includes(need));
  for (const check of red) {
    // An aggregate is judged by the jobs it needs, not by its own log.
    if (!beyond().has(check.name!) || isAggregate(check.name!)) continue;
    const log = await (options.actionsLogFn ?? fetchGithubActionsLogExcerpt)({
      repo,
      checkRunId: actionsJobOf(check)!.jobId,
      checkName: check.name!,
      targetUrl: check.detailsUrl!,
      ghFn: gh,
    });
    if (
      log.kind !== "excerpt" ||
      classifyCiFailure(check.name!, [], log.excerpt).category !== "human-gate"
    ) return null;
    gates.add(check.name!);
  }
  if (beyond().size > 0) return null;
  return red.filter((check) => gates.has(check.name!));
}

/** The newest standing approval by a person, as epoch milliseconds. */
async function newestApproval(
  options: HumanGateReconcileOptions,
): Promise<number | null> {
  const latest = new Map<string, { state: string; at: number }>();
  for (
    const review of await readPages(
      options.gh,
      `repos/${options.repo}/pulls/${options.pr.number}/reviews`,
    )
  ) {
    const login = loginOf(review.user);
    const state = String(review.state ?? "");
    if (
      !login || isFleetAuthor(login, [...options.fleetAuthors]) ||
      !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)
    ) continue;
    latest.set(login.toLowerCase(), {
      state,
      at: Date.parse(String(review.submitted_at ?? "")),
    });
  }
  const times = [...latest.values()].filter((review) =>
    review.state === "APPROVED" && Number.isFinite(review.at)
  ).map((review) => review.at);
  return times.length > 0 ? Math.max(...times) : null;
}

/**
 * Whether the hold is the fleet's own and only about the gate. The label's
 * latest `labeled` event names who applied it, so a person's hold is kept even
 * on a PR the fleet had also gated.
 */
async function holdIsTheGatesOwn(
  options: HumanGateReconcileOptions,
  comments: readonly Comment[],
): Promise<boolean> {
  const others = [
    HISTORY_REWRITE_ESCALATION_MARKER_PREFIX,
    ...(options.otherHoldMarkers ?? []),
  ];
  const otherHold = comments.some((comment) =>
    isFleetAuthor(comment.author, [...options.fleetAuthors]) &&
    (others.some((marker) => comment.body.includes(marker)) ||
      // A failed-CI handoff is settled by the green checks; no other is.
      (comment.body.includes(ESCALATION_MARKER_PREFIX) &&
        !comment.body.includes(BABYSITTER_HANDOFF_MARKER)))
  );
  if (otherHold) return false;
  const label = options.needsHumanLabel.toLowerCase();
  const applied = (await readPages(
    options.gh,
    `repos/${options.repo}/issues/${options.pr.number}/events`,
  )).filter((event) =>
    event.event === "labeled" &&
    String((event.label as { name?: unknown } | null)?.name ?? "")
        .toLowerCase() === label
  ).at(-1);
  return applied !== undefined &&
    isFleetAuthor(loginOf(applied.actor), [...options.fleetAuthors]);
}

/** Run one pass over a PR the fleet holds for a human gate. */
export async function reconcileHumanGate(
  options: HumanGateReconcileOptions,
): Promise<HumanGateOutcome> {
  const { repo, pr, gh, log } = options;
  const where = `${repo}#${pr.number}`;
  const comments = await readComments(options);

  if (!pr.statusCheckRollup.some(isRed)) {
    const markers = collectFleetCiFixMarkers(
      comments,
      options.fleetAuthors,
      () => {},
    );
    const gated = pr.statusCheckRollup.filter((check) =>
      isHumanGateParkedAt(markers, check.name ?? "", pr.headRefOid)
    );
    if (gated.length === 0) return "not-gated";
    const settled = pr.statusCheckRollup.every((check) =>
      check.status === undefined || check.status === "COMPLETED"
    ) && gated.every((check) =>
      check.conclusion === "SUCCESS"
    );
    if (!settled) {
      log(
        `${where}: approval gate is re-running; next action: read its result`,
      );
      return "waiting";
    }
    if (!await holdIsTheGatesOwn(options, comments)) {
      log(
        `${where}: approval gate is green, but ${options.needsHumanLabel} is held for another reason; next action: a person removes the label`,
      );
      return "waiting";
    }
    await gh([
      "api",
      "-X",
      "DELETE",
      `repos/${repo}/issues/${pr.number}/labels/${
        encodeURIComponent(options.needsHumanLabel)
      }`,
    ]);
    log(
      `${where}: approval gate is green, so the fleet's ${options.needsHumanLabel} hold was removed; next action: refresh the branch if it is behind, then auto-merge`,
    );
    return "released";
  }

  const approvedAt = await newestApproval(options);
  if (approvedAt === null) return "waiting";
  const gates = await findDeclaredGates({ ...options, comments });
  if (gates === null) return "not-gated";
  // The approval must be news to every gate: a verdict reached after it
  // already took it into account, and re-running would only repeat it.
  const stale = gates.filter((check) =>
    Date.parse(check.completedAt ?? "") < approvedAt
  );
  if (stale.length === 0) {
    log(
      `${where}: approval gate still red after the latest approval; next action: a person meets the gate's own requirement`,
    );
    return "waiting";
  }
  const running = pr.statusCheckRollup.some((check) =>
    check.status !== undefined && check.status !== "COMPLETED"
  );
  if (running) {
    log(`${where}: approved; next action: re-run the gate once CI finishes`);
    return "waiting";
  }
  // Recorded first, so the green result can be recognised on a later pass.
  const recorded = collectFleetCiFixMarkers(
    comments,
    options.fleetAuthors,
    () => {},
  );
  const unrecorded = stale.filter((check) =>
    !isHumanGateParkedAt(recorded, check.name!, pr.headRefOid)
  );
  if (unrecorded.length > 0) {
    await gh([
      "api",
      `repos/${repo}/issues/${pr.number}/comments`,
      "--method",
      "POST",
      "--field",
      `body=${
        [
          "The pull request has been approved since its approval gate last " +
          "ran, so the gate's failed jobs are being re-run on this commit.",
          "",
          ...unrecorded.map((check) =>
            buildCiHumanGateMarker({
              checkName: check.name!,
              head: pr.headRefOid,
            })
          ),
        ].join("\n")
      }`,
    ]);
  }
  const runs = new Set(stale.map((check) => actionsJobOf(check)!.runId));
  for (const runId of runs) {
    await gh([
      "api",
      "-X",
      "POST",
      `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`,
    ]);
    log(
      `${where}: approved since its gate failed; re-ran the failed jobs of run ${runId}; next action: read the gate's new result`,
    );
  }
  return "rerun";
}
