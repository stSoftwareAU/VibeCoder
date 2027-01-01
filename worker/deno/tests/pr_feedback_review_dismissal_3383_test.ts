/**
 * Review dismissal is retired only on a conclusive outcome (Issue #3383).
 *
 * `claim_pr_comment.ts` no longer dismisses a `pr_review` (CHANGES_REQUESTED
 * review) at claim time — the claim is a lease, renewed from the run's
 * heartbeat. `processPrFeedback` must dismiss the review only once the run
 * RETIRES it (a verified push, a rebuttal, or a hand-off),
 * and must CHARGE every other outcome as a failed attempt so the review is
 * retried at most twice rather than looping or wedging forever.
 *
 * Modelled on `pr_feedback_reviewer_no_change_test.ts` and
 * `pr_feedback_processor_milestone_fix_test.ts`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type PrFeedbackInput,
  type PrFeedbackProcessorDeps,
  processPrFeedback,
} from "../lib/pr_feedback_processor.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type {
  GitHubClient,
  GitHubIssue,
  Logger,
  WorkerConfig,
} from "../types.ts";
import type {
  ClaudeDeps,
  ConfigDeps,
  GitDeps,
  GitHubDeps,
  PrDeps,
} from "../lib/issue_worker_wiring.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";
import { prResponseMessagePath } from "../lib/pr_branch_preparation.ts";
import { buildQualityInstructions } from "../lib/repo_config.ts";
import { verifyFeedbackFix } from "../lib/pr_feedback_verifier.ts";
import { runPrePrVerifier } from "../lib/pre_pr_verifier.ts";
import {
  ARITHMETIC,
  rebuttalFixture,
} from "./support/review_rebuttal_fixture.ts";
import { git, gitOk } from "./support/git_repo_fixture.ts";
import { HOST_DISK_PARK_NOTE } from "../lib/heavy_build_gate.ts";
import { REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT } from "../lib/git_push.ts";
import { PrePushGateInfrastructureError } from "../lib/pre_push_gate.ts";
import {
  answerCommentsRead,
  isIssueCommentsRead,
  type RestComment,
} from "./support/fake_issue_comments.ts";

// Prompts resolve against this checkout, never the worker host's (Issue #844).
const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSilentLogger(): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

interface CapturedGh {
  comments: string[];
  labelsAdded: string[];
  calls: string[][];
}

function makeMockGithub(captured: CapturedGh): Partial<GitHubDeps> {
  return {
    runGhCommand: (args: string[]) => {
      captured.calls.push(args);
      if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
      if (args[0] === "pr" && args[1] === "comment") {
        const idx = args.indexOf("--body");
        if (idx >= 0 && args[idx + 1] !== undefined) {
          captured.comments.push(args[idx + 1] as string);
        }
      }
      if (args[0] === "api" && args.includes("-X")) {
        const xIdx = args.indexOf("-X");
        if (args[xIdx + 1] === "POST") {
          const endpoint = String(args[xIdx + 2] ?? "");
          if (endpoint.includes("/labels")) {
            const fIdx = args.indexOf("-f");
            if (fIdx >= 0) {
              const f = args[fIdx + 1] ?? "";
              if (f.startsWith("labels[]=")) {
                captured.labelsAdded.push(f.slice("labels[]=".length));
              }
            }
          }
          if (endpoint.includes("/comments")) {
            for (let i = 0; i < args.length - 1; i++) {
              if (args[i] === "-f") {
                const f = args[i + 1] ?? "";
                if (f.startsWith("body=")) {
                  captured.comments.push(f.slice("body=".length));
                }
              }
            }
          }
        }
      }
      if (args[0] === "issue" && args[1] === "edit") {
        const idx = args.indexOf("--add-label");
        if (idx >= 0 && args[idx + 1] !== undefined) {
          captured.labelsAdded.push(args[idx + 1] as string);
        }
      }
      if (args[0] === "label" && args[1] === "list") {
        return Promise.resolve("[]");
      }
      return Promise.resolve("");
    },
  };
}

/**
 * A `gh` stub whose `pr comment` call always fails — the transport is down,
 * so every reply the processor tries to post to the PR never lands. Used to
 * prove a settling branch must charge a failed attempt rather than retire a
 * review on the strength of a reply that was never posted (Issue #3408
 * review).
 */
function makeFailingPrCommentGithub(captured: CapturedGh): Partial<GitHubDeps> {
  return {
    runGhCommand: (args: string[]) => {
      captured.calls.push(args);
      if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
      if (args[0] === "pr" && args[1] === "comment") {
        return Promise.reject(new Error("gh API error: connection reset"));
      }
      if (args[0] === "label" && args[1] === "list") {
        return Promise.resolve("[]");
      }
      return Promise.resolve("");
    },
  };
}

/** A logger whose `warn` lines are collected, so a test can read them back. */
function makeWarnCapturingLogger(warns: string[]): Logger {
  return {
    ...makeSilentLogger(),
    warn: (message: string) => {
      warns.push(message);
    },
  };
}

/**
 * A `gh` stub for the processed-mark path (Issue #4511). The acting login is
 * `worker`, and the comment carries the worker's eyes reaction (id 99), so
 * `removeProcessedMark` has a reaction to DELETE. With `deleteFails`, that
 * DELETE rejects. Every other call falls through to {@link makeMockGithub}.
 */
function makeReactionGithub(
  captured: CapturedGh,
  deleteFails: boolean,
): Partial<GitHubDeps> {
  const inner = makeMockGithub(captured).runGhCommand as (
    args: string[],
  ) => Promise<string>;
  return {
    runGhCommand: (args: string[]) => {
      if (isPrLiveStateRead(args)) return inner(args);
      if (args[0] === "api" && args[1] === "user") {
        captured.calls.push(args);
        return Promise.resolve("worker\n");
      }
      if (args[0] === "api" && args.includes("DELETE")) {
        captured.calls.push(args);
        return deleteFails
          ? Promise.reject(new Error("gh API error: 503"))
          : Promise.resolve("");
      }
      if (args[0] === "api" && args.some((a) => a.includes("/reactions"))) {
        captured.calls.push(args);
        return Promise.resolve(JSON.stringify([{ id: 99, login: "worker" }]));
      }
      return inner(args);
    },
  };
}

function makeInput(overrides?: Partial<PrFeedbackInput>): PrFeedbackInput {
  return {
    repo: "org/repo",
    prNumber: 77,
    branchName: "issue-77-feedback",
    commentType: "pr_review",
    commentId: "rv-555",
    commentBody: "Please address the review findings.",
    ...overrides,
  };
}

/** How the `markCommentProcessed` spy answers once it has recorded the call. */
type MarkBehaviour = "ok" | "error" | "throw";

