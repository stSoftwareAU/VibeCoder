/**
 * A GitHub and a fleet for the unattended holiday orchestration test (Issue
 * #5989).
 *
 * The worker side is production code: `runCoreLoop` runs its own ladder and
 * issue scan, and each lane it calls is the real decision for that lane
 * (`findOldestIssue`, `processCiFailure`, `processPrFeedback`,
 * `abandonAndRestart`, `sweepAutoMerge` with `enableAutoMerge`,
 * `closeIssuesForMergedPrs`, `repairAdminOnlyFinding`, and the clarity phase
 * with its mixed-verification intake). What is faked is
 * everything outside the worker: GitHub's state, the coding agent, CI, the
 * independent reviewer and the clock.
 *
 * GitHub's own merge rule is part of the fake and is strict on purpose: only
 * an armed pull request that is green, approved on its current head, current
 * with its base and free of conflicts merges. A lane that skipped any of those
 * leaves the pull request open and the test red.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import {
  FakeGitHub,
  type FakeIssue,
  type FakePr,
} from "../fixtures/fake_github.ts";
import { createMockRunCoreDeps } from "./run_core_fixture.ts";
import {
  createDefaultRunCoreConfig,
  type RunCoreDeps,
  runCoreLoop,
} from "../../lib/run_core.ts";
import { resetRunTimelineForTests } from "../../lib/run_timeline.ts";
import { findOldestIssue } from "../../lib/find_oldest_issue.ts";
import { verifyPickupContentIntegrity } from "../../lib/pickup_content_integrity.ts";
import type { AttestationOptions } from "../../lib/self_diagnostic_attestation.ts";
import { IssueCache } from "../../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../../lib/config_defaults.ts";
import { processCiFailure } from "../../lib/pr_ci_processor.ts";
import { processPrFeedback } from "../../lib/pr_feedback_processor.ts";
import { abandonAndRestart } from "../../lib/conflict_abandon_restart.ts";
import {
  CONFLICT_RESOLUTION_BUDGET,
  conflictFailedMarker,
} from "../../lib/merge_conflict_markers.ts";
import { sweepAutoMerge } from "../../lib/auto_merge_sweep.ts";
import {
  _resetBaseProtectionMemo,
  enableAutoMerge,
} from "../../lib/pr_auto_merge.ts";
import { isPrLiveStateRead, readPrLiveState } from "../../lib/pr_live_state.ts";
import { closeIssuesForMergedPrs } from "../../lib/pr_issue_linking.ts";
import {
  COOLDOWN_DEFAULTS,
  type CooldownFailureKind,
  type CooldownState,
  isHeldByAnyCooldown,
} from "../../lib/cooldown_state.ts";
import {
  createMockDeps,
  type GitDeps,
  type GitHubDeps,
  type WorkerDeps,
} from "../../lib/issue_worker_wiring.ts";
import {
  buildProductionIntakeDeps,
  workOnIssueClarityPhase,
} from "../../lib/phases/clarity_assessment_phase.ts";
import { isPureEvidence } from "../../lib/mixed_verification_intake.ts";
import type { IssueContext } from "../../lib/issue_worker_types.ts";
import type {
  GitHubClient,
  GitHubComment,
  Logger,
  Result,
  WorkerConfig,
} from "../../types.ts";
import type { GhJson } from "../../lib/pr_completion_snapshot.ts";
import type {
  PrCompletionInput,
  PrCompletionRecord,
} from "../../lib/pr_completion_report.ts";

const PROMPTS_DIR = new URL("../../../../prompts", import.meta.url).pathname;

export const FLEET_LOGIN = "fleet-bot";
export const OWNER_LOGIN = "owner";

/** Simulated time between scan cycles, long so two weeks stay quick to run. */
const CYCLE_MINUTES = 180;

/** What the outside world does to one issue's work, consumed in order. */
export interface Script {
  /** CI verdict per push; the last one repeats. Default: green. */
  ci?: Array<"green" | "red">;
  /** Reviewer verdict per reviewed head; the last one repeats. */
  review?: Array<"approve" | "changes">;
  /** Per feedback round, whether the agent finds something to change. */
  feedbackChanges?: boolean[];
  /** Another merge leaves the first PR behind its base once. */
  fallsBehind?: boolean;
  /** The first PR conflicts and every merge attempt on it has failed. */
  conflicts?: boolean;
  /** The run crashes this many times after saving work on the branch. */
  diesAfterCheckpoint?: number;
  /** Body of each pull request in turn; the last repeats. Default: closes it. */
  prBodies?: string[];
  /** Runs instead of the coding agent and gives the loop its result. */
  repair?: (issue: FakeIssue) => Promise<RepairResult>;
}

/** The part of an issue run's result the loop acts on. */
export interface RepairResult {
  success: boolean;
  skipped?: boolean;
  failureKind?: CooldownFailureKind;
}

/** One pull request's GitHub-side state beyond the shared fake's. */
interface PrState {
  issue: number;
  head: string;
  ci: "pending" | "green" | "red";
  review: "none" | "approved" | "changes";
  findingId: number;
  answeredFinding: number;
  armed: boolean;
  behind: boolean;
  conflicting: boolean;
  comments: GitHubComment[];
}

/** One production deployment, newest last. */
export interface Deployment {
  repo: string;
  sha: string;
  state: "success" | "failure" | "in_progress";
}

