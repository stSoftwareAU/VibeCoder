/**
 * Tests for self-healing recovery wired into the live execute phase
 * (Issue #5726): repeated no-progress timeouts decompose through planning
 * before any billed agent call; a prior hand-off narrows the scope; productive
 * timeouts and lookup outages change nothing.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { workOnIssueExecuteClaude } from "../lib/phases/execute_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";
import { clarityRatesTooComplex } from "../lib/self_heal_recovery.ts";
import { buildPlanningHandoffMarker } from "../lib/planning_handoff.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import type { GitHubClient } from "../types.ts";

const FP1 = "0123456789ab";
const FP2 = "ba9876543210";
const ISSUE = 42;

interface Calls {
  addLabel: string[];
  postComment: string[];
}

function stubClient(calls: Calls, failAddLabel = false): GitHubClient {
  return {
    getIssue: () => {
      throw new Error("stub: getIssue not implemented");
    },
    getIssueComments: () => Promise.resolve([]),
    addLabel: (_r, _n, label) => {
      calls.addLabel.push(label);
      return failAddLabel
        ? Promise.reject(new Error("label API down"))
        : Promise.resolve();
    },
    removeLabel: () => Promise.resolve(),
    postComment: (_r, _n, body) => {
      calls.postComment.push(body);
      return Promise.resolve(undefined);
    },
    editIssue: () => Promise.resolve(),
    assignIssue: () => Promise.resolve(),
    unassignIssue: () => Promise.resolve(),
    closeIssue: () => Promise.resolve(),
  };
}

const timeoutAttempt = (fp: string): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: `no PR (\`timeout\`, phase \`execute\`)${fp ? ` work=${fp}` : ""}`,
});

/** A fleet-authored release comment carrying the real tally block. */
function releaseComment(fps: string[], login = "testbot") {
  const attempts = fps.map(timeoutAttempt);
  return {
    author: { login },
    body: `Released\n${
      formatAttemptBlock({ total: attempts.length, attempts })
    }`,
  };
}

function issueThread(
  fps: string[],
  extraComments: Array<{ author: { login: string }; body: string }> = [],
): string {
  return JSON.stringify({
    labels: [{ name: "work-on" }],
    comments: [releaseComment(fps), ...extraComments],
  });
}

function ctxFor(
  config = buildDefaultWorkerConfig(),
  body = "Do a lot of work.",
): IssueContext {
  return {
    repo: "org/repo",
    issueNumber: ISSUE,
    issueTitle: "Oversized issue",
    issueBody: body,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "testbot",
    config,
  };
}

function stateFor(): PhaseState {
  return {
    branchName: "issue-42-oversized",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/test-repo",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
}

function harness(
  ghAnswer: () => Promise<string>,
  failAddLabel = false,
) {
  const calls: Calls = { addLabel: [], postComment: [] };
  const agent = { prompts: [] as string[] };
  const warns: string[] = [];
  const deps = createMockDeps({
    logger: { warn: ((m: string) => void warns.push(m)) as never },
    github: {
      createClient: () => stubClient(calls, failAddLabel),
      runGhCommand: (args: string[]) =>
        args[0] === "issue" && args[1] === "view"
          ? ghAnswer()
          : Promise.resolve(""),
    },
    claude: {
      runClaudeWithRetry: ((opts: { prompt: string }) => {
        agent.prompts.push(opts.prompt);
        return Promise.resolve({
          ok: true,
          value: { output: "done", exitCode: 0, timedOut: false },
        });
      }) as never,
    },
    git: {
      runGitCommand: (() =>
        Promise.resolve({
          ok: true,
          value: { stdout: "M src/main.ts", stderr: "", code: 0 },
        })) as never,
    },
  });
  return { calls, agent, warns, deps };
}

Deno.test("execute_phase self-heal - repeated no-progress timeouts decompose before any agent call (Issue #5726)", async () => {
  const h = harness(() => Promise.resolve(issueThread([FP1, FP1])));
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);

  assertEquals(result.status, "early_exit");
  assertEquals((result as { reason: string }).reason, "self_heal_decomposed");
  assertEquals(h.agent.prompts.length, 0, "no billed invocation");
  assertEquals(h.calls.addLabel, [ctxFor().config.planningLabel]);
  assertEquals(h.calls.postComment.length, 1);
  assertStringIncludes(h.calls.postComment[0]!, "## Handed off to planning");
});

