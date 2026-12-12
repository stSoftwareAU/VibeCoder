/**
 * Tests for parking a human-gate CI check (Issue #2727, parent #2683).
 *
 * A failing check whose log carries a `vibe-human-gate: <step>` line waits on
 * a person. The CI-fix lane posts exactly one fleet-marked comment per pull
 * request per gate check naming the step, and then stays silent: no attempt
 * marker, no agent run, no label — on this pass or any later one, whatever
 * the head.
 *
 * The harness keeps the pull request's comments across passes, so a comment
 * one pass posts is what the next pass reads back — the same record every
 * host in the fleet sees.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type CiFixInput,
  type CiFixResult,
  type CiProcessorDeps,
  processCiFailure,
} from "../lib/pr_ci_processor.ts";
import type { CheckAnnotation } from "../lib/pr_spelling_processor.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type { GitHubComment, Logger } from "../types.ts";
import type {
  ClaudeDeps,
  GitDeps,
  GitHubDeps,
} from "../lib/issue_worker_wiring.ts";
import { buildCiHumanGateMarker } from "../lib/ci_fix_attempt_markers.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";
import { getCiCheckRetryCount } from "../lib/pr_ci_checks.ts";

// Prompts resolve against this checkout, never the worker host's (Issue #844).
const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

const FLEET_LOGIN = "vibe-bot";
const GATE_CHECK = "bootstrap-applied";
const STEP =
  "apply infra/bootstrap.yaml with AWS SSO, then add the bootstrap-applied label";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** One pull request's state, shared across passes. */
interface PrState {
  /** Comments on the pull request; posted comments are appended. */
  comments: GitHubComment[];
  /** Bodies posted by this harness, in order. */
  posted: string[];
  /** Every label mutation seen, through any route. */
  labelCalls: string[];
  /** How many times the agent ran. */
  agentRuns: number;
  errors: string[];
  /** When set, `pr comment` fails. */
  failPost?: boolean;
  /** When set, the comment read fails. */
  failRead?: boolean;
  /** Comment ids edited in place, in order (PR #2762). */
  edited: number[];
  /** When set, `updateComment` fails. */
  failEdit?: boolean;
  /** Workflow runs requested through the Actions fake. */
  reruns: string[];
  /** The base branch head the commits API reports (Issue #5751). */
  baseSha?: string;
  /** Compare API answer lines keyed by the recorded base commit. */
  baseCompare?: Record<string, string[]>;
  /** PR compare files; null represents an incomplete comparison. */
  prCompareFiles?: unknown[] | null;
}

function newPrState(overrides: Partial<PrState> = {}): PrState {
  return {
    comments: [],
    posted: [],
    labelCalls: [],
    agentRuns: 0,
    errors: [],
    edited: [],
    reruns: [],
    baseSha: "1".repeat(40),
    ...overrides,
  };
}

function fleetComment(id: number, body: string, author = FLEET_LOGIN) {
  return {
    id,
    body,
    author,
    createdAt: "2026-09-27T03:18:00Z",
    reactions: { thumbsUp: 0, eyes: 0, confused: 0 },
  };
}

function makeLogger(state: PrState): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: (message: string) => state.errors.push(message),
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