/** What GitHub saw at the moment it merged a pull request. */
export interface MergeRecord {
  key: string;
  issue: number;
  ci: string;
  review: string;
  armed: boolean;
}

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** The shared fake plus CI, review, arming, conflicts and stale bases. */
export class HolidayGitHub extends FakeGitHub {
  readonly state = new Map<string, PrState>();
  readonly merges: MergeRecord[] = [];
  /** Commits saved on each branch, which nothing here ever deletes. */
  readonly branches = new Map<string, string[]>();
  /** Every GitHub write, as argv, for "what did the fleet never do". */
  readonly writes: string[][] = [];
  readonly deployments: Deployment[] = [];
  /** Body edits per issue, for the who-edited-this lookup. */
  private readonly edits = new Map<string, { login: string; at: string }[]>();
  private commentId = 1000;
  private commit = 0;
  private readonly raised = new Map<string, number>();
  private readonly pushes = new Map<string, number>();
  private readonly reviews = new Map<string, number>();
  readonly baseGh: (args: string[]) => Promise<string>;

  constructor(
    startIso: string,
    private readonly scripts: ReadonlyMap<string, Script>,
  ) {
    super({ startIso });
    this.baseGh = this.gh;
    this.gh = (args) => this.answer(args);
  }

  script(repo: string, issue: number): Script {
    return this.scripts.get(`${repo}#${issue}`) ?? {};
  }

  private next<T>(
    counts: Map<string, number>,
    key: string,
    list: readonly T[] | undefined,
    fallback: T,
  ): T {
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    return list?.[Math.min(n, list.length - 1)] ?? fallback;
  }

  /** Save a commit on a branch; returns its id. */
  save(repo: string, branch: string): string {
    const id = (++this.commit).toString(16).padStart(40, "0");
    const key = `${repo}:${branch}`;
    this.branches.set(key, [...(this.branches.get(key) ?? []), id]);
    return id;
  }

  /** A push restarts CI and voids the approval, as branch protection does. */
  push(repo: string, prNumber: number): void {
    const pr = this.prs.get(`${repo}#${prNumber}`)!;
    const s = this.state.get(`${repo}#${prNumber}`)!;
    s.head = this.save(repo, pr.head);
    s.ci = "pending";
    s.review = "none";
  }

  /** Somebody edits an issue's body. */
  editBody(repo: string, number: number, login: string, body: string): void {
    this.issue(repo, number).body = body;
    const key = `${repo}#${number}`;
    this.edits.set(key, [
      ...(this.edits.get(key) ?? []),
      { login, at: this.now() },
    ]);
  }

  /** Somebody applies a label, as their own timeline event. */
  async label(repo: string, n: number, login: string, label: string) {
    const actor = this.actor;
    this.actor = login;
    await this.baseGh(
      ["issue", "edit", String(n), "--repo", repo, "--add-label", label],
    );
    this.actor = actor;
  }

  /** The issue as `gh --json` serves it, with its edits and comments. */
  private issueView(raw: string, repo: string, number: number): unknown {
    const at = this.edits.get(`${repo}#${number}`)?.at(-1)?.at;
    const row = JSON.parse(raw);
    return {
      ...row,
      updatedAt: at && at > row.updatedAt ? at : row.updatedAt,
      comments: this.issue(repo, number).comments.map((c) => ({
        body: c.body,
        author: { login: c.author },
        createdAt: c.at,
      })),
    };
  }