Deno.test("execute_phase self-heal - a prior hand-off narrows the scope instead (Issue #5726)", async () => {
  const h = harness(() =>
    Promise.resolve(issueThread([FP1, FP1], [{
      author: { login: "someone" },
      body: buildPlanningHandoffMarker(),
    }]))
  );
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);

  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1);
  assertStringIncludes(h.agent.prompts[0]!, `Part of #${ISSUE}`);
  assertStringIncludes(h.agent.prompts[0]!, "## Recovery");
  assertEquals(h.calls.addLabel, [], "no second hand-off");
  assertEquals(h.calls.postComment, []);
});

Deno.test("execute_phase self-heal - a failed hand-off narrows the scope instead (Issue #5726)", async () => {
  const h = harness(() => Promise.resolve(issueThread([FP1, FP1])), true);
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);

  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1, "the agent still runs");
  assertStringIncludes(h.agent.prompts[0]!, `Part of #${ISSUE}`);
  assertStringIncludes(h.agent.prompts[0]!, "## Recovery");
  assertEquals(h.calls.addLabel, [ctxFor().config.planningLabel]);
  assertEquals(h.calls.postComment, [], "no hand-off comment");
});

Deno.test("execute_phase self-heal - productive timeouts add no recovery note (Issue #5726)", async () => {
  const h = harness(() => Promise.resolve(issueThread([FP1, FP2])));
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);

  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1);
  assert(!h.agent.prompts[0]!.includes("## Recovery"));
  assertEquals(h.calls.addLabel, []);
});

Deno.test("execute_phase self-heal - a lookup failure proceeds and warns (Issue #5726)", async () => {
  const h = harness(() => Promise.reject(new Error("gh outage")));
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);

  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1);
  assert(!h.agent.prompts[0]!.includes("## Recovery"));
  assert(h.warns.some((w) => w.includes("Self-heal lookup failed")));
  assertEquals(h.calls.addLabel, []);
});

Deno.test("execute_phase self-heal - reads a tally written by a service_accounts sibling (Issue #5726)", async () => {
  const thread = (login: string) =>
    JSON.stringify({
      labels: [{ name: "work-on" }],
      comments: [releaseComment([FP1, FP1], login)],
    });
  const config = {
    ...buildDefaultWorkerConfig(),
    serviceAccounts: ["sibling-bot"],
    fleetPrAuthors: [],
  };
  const h = harness(() => Promise.resolve(thread("sibling-bot")));
  const result = await workOnIssueExecuteClaude(
    ctxFor(config),
    stateFor(),
    h.deps,
  );
  assertEquals(result.status, "early_exit");
  assertEquals((result as { reason: string }).reason, "self_heal_decomposed");

  // A trusted human in `allowed_authors` does not write attempt tallies.
  const human = harness(() => Promise.resolve(thread("trusted-human")));
  const proceed = await workOnIssueExecuteClaude(
    ctxFor({ ...config, allowedAuthors: ["trusted-human"] }),
    stateFor(),
    human.deps,
  );
  assertEquals(proceed.status, "continue");
  assertEquals(human.calls.addLabel, []);
});