function makeGhRunner(state: PrState): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
    if (args[0] === "api" && args[1] === "repos/org/repo/actions/jobs/777") {
      return Promise.resolve(JSON.stringify({ run_id: 42 }));
    }
    if (args[0] === "run" && args[1] === "rerun") {
      state.reruns.push(args[2]!);
      return Promise.resolve("");
    }
    if (args[0] === "label" && args[1] === "list") return Promise.resolve("[]");
    if (args[0] === "api" && args[1]?.startsWith("repos/org/repo/commits/")) {
      return Promise.resolve(state.baseSha ?? "");
    }
    if (args[0] === "api" && args[1]?.startsWith("repos/org/repo/compare/")) {
      if (args[3]?.startsWith("{status, files:")) {
        return Promise.resolve(JSON.stringify({
          status: "ahead",
          files: state.prCompareFiles === undefined
            ? [{
              filename: "src/app.ts",
              status: "modified",
              sha: "f".repeat(40),
            }]
            : state.prCompareFiles,
        }));
      }
      const base = args[1].split("/compare/")[1]?.split("...")[0] ?? "";
      const answer = state.baseCompare?.[base] ??
        (base === state.baseSha ? ["identical", "0"] : []);
      return Promise.resolve(answer.join("\n"));
    }
    // A label mutation: `gh label …`, an `--add-label`/`--remove-label` flag,
    // or a REST call on a `/labels` endpoint — never a body's wording.
    const labelCall = args[0] === "label" ||
      args.some((arg) =>
        arg === "--add-label" || arg === "--remove-label" ||
        (arg.includes("/labels") && !arg.startsWith("body="))
      );
    if (labelCall) state.labelCalls.push(args.slice(0, 4).join(" "));

    const post = (body: string) => {
      state.posted.push(body);
      state.comments.push(fleetComment(1000 + state.posted.length, body));
    };
    if (args[0] === "pr" && args[1] === "comment") {
      if (state.failPost) {
        return Promise.reject(new Error("HTTP 502: Bad Gateway"));
      }
      const idx = args.indexOf("--body");
      if (idx >= 0 && args[idx + 1] !== undefined) post(args[idx + 1]!);
    }
    if (args[0] === "api" && args.includes("POST")) {
      for (let i = 0; i < args.length - 1; i++) {
        const field = args[i + 1] ?? "";
        if (args[i] === "-f" && field.startsWith("body=")) {
          post(field.slice("body=".length));
        }
      }
    }
    return Promise.resolve("");
  };
}

function makeInput(
  checkName: string,
  message: string,
  checkRunId = "111",
): CiFixInput {
  const annotations: CheckAnnotation[] = [
    { path: ".github", start_line: 1, message },
  ];
  return {
    repo: "org/repo",
    prNumber: 1492,
    branchName: "issue-1492-bootstrap",
    checkRunId,
    checkName,
    encodedAnnotations: btoa(JSON.stringify(annotations)),
    baseRef: "main",
  };
}

function makeInputFor(
  checkName: string,
  message: string,
  checkRunId: string,
  prNumber: number,
): CiFixInput {
  return { ...makeInput(checkName, message, checkRunId), prNumber };
}

function gateInput(checkName = GATE_CHECK, step = STEP, runId = "111") {
  return makeInput(checkName, `vibe-human-gate: ${step}`, runId);
}