/** Records every settling call, in order, alongside `commitAndPushPending`. */
function makePrSpies(
  events: string[],
  markBehaviour: MarkBehaviour = "ok",
): Partial<PrDeps> {
  return {
    markCommentProcessed: ((
      _repo: string,
      commentType: string,
      commentId: string,
      _prNumber: number | undefined,
      outcome: string,
    ) => {
      events.push(
        `markCommentProcessed:${commentType}:${commentId}:${outcome}`,
      );
      if (markBehaviour === "throw") {
        return Promise.reject(new Error("dismissal transport blew up"));
      }
      if (markBehaviour === "error") {
        return Promise.resolve({
          ok: false,
          error: new Error("422 Unprocessable Entity"),
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
      // deno-lint-ignore no-explicit-any
    }) as any,
    handlePrCommentFailure: ((
      _repo: string,
      _prNumber: number,
      commentType: string,
      commentId: string,
      message: string,
    ) => {
      events.push(
        `handlePrCommentFailure:${commentType}:${commentId}:${message}`,
      );
      return Promise.resolve();
      // deno-lint-ignore no-explicit-any
    }) as any,
  };
}

interface RunOptions {
  input: PrFeedbackInput;
  events: string[];
  /** Per-call claude behaviour; index 0 is the first run, index 1 a retry. */
  runBehaviours?: Array<
    | "ok"
    | "nothing"
    | "rebuttal"
    | "handoff"
    | "fail"
    | "park"
    | "timeout"
    | "throw"
  >;
  commitAndPushResult?: {
    committedNewChanges: boolean;
    commitsPushed: number;
    finalUnpushedCount: number;
  };
  verifyPushFn?: PrFeedbackProcessorDeps["verifyPushFn"];
  promptsDir?: string;
  githubOverride?: Partial<GitHubDeps>;
  configOverride?: Partial<ConfigDeps>;
  markBehaviour?: MarkBehaviour;
  logger?: Logger;
  captured?: CapturedGh;
  feedbackVerifierFn?: PrFeedbackProcessorDeps["feedbackVerifierFn"];
  /** Real finalisation has no before-push callback when there is no work to push. */
  noPushCallback?: boolean;
  beforePushCallbacks?: number;
  qualityInstructions?: string;
  finaliseError?: string;
  /** The pre-push gate could not run: no verdict on the branch (#4630). */
  finaliseInfraError?: string;
  /** Trusted-author options, so earlier gate-infrastructure releases can be counted. */
  claimAuthorOptions?: PrFeedbackProcessorDeps["claimAuthorOptions"];
  unpushedState?: number | "error" | "throw";
}

async function runScenario(options: RunOptions) {
  const captured = options.captured ?? {
    comments: [],
    labelsAdded: [],
    calls: [],
  };
  const workDir = await Deno.makeTempDir();
  try {
    let callCount = 0;
    const prompts: string[] = [];
    const preFlightSpecs: Array<
      Parameters<GitDeps["commitAndPushPending"]>[4]
    > = [];
    const behaviours = options.runBehaviours ?? ["ok"];
    const mockClaude: Partial<ClaudeDeps> = {
      runClaudeWithRetry: (async (opts: { prompt: string }) => {
        const behaviour = behaviours[callCount] ?? "nothing";
        callCount++;
        prompts.push(opts.prompt);
        if (behaviour === "rebuttal") {
          await Deno.writeTextFile(
            prResponseMessagePath(workDir),
            `Rebuttal for ${options.input.commentId}: the finding does not ` +
              "apply — ran `deno test` and it passes.",
          );
        }
        if (behaviour === "handoff") {
          await Deno.writeTextFile(
            prResponseMessagePath(workDir),
            "This is out of scope for this PR. I've opened follow-up issue " +
              `${HANDOFF_ISSUE_REF} capturing the analysis.`,
          );
        }
        if (behaviour === "throw") {
          throw new Error("agent transport blew up");
        }
        if (behaviour === "fail") {
          return { ok: false, error: new Error("boom") };
        }
        if (behaviour === "park") {
          return {
            ok: false,
            error: new Error(
              "Claude invocation failed. " + HOST_DISK_PARK_NOTE,
            ),
          };
        }
        if (behaviour === "timeout") {
          return {
            ok: true,
            value: { output: "", exitCode: 1, timedOut: true },
          };
        }
        return {
          ok: true,
          value: { output: "", exitCode: 0, timedOut: false },
        };
      }) as unknown as ClaudeDeps["runClaudeWithRetry"],
    };

    const commitAndPushResult = options.commitAndPushResult ?? {
      committedNewChanges: false,
      commitsPushed: 0,
      finalUnpushedCount: 0,
    };
    let finalisations = 0;
    const gitOverrides: Partial<GitDeps> = {
      commitAndPushPending:
        (async (...args: Parameters<GitDeps["commitAndPushPending"]>) => {
          preFlightSpecs.push(args[4]);
          if (options.finaliseInfraError) {
            options.events.push("commitAndPushPending");
            return {
              ok: false,
              error: new PrePushGateInfrastructureError(
                options.finaliseInfraError,
              ),
            };
          }
          if (options.finaliseError) {
            return { ok: false, error: new Error(options.finaliseError) };
          }
          finalisations++;
          if (
            options.feedbackVerifierFn && args[7] && !options.noPushCallback &&
            finalisations <= (options.beforePushCallbacks ?? Infinity)
          ) {
            const verdict = await args[7]();
            if (!verdict.ok) return verdict;
          }
          options.events.push("commitAndPushPending");
          return Promise.resolve({ ok: true, value: commitAndPushResult });
        }) as unknown as GitDeps["commitAndPushPending"],
    };

    const deps = createMockDeps({
      claude: mockClaude,
      github: options.githubOverride ?? makeMockGithub(captured),
      git: gitOverrides,
      pr: makePrSpies(options.events, options.markBehaviour),
      ...(options.configOverride ? { config: options.configOverride } : {}),
    });

    const processorDeps: PrFeedbackProcessorDeps = {
      promptsDir: options.promptsDir ?? PROMPTS_DIR,
      logger: options.logger ?? makeSilentLogger(),
      deps,
      workDir,
      workRoot: workDir,
      feedbackVerifierFn: options.feedbackVerifierFn ??
        (() =>
          Promise.resolve({
            ok: true,
            value: undefined,
            settlementVerified: true,
          })),
      ...(options.claimAuthorOptions
        ? { claimAuthorOptions: options.claimAuthorOptions }
        : {}),
      qualityInstructions: options.qualityInstructions,
      describeUnpushedFn: async () => {
        options.events.push("measure-unpushed");
        if (options.unpushedState === "throw") {
          throw new Error("remote probe unavailable");
        }
        return options.unpushedState === "error"
          ? { ok: false, error: new Error("remote probe unavailable") }
          : {
            ok: true,
            value: {
              count: options.unpushedState ?? 1,
              sha: "head",
              source: "tracking-ref",
            },
          };
      },
      syncPrBodyFn: async () => {
        options.events.push("sync-body");
        return { ok: true, value: { status: "updated", issueNumber: 42 } };
      },
      ...(options.verifyPushFn ? { verifyPushFn: options.verifyPushFn } : {}),
    };

    const result = await processPrFeedback(options.input, processorDeps);
    return { captured, result, prompts, preFlightSpecs };
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

/** The follow-up issue a `handoff` run names (escape hatch, Issue #1826). */
const HANDOFF_ISSUE_REF = "org/repo#101";

/** The worker's own login — a trusted follow-up issue author (Issue #185). */
const WORKER_LOGIN = "worker";

/** A `createClient` stub whose `getIssue` reports a worker-filed follow-up. */
function makeHandoffClient(): GitHubClient {
  const notUsed = (m: string) =>
    Promise.reject<never>(new Error(`mock client: ${m} not used`));
  return {
    getIssue: (_repo: string, issueNumber: number): Promise<GitHubIssue> =>
      Promise.resolve({
        number: issueNumber,
        title: "follow-up",
        body: "",
        labels: [],
        author: WORKER_LOGIN,
        assignees: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    removeLabel: () => Promise.resolve(),
    getIssueComments: () => Promise.resolve([]),
    addLabel: () => notUsed("addLabel"),
    postComment: () => notUsed("postComment"),
    editIssue: () => notUsed("editIssue"),
    assignIssue: () => notUsed("assignIssue"),
    unassignIssue: () => notUsed("unassignIssue"),
    closeIssue: () => notUsed("closeIssue"),
  };
}

const REMOTE_CONFIRMS_PUSH = () =>
  Promise.resolve({
    landed: true,
    localSha: "f".repeat(40),
    remoteSha: "f".repeat(40),
    reason: "verified in test",
  });

/** The outcome each `markCommentProcessed` call was made with (Issue #3409). */
function dismissalOutcomes(events: string[]): string[] {
  return events
    .filter((e) => e.startsWith("markCommentProcessed:pr_review:"))
    .map((e) => e.split(":")[3] ?? "");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test("pr_review dismissal: timeout charges a failed attempt, never dismisses", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["timeout"],
  });

  assertEquals(result.ok, false);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "pr_review");
});

Deno.test("pr_review dismissal: agent error charges a failed attempt, never dismisses", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["fail"],
  });

  assertEquals(result.ok, false);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "pr_review");
});