Deno.test("execute_phase self-heal - a resumed timeout that changed nothing opens no draft PR (Issue #5726)", async () => {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-" });
  try {
    const ghCalls: string[][] = [];
    const deps = createMockDeps({
      github: {
        createClient: () => stubClient({ addLabel: [], postComment: [] }),
        runGhCommand: (args: string[]) => {
          ghCalls.push(args);
          return args[0] === "issue" && args[1] === "view"
            ? Promise.resolve(issueThread([]))
            : Promise.resolve("[]");
        },
      },
      claude: {
        runClaudeWithRetry: (() =>
          Promise.resolve({
            ok: true,
            value: { output: "", exitCode: 1, timedOut: true },
          })) as never,
      },
      git: {
        // A clean tree whose HEAD is the already-pushed resumed tip.
        runGitCommand: ((args: string[]) =>
          Promise.resolve({
            ok: true,
            value: {
              stdout: args[0] === "ls-tree"
                ? "100644 blob 0123456789abcdef0123456789abcdef01234567\tsrc/a.ts\n"
                : "",
              stderr: "",
              code: 0,
            },
          })) as never,
      },
    });
    const state: PhaseState = {
      ...stateFor(),
      repoPath,
      resumedFromCheckpoint: true,
    };
    await workOnIssueExecuteClaude(ctxFor(), state, deps);

    assert(
      /^[0-9a-f]{12}$/.test(state.workFingerprint ?? ""),
      "the unchanged branch is still fingerprinted",
    );
    assertEquals(state.preservedWip, undefined, "nothing was preserved");
    assert(
      !ghCalls.some((a) => a[0] === "pr" && a[1] === "create"),
      `no draft continuation PR: ${JSON.stringify(ghCalls)}`,
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

/** A resumed, clean, timed-out run with an open PR for the issue. */
async function resumedTimeoutRun(
  fps: string[],
  openPr: boolean,
  scheduled = false,
  thread?: string,
): Promise<{ result: { status: string }; state: PhaseState }> {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-open-" });
  try {
    const deps = createMockDeps({
      github: {
        createClient: () => stubClient({ addLabel: [], postComment: [] }),
        runGhCommand: (args: string[]) =>
          args[0] === "issue" && args[1] === "view"
            ? Promise.resolve(thread ?? issueThread(fps))
            : args[0] === "pr" && args[1] === "view"
            ? Promise.resolve(JSON.stringify({ state: "OPEN" }))
            : Promise.resolve("[]"),
      },
      pr: {
        findExistingPrForIssue: (() =>
          Promise.resolve(
            openPr
              ? { ok: true, value: "https://github.com/org/repo/pull/9" }
              : { ok: false, error: new Error("No PR found") },
          )) as never,
      },
      claude: {
        runClaudeWithRetry: (() =>
          Promise.resolve({
            ok: true,
            value: {
              output: "partial work",
              exitCode: 1,
              timedOut: true,
              ...(scheduled ? { scheduledRelease: "run-cap" } : {}),
            },
          })) as never,
      },
      git: {
        runGitCommand: ((args: string[]) =>
          Promise.resolve({
            ok: true,
            value: {
              stdout: args[0] === "ls-tree"
                ? "100644 blob 0123456789abcdef0123456789abcdef01234567\tsrc/a.ts\n"
                : "",
              stderr: "",
              code: 0,
            },
          })) as never,
      },
    });
    const state: PhaseState = {
      ...stateFor(),
      repoPath,
      resumedFromCheckpoint: true,
    };
    const result = await workOnIssueExecuteClaude(ctxFor(), state, deps);
    return { result, state };
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("execute_phase self-heal - an open draft PR does not excuse a repeated unchanged timeout (Issue #5726)", async () => {
  // The fingerprint a first timeout would have recorded for this branch.
  const first = await resumedTimeoutRun([], false);
  const fp = first.state.workFingerprint!;
  assert(/^[0-9a-f]{12}$/.test(fp), "the unchanged branch is fingerprinted");

  // Same fingerprint as the last recorded timeout (the tally block starts at
  // two attempts) and the draft is open: the run is a timeout failure, so the
  // tally can record the repeat.
  const repeat = await resumedTimeoutRun([FP2, fp], true);
  assertEquals(repeat.result.status, "failure");
  assertEquals(repeat.state.workFingerprint, fp);

  // Positive control: the last recorded timeout had other work, so the open
  // PR is work in flight and the run continues as before (Issue #386).
  const changed = await resumedTimeoutRun([FP2, FP1], true);
  assertEquals(changed.result.status, "continue");

  // No earlier timeout on record: the open PR still wins.
  assertEquals((await resumedTimeoutRun([], true)).result.status, "continue");

  // A run the fleet stopped is not a timeout the issue caused.
  assertEquals(
    (await resumedTimeoutRun([FP2, fp], true, true)).result.status,
    "continue",
  );
});

Deno.test("execute_phase self-heal - an external stall does not let an open draft PR excuse a repeated unchanged timeout (Issue #5726)", async () => {
  const fp = (await resumedTimeoutRun([], false)).state.workFingerprint!;
  // Two timeouts, then an external stall, then a prior hand-off (narrow-scope).
  const stalledThread = (
    timeoutFp: string,
    timeouts = 2,
    stallFp?: string,
  ) => {
    const attempts: ReleaseAttempt[] = [
      ...Array.from({ length: timeouts }, () => timeoutAttempt(timeoutFp)),
      {
        epoch: 0,
        host: "h",
        text: "no PR (`host-disk`, phase `execute`)" +
          (stallFp ? ` work=${stallFp}` : ""),
      },
    ];
    return JSON.stringify({
      labels: [{ name: "work-on" }],
      comments: [
        {
          author: { login: "testbot" },
          body: `Released\n${
            formatAttemptBlock({ total: attempts.length, attempts })
          }`,
        },
        { author: { login: "someone" }, body: buildPlanningHandoffMarker() },
      ],
    });
  };

  // The unchanged-branch fingerprint behind the stall is still seen, so the
  // open draft PR does not excuse the repeated timeout.
  const repeat = await resumedTimeoutRun([], true, false, stalledThread(fp));
  assertEquals(repeat.result.status, "failure");

  // Positive control: the earlier timeouts had other work, so the PR excuses.
  const changed = await resumedTimeoutRun([], true, false, stalledThread(FP1));
  assertEquals(changed.result.status, "continue");

  // One timeout then the stall defers, yet still carries the timeout's fingerprint.
  const single = await resumedTimeoutRun([], true, false, stalledThread(fp, 1));
  assertEquals(single.result.status, "failure");
  const singleChanged = await resumedTimeoutRun(
    [],
    true,
    false,
    stalledThread(FP1, 1),
  );
  assertEquals(singleChanged.result.status, "continue");

  // The stall recorded the run's own work, which the unchanged run repeats.
  const stallRepeat = await resumedTimeoutRun(
    [],
    true,
    false,
    stalledThread(FP1, 1, fp),
  );
  assertEquals(stallRepeat.result.status, "failure");
});

/** A narrow-scope run whose checkout may hold a PR summary (Issue #5726). */
async function narrowRunPrompt(summary?: string): Promise<string> {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-crit-" });
  try {
    if (summary !== undefined) {
      await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
        recursive: true,
      });
      await Deno.writeTextFile(
        `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE}.md`,
        summary,
      );
    }
    const h = harness(() =>
      Promise.resolve(issueThread([FP1, FP1], [{
        author: { login: "someone" },
        body: buildPlanningHandoffMarker(),
      }]))
    );
    const result = await workOnIssueExecuteClaude(
      ctxFor(),
      { ...stateFor(), repoPath },
      h.deps,
    );
    assertEquals(result.status, "continue");
    assertEquals(h.agent.prompts.length, 1);
    return h.agent.prompts[0]!;
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("execute_phase self-heal - the narrow-scope note lists the PR summary's remaining criteria (Issue #5726)", async () => {
  const prompt = await narrowRunPrompt(
    `# Summary

## Acceptance Criteria

- met: Alpha criterion is done (evidence: a.ts)
- missing: Beta criterion is outstanding (reason: ran out of time)
`,
  );
  assertStringIncludes(prompt, "### Remaining acceptance criteria");
  assertStringIncludes(prompt, "Beta criterion is outstanding");
  assert(!prompt.includes("Alpha criterion is done"));
});

Deno.test("execute_phase self-heal - no PR summary adds no remaining-criteria section (Issue #5726)", async () => {
  const prompt = await narrowRunPrompt();
  assertStringIncludes(prompt, "## Recovery");
  assert(!prompt.includes("### Remaining acceptance criteria"));
});

/** A decompose run whose checkout may hold a PR summary; returns the posted hand-off comments. */
async function decomposeRunComments(summary?: string): Promise<string[]> {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-dec-" });
  try {
    if (summary !== undefined) {
      await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
        recursive: true,
      });
      await Deno.writeTextFile(
        `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE}.md`,
        summary,
      );
    }
    const h = harness(() => Promise.resolve(issueThread([FP1, FP1])));
    const result = await workOnIssueExecuteClaude(
      ctxFor(),
      { ...stateFor(), repoPath },
      h.deps,
    );
    assertEquals(result.status, "early_exit");
    assertEquals(h.agent.prompts.length, 0, "no billed invocation");
    return h.calls.postComment;
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("execute_phase self-heal - the decompose reason counts the PR summary's remaining criteria (Issue #5726)", async () => {
  const comments = await decomposeRunComments(
    `# Summary

## Acceptance Criteria

- met: Alpha criterion is done (evidence: a.ts)
- missing: Beta criterion is outstanding (reason: ran out of time)
`,
  );
  assertEquals(comments.length, 1);
  assertStringIncludes(
    comments[0]!,
    "1 acceptance criterion is still partial or missing",
  );

  // Control: no summary, no count.
  const control = await decomposeRunComments();
  assertEquals(control.length, 1);
  assert(!control[0]!.includes("still partial or missing"));
});

Deno.test("execute_phase self-heal - an unreadable PR summary warns and adds no criteria section (Issue #5726)", async () => {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-err-" });
  try {
    // A directory where the file should be: reading it fails with a
    // non-NotFound error.
    await Deno.mkdir(
      `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE}.md`,
      { recursive: true },
    );
    const h = harness(() =>
      Promise.resolve(issueThread([FP1, FP1], [{
        author: { login: "someone" },
        body: buildPlanningHandoffMarker(),
      }]))
    );
    const result = await workOnIssueExecuteClaude(
      ctxFor(),
      { ...stateFor(), repoPath },
      h.deps,
    );
    assertEquals(result.status, "continue");
    assertEquals(h.agent.prompts.length, 1, "the agent still runs");
    assertStringIncludes(h.agent.prompts[0]!, "## Recovery");
    assert(!h.agent.prompts[0]!.includes("### Remaining acceptance criteria"));
    assert(
      h.warns.some((w) =>
        w.includes("Self-heal could not read the PR summary")
      ),
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("execute_phase self-heal - a branch whose summary records every criterion met narrows instead of splitting (Issue #5726)", async () => {
  const repoPath = await Deno.makeTempDir({ prefix: "sh5726-met-" });
  try {
    await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
      recursive: true,
    });
    await Deno.writeTextFile(
      `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE}.md`,
      `# Summary

## Acceptance Criteria

- **met** — Alpha criterion — evidence: a.ts
- **met** — Beta criterion — evidence: b.ts
`,
    );
    const h = harness(() => Promise.resolve(issueThread([FP1, FP1])));
    const result = await workOnIssueExecuteClaude(
      ctxFor(
        buildDefaultWorkerConfig(),
        "## Acceptance Criteria\n- Alpha criterion\n- Beta criterion",
      ),
      { ...stateFor(), repoPath },
      h.deps,
    );
    assertEquals(result.status, "continue");
    assertEquals(h.agent.prompts.length, 1, "the agent runs");
    assertStringIncludes(
      h.agent.prompts[0]!,
      "## Recovery — narrow this run's scope",
    );
    assertStringIncludes(h.agent.prompts[0]!, "no new feature work remains");
    assert(!h.agent.prompts[0]!.includes("Deliver the smallest"));
    assertEquals(h.calls.addLabel, [], "no planning hand-off");
    assertEquals(h.calls.postComment, []);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("execute_phase self-heal - a too_complex issue with two fingerprint-less timeouts decomposes (Issue #5726)", async () => {
  const body = `## Acceptance Criteria\n\n${
    Array.from({ length: 12 }, (_, i) => `- [ ] Deliver part ${i + 1}`).join(
      "\n",
    )
  }\n`;
  // Positive control: the clarity assessment rates this body too_complex.
  assert(clarityRatesTooComplex("Oversized issue", body, ["work-on"]));
  const h = harness(() => Promise.resolve(issueThread(["", ""])));
  const result = await workOnIssueExecuteClaude(
    ctxFor(buildDefaultWorkerConfig(), body),
    stateFor(),
    h.deps,
  );
  assertEquals(result.status, "early_exit");
  assertEquals((result as { reason: string }).reason, "self_heal_decomposed");
  assertEquals(h.agent.prompts.length, 0, "no billed invocation");
  assertEquals(h.calls.addLabel, [ctxFor().config.planningLabel]);
  assertStringIncludes(h.calls.postComment[0]!, "## Handed off to planning");
  // Control: the harness's plain body runs the agent with no hand-off.
  const c = harness(() => Promise.resolve(issueThread(["", ""])));
  const ran = await workOnIssueExecuteClaude(ctxFor(), stateFor(), c.deps);
  assertEquals(ran.status, "continue");
  assertEquals(c.agent.prompts.length, 1);
  assertEquals(c.calls.addLabel, []);
  assertEquals(c.calls.postComment, []);
});

Deno.test("execute_phase self-heal - two fingerprint-less timeouts with no size signal narrow the scope without a hand-off (Issue #5726)", async () => {
  const ctx = ctxFor();
  // Positive control: the plain body carries no size signal.
  assert(!clarityRatesTooComplex(ctx.issueTitle, ctx.issueBody, ["work-on"]));
  const h = harness(() => Promise.resolve(issueThread(["", ""])));
  const result = await workOnIssueExecuteClaude(ctx, stateFor(), h.deps);
  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1, "the agent runs once");
  assertStringIncludes(
    h.agent.prompts[0]!,
    "## Recovery — narrow this run's scope",
  );
  assertStringIncludes(h.agent.prompts[0]!, "without demonstrated progress");
  assertEquals(h.calls.addLabel, [], "no planning hand-off");
  assertEquals(h.calls.postComment, []);
  // Control: one fingerprint-less timeout does not narrow the scope.
  const c = harness(() => Promise.resolve(issueThread([""])));
  const ran = await workOnIssueExecuteClaude(ctxFor(), stateFor(), c.deps);
  assertEquals(ran.status, "continue");
  assertEquals(c.agent.prompts.length, 1);
  assert(
    !c.agent.prompts[0]!.includes("## Recovery — narrow this run's scope"),
  );
});

Deno.test("execute_phase self-heal - an external stall after fingerprint-less timeouts still narrows the scope (Issue #5726)", async () => {
  const attempts: ReleaseAttempt[] = [
    timeoutAttempt(""),
    timeoutAttempt(""),
    { epoch: 0, host: "h", text: "no PR (`host-disk`, phase `execute`)" },
  ];
  const thread = JSON.stringify({
    labels: [{ name: "work-on" }],
    comments: [{
      author: { login: "testbot" },
      body: `Released\n${
        formatAttemptBlock({ total: attempts.length, attempts })
      }`,
    }],
  });
  const h = harness(() => Promise.resolve(thread));
  const result = await workOnIssueExecuteClaude(ctxFor(), stateFor(), h.deps);
  assertEquals(result.status, "continue");
  assertEquals(h.agent.prompts.length, 1, "the agent runs once");
  assertStringIncludes(
    h.agent.prompts[0]!,
    "## Recovery — narrow this run's scope",
  );
  assertStringIncludes(h.agent.prompts[0]!, "`host-disk`");
  assertEquals(h.calls.addLabel, [], "no planning hand-off");
  assertEquals(h.calls.postComment, []);
});