/** Run one CI-fix pass against the shared pull-request state. */
async function runPass(
  state: PrState,
  input: CiFixInput,
  head = "a".repeat(40),
  fleetLogins: string[] = [FLEET_LOGIN],
  sharedStateDir?: string,
  now?: () => number,
  agentMessage?: string,
): Promise<CiFixResult> {
  const tmpDir = await Deno.makeTempDir();
  try {
    const runGh = makeGhRunner(state);
    const mockClaude: Partial<ClaudeDeps> = {
      runClaudeWithRetry: (async () => {
        state.agentRuns++;
        if (agentMessage !== undefined) {
          await Deno.writeTextFile(
            `${tmpDir}/.pr_response_message`,
            agentMessage,
          );
        }
        return await Promise.resolve({
          ok: true,
          value: { output: "", exitCode: 0, timedOut: false },
        });
      }) as unknown as ClaudeDeps["runClaudeWithRetry"],
    };
    const github: Partial<GitHubDeps> = {
      runGhCommand: runGh,
      ensureLabelExists: ((_repo: string, name: string) => {
        state.labelCalls.push(`ensure ${name}`);
        return Promise.resolve();
      }) as unknown as GitHubDeps["ensureLabelExists"],
      createClient: (() => ({
        ...createMockDeps().github.createClient({} as Logger),
        getIssueComments: () =>
          state.failRead
            ? Promise.reject(new Error("HTTP 500"))
            : Promise.resolve([...state.comments]),
        updateComment: (_r: string, id: number, body: string) => {
          if (state.failEdit) {
            return Promise.reject(new Error("HTTP 502: Bad Gateway"));
          }
          state.edited.push(id);
          state.comments = state.comments.map((c) =>
            c.id === id ? { ...c, body } : c
          );
          return Promise.resolve();
        },
        addLabel: (_r: string, _n: number, label: string) => {
          state.labelCalls.push(`add ${label}`);
          return Promise.resolve();
        },
        removeLabel: (_r: string, _n: number, label: string) => {
          state.labelCalls.push(`remove ${label}`);
          return Promise.resolve();
        },
      })) as unknown as GitHubDeps["createClient"],
    };
    const deps = createMockDeps({
      claude: mockClaude,
      github,
      git: {
        captureBranchHead: (() =>
          Promise.resolve({ ok: true, value: head })) as unknown as GitDeps[
            "captureBranchHead"
          ],
        commitAndPushPending: (() =>
          Promise.resolve({
            ok: true,
            value: {
              committedNewChanges: false,
              commitsPushed: 0,
              finalUnpushedCount: 0,
            },
          })) as unknown as GitDeps["commitAndPushPending"],
      },
    });
    const processorDeps: CiProcessorDeps = {
      promptsDir: PROMPTS_DIR,
      logger: makeLogger(state),
      deps,
      stateDir: sharedStateDir ?? `${tmpDir}/.ci_check_state`,
      workDir: tmpDir,
      workRoot: tmpDir,
      ghCommandFn: runGh,
      fleetLogins,
      ...(now === undefined ? {} : { now }),
    };
    const result = await processCiFailure(input, processorDeps);
    assert(result.ok, "processCiFailure returned an error");
    return result.value;
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

/** Every label call is the needs-human hold: ensure it exists, then add it. */
function onlyNeedsHumanAdds(state: PrState): boolean {
  return state.labelCalls.every((call) =>
    call === "ensure needs-human" || call === "add needs-human"
  );
}

function assertNoAttemptMarker(state: PrState): void {
  for (const body of state.posted) {
    assertEquals(body.includes("vibe-ci-fix-attempt"), false, body);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test("human gate - the first pass posts exactly one comment naming the step, and nothing else", async () => {
  const state = newPrState();
  const result = await runPass(state, gateInput());

  assertEquals(state.posted.length, 1);
  const body = state.posted[0]!;
  assertStringIncludes(body, `**${GATE_CHECK}**`);
  assertStringIncludes(body, `\` ${STEP} \``);
  assertStringIncludes(
    body,
    `<!-- vibe-ci-human-gate check="${GATE_CHECK}" head="${
      "a".repeat(40)
    }" -->`,
  );
  // Owner rule 2026-11-01: a human gate parks the whole PR as needs-human.
  assertEquals(state.labelCalls.includes("add needs-human"), true);
  assertEquals(onlyNeedsHumanAdds(state), true);
  assertEquals(state.agentRuns, 0);
  assertNoAttemptMarker(state);
  assertEquals(result.processed, true);
  assertEquals(result.changesPushed, false);
});

Deno.test("human gate - second and third passes, one on a new head, stay silent", async () => {
  const state = newPrState();
  await runPass(state, gateInput());
  const second = await runPass(state, gateInput());
  const third = await runPass(
    state,
    gateInput(GATE_CHECK, STEP, "222"),
    "b".repeat(40),
  );

  assertEquals(state.posted.length, 1);
  // The label is re-asserted on every pass and never removed.
  assertEquals(onlyNeedsHumanAdds(state), true);
  assertEquals(state.agentRuns, 0);
  assertNoAttemptMarker(state);
  assertEquals(second.processed, true);
  assertEquals(third.processed, true);
  // Same head: nothing edited. New head: the one comment is re-stamped.
  assertEquals(state.edited, [1001]);
  const body = state.comments[0]?.body ?? "";
  assertStringIncludes(body, `head="${"b".repeat(40)}"`);
  assertEquals(body.includes("a".repeat(40)), false);
  assertStringIncludes(body, STEP);
});

Deno.test("human gate - a pre-#2762 marker without a head is re-stamped with this head, not re-posted", async () => {
  const legacy = buildCiHumanGateMarker({ checkName: GATE_CHECK });
  const state = newPrState({
    comments: [fleetComment(5, `gate\n\n${legacy}`)],
  });
  const result = await runPass(state, gateInput());

  assertEquals(result.processed, true);
  assertEquals(state.posted, []);
  assertEquals(state.edited, [5]);
  assertStringIncludes(
    state.comments[0]?.body ?? "",
    `<!-- vibe-ci-human-gate check="${GATE_CHECK}" head="${
      "a".repeat(40)
    }" -->`,
  );
});

Deno.test("human gate - a failed re-stamp on a new head is unprocessed and fails loud", async () => {
  const state = newPrState();
  await runPass(state, gateInput());
  state.failEdit = true;
  const result = await runPass(
    state,
    gateInput(GATE_CHECK, STEP, "222"),
    "b".repeat(40),
  );

  assertEquals(result.processed, false);
  assertEquals(state.posted.length, 1);
  assertEquals(state.agentRuns, 0);
  assertEquals(state.errors.some((e) => e.includes("PR #2762")), true);
});

Deno.test("human gate - a changed step on a later pass still posts nothing", async () => {
  const state = newPrState();
  await runPass(state, gateInput());
  await runPass(state, gateInput(GATE_CHECK, "a different step", "333"));

  assertEquals(state.posted.length, 1);
});

Deno.test("human gate - a gate marker written outside the fleet is ignored", async () => {
  const forged = buildCiHumanGateMarker({ checkName: GATE_CHECK });
  const state = newPrState({
    comments: [fleetComment(1, forged, "drive-by-contributor")],
  });
  await runPass(state, gateInput());
  await runPass(state, gateInput());

  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, "vibe-ci-human-gate");
});

Deno.test("human gate - two gate checks on one PR get one comment each", async () => {
  const state = newPrState();
  await runPass(state, gateInput());
  await runPass(state, gateInput("release-approved", "approve the release"));
  await runPass(state, gateInput());
  await runPass(state, gateInput("release-approved", "approve the release"));

  assertEquals(state.posted.length, 2);
  assertStringIncludes(state.posted[0]!, `check="${GATE_CHECK}"`);
  assertStringIncludes(state.posted[1]!, `check="release-approved"`);
  assertEquals(state.agentRuns, 0);
});

Deno.test("human gate - a marker-read failure stands down without posting", async () => {
  const state = newPrState({ failRead: true });
  const result = await runPass(state, gateInput());

  assertEquals(result.processed, false);
  assertEquals(state.posted, []);
  assertEquals(state.agentRuns, 0);
  assertEquals(state.labelCalls, []);
});

Deno.test("human gate - an unresolved fleet identity posts nothing and fails loud", async () => {
  const state = newPrState();
  const result = await runPass(state, gateInput(), "a".repeat(40), []);

  assertEquals(result.processed, false);
  assertEquals(state.posted, []);
  assertEquals(state.agentRuns, 0);
  assertEquals(state.labelCalls, []);
  assert(
    state.errors.some((line) =>
      line.includes("Human-gate check not announced")
    ),
    `expected a loud error; got: ${state.errors.join(" | ")}`,
  );
});

Deno.test("human gate - a comment that cannot be posted is unprocessed and records nothing", async () => {
  const state = newPrState({ failPost: true });
  const result = await runPass(state, gateInput());

  assertEquals(result.processed, false);
  assertEquals(state.comments, []);
  assertEquals(state.agentRuns, 0);
  assertEquals(state.labelCalls, []);
  assert(
    state.errors.some((line) => line.includes("human-gate comment")),
    `expected a loud error; got: ${state.errors.join(" | ")}`,
  );

  // The next pass, with posting restored, announces the gate once.
  state.failPost = false;
  await runPass(state, gateInput());
  assertEquals(state.posted.length, 1);
});

Deno.test("human gate - a step carrying backticks and a mention renders inert", async () => {
  const state = newPrState();
  const hostile = "run ``` `x` ``` then ## Heading @someone [link](http://e)";
  await runPass(state, gateInput(GATE_CHECK, hostile));

  assertEquals(state.posted.length, 1);
  const body = state.posted[0]!;
  // The step sits on its own line in a code span whose fence is one longer
  // than the longest backtick run inside it, so neither the heading, the
  // link nor the mention is live Markdown.
  assertStringIncludes(
    body,
    "\n```` run ``` `x` ``` then ## Heading @someone [link](http://e) ````\n",
  );
});

Deno.test("human gate - a non-gate failure on the same PR still takes the cap-and-agent path", async () => {
  const state = newPrState();
  await runPass(state, gateInput());
  await runPass(
    state,
    makeInput(
      "semgrep",
      "semgrep: blocking code rules fired - detect-non-literal-regexp",
      "444",
    ),
  );

  assertEquals(state.agentRuns, 1);
  // Issue #4304: the ordinary code-fix path no longer labels the PR either;
  // the only label calls are the gate's needs-human hold.
  assertEquals(onlyNeedsHumanAdds(state), true);
  assertEquals(state.posted.length >= 2, true);
  assertStringIncludes(state.posted.at(-1)!, "<!-- vibe-ci-fix-attempt ");

  // The harness does see a label call when one is made: a secret already in
  // the base branch's history still escalates (a kept hard stop).
  const before = state.labelCalls.length;
  await runPass(
    state,
    makeInput("gitleaks", "gitleaks: aws-access-key detected", "555"),
  );
  assert(
    state.labelCalls.length > before,
    "expected the history-rewrite escalation",
  );
});

// ---------------------------------------------------------------------------
// Issue #5751 — an age-only verdict stands the lane down with no model call
// ---------------------------------------------------------------------------

Deno.test("Issue #5751 - an age-only CI failure spends no agent run, attempt, comment or label across passes", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const input = makeInput(
    "test",
    "vibe-dependency-age: left-pad 1.4.0 is inside the 72h minimum release " +
      "age; eligible alternatives exhausted; " +
      "earliest eligibility 2026-12-05T00:00:00Z\n" +
      "error: TS2345 skipped setup - module not installed",
  );
  for (const head of ["a".repeat(40), "b".repeat(40), "a".repeat(40)]) {
    const result = await runPass(
      state,
      input,
      head,
      [FLEET_LOGIN],
      undefined,
      now,
    );
    assertEquals(result.processed, false);
    assertEquals(result.changesPushed, false);
    assertStringIncludes(result.summary, "minimum release age");
  }
  assertEquals(
    state.agentRuns,
    0,
    "no model call while no release is eligible",
  );
  assertEquals(state.posted, [], "no PR churn");
  assertEquals(state.labelCalls, [], "no needs-human escalation");
  assertEquals(state.errors, []);
});

Deno.test("Issue #5751 - a dated verdict in name@version, range or prose form still stands down", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  for (
    const detail of [
      "left-pad@2.0.0; eligible alternatives exhausted; " +
      "earliest eligibility 2099-01-01T00:00:00Z",
      "serde ^1.0; eligible alternatives exhausted; " +
      "earliest eligibility 2099-01-01T00:00:00Z",
      "the newest release is too young; eligible alternatives exhausted; " +
      "earliest eligibility 2099-01-01T00:00:00Z",
    ]
  ) {
    const state = newPrState();
    const result = await runPass(
      state,
      makeInput("test", `vibe-dependency-age: ${detail}`),
      "a".repeat(40),
      [FLEET_LOGIN],
      undefined,
      now,
    );
    assertEquals(result.processed, false, detail);
    assertStringIncludes(result.summary, "minimum release age");
    assertEquals(state.agentRuns, 0, detail);
    assertEquals(state.labelCalls, [], detail);
  }
});

Deno.test("Issue #5751 - a dated age-only failure rechecks when eligibility arrives", async () => {
  let nowMs = Date.parse("2026-12-04T00:00:00Z");
  const now = () => nowMs;
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    const input = makeInput(
      "install",
      "vibe-dependency-age: left-pad 2.0.0; eligible alternatives exhausted; " +
        "earliest eligibility 2026-12-05T00:00:00Z",
      "777",
    );
    // Well past the default maxCiRetries on one check-run id.
    for (let pass = 0; pass < 8; pass++) {
      const result = await runPass(
        state,
        input,
        "a".repeat(40),
        [FLEET_LOGIN],
        stateDir,
        now,
      );
      assertEquals(result.processed, false);
      assertStringIncludes(result.summary, "minimum release age");
    }
    assertEquals(
      await getCiCheckRetryCount(stateDir, "org/repo", "777"),
      0,
      "the retry each poll records is given back",
    );
    assertEquals(state.agentRuns, 0);
    assertEquals(state.posted, []);
    assertEquals(state.labelCalls, []);
    assertEquals(state.reruns, []);
    nowMs += 24 * 60 * 60 * 1000;
    const due = await runPass(
      state,
      input,
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(due.processed, true);
    assertStringIncludes(due.summary, "eligibility reached");
    assertEquals(state.reruns, ["42"]);
    assertEquals(state.agentRuns, 0);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - clean Semgrep output stands down but a ShellCheck finding does not", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const age =
    "vibe-dependency-age: package 2.0.0; eligible alternatives exhausted; " +
    "earliest eligibility 2026-12-05T00:00:00Z\n";
  const clean = newPrState();
  const result = await runPass(
    clean,
    makeInput(
      "quality",
      age +
        "Semgrep scan summary: 0 findings.\nProcess completed with exit code 1",
    ),
    "a".repeat(40),
    [FLEET_LOGIN],
    undefined,
    now,
  );
  assertEquals(result.processed, false);
  assertEquals(clean.agentRuns, 0);
  const failed = newPrState();
  await runPass(
    failed,
    makeInput(
      "shellcheck",
      age + "In scripts/deploy.sh line 3:\necho $files\n" +
        "     ^----^ SC2086 (info): Double quote to prevent globbing and word splitting.\n" +
        "Process completed with exit code 1",
    ),
    "a".repeat(40),
    [FLEET_LOGIN],
    undefined,
    now,
  );
  assertEquals(failed.agentRuns, 1);
});

Deno.test("Issue #5751 - a dated age error without exhausted alternatives is diagnosed", async () => {
  const state = newPrState();
  await runPass(
    state,
    makeInput(
      "install",
      "vibe-dependency-age: package 2.0.0; earliest eligibility 2026-12-05T00:00:00Z",
    ),
    "a".repeat(40),
    [FLEET_LOGIN],
    undefined,
    () => Date.parse("2026-12-04T00:00:00Z"),
  );
  assertEquals(state.agentRuns, 1);
});

Deno.test("Issue #5751 - age stand-down does not hide a Deno lint failure", async () => {
  const state = newPrState();
  await runPass(
    state,
    makeInput(
      "deno lint",
      "vibe-dependency-age: package 2.0.0; eligible alternatives exhausted; " +
        "earliest eligibility 2026-12-05T00:00:00Z\n" +
        "error[no-explicit-any]: any type is not allowed\n --> a.ts:12:20\n" +
        "Process completed with exit code 1",
    ),
    "a".repeat(40),
    [FLEET_LOGIN],
    undefined,
    () => Date.parse("2026-12-04T00:00:00Z"),
  );
  assertEquals(state.agentRuns, 1);
});

// ---------------------------------------------------------------------------
// Issue #5751 — an agent-proven native age failure is remembered per repo
// ---------------------------------------------------------------------------

const NATIVE_AGE_LEFT_PAD =
  "ERR_PNPM_NO_MATURE_MATCHING_VERSION No matching version found for " +
  "left-pad@2.0.0 that satisfies the minimumReleaseAge";

function agentVerdict(eligibleAt: string): string {
  return "No eligible dependency graph exists.\n" +
    "vibe-dependency-age: left-pad 2.0.0; eligible alternatives exhausted; " +
    `earliest eligibility ${eligibleAt}`;
}

Deno.test("Issue #5751 - an agent-proven native age failure stands later PRs down until eligibility", async () => {
  let nowMs = Date.parse("2026-12-04T00:00:00Z");
  const now = () => nowMs;
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    const message = agentVerdict("2026-12-06T00:00:00Z");
    await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "701", 11),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      message,
    );
    assertEquals(state.agentRuns, 1, "the first failure is diagnosed once");

    const second = await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "702", 12),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      message,
    );
    assertEquals(second.processed, false);
    assertStringIncludes(second.summary, "minimum release age");
    assertEquals(state.agentRuns, 1, "no further agent run while recorded");

    nowMs = Date.parse("2026-12-06T00:00:01Z");
    await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "703", 13),
      "c".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 2, "the recheck runs the agent again");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - the agent's age verdict on a non-age failure records nothing", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    await runPass(
      state,
      makeInputFor(
        "test",
        "error: assertion failed: expected 1 got 2",
        "711",
        21,
      ),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
    assertEquals(state.agentRuns, 1);
    await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "712", 22),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 2, "nothing was recorded to stand down on");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - an incident for one package does not suppress another package's age failure", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "721", 31),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
    assertEquals(state.agentRuns, 1);
    await runPass(
      state,
      makeInputFor(
        "install",
        "ERR_PNPM_NO_MATURE_MATCHING_VERSION No matching version found for " +
          "is-odd@3.0.0 that satisfies the minimumReleaseAge",
        "722",
        32,
      ),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 2);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - a package named only elsewhere in the log does not suppress another package's age failure", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    await runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, "731", 41),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
    assertEquals(state.agentRuns, 1);
    await runPass(
      state,
      makeInputFor(
        "install",
        "Progress: resolved left-pad@2.0.0\n" +
          "ERR_PNPM_NO_MATURE_MATCHING_VERSION  No matching version found " +
          "for is-odd@3.0.0 that satisfies the minimumReleaseAge",
        "732",
        42,
      ),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 2, "the other package is still diagnosed");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - a repeat with a different relative age stands down but a new immature release is rechecked", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  try {
    const line = (stamp: string, age: string, version: string) =>
      `${stamp} ##[error]ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version ${version} ` +
      `(released ${age}) of left-pad does not meet the ` +
      "minimumReleaseAge constraint";
    await runPass(
      state,
      makeInputFor(
        "install",
        line("2026-12-04T00:00:01.0000000Z", "5 hours ago", "2.0.0"),
        "741",
        51,
      ),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
    assertEquals(state.agentRuns, 1);

    await runPass(
      state,
      makeInputFor(
        "install",
        line("2026-12-04T07:45:09.0000000Z", "2 days ago", "2.0.0"),
        "742",
        52,
      ),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 1, "the same failure stands down");

    await runPass(
      state,
      makeInputFor(
        "install",
        line("2026-12-04T08:00:00.0000000Z", "5 hours ago", "3.0.0"),
        "743",
        53,
      ),
      "c".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 2, "a new immature release is rechecked");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - pnpm publication cutoff changes do not repeat paid repair", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  const line = (cutoff: string) =>
    "ERR_PNPM_NO_MATURE_MATCHING_VERSION No matching version found for " +
    `left-pad@^2.0.0 published by Thu Dec 03 2026 ${cutoff} ` +
    "GMT+0000 (Coordinated Universal Time) while fetching it from " +
    "https://registry.npmjs.org/. Version 2.0.0 satisfies the specs but " +
    "was released at Thu Dec 03 2026 08:00:00 GMT+0000 (Coordinated Universal Time)";
  try {
    await runPass(
      state,
      makeInputFor("install", line("00:00:01"), "751", 54),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
    assertEquals(state.agentRuns, 1);
    await runPass(
      state,
      makeInputFor("install", line("07:45:09"), "752", 55),
      "b".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
    );
    assertEquals(state.agentRuns, 1, "the moving cutoff does not buy a repair");
    const ledger = JSON.parse(
      await Deno.readTextFile(`${stateDir}/dependency-incidents.json`),
    );
    assertEquals(ledger.length, 1);
    assertEquals(ledger[0].firstPr, 54);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - pnpm multiline age failures reuse the verified incident", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  const pass = (pr: number, version: string) =>
    runPass(
      state,
      makeInputFor(
        "install",
        "ERR_PNPM_NO_MATURE_MATCHING_VERSION  1 version does not meet the minimumReleaseAge constraint:\n" +
          `  left-pad@${version} released too recently`,
        String(pr),
        pr,
      ),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
  try {
    await pass(781, "2.0.0");
    assertEquals(state.agentRuns, 1);
    await pass(782, "2.0.0");
    assertEquals(state.agentRuns, 1, "the same violation stands down");
    await pass(783, "3.0.0");
    assertEquals(state.agentRuns, 2, "a changed violation is rechecked");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - the same age failure is rechecked once after a material base change, then stands down", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const baseA = "1".repeat(40);
  const baseB = "2".repeat(40);
  const state = newPrState({ baseSha: baseA });
  const stateDir = await Deno.makeTempDir();
  const pass = (run: string, pr: number, message?: string) =>
    runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, run, pr),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      message,
    );
  try {
    await pass("761", 61, agentVerdict("2026-12-06T00:00:00Z"));
    assertEquals(state.agentRuns, 1, "the first failure is diagnosed");

    // The base moved, but only source files changed: not material.
    state.baseCompare = { [baseA]: ["ahead", "1", "src/app.ts"] };
    await pass("762", 62);
    assertEquals(state.agentRuns, 1, "an unrelated base change stands down");

    // The base renamed the lockfile: the stored verdict is stale.
    state.baseCompare = {
      [baseA]: ["ahead", "1", "archive/old-lock.txt", "pnpm-lock.yaml"],
      [baseB]: ["identical", "0"],
    };
    state.baseSha = baseB;
    await pass("763", 63, agentVerdict("2026-12-06T00:00:00Z"));
    assertEquals(state.agentRuns, 2, "a material base change is rechecked");

    // The re-proved verdict now belongs to the new base, so the next repeat
    // compares from there and stands down without another paid run.
    await pass("764", 64);
    assertEquals(state.agentRuns, 2, "no repeated paid repair after recheck");
    const ledger = JSON.parse(
      await Deno.readTextFile(`${stateDir}/dependency-incidents.json`),
    );
    assertEquals(ledger.length, 1);
    assertEquals(ledger[0].baseSha, baseB);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - an unreadable base and another branch cannot reuse an incident", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState({ baseSha: undefined });
  const stateDir = await Deno.makeTempDir();
  const pass = (pr: number, baseRef: string) =>
    runPass(
      state,
      {
        ...makeInputFor("install", NATIVE_AGE_LEFT_PAD, String(pr), pr),
        baseRef,
      },
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
  try {
    await pass(771, "main");
    assertEquals(state.agentRuns, 1);
    state.baseSha = "1".repeat(40);
    await pass(772, "main");
    assertEquals(state.agentRuns, 2, "unknown base evidence cannot suppress");
    await pass(773, "main");
    assertEquals(state.agentRuns, 2, "verified main incident stands down");
    await pass(774, "release/1.x");
    assertEquals(state.agentRuns, 3, "another branch needs its own verdict");
    await pass(775, "release/1.x");
    await pass(776, "main");
    assertEquals(state.agentRuns, 3, "both verified incidents stand down");
    const ledger = JSON.parse(
      await Deno.readTextFile(`${stateDir}/dependency-incidents.json`),
    );
    assertEquals(ledger.length, 2);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Issue #5751 - identical age failures recheck changed PR dependency inputs", async () => {
  const now = () => Date.parse("2026-12-04T00:00:00Z");
  const state = newPrState();
  const stateDir = await Deno.makeTempDir();
  const pass = (pr: number) =>
    runPass(
      state,
      makeInputFor("install", NATIVE_AGE_LEFT_PAD, String(pr), pr),
      "a".repeat(40),
      [FLEET_LOGIN],
      stateDir,
      now,
      agentVerdict("2026-12-06T00:00:00Z"),
    );
  try {
    await pass(791);
    assertEquals(state.agentRuns, 1);
    state.prCompareFiles = [{
      filename: "package.json",
      status: "modified",
      sha: "b".repeat(40),
    }];
    await pass(792);
    assertEquals(state.agentRuns, 2, "a changed manifest needs diagnosis");
    await pass(793);
    assertEquals(state.agentRuns, 2, "the same manifest change stands down");

    state.prCompareFiles = [{
      filename: "package.json",
      status: "modified",
      sha: "c".repeat(40),
    }];
    await pass(794);
    assertEquals(state.agentRuns, 3, "different manifest content rechecks");

    state.prCompareFiles = null;
    await pass(795);
    assertEquals(state.agentRuns, 4, "unknown inputs cannot suppress");
    state.prCompareFiles = undefined;
    await pass(796);
    assertEquals(state.agentRuns, 4, "the original graph still stands down");
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});