Deno.test("pr_review dismissal: verified push dismisses once, after commitAndPushPending", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
  });

  assertEquals(result.ok, true);
  const dismissals = events.filter((e) => e.startsWith("markCommentProcessed"));
  assertEquals(dismissals.length, 1);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );

  const pushIdx = events.indexOf("commitAndPushPending");
  const dismissIdx = events.findIndex((e) =>
    e.startsWith("markCommentProcessed")
  );
  assertEquals(pushIdx < dismissIdx, true, "dismissal must follow the push");
  assertEquals(dismissalOutcomes(events), ["addressed"]);
});

Deno.test("pr_review dismissal: a verified push whose reply fails to post charges a failed attempt, never dismisses (Issue #3408 review)", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
    githubOverride: makeFailingPrCommentGithub(captured),
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "could not be posted");
});

Deno.test("pr_review dismissal: push not landed charges, does not dismiss", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: () =>
      Promise.resolve({
        landed: false,
        localSha: "f".repeat(40),
        remoteSha: "0".repeat(40),
        reason: "remote sha differs",
      }),
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "remote sha differs");
});

Deno.test("pr_review dismissal: rebuttal with no changes dismisses exactly once", async () => {
  const events: string[] = [];
  const { captured, result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["rebuttal"],
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    1,
  );
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
  assertEquals(
    captured.comments.some((c) => c.includes("Rebuttal for rv-555")),
    true,
  );
  assertEquals(dismissalOutcomes(events), ["rebuttal"]);
});

Deno.test("pr_review dismissal: a rebuttal that fails to post charges a failed attempt, never dismisses (Issue #3408 review)", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["rebuttal"],
    githubOverride: makeFailingPrCommentGithub(captured),
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "rebuttal");
  if (result.ok) {
    assertStringIncludes(result.value.summary, "charged as a failed attempt");
  }
});

Deno.test("pr_review dismissal: no fix, no rebuttal after in-run retry — charged for the next cycle, never dismissed or escalated (Issue #4304)", async () => {
  const events: string[] = [];
  const { captured, result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["nothing", "nothing"],
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    1,
  );
  assertEquals(captured.labelsAdded.includes("needs-human"), false);
});

Deno.test("pr_review dismissal: unsettled outcome (prompt build failure) is charged, never dismissed", async () => {
  const emptyPromptsDir = await Deno.makeTempDir();
  try {
    const events: string[] = [];
    const { result } = await runScenario({
      input: makeInput(),
      events,
      promptsDir: emptyPromptsDir,
    });

    // Confirms the failure mode this test exercises actually fired.
    assertEquals(result.ok, false);
    assertEquals(
      events.filter((e) => e.startsWith("markCommentProcessed")).length,
      0,
    );
    const failures = events.filter((e) =>
      e.startsWith("handlePrCommentFailure")
    );
    assertEquals(failures.length, 1);
  } finally {
    await Deno.remove(emptyPromptsDir, { recursive: true });
  }
});

Deno.test("pr_review dismissal: an 'issue' comment is unaffected — markCommentProcessed still runs before the push", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput({ commentType: "issue", commentId: "123" }),
    events,
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
  });

  assertEquals(result.ok, true);
  const markIdx = events.indexOf("markCommentProcessed:issue:123:addressed");
  const pushIdx = events.indexOf("commitAndPushPending");
  assertEquals(markIdx >= 0, true);
  assertEquals(markIdx < pushIdx, true, "issue comments mark before the push");
});

Deno.test("pr_review dismissal: an escape-hatch hand-off dismisses the review exactly once", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["handoff"],
    captured,
    githubOverride: {
      ...makeMockGithub(captured),
      createClient: (_logger: Logger) => makeHandoffClient(),
    },
    configOverride: {
      loadConfig: (() =>
        Promise.resolve(
          {
            repos: [] as string[],
            allowedAuthors: [WORKER_LOGIN],
          } as WorkerConfig,
        )) as ConfigDeps["loadConfig"],
    },
  });

  assertEquals(result.ok, true);
  if (result.ok) assertStringIncludes(result.value.summary, "escape hatch");
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    1,
  );
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
  assertEquals(dismissalOutcomes(events), ["handed_off"]);
});