  /** Issue reads and writes the shared fake lacks; undefined when it has it. */
  private async issueCall(
    args: string[],
    repo: string,
  ): Promise<string | undefined> {
    const titled = (query: string | undefined) => {
      const phrase = query?.match(/^"([^"]*)" in:title$/)?.[1];
      return phrase === undefined
        ? undefined
        : (title: string) => title.toLowerCase().includes(phrase.toLowerCase());
    };
    if (args[0] === "search" && args[1] === "issues") {
      const match = titled(args[2]);
      if (!match) return undefined;
      const state = flag(args, "--state");
      return JSON.stringify(
        [...this.issues.values()].filter((i) =>
          i.repo === repo && match(i.title) &&
          (state === undefined || i.state === state.toUpperCase())
        ).map((i) => ({
          number: i.number,
          title: i.title,
          closedAt: i.closedAt ?? null,
        })),
      );
    }
    if (args[0] !== "issue") return undefined;
    if (args[1] === "create") {
      const issue = this.addIssue({
        repo,
        title: flag(args, "--title")!,
        body: flag(args, "--body"),
        author: this.actor,
        labels: args.filter((_, i) => args[i - 1] === "--label"),
        milestone: flag(args, "--milestone"),
      });
      return `https://github.com/${repo}/issues/${issue.number}\n`;
    }
    if (args[1] === "list") {
      const rows = JSON.parse(await this.baseGh(args)) as {
        number: number;
        title: string;
      }[];
      const match = titled(flag(args, "--search"));
      return JSON.stringify(
        rows.filter((row) => !match || match(row.title)).map((row) =>
          this.issueView(JSON.stringify(row), repo, row.number)
        ),
      );
    }
    const number = Number(args[2]);
    if (args[1] === "view") {
      return JSON.stringify(
        this.issueView(await this.baseGh(args), repo, number),
      );
    }
    if (args[1] === "edit" && args.includes("--remove-milestone")) {
      this.issue(repo, number).milestone = "";
      return "";
    }
    if (args[1] === "edit" && args.includes("--body")) {
      this.editBody(repo, number, this.actor, flag(args, "--body")!);
      return "";
    }
    return undefined;
  }

  /** Deployments, ancestry and the two GraphQL reads, or undefined. */
  private releaseCall(args: string[], path: string): string | undefined {
    if (args[1] === "graphql") {
      const field = (name: string) =>
        args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ??
          "";
      const repo = `${field("owner")}/${field("name")}`;
      const number = Number(field("number"));
      const answer = (issue: unknown) =>
        JSON.stringify({ data: { repository: { issue } } });
      if (field("query").includes("userContentEdits")) {
        const edits = this.edits.get(`${repo}#${number}`) ?? [];
        return answer({
          userContentEdits: {
            totalCount: edits.length,
            nodes: edits.map((e) => ({
              editedAt: e.at,
              editor: { login: e.login },
            })).reverse(),
          },
          timelineItems: { totalCount: 0, nodes: [] },
        });
      }
      if (field("query").includes("closedByPullRequestsReferences")) {
        return answer({
          milestone: null,
          closedByPullRequestsReferences: {
            nodes: [...this.prs.values()].filter((pr) =>
              pr.repo === repo && pr.body.includes(`Closes #${number}`)
            ).map((pr) => ({
              merged: pr.state === "MERGED",
              mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
            })),
          },
        });
      }
      return undefined;
    }
    if (args.includes(".default_branch")) return this.defaultBranch;
    const at = path.match(/^repos\/([^/]+\/[^/]+)\/(.*)$/);
    if (!at) return undefined;
    const [, repo, rest] = at;
    if (/^deployments\?environment=production/.test(rest!)) {
      const id = this.deployments.findLastIndex((d) => d.repo === repo);
      const latest = this.deployments[id];
      return JSON.stringify(
        latest
          ? [{
            id: id + 1,
            sha: latest.sha,
            environment: "production",
            production_environment: true,
          }]
          : [],
      );
    }
    const status = rest!.match(/^deployments\/(\d+)\/statuses/);
    if (status) {
      const { state } = this.deployments[Number(status[1]) - 1]!;
      return JSON.stringify([{ state }]);
    }
    // Merge commits are numbered in order, all on the one default branch.
    const compare = rest!.match(/^compare\/(.+)\.\.\.(c[0-9a-f]{39})$/);
    if (compare && args.includes(".status")) {
      const [, base, head] = compare;
      if (base === this.defaultBranch) return "behind";
      return head! < base! ? "behind" : head === base ? "identical" : "ahead";
    }
    return undefined;
  }

  raise(issue: FakeIssue, branch: string): FakePr {
    const pr = this.openPr({
      repo: issue.repo,
      title: `${issue.title} (Issue #${issue.number})`,
      body: this.next(
        this.raised,
        `${issue.repo}#${issue.number}`,
        this.script(issue.repo, issue.number).prBodies,
        `Closes #${issue.number}`,
      ),
      author: FLEET_LOGIN,
      head: branch,
      base: this.defaultBranch,
    });
    const first = ![...this.state.entries()].some(([key, s]) =>
      key.startsWith(`${issue.repo}#`) && s.issue === issue.number
    );
    const script = this.script(issue.repo, issue.number);
    this.state.set(`${issue.repo}#${pr.number}`, {
      issue: issue.number,
      head: this.save(issue.repo, branch),
      ci: "pending",
      review: "none",
      findingId: 0,
      answeredFinding: 0,
      armed: false,
      behind: first && script.fallsBehind === true,
      conflicting: first && script.conflicts === true,
      comments: [],
    });
    return pr;
  }

  open(): Array<{ pr: FakePr; s: PrState }> {
    return [...this.prs.values()].filter((pr) => pr.state === "OPEN")
      .map((pr) => ({ pr, s: this.state.get(`${pr.repo}#${pr.number}`)! }));
  }

  comment(prKey: string, author: string, body: string): number {
    const id = ++this.commentId;
    this.state.get(prKey)!.comments.push({
      id,
      author,
      body,
      createdAt: this.now(),
      reactions: { thumbsUp: 0, eyes: 0, confused: 0 },
    });
    return id;
  }

  /** CI finishes, the reviewer reviews a green head, GitHub merges. */
  settle(): void {
    for (const { pr, s } of this.open()) {
      const key = `${pr.repo}#${pr.number}`;
      const issueKey = `${pr.repo}#${s.issue}`;
      const script = this.script(pr.repo, s.issue);
      if (s.ci === "pending") {
        s.ci = this.next(this.pushes, issueKey, script.ci, "green");
        continue;
      }
      const unanswered = s.review === "changes" &&
        s.answeredFinding < s.findingId;
      if (s.ci === "green" && s.review !== "approved" && !unanswered) {
        const verdict = this.next(
          this.reviews,
          issueKey,
          script.review,
          "approve",
        );
        s.review = verdict === "approve" ? "approved" : "changes";
        if (verdict === "changes") {
          s.findingId = this.comment(
            key,
            OWNER_LOGIN,
            "The retry loop drops the last attempt.",
          );
        }
        continue;
      }
      if (
        s.armed && s.ci === "green" && s.review === "approved" && !s.behind &&
        !s.conflicting
      ) {
        this.merges.push({
          key,
          issue: s.issue,
          ci: s.ci,
          review: s.review,
          armed: s.armed,
        });
        this.mergePr(pr.repo, pr.number);
      }
    }
  }

  private async answer(args: string[]): Promise<string> {
    const repo = flag(args, "--repo") ?? "";
    const write = (args[0] === "api" &&
      /^(POST|PATCH|PUT|DELETE)$/.test(flag(args, "-X") ?? "")) ||
      (args[0] !== "api" && args[0] !== "search" &&
        !["list", "view"].includes(args[1] ?? ""));
    if (write) this.writes.push(args);
    if (args[0] === "repo" && args[1] === "view") {
      return JSON.stringify({ viewerPermission: "WRITE" });
    }
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    return await this.issueCall(args, repo) ??
      (args[0] === "api" ? this.releaseCall(args, path) : undefined) ??
      await this.answerPr(args);
  }

  private answerPr(args: string[]): Promise<string> {
    const repo = flag(args, "--repo") ?? "";
    if (args[0] === "pr") {
      const key = `${repo}#${args[2]}`;
      const pr = this.prs.get(key);
      const s = this.state.get(key);
      if (args[1] === "comment" && s) {
        this.comment(key, this.actor, flag(args, "--body") ?? "");
        return Promise.resolve("");
      }
      if (args[1] === "close" && pr) {
        pr.state = "CLOSED";
        pr.closedAt = this.now();
        return Promise.resolve("");
      }
      if (args[1] === "merge" && s) {
        if (!args.includes("--auto")) {
          return Promise.reject(new Error("fake gh: only --auto may merge"));
        }
        s.armed = true;
        return Promise.resolve("");
      }
      if (args[1] === "view" && pr && s) {
        const view = {
          number: pr.number,
          title: pr.title,
          body: pr.body,
          state: pr.state,
          mergedAt: pr.mergedAt ?? null,
          mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
          isDraft: false,
          author: { login: pr.author },
          baseRefName: pr.base,
          headRefName: pr.head,
          headRefOid: s.head,
          mergeable: s.conflicting ? "CONFLICTING" : "MERGEABLE",
          autoMergeRequest: s.armed ? { enabledAt: this.now() } : null,
          mergeStateStatus: s.behind ? "BEHIND" : "CLEAN",
          reviewDecision: s.review === "approved"
            ? "APPROVED"
            : s.review === "changes"
            ? "CHANGES_REQUESTED"
            : "REVIEW_REQUIRED",
          labels: [],
          closingIssuesReferences: [{ number: s.issue }],
          isCrossRepository: false,
        };
        const jq = flag(args, "--jq") ?? flag(args, "-q");
        const field = jq?.match(/^\.(\w+)$/)?.[1];
        return Promise.resolve(
          field && !isPrLiveStateRead(args)
            ? String((view as Record<string, unknown>)[field] ?? "")
            : JSON.stringify(view),
        );
      }
    }
    if (args[0] === "api") {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      const m = path.match(
        /^repos\/([^/]+\/[^/]+)\/(?:issues|pulls)\/(\d+)\/comments/,
      );
      const s = m ? this.state.get(`${m[1]}#${m[2]}`) : undefined;
      if (m && s) {
        if (flag(args, "-X") === "POST") {
          const body = args.find((a) => a.startsWith("body="))?.slice(5) ?? "";
          const id = this.comment(`${m[1]}#${m[2]}`, this.actor, body);
          return Promise.resolve(JSON.stringify({ id }));
        }
        return Promise.resolve(JSON.stringify(
          s.comments.map((c) => ({
            id: c.id,
            body: c.body,
            user: { login: c.author },
            created_at: c.createdAt,
          })),
        ));
      }
      const checks = path.match(/\/commits\/([0-9a-f]{40})\/check-runs/);
      if (checks) {
        const at = [...this.state.values()].find((p) => p.head === checks[1]);
        return Promise.resolve(JSON.stringify({
          total_count: 1,
          check_runs: [{
            id: 1,
            name: "build",
            status: at?.ci === "pending" ? "in_progress" : "completed",
            conclusion: at?.ci === "green"
              ? "success"
              : at?.ci === "red"
              ? "failure"
              : null,
          }],
        }));
      }
      if (/\/commits\/[0-9a-f]{40}\/status$/.test(path)) {
        return Promise.resolve('{"state":"pending","statuses":[]}');
      }
      if (/\/commits\/[0-9a-f]{40}\/check-suites/.test(path)) {
        return Promise.resolve('{"check_suites":[]}');
      }
      if (/\/check-runs\/[0-9a-f]+$/.test(path)) {
        return Promise.resolve(JSON.stringify({
          name: "build",
          app_slug: "github-actions",
          details_url: null,
        }));
      }
      // Branch protection: the base requires checks and an up-to-date head.
      if (/\/rules\/branches\//.test(path)) {
        return Promise.resolve(
          args.includes("--jq") ? "required_status_checks" : JSON.stringify([[{
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: "build" }],
            },
          }]]),
        );
      }
      if (/\/branches\/[^/]+$/.test(path)) {
        return Promise.resolve(JSON.stringify({
          name: this.defaultBranch,
          protected: true,
          protection: {
            enabled: false,
            required_status_checks: {
              contexts: [],
              checks: [],
              enforcement_level: "off",
            },
          },
        }));
      }
    }
    return this.baseGh(args);
  }
}