Deno.test("pr_review dismissal: an escape-hatch hand-off whose reply fails to post charges a failed attempt, never dismisses (Issue #3408 review)", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["handoff"],
    captured,
    githubOverride: {
      ...makeFailingPrCommentGithub(captured),
      createClient: (_logger: Logger) => makeHandoffClient(),
    },
    configOverride: {
      loadConfig: (() =>
        Promise.resolve(
          {
            repos: [] as string[],
            allowedAuthors: [WORKER_LOGIN],
          } as WorkerConfig,
        )) as ConfigDeps["loadConfig"],
    },
  });

  assertEquals(result.ok, true);
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "hand-off");
});

Deno.test("pr_review dismissal: a failed dismissal after a verified push is logged as an error", async () => {
  const events: string[] = [];
  const errors: string[] = [];
  const logger = {
    ...makeSilentLogger(),
    error: (m: string) => errors.push(m),
  };
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
    markBehaviour: "error",
    logger,
  });

  assertEquals(result.ok, true);
  assertEquals(
    errors.some((m) => m.includes("could not dismiss the pr_review")),
    true,
    `expected the failed dismissal in the error log, got: ${
      errors.join(" | ")
    }`,
  );
  // A retired-but-undismissed review is not also charged as a failure.
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
});

Deno.test("pr_review dismissal: a throw before the review is settled charges it once and rethrows", async () => {
  const events: string[] = [];
  await assertRejects(
    () =>
      runScenario({
        input: makeInput(),
        events,
        runBehaviours: ["throw"],
      }),
    Error,
    "agent transport blew up",
  );

  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "agent transport blew up");
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
});

Deno.test("Issue #4511: a pr_review parked for host disk is released, not charged, and posts nothing", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const warns: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    captured,
    logger: makeWarnCapturingLogger(warns),
    runBehaviours: ["park"],
  });

  assertEquals(result.ok, true);
  assertEquals(result.ok && result.value.processed, false);
  // The fail-closed rule charges a pr_review that ends unsettled; a release
  // must settle it, so no failed attempt is recorded.
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    0,
  );
  assertEquals(captured.comments.length, 0);
  assert(warns.some((w) => w.includes("Issue #4511")));
});

/**
 * A parked comment's processed mark is taken back (Issue #4511): the eyes
 * reaction is DELETEd at the endpoint for its comment type, the comment is
 * not charged, and no PR comment is posted.
 */
async function assertParkReleasesMark(
  commentType: "issue" | "review",
  commentId: string,
  endpointFragment: string,
): Promise<void> {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const { result } = await runScenario({
    input: makeInput({ commentType, commentId }),
    events,
    captured,
    githubOverride: makeReactionGithub(captured, false),
    runBehaviours: ["park"],
  });

  assertEquals(result.ok, true);
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
  assertEquals(captured.comments.length, 0);
  const deletes = captured.calls
    .filter((args) => args[0] === "api" && args.includes("DELETE"))
    .map((args) => args.join(" "));
  assertEquals(deletes.length, 1);
  assertStringIncludes(deletes[0] ?? "", endpointFragment);
}

Deno.test("Issue #4511: a parked 'issue' comment releases its processed mark, is not charged, and posts nothing", () =>
  assertParkReleasesMark("issue", "ic-1", "issues/comments/ic-1/reactions/99"));

Deno.test("Issue #4511: a parked 'review' comment releases its processed mark, is not charged, and posts nothing", () =>
  assertParkReleasesMark("review", "rc-1", "pulls/comments/rc-1/reactions/99"));

Deno.test("Issue #4511: a plain agent failure on an 'issue' comment is still charged once", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput({ commentType: "issue", commentId: "ic-1" }),
    events,
    runBehaviours: ["fail"],
  });

  assertEquals(result.ok, false);
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "boom");
});

Deno.test("Issue #4511: a parked 'issue' comment whose mark cannot be removed is charged, so it is not stranded", async () => {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const warns: string[] = [];
  const { result } = await runScenario({
    input: makeInput({ commentType: "issue", commentId: "ic-1" }),
    events,
    captured,
    logger: makeWarnCapturingLogger(warns),
    githubOverride: makeReactionGithub(captured, true),
    runBehaviours: ["park"],
  });

  assertEquals(result.ok, false);
  const failures = events.filter((e) => e.startsWith("handlePrCommentFailure"));
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0] ?? "", "Claude execution failed");
  assert(warns.some((w) => w.includes("charging the attempt instead")));
});