const QUIET: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  security: () => {},
  skipReason: () => {},
  timing: () => {},
  scanSummary: () => {},
  workerSummary: () => {},
};

export interface HolidayFleet {
  hub: HolidayGitHub;
  repos: string[];
  /** Issue keys in claim order, one entry per claim. */
  claims: string[];
  /** Agent runs per lane and issue, so a retry can be shown to be bounded. */
  agentRuns: Map<string, number>;
  /** Which worker process held each claim. */
  hosts: string[];
  /** Claims the intake ended before any coding, and why. */
  intakes: string[];
  errors: string[];
  /** Issues the pickup check refused, and why (only with `auditJournal`). */
  refusals: string[];
  /** The audit journal's directory (only with `auditJournal`). */
  auditDir: string;
  /** One worker process: starts, works the ladder and queue, and exits. */
  runWorker(host: string): Promise<void>;
  close(): Promise<void>;
}

/** The worker's issue client over the hub, writing as the fleet login. */
export function hubIssueClient(hub: HolidayGitHub): GitHubClient {
  const unmodelled = (method: string) => () =>
    Promise.reject(new Error(`hubIssueClient: unmodelled ${method}`));
  return {
    getIssue: async (repo, n) => {
      const row = JSON.parse(
        await hub.gh(["issue", "view", String(n), "--repo", repo]),
      );
      return {
        ...row,
        labels: row.labels.map((l: { name: string }) => l.name),
        assignees: row.assignees.map((a: { login: string }) => a.login),
        author: row.author.login,
      };
    },
    editIssue: async (repo, n, { body }) => {
      await hub.gh(
        ["issue", "edit", String(n), "--repo", repo, "--body", body!],
      );
    },
    postComment: async (repo, n, body) => {
      await hub.gh(
        ["issue", "comment", String(n), "--repo", repo, "--body", body],
      );
      return undefined;
    },
    unassignIssue: async (repo, n, logins) => {
      for (const login of logins) {
        await hub.gh(
          ["issue", "edit", String(n), "--repo", repo].concat(
            ["--remove-assignee", login],
          ),
        );
      }
    },
    getIssueComments: unmodelled("getIssueComments"),
    addLabel: unmodelled("addLabel"),
    removeLabel: unmodelled("removeLabel"),
    assignIssue: unmodelled("assignIssue"),
    closeIssue: unmodelled("closeIssue"),
  };
}