Deno.test("pr_review dismissal: a throw after the review is retired is not charged as well", async () => {
  const events: string[] = [];
  await assertRejects(
    () =>
      runScenario({
        input: makeInput(),
        events,
        runBehaviours: ["ok"],
        commitAndPushResult: {
          committedNewChanges: true,
          commitsPushed: 1,
          finalUnpushedCount: 0,
        },
        verifyPushFn: REMOTE_CONFIRMS_PUSH,
        markBehaviour: "throw",
      }),
    Error,
    "dismissal transport blew up",
  );

  assertEquals(
    events.filter((e) => e.startsWith("markCommentProcessed")).length,
    1,
  );
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// Lease renewal wiring (Issue #3383)
// ---------------------------------------------------------------------------

const FLEET_AUTHOR = "vibe-coder-bot";

/**
 * A `gh` stub for the lease-renewal integration test: answers the PR
 * live-state read, reports the claim comment's posted id, and answers the
 * paginated comments read with the claim row the posted claim carried.
 */
function makeLeaseGithub(
  calls: string[][],
): { github: Partial<GitHubDeps>; postedBody: () => string | undefined } {
  let postedClaimBody: string | undefined;
  let sweepRead = false;
  const github: Partial<GitHubDeps> = {
    runGhCommand: (args: string[]) => {
      calls.push(args);
      if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
      if (args[0] === "pr" && args[1] === "comment") {
        const idx = args.indexOf("--body");
        postedClaimBody = idx >= 0 ? (args[idx + 1] as string) : undefined;
        return Promise.resolve(
          "https://github.com/org/repo/pull/77#issuecomment-901",
        );
      }
      if (
        args[0] === "api" &&
        String(args[1] ?? "").includes("issues/77/comments")
      ) {
        if (!sweepRead) {
          sweepRead = true;
          return Promise.resolve("[]");
        }
        const row = {
          id: 901,
          body: postedClaimBody ?? "",
          created_at: new Date().toISOString(),
          author: FLEET_AUTHOR,
        };
        return Promise.resolve(JSON.stringify([row]));
      }
      return Promise.resolve("");
    },
  };
  return { github, postedBody: () => postedClaimBody };
}

Deno.test(
  "pr_review dismissal: the heartbeat renews the claim's lease, and claiming never dismisses",
  async () => {
    const calls: string[][] = [];
    const { github } = makeLeaseGithub(calls);

    const workDir = await Deno.makeTempDir();
    try {
      const mockClaude: Partial<ClaudeDeps> = {
        runClaudeWithRetry: (() =>
          Promise.resolve({
            ok: true,
            value: { output: "", exitCode: 0, timedOut: false },
          })) as unknown as ClaudeDeps["runClaudeWithRetry"],
      };
      const gitOverrides: Partial<GitDeps> = {
        commitAndPushPending: (() =>
          Promise.resolve({
            ok: true,
            value: {
              committedNewChanges: false,
              commitsPushed: 0,
              finalUnpushedCount: 0,
            },
          })) as unknown as GitDeps["commitAndPushPending"],
      };

      const deps = createMockDeps({
        claude: mockClaude,
        github,
        git: gitOverrides,
      });

      const processorDeps: PrFeedbackProcessorDeps = {
        promptsDir: PROMPTS_DIR,
        logger: makeSilentLogger(),
        deps,
        workDir,
        workRoot: workDir,
        workerId: "worker-beta",
        claimAuthorOptions: { fleetAuthors: [FLEET_AUTHOR] },
        claimLeaseRenewMs: 0,
      };

      const result = await processPrFeedback(
        makeInput({ commentId: "4321" }),
        processorDeps,
      );
      assertEquals(result.ok, true);

      // The claim comment is renewed (PATCHed), not dismissed.
      const patched = calls.find((c) =>
        c[0] === "api" && c[1] === "-X" && c[2] === "PATCH" &&
        c[3] === "repos/org/repo/issues/comments/901"
      );
      assertEquals(
        patched !== undefined,
        true,
        "expected a lease renewal PATCH",
      );

      const dismissed = calls.some((c) =>
        c.some((a) => typeof a === "string" && a.includes("/dismissals"))
      );
      assertEquals(dismissed, false, "claiming must never dismiss the review");
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  },
);

Deno.test(
  "pr_review dismissal: with the default renew interval, the initial heartbeat does not PATCH",
  async () => {
    const calls: string[][] = [];
    const { github } = makeLeaseGithub(calls);

    const workDir = await Deno.makeTempDir();
    try {
      const mockClaude: Partial<ClaudeDeps> = {
        runClaudeWithRetry: (() =>
          Promise.resolve({
            ok: true,
            value: { output: "", exitCode: 0, timedOut: false },
          })) as unknown as ClaudeDeps["runClaudeWithRetry"],
      };
      const gitOverrides: Partial<GitDeps> = {
        commitAndPushPending: (() =>
          Promise.resolve({
            ok: true,
            value: {
              committedNewChanges: false,
              commitsPushed: 0,
              finalUnpushedCount: 0,
            },
          })) as unknown as GitDeps["commitAndPushPending"],
      };

      const deps = createMockDeps({
        claude: mockClaude,
        github,
        git: gitOverrides,
      });

      const processorDeps: PrFeedbackProcessorDeps = {
        promptsDir: PROMPTS_DIR,
        logger: makeSilentLogger(),
        deps,
        workDir,
        workRoot: workDir,
        workerId: "worker-beta",
        claimAuthorOptions: { fleetAuthors: [FLEET_AUTHOR] },
        // No claimLeaseRenewMs override — the default renew interval is
        // minutes away, so the single initial heartbeat record must not PATCH.
      };

      const result = await processPrFeedback(
        makeInput({ commentId: "4322" }),
        processorDeps,
      );
      assertEquals(result.ok, true);

      const patched = calls.some((c) =>
        c[0] === "api" && c[1] === "-X" && c[2] === "PATCH" &&
        c[3] === "repos/org/repo/issues/comments/901"
      );
      assertEquals(patched, false, "no renewal expected within the interval");
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  },
);

Deno.test("review-fix verifier - persistent findings stay outstanding without push or dismissal, and the PR stays armed (Issue #4291)", async () => {
  const events: string[] = [];
  let checks = 0;
  const { result, captured, prompts, preFlightSpecs } = await runScenario({
    input: makeInput(),
    events,
    qualityInstructions: buildQualityInstructions(undefined, "org/repo", {
      runBudgetSeconds: 600,
      pushGuarantee: "pr-review-verifier",
    }),
    runBehaviours: ["ok", "ok", "ok"],
    feedbackVerifierFn: () => {
      checks++;
      return Promise.resolve({
        ok: false,
        error: new Error("Earlier finding 1 remains partly fixed"),
      });
    },
  });
  assertEquals(checks, 2);
  assertEquals(
    preFlightSpecs,
    [
      REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
      REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
    ],
    "no pre-flight commands are configured, so the repair-with-CI-cargo spec gates the push (Issue #4630); the ShellCheck policy runs in every gate (Issue #4631)",
  );
  assertStringIncludes(
    prompts[0] ?? "",
    "The worker runs its fix verifier even without configured pre-flight commands",
  );
  assertEquals((prompts[0] ?? "").includes("runs no checks"), false);
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(result.ok && result.value.changesPushed, false);
  assertEquals(events.some((e) => e === "commitAndPushPending"), false);
  assertEquals(
    events.some((e) => e.startsWith("markCommentProcessed:")),
    false,
  );
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    1,
  );
  // Issue #4291: the review stays outstanding and GitHub holds the merge on
  // it; auto-merge stays armed and no label is added.
  assertEquals(
    captured.calls.some((args) => args.includes("--disable-auto")),
    false,
  );
  assertEquals(
    captured.calls.some((args) => args.includes("standing-violation")),
    false,
  );
});

Deno.test("review-fix verifier - an unsupported no-change rebuttal cannot retire the review", async () => {
  const events: string[] = [];
  let checks = 0;
  const { result, captured } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["rebuttal"],
    noPushCallback: true,
    feedbackVerifierFn: () => {
      checks++;
      return Promise.resolve({
        ok: false,
        error: new Error("No independent evidence for finding 1"),
      });
    },
  });
  assertEquals(checks, 1);
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(
    events.some((e) => e.startsWith("markCommentProcessed:")),
    false,
  );
  assertEquals(
    captured.comments.some((c) => c.startsWith("Rebuttal for")),
    false,
  );
  assertEquals(
    captured.calls.some((args) => args.includes("--disable-auto")),
    false,
  );
});

for (
  const state of [
    "current",
    "head changed",
    "base changed",
    "unreadable",
  ] as const
) {
  Deno.test(`feedback settlement - independently proved no-change rebuttal at ${state}`, async () => {
    const f = await rebuttalFixture();
    try {
      const events: string[] = [];
      const captured: CapturedGh = { comments: [], calls: [], labelsAdded: [] };
      const inner = makeMockGithub(captured).runGhCommand!;
      const verdicts = [f.disproof(ARITHMETIC)];
      const { result } = await runScenario({
        input: makeInput({ commentBody: ARITHMETIC }),
        events,
        captured,
        runBehaviours: ["rebuttal"],
        noPushCallback: true,
        githubOverride: {
          runGhCommand: (args) => {
            if (args.includes("headRefOid,baseRefOid")) {
              if (state === "unreadable") {
                throw new Error("live revisions unavailable");
              }
              return Promise.resolve(
                JSON.stringify({
                  headRefOid: state === "head changed" ? f.baseSha : f.headSha,
                  baseRefOid: state === "base changed" ? f.headSha : f.baseSha,
                }),
              );
            }
            return inner(args);
          },
        },
        feedbackVerifierFn: (input, deps) =>
          verifyFeedbackFix(input, {
            ...deps,
            runGh: async () =>
              JSON.stringify({
                baseRefName: "main",
                headRefName: "foreign",
                title: "Signed display",
                body: "Keep signed adjustments.",
              }),
            runGitCommand: async (args) => ({
              ok: true,
              value: await git(args, f.clone),
            }),
            verify: (actual) =>
              runPrePrVerifier({
                ...actual,
                repoPath: f.clone,
                baseRef: f.baseSha,
              }, f.deps(verdicts)),
          }),
      });
      assertEquals(result.ok && result.value.changesPushed, false);
      assertEquals(
        events.some((e) =>
          e === "markCommentProcessed:pr_review:rv-555:rebuttal"
        ),
        state === "current",
      );
      assertEquals(
        captured.comments.some((c) =>
          c.includes("Finding 1 independently disproved") &&
          c.includes("ledger from -3 to 0")
        ),
        state === "current",
      );
      assertEquals(
        (await gitOk(["rev-parse", "HEAD"], f.clone)).trim(),
        f.headSha,
      );
      assertEquals(
        captured.calls.some((a) => a.includes("--disable-auto")),
        false,
      );
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("review-fix verifier - recovery must clear before pushing", async () => {
  const events: string[] = [];
  let checks = 0;
  await runScenario({
    input: makeInput(),
    events,
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
    feedbackVerifierFn: () => {
      checks++;
      return Promise.resolve(
        checks === 1
          ? { ok: false, error: new Error("partial") }
          : { ok: true, value: undefined, settlementVerified: true },
      );
    },
  });
  assertEquals(checks, 2);
  assertEquals(events.filter((e) => e === "commitAndPushPending").length, 1);
  assertEquals(
    events.some((e) =>
      e.startsWith("markCommentProcessed:pr_review:rv-555:addressed")
    ),
    true,
  );
});

Deno.test("review-fix verifier - recovery can independently rebut a finding without manufacturing a commit", async () => {
  const events: string[] = [];
  let checks = 0;
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["ok", "rebuttal"],
    beforePushCallbacks: 1,
    feedbackVerifierFn: () =>
      Promise.resolve(
        ++checks === 1
          ? { ok: false, error: new Error("finding needs evidence") }
          : { ok: true, value: undefined, settlementVerified: true },
      ),
  });
  assertEquals(checks, 2);
  assertEquals(result.ok && result.value.changesPushed, false);
  assertEquals(
    events.filter((e) => e === "markCommentProcessed:pr_review:rv-555:rebuttal")
      .length,
    1,
  );
});

/**
 * A review-fix verifier that cannot run (Issue #6315). `priorReleases` earlier
 * fleet-authored verifier releases of this review sit on the PR, beside a
 * pre-push gate release of the same review, which must not spend this budget.
 */
async function runVerifierOutage(
  priorReleases: number,
  options: {
    agentPushedItself?: boolean;
    /** Issue #6536: both the GraphQL and the REST PR reads fail. */
    metadataUnreadable?: boolean;
  } = {},
) {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const prior: RestComment[] = [
    ...Array.from({ length: priorReleases }, () => ({
      user: { login: "fleet-bot" },
      body:
        "released <!-- vibe-gate-infra-release key=verifier-pr_review-rv-555 -->",
    })),
    {
      user: { login: "fleet-bot" },
      body: "<!-- vibe-gate-infra-release key=comment-pr_review-rv-555 -->",
    },
  ];
  const inner = makeMockGithub(captured).runGhCommand as (
    args: string[],
  ) => Promise<string>;
  let checks = 0;
  const { prompts, result } = await runScenario({
    input: makeInput(),
    events,
    captured,
    githubOverride: {
      runGhCommand: (args: string[]) => {
        if (isIssueCommentsRead(args)) return answerCommentsRead(args, prior);
        return inner(args);
      },
    },
    claimAuthorOptions: { fleetAuthors: ["fleet-bot"] },
    runBehaviours: ["ok"],
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 1,
      finalUnpushedCount: 0,
    },
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
    // Issue #6339: the agent pushed the fix itself, so finalisation has
    // nothing to push and no callback; the verifier runs in settlement mode.
    ...(options.agentPushedItself ? { noPushCallback: true } : {}),
    feedbackVerifierFn: (input, deps) => {
      checks++;
      assertEquals(input.settlementOnly === true, !!options.agentPushedItself);
      // Real verifyFeedbackFix; only the `pr view` metadata read and the
      // verifier's own verdict are stubbed.
      return verifyFeedbackFix(input, {
        ...deps,
        runGh: (args) =>
          options.metadataUnreadable &&
            (args.includes(
              "baseRefName,headRefName,headRefOid,title,body,files",
            ) ||
              (args[0] === "api" && args[1]?.includes("/pulls/")))
            ? Promise.reject(
              new Error(
                "Skipped gh pr view: GraphQL primary quota exhausted until 22:28:04",
              ),
            )
            : args.includes(
                "baseRefName,headRefName,headRefOid,title,body,files",
              )
            ? Promise.resolve(JSON.stringify({
              baseRefName: "main",
              headRefName: "foreign-branch",
              title: "Review fix",
              body: "claims",
              files: [],
            }))
            : deps.runGh(args),
        verify: () => {
          assert(
            !options.metadataUnreadable,
            "the verifier cannot run without the PR metadata",
          );
          return Promise.resolve({
            status: "not_checked",
            reason: "verifier reply was not usable",
          });
        },
      });
    },
  });

  assertEquals(checks, 1);
  // The verifier-recovery turn is identified by its prompt; the in-run
  // no-change retry (Issue #3246) is a separate path and is not counted.
  assertEquals(
    prompts.some((p) => p.includes("review-fix verifier blocked this round")),
    false,
    "an unavailable verifier must not trigger a recovery turn",
  );
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(result.ok && result.value.changesPushed, true);
  assertEquals(events.filter((e) => e === "commitAndPushPending").length, 1);
  // The review is never retired on an unverified fix.
  assertEquals(
    events.some((e) =>
      e.startsWith("markCommentProcessed:pr_review:rv-555:addressed")
    ),
    false,
  );
  return { events, captured };
}

Deno.test("review-fix verifier - an outage permits the fix push, keeps the review outstanding and is not charged (Issues #4509, #6315)", async () => {
  const { events, captured } = await runVerifierOutage(1);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    0,
    `a verifier outage must not be charged: ${events.join(", ")}`,
  );
  // One visible release, naming why verification was unavailable and carrying
  // the verifier's own marker; the gate release beside it did not count.
  const releases = captured.comments.filter((c) =>
    c.includes("vibe-gate-infra-release")
  );
  assertEquals(releases.length, 1, captured.comments.join("\n---\n"));
  assertStringIncludes(
    releases[0]!,
    "<!-- vibe-gate-infra-release key=verifier-pr_review-rv-555 -->",
  );
  assertStringIncludes(releases[0]!, "release 2 of 2");
  assertStringIncludes(releases[0]!, "verifier reply was not usable");
  assertStringIncludes(releases[0]!, "The fix was pushed");
});

Deno.test("review-fix verifier - an outage whose releases are spent is charged (Issue #6315)", async () => {
  const { events, captured } = await runVerifierOutage(2);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    1,
    events.join(", "),
  );
  assertEquals(
    captured.comments.some((c) => c.includes("key=verifier-pr_review-rv-555")),
    false,
    "no further release is recorded once the cap is reached",
  );
});

Deno.test("review-fix verifier - an outage after the agent pushed the fix itself is released, not charged (Issue #6339)", async () => {
  const { events, captured } = await runVerifierOutage(1, {
    agentPushedItself: true,
  });
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    0,
    `a verifier outage must not be charged: ${events.join(", ")}`,
  );
  const releases = captured.comments.filter((c) =>
    c.includes("key=verifier-pr_review-rv-555")
  );
  assertEquals(releases.length, 1, captured.comments.join("\n---\n"));
  assertStringIncludes(releases[0]!, "verifier reply was not usable");
  assertStringIncludes(releases[0]!, "The fix was pushed");
});

Deno.test("review-fix verifier - an already-pushed fix's outage with releases spent is charged (Issue #6339)", async () => {
  const { events } = await runVerifierOutage(2, { agentPushedItself: true });
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    1,
    events.join(", "),
  );
});

for (const agentPushedItself of [false, true]) {
  Deno.test(
    `review-fix verifier - unreadable PR metadata starts no recovery and is released, not charged${
      agentPushedItself ? ", after the agent pushed the fix itself" : ""
    } (Issue #6536)`,
    async () => {
      const { events, captured } = await runVerifierOutage(1, {
        agentPushedItself,
        metadataUnreadable: true,
      });
      assertEquals(
        events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
        0,
        `an unreadable PR must not be charged: ${events.join(", ")}`,
      );
      const releases = captured.comments.filter((c) =>
        c.includes("key=verifier-pr_review-rv-555")
      );
      assertEquals(releases.length, 1, captured.comments.join("\n---\n"));
      assertStringIncludes(releases[0]!, "PR metadata could not be read");
      assertStringIncludes(releases[0]!, "The fix was pushed");
    },
  );
}