export async function holidayFleet(
  hub: HolidayGitHub,
  repos: string[],
  options: {
    /** The agent on a verification-only issue, in place of a coding run. */
    verify?: (issue: FakeIssue) => Promise<RepairResult>;
    /** Keep an audit journal, as a real host does, so filings are recorded. */
    auditJournal?: boolean;
    /** Runs between the scan's choice of an issue and its pickup check. */
    beforePickup?: (issue: FakeIssue) => void;
    config?: Partial<WorkerConfig>;
  } = {},
): Promise<HolidayFleet> {
  // Module memos outlive a test: start from what this fake answers.
  _resetBaseProtectionMemo();
  // The approval store is a sibling of the work directory, so both sit inside
  // the one directory `close` removes.
  const root = await Deno.makeTempDir({ prefix: "holiday-fleet-" });
  const workDir = `${root}/work`;
  await Deno.mkdir(workDir);
  const config: WorkerConfig = {
    ...buildDefaultWorkerConfig(),
    workDir,
    repos,
    allowedAuthors: [OWNER_LOGIN],
    shuffleRepos: false,
    ...options.config,
  };
  const attestation: AttestationOptions | undefined = options.auditJournal
    ? {
      baseDir: `${workDir}/audit`,
      env: (name) =>
        ({ WORK_DIR: workDir, WORKER_UNIQUE_ID: "w", VIBE_RUN_ID: "r" })[name],
      log: () => {},
    }
    : undefined;
  const cooldowns: CooldownState = { entries: [] };
  const agentRuns = new Map<string, number>();
  const claims: string[] = [];
  const hosts: string[] = [];
  const intakes: string[] = [];
  const errors: string[] = [];
  const refusals: string[] = [];
  const deaths = new Map<string, number>();
  const count = (key: string) =>
    agentRuns.set(key, (agentRuns.get(key) ?? 0) + 1);
  const ok = <T>(value: T): Result<T> => ({ ok: true, value });
  const none = { ok: true as const, value: { processed: false } };

  /** Worker deps for a lane whose agent does, or does not, change code. */
  const laneDeps = (
    repo: string,
    prNumber: number,
    changes: boolean,
  ): WorkerDeps => {
    const key = `${repo}#${prNumber}`;
    const github: Partial<GitHubDeps> = {
      runGhCommand: hub.gh,
      createClient: (logger: Logger) => ({
        ...createMockDeps().github.createClient(logger),
        getIssueComments: () =>
          Promise.resolve([...hub.state.get(key)!.comments]),
        postComment: (_repo: string, _n: number, body: string) => {
          hub.comment(key, FLEET_LOGIN, body);
          return Promise.resolve(undefined);
        },
        updateComment: (_repo: string, id: number, body: string) => {
          const target = hub.state.get(key)!.comments.find((c) => c.id === id);
          if (!target) return Promise.reject(new Error("comment not found"));
          target.body = body;
          return Promise.resolve();
        },
      }),
    };
    return createMockDeps({
      claude: {
        runClaudeWithRetry: () =>
          Promise.resolve(ok({
            output: changes ? "Fixed it." : "",
            exitCode: 0,
            timedOut: false,
          })),
      } as unknown as Partial<WorkerDeps["claude"]>,
      github,
      git: {
        commitAndPushPending: (() => {
          if (changes) hub.push(repo, prNumber);
          return Promise.resolve(ok({
            committedNewChanges: changes,
            commitsPushed: changes ? 1 : 0,
            finalUnpushedCount: 0,
          }));
        }) as unknown as GitDeps["commitAndPushPending"],
      },
      pr: {
        enableAutoMerge: (options: Parameters<typeof enableAutoMerge>[0]) =>
          enableAutoMerge({ ...options, ghCommandFn: hub.gh, log: () => {} }),
      } as unknown as Partial<WorkerDeps["pr"]>,
    });
  };
  const verifyPushFn = () => {
    const sha = "f".repeat(40);
    return Promise.resolve({
      landed: true,
      localSha: sha,
      remoteSha: sha,
      reason: "the fake received it",
    });
  };
  const abandon = {
    gh: hub.gh,
    trustedAuthors: [FLEET_LOGIN],
    logger: QUIET,
  };

  const lanes: Partial<RunCoreDeps> = {
    findAndProcessCiFailure: async () => {
      const red = hub.open().find(({ s }) => s.ci === "red");
      if (!red) return none;
      const { pr, s } = red;
      count(`ci ${pr.repo}#${s.issue}`);
      const result = await processCiFailure({
        repo: pr.repo,
        prNumber: pr.number,
        branchName: pr.head,
        checkRunId: s.head,
        checkName: "build",
        encodedAnnotations: btoa(JSON.stringify([{
          path: "src/main.ts",
          start_line: 12,
          message: "error: cannot find symbol Bar",
        }])),
      }, {
        promptsDir: PROMPTS_DIR,
        logger: QUIET,
        deps: laneDeps(pr.repo, pr.number, true),
        ghCommandFn: hub.gh,
        stateDir: `${workDir}/ci-state`,
        workDir,
        workRoot: workDir,
        fleetLogins: [FLEET_LOGIN],
        maxAutoFixAttempts: 3,
        verifyPushFn,
        abandonPr: (request) => abandonAndRestart(request, abandon),
        actionsLogFn: () =>
          Promise.resolve({ kind: "not-applicable", reason: "test" } as const),
      });
      if (!result.ok) throw result.error;
      return ok({ processed: true });
    },

    findAndProcessPrFeedback: async () => {
      const held = hub.open().find(({ s }) =>
        s.review === "changes" && s.answeredFinding < s.findingId
      );
      if (!held) return none;
      const { pr, s } = held;
      const lane = `feedback ${pr.repo}#${s.issue}`;
      const round = agentRuns.get(lane) ?? 0;
      count(lane);
      const plan = hub.script(pr.repo, s.issue).feedbackChanges;
      const findingId = s.findingId;
      const result = await processPrFeedback({
        repo: pr.repo,
        prNumber: pr.number,
        branchName: pr.head,
        commentType: "issue",
        commentId: String(findingId),
        commentBody: s.comments.find((c) => c.id === findingId)!.body,
      }, {
        promptsDir: PROMPTS_DIR,
        logger: QUIET,
        deps: laneDeps(pr.repo, pr.number, plan?.[round] ?? true),
        workDir,
        workRoot: workDir,
        verifyPushFn,
        claimAuthorOptions: { fleetAuthors: [FLEET_LOGIN] },
      });
      if (!result.ok) throw result.error;
      s.answeredFinding = findingId;
      return ok({ processed: true });
    },

    findAndProcessMergeConflict: async () => {
      const stuck = hub.open().find(({ s }) => s.conflicting);
      if (!stuck) return none;
      const { pr, s } = stuck;
      count(`conflict ${pr.repo}#${s.issue}`);
      const attempts = agentRuns.get(`conflict ${pr.repo}#${s.issue}`)!;
      if (attempts <= CONFLICT_RESOLUTION_BUDGET) {
        // The merge itself is git work; its recorded conclusion is what counts.
        hub.comment(
          `${pr.repo}#${pr.number}`,
          FLEET_LOGIN,
          `${conflictFailedMarker(attempts, "ladder", s.head)}\n` +
            "Both sides rewrote src/main.ts.",
        );
        return ok({ processed: true });
      }
      const outcome = await abandonAndRestart({
        repo: pr.repo,
        prNumber: pr.number,
        branchName: pr.head,
        baseBranch: pr.base,
      }, abandon);
      if (outcome.outcome !== "abandoned") {
        throw new Error(`abandon: ${JSON.stringify(outcome)}`);
      }
      return ok({ processed: true });
    },

    ensureAutoMerge: async () => {
      const swept = await sweepAutoMerge({
        repos,
        isRepoAllowed: (repo) => repos.includes(repo),
        fleetAuthors: [FLEET_LOGIN],
        listOpenPrs: (repo) =>
          Promise.resolve(
            hub.open().filter(({ pr }) => pr.repo === repo).map(({ pr }) => ({
              number: pr.number,
              headRefName: pr.head,
              baseRefName: pr.base,
              isDraft: false,
              labels: [],
            })),
          ),
        prLiveState: (repo, pr) => readPrLiveState(repo, pr.number, hub.gh),
        updateBranchFn: (repo, number) => {
          const s = hub.state.get(`${repo}#${number}`)!;
          s.behind = false;
          hub.push(repo, number);
          return Promise.resolve(ok(undefined));
        },
        isMergeQueueBase: () => Promise.resolve(false),
        checkBaseIntegrity: () =>
          Promise.resolve({ action: "proceed" as const, disarmed: false }),
        attemptMerge: (repo, pr) =>
          enableAutoMerge({
            repo,
            prNumber: pr.number,
            headRefName: pr.headRefName!,
            baseRefName: pr.baseRefName!,
            ghCommandFn: hub.gh,
            authorOptions: { fleetAuthors: [FLEET_LOGIN] },
            retryDelay: 0,
            log: () => {},
          }),
        recordOutcome: () => {},
        invalidateOpenPrCache: () => Promise.resolve(),
        logger: QUIET,
      });
      return swept.ok ? ok(undefined) : swept;
    },

    closeIssuesForMergedPrs: async () => {
      await closeIssuesForMergedPrs(repos, FLEET_LOGIN, hub.gh);
      return ok(undefined);
    },
  };

  const release = (repo: string, number: number) => {
    const issue = hub.issue(repo, number);
    issue.assignees = issue.assignees.filter((a) => a !== FLEET_LOGIN);
  };

  async function runWorker(host: string): Promise<void> {
    hub.actor = FLEET_LOGIN;
    const start = hub.nowMs;
    const core = {
      ...createDefaultRunCoreConfig(),
      maxConcurrentIssues: 1,
      workDir,
    };
    const deps = createMockRunCoreDeps({
      ...lanes,
      now: () => hub.nowMs,
      sleep: () => {
        // One scan cycle: CI, the reviewer and GitHub get on with it.
        hub.settle();
        hub.advance(CYCLE_MINUTES);
        return Promise.resolve();
      },
      loadAndValidateConfig: () => Promise.resolve(ok(core)),
      logError: (message: string) => errors.push(`${host}: ${message}`),
      findNextIssue: async (options) => {
        const nowSeconds = Math.floor(hub.nowMs / 1000);
        const cache = await Deno.makeTempDir({ dir: workDir });
        // The scan's own deferral check reads the wall clock.
        const wallClock = Date.now;
        Date.now = () => hub.nowMs;
        let found: Awaited<ReturnType<typeof findOldestIssue>>;
        try {
          found = await findOldestIssue(config, {
            githubUser: FLEET_LOGIN,
            ghCommandFn: hub.gh,
            // The simulated clock outruns any TTL, so each scan reads afresh.
            cache: new IssueCache(cache, 600),
            selectionOptions: { randomFn: () => 0, randomPoolSize: 1 },
            isIssueInCooldown: (repo, number) =>
              isHeldByAnyCooldown(
                cooldowns,
                COOLDOWN_DEFAULTS.issueRetryCooldown,
                repo,
                number,
                { now: nowSeconds },
              ),
            ...(attestation
              ? {
                splitVerificationDeps: {
                  attestation,
                  dedupAuthors: { fleetAuthors: [FLEET_LOGIN] },
                  log: () => {},
                },
              }
              : {}),
            ...(options?.excludeIssues
              ? { excludeIssues: options.excludeIssues }
              : {}),
          });
        } finally {
          Date.now = wallClock;
        }
        if (!found.found) return ok(null);
        const [repo, number] = found.output.split("|");
        return ok({
          repo: repo!,
          issueNumber: Number(number),
          issueTitle: hub.issue(repo!, Number(number)).title,
          milestoneTitle: "",
        });
      },
      processIssue: async ({ repo, issueNumber }) => {
        const issue = hub.issue(repo, issueNumber);
        const key = `${repo}#${issueNumber}`;
        if (attestation) {
          options.beforePickup?.(issue);
          const pickup = await verifyPickupContentIntegrity({
            repo,
            issueNumber,
            issueTitle: issue.title,
            issueBody: issue.body,
            issueLabels: [...issue.labels],
            issueAuthor: issue.author,
            issueUpdatedAt: hub.now(),
            config,
            githubUser: FLEET_LOGIN,
          }, { ghFn: hub.gh, attestation });
          if (pickup.blocked) {
            refusals.push(`${key} ${pickup.reason}`);
            return ok({ success: false, skipped: true });
          }
        }
        claims.push(key);
        hosts.push(host);
        issue.assignees.push(FLEET_LOGIN);
        const script = hub.script(repo, issueNumber);
        if (script.repair) {
          return ok(await script.repair(issue));
        }
        // The real intake runs on every claim, before any coding.
        const ctx: IssueContext = {
          repo,
          issueNumber,
          issueTitle: issue.title,
          issueBody: issue.body,
          issueLabels: [...issue.labels],
          issueComments: "",
          githubUser: FLEET_LOGIN,
          milestoneTitle: issue.milestone,
          config,
        };
        const workerDeps = createMockDeps({
          github: { createClient: () => hubIssueClient(hub) },
          logger: QUIET,
        });
        const intake = await workOnIssueClarityPhase(
          ctx,
          {
            branchName: "",
            baseBranch: hub.defaultBranch,
            defaultBranch: hub.defaultBranch,
            repoPath: workDir,
            clarityStatus: "not_assessed",
            claudeOutput: "",
            executeStartTime: 0,
            baselineQualityPassed: true,
            baselineQualityOutput: "",
          },
          workerDeps,
          buildProductionIntakeDeps(ctx, workerDeps, hub.gh, {
            fleetAuthors: [FLEET_LOGIN],
          }, attestation),
        );
        if (intake.status === "failure") throw new Error(intake.reason);
        if (intake.status === "early_exit") {
          intakes.push(`${key} ${intake.reason}`);
          return ok({ success: true });
        }
        if (options.verify && isPureEvidence(issue.body)) {
          count(`verify ${key}`);
          return ok(await options.verify(issue));
        }
        const attempt = claims.filter((claim) => claim === key).length;
        const branch = `issue-${issueNumber}-work`;
        count(`issue ${key}`);
        const died = deaths.get(key) ?? 0;
        hub.save(repo, branch);
        if (died < (script.diesAfterCheckpoint ?? 0)) {
          deaths.set(key, died + 1);
          // The run never answers again: its host's shift ends, the loop gives
          // the claim back at the finish deadline, and another worker takes it.
          hub.advance(24 * 60);
          return await new Promise<never>(() => {});
        }
        hub.raise(
          issue,
          attempt > 1 && !died ? `${branch}-${attempt}` : branch,
        );
        release(repo, issueNumber);
        return ok({ success: true });
      },
      releaseClaim: (repo, number) => {
        release(repo, number);
        return Promise.resolve();
      },
      recordIssueCooldown: (repo, issueNumber, kind) => {
        cooldowns.entries.push({
          repo,
          issueNumber,
          timestamp: Math.floor(hub.nowMs / 1000),
          ...(kind ? { kind } : {}),
        });
        return Promise.resolve();
      },
    });
    try {
      await runCoreLoop(core, deps);
    } finally {
      resetRunTimelineForTests();
    }
    // A worker process always takes some time, even one that found nothing.
    if (hub.nowMs === start) hub.advance(CYCLE_MINUTES);
  }

  return {
    hub,
    repos,
    claims,
    agentRuns,
    hosts,
    intakes,
    errors,
    refusals,
    auditDir: `${workDir}/audit`,
    runWorker,
    close: () => Deno.remove(root, { recursive: true }),
  };
}