Deno.test("review-fix verifier - unreadable PR metadata with releases spent is charged (Issue #6536)", async () => {
  const { events } = await runVerifierOutage(2, { metadataUnreadable: true });
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure:")).length,
    1,
    events.join(", "),
  );
});

Deno.test("review-fix verifier - ordinary inline feedback retains its existing path", async () => {
  let checks = 0;
  await runScenario({
    input: makeInput({ commentType: "review" }),
    events: [],
    feedbackVerifierFn: () => {
      checks++;
      return Promise.resolve({ ok: true, value: undefined });
    },
  });
  assertEquals(checks, 0);
});

Deno.test("review-fix verifier - a pre-flight failure cannot turn a rebuttal into a resolved review", async () => {
  const events: string[] = [];
  const { result } = await runScenario({
    input: makeInput(),
    events,
    runBehaviours: ["rebuttal"],
    finaliseError: "pre-flight failed before verification",
  });
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(
    events.some((e) => e.startsWith("markCommentProcessed:")),
    false,
  );
  assertEquals(
    events.some((e) =>
      e.includes("handlePrCommentFailure:") && e.includes("pre-flight failed")
    ),
    true,
  );
});

for (const remoteState of ["confirmed", "unconfirmed", "throw"] as const) {
  Deno.test(`review-fix hold - body sync requires a verified remote: ${remoteState}`, async () => {
    const events: string[] = [];
    const { result, captured } = await runScenario({
      input: makeInput(),
      events,
      unpushedState: 2,
      verifyPushFn: () => {
        if (remoteState === "throw") throw new Error("remote unavailable");
        return Promise.resolve(
          remoteState === "confirmed"
            ? {
              landed: false,
              remoteSha: "abc123",
              reason: "local work remains",
            }
            : { landed: false, reason: "remote unavailable" },
        );
      },
      feedbackVerifierFn: (input, deps) => {
        assertEquals(input.branchName, makeInput().branchName);
        assertEquals(input.workerName, "");
        assertEquals(typeof input.githubUser, "string");
        assertEquals(typeof deps.runGitCommand, "function");
        return Promise.resolve({
          ok: false,
          error: new Error("Still a real defect"),
        });
      },
    });
    assertEquals(
      events.filter((e) => e === "sync-body").length,
      remoteState === "confirmed" ? 1 : 0,
    );
    assertEquals(result.ok && result.value.processed, false);
    assertEquals(result.ok && result.value.changesPushed, false);
    assertEquals(
      events.some((e) => e.startsWith("markCommentProcessed:")),
      false,
    );
    const failures = events.filter((e) =>
      e.startsWith("handlePrCommentFailure:")
    );
    assertEquals(failures.length, 1);
    if (remoteState === "confirmed") {
      assert(events.indexOf("sync-body") < events.indexOf(failures[0]!));
    }
    // Issue #4291: never a label or a disarm.
    assertEquals(
      captured.calls.some((args) => args.includes("standing-violation")),
      false,
    );
    assertEquals(
      captured.calls.some((args) => args.includes("--disable-auto")),
      false,
    );
  });
}

/**
 * PR #4896 review: the CI cargo checks a repair push now runs can fail as
 * infrastructure (no toolchain, host disk full, a workflow command the scanner
 * cannot reproduce). That is no verdict on the fix, so the feedback is
 * released for the next cycle, never charged as a failed attempt.
 */