/** The same world as GitHub's REST GETs, for the census collectors. */
export function hubJson(hub: HolidayGitHub): GhJson {
  return (path) => {
    const [bare, query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    if (Number(params.get("page") ?? "1") > 1) return Promise.resolve([]);
    const m = bare!.match(/^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/);
    if (!m) return Promise.reject(new Error(`unexpected GET ${path}`));
    const repo = m[1]!, rest = m[2] ?? "";
    const row = (i: FakeIssue) => ({
      number: i.number,
      state: i.state.toLowerCase(),
      body: i.body,
      labels: i.labels.map((name) => ({ name })),
      created_at: i.createdAt,
      closed_at: i.closedAt ?? null,
      state_reason: i.state === "CLOSED" ? "completed" : null,
    });
    const mergedFor = (issue: number) =>
      [...hub.prs.values()].filter((pr) =>
        pr.repo === repo && pr.state === "MERGED" &&
        hub.state.get(`${repo}#${pr.number}`)?.issue === issue
      ).at(-1);
    if (rest === "") {
      return Promise.resolve({ default_branch: hub.defaultBranch });
    }
    if (rest === "issues") {
      return Promise.resolve(
        [...hub.issues.values()].filter((i) =>
          i.repo === repo &&
          i.state.toLowerCase() === params.get("state")
        ).map(row),
      );
    }
    let r = rest.match(/^issues\/(\d+)$/);
    if (r) return Promise.resolve(row(hub.issue(repo, Number(r[1]))));
    r = rest.match(/^issues\/(\d+)\/comments$/);
    if (r) {
      return Promise.resolve(
        hub.issue(repo, Number(r[1])).comments.map((c) => ({
          user: { login: c.author },
          body: c.body,
          created_at: c.at,
        })),
      );
    }
    r = rest.match(/^issues\/(\d+)\/timeline$/);
    if (r) {
      return Promise.resolve([{
        event: "closed",
        commit_id: mergedFor(Number(r[1]))?.mergeCommit ?? null,
      }]);
    }
    r = rest.match(/^commits\/([0-9a-fc]+)\/pulls$/);
    if (r) {
      return Promise.resolve(
        [...hub.prs.values()].filter((pr) => pr.mergeCommit === r![1]).map(
          (pr) => ({
            number: pr.number,
            base: { ref: pr.base, repo: { full_name: pr.repo } },
            merged_at: pr.mergedAt,
          }),
        ),
      );
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  };
}

/** Completion-report observations and open blockers for the hub's PRs. */
export function hubPrEvidence(
  hub: HolidayGitHub,
): Pick<PrCompletionInput, "prs" | "blockers"> {
  const prs: PrCompletionRecord[] = [];
  const blockers: PrCompletionInput["blockers"] = [];
  for (const pr of hub.prs.values()) {
    const s = hub.state.get(`${pr.repo}#${pr.number}`)!;
    prs.push({
      repo: pr.repo,
      number: pr.number,
      createdAt: pr.createdAt,
      baseRef: pr.base,
      defaultBranch: hub.defaultBranch,
      headRef: pr.head,
      headSha: s.head,
      state: pr.state.toLowerCase() as PrCompletionRecord["state"],
      mergedAt: pr.mergedAt ?? null,
      closedAt: pr.closedAt ?? null,
      actionsComplete: true,
    });
    if (pr.state !== "OPEN") continue;
    const open = (blocker: string) =>
      blockers.push({
        repo: pr.repo,
        prNumber: pr.number,
        blocker,
        startedAt: pr.createdAt,
        endedAt: null,
      });
    if (s.ci === "red") open("ci-failure");
    if (s.review === "changes") open("changes-requested");
  }
  return { prs, blockers };
}