async function assertGateInfraFaultReleases(
  commentType: "pr_review" | "issue",
  commentId: string,
): Promise<void> {
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const warns: string[] = [];
  const { result } = await runScenario({
    input: makeInput({ commentType, commentId }),
    events,
    captured,
    logger: makeWarnCapturingLogger(warns),
    githubOverride: makeReactionGithub(captured, false),
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 0,
      finalUnpushedCount: 1,
    },
    finaliseInfraError:
      "CI cargo check could not run: cargo clippy is not installed",
  });

  assertEquals(result.ok, true);
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
    `an infrastructure fault must not be charged: ${events.join(", ")}`,
  );
  // The release is recorded on the PR (one visible comment carrying the
  // marker the next cycle counts), and nothing else is posted.
  assertEquals(captured.comments.length, 1, captured.comments.join("\n---\n"));
  assert(
    captured.comments[0]!.includes(
      `<!-- vibe-gate-infra-release key=comment-${commentType}-${commentId} -->`,
    ),
    captured.comments[0],
  );
  // A `pr_review` carries no mark of its own (Issue #3383); any other comment
  // has its claim mark taken back so the next scan rediscovers it.
  assertEquals(
    captured.calls.filter((c) => c.includes("DELETE")).length,
    commentType === "pr_review" ? 0 : 1,
  );
  assert(warns.some((w) => w.includes("infrastructure")));
}

/**
 * A repeated gate-infrastructure fault stops being released: with the cap's
 * worth of earlier fleet-authored markers on the PR, the feedback is charged.
 */
async function runRepeatedGateFault(priorReleases: number) {
  // The PR's comments as the REST API returns them: the fleet's earlier
  // releases of this review, plus a stranger's copy of the marker, another
  // review's release and a plain fleet comment, none of which count.
  const marker =
    "<!-- vibe-gate-infra-release key=comment-pr_review-rv-777 -->";
  const prior: RestComment[] = [
    ...Array.from({ length: priorReleases }, () => ({
      user: { login: "fleet-bot" },
      body: `released for a gate fault ${marker}`,
    })),
    { user: { login: "stranger" }, body: marker },
    {
      user: { login: "fleet-bot" },
      body: "<!-- vibe-gate-infra-release key=comment-pr_review-rv-778 -->",
    },
    { user: { login: "fleet-bot" }, body: "Addressed the review." },
  ];
  const events: string[] = [];
  const captured: CapturedGh = { comments: [], labelsAdded: [], calls: [] };
  const inner = makeReactionGithub(captured, false).runGhCommand as (
    args: string[],
  ) => Promise<string>;
  const { result } = await runScenario({
    input: makeInput({ commentType: "pr_review", commentId: "rv-777" }),
    events,
    captured,
    githubOverride: {
      runGhCommand: (args: string[]) => {
        if (isIssueCommentsRead(args)) return answerCommentsRead(args, prior);
        return inner(args);
      },
    },
    claimAuthorOptions: { fleetAuthors: ["fleet-bot"] },
    commitAndPushResult: {
      committedNewChanges: true,
      commitsPushed: 0,
      finalUnpushedCount: 1,
    },
    finaliseInfraError: "CI's cargo checks cannot be reproduced locally",
  });
  return { events, captured, result };
}

Deno.test("PR #4896: a gate-infrastructure fault is released only up to the cap, then charged", async () => {
  const { events, captured } = await runRepeatedGateFault(2);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    1,
    `the repeated fault must be charged: ${events.join(", ")}`,
  );
  assertEquals(
    captured.comments.some((c) => c.includes("vibe-gate-infra-release")),
    false,
    "no further release is recorded once the cap is reached",
  );
});

Deno.test("PR #4896: a gate-infrastructure fault below the cap is still released and recorded", async () => {
  const { events, captured, result } = await runRepeatedGateFault(1);
  assertEquals(
    events.filter((e) => e.startsWith("handlePrCommentFailure")).length,
    0,
    events.join(", "),
  );
  assertEquals(result.ok && result.value.processed, false);
  assertEquals(
    captured.comments.filter((c) => c.includes("release 2 of 2")).length,
    1,
    captured.comments.join("\n---\n"),
  );
});

Deno.test("PR #4896: a pr_review whose pre-push gate fails as infrastructure is released, not charged", async () => {
  await assertGateInfraFaultReleases("pr_review", "rv-555");
});

Deno.test("PR #4896: an issue comment whose pre-push gate fails as infrastructure is released, not charged", async () => {
  await assertGateInfraFaultReleases("issue", "ic-321");
});

for (const pushed of [false, true]) {
  Deno.test(`review dismissal - a blocked finding is not called addressed or rebutted, pushed=${pushed} (Issue #6108)`, async () => {
    const f = await rebuttalFixture();
    try {
      const events: string[] = [];
      const captured: CapturedGh = { comments: [], calls: [], labelsAdded: [] };
      const inner = makeMockGithub(captured).runGhCommand!;
      const { result } = await runScenario({
        input: makeInput(),
        events,
        captured,
        runBehaviours: [pushed ? "ok" : "rebuttal"],
        ...(pushed
          ? {
            commitAndPushResult: {
              committedNewChanges: true,
              commitsPushed: 1,
              finalUnpushedCount: 0,
            },
            verifyPushFn: REMOTE_CONFIRMS_PUSH,
          }
          : { noPushCallback: true }),
        githubOverride: {
          runGhCommand: (args) =>
            args.includes("headRefOid,baseRefOid")
              ? Promise.resolve(
                JSON.stringify({
                  headRefOid: f.headSha,
                  baseRefOid: f.baseSha,
                }),
              )
              : inner(args),
        },
        feedbackVerifierFn: (input, deps) =>
          verifyFeedbackFix(input, {
            ...deps,
            runGh: () =>
              Promise.resolve(JSON.stringify({
                baseRefName: "main",
                headRefName: "foreign",
                title: "Signed display",
                body: "Keep signed adjustments.",
              })),
            runGitCommand: async (args) => ({
              ok: true,
              value: await git(args, f.clone),
            }),
            verify: () =>
              Promise.resolve({
                status: "checked",
                approve: true,
                blocking: [],
                review: {
                  summary: "",
                  findings: [],
                  testChanges: "none",
                  testChangeNotes: [],
                  unrelatedIssues: [],
                  checklist: [],
                  closure: [],
                  earlierFindings: [
                    { index: 1, verdict: "fixed", note: "done" },
                    { index: 2, verdict: "blocked", note: "waits on #9" },
                  ],
                },
                // deno-lint-ignore no-explicit-any
              } as any),
          }),
      });
      assert(result.ok, JSON.stringify(result));
      assertEquals(
        events.filter((e) => e.startsWith("markCommentProcessed:pr_review")),
        ["markCommentProcessed:pr_review:rv-555:blocked"],
      );
    } finally {
      await f.cleanup();
    }
  });
}
