/**
 * The in-session completion note refused before it starts (Issue #5659).
 *
 * A host-disk or cargo-budget park can refuse the recovery invocation before
 * the agent starts, so the note never reaches the implementing run. The
 * re-run's comment then used to be the only one posted, and the first report
 * was lost. The reviewer comment now carries the first report and says the
 * note was not delivered. A refusal after the agent started keeps the re-run's
 * comment, as before (Issue #4234, Issue #5656).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { workOnIssueCompletion } from "../lib/phases/completion_phase.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { AutoMergeResult } from "../lib/pr_auto_merge.ts";
import { HostDiskParkError } from "../lib/heavy_build_gate.ts";
import type { GitHubClient, Result } from "../types.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type {
  PrePrVerifierResult,
  ReviewFinding,
} from "../lib/pre_pr_verifier.ts";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f901122334455";
const REPO = "stSoftwareAU/VibeCoder";
const ISSUE = 5659;
const PR_URL = `https://github.com/${REPO}/pull/4412`;
const SUMMARY_REL = `docs/archive/pr-summaries/pr-summary-${ISSUE}.md`;

const ISSUE_BODY = `## Problem

A refused in-session completion note drops the first report.
`;

const SUMMARY_WITH_PLACEHOLDER = `## Summary

Implemented the issue. Closes #${ISSUE}.

- Full \`./quality.sh\`: QUALITY_RESULT_PLACEHOLDER

## Test Plan

- the repository tests passed
`;

const SUMMARY_WITHOUT_PLACEHOLDER = `## Summary

Implemented the issue. Closes #${ISSUE}.

- Full \`./quality.sh\`: passed

## Test Plan

- the repository tests passed
`;

const FINDING: ReviewFinding = {
  file: "worker/deno/lib/summary_rule_gate_retry.ts",
  line: 422,
  problem: "a stubbed first-report finding that must reach the reviewer",
  fix: "leave it for the reviewer",
};

/** The same defect as {@link FINDING}, worded differently by a second model run. */
const REWORDED_FINDING: ReviewFinding = {
  ...FINDING,
  problem: "the same stubbed defect, reworded by the re-run's verifier",
};

function verifierWithFinding(
  finding: ReviewFinding = FINDING,
): PrePrVerifierResult {
  return {
    status: "checked",
    review: {
      summary: "one problem",
      findings: [finding],
      testChanges: "none",
      testChangeNotes: [],
      unrelatedIssues: [],
      checklist: [],
      closure: [],
    },
  };
}

function verifierNotChecked(): PrePrVerifierResult {
  return {
    status: "not_checked",
    reason: "host disk below floor",
  };
}

function stubClient(
  posted: { number: number; body: string }[],
): GitHubClient {
  return {
    getIssue: () => {
      throw new Error("stub");
    },
    getIssueComments: () => Promise.resolve([]),
    addLabel: () => Promise.resolve(),
    removeLabel: () => Promise.resolve(),
    postComment: (_repo: string, number: number, body: string) => {
      posted.push({ number, body });
      return Promise.resolve(undefined);
    },
    editIssue: () => Promise.resolve(),
    assignIssue: () => Promise.resolve(),
    unassignIssue: () => Promise.resolve(),
    closeIssue: () => Promise.resolve(),
  };
}

function occurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from < haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
  return count;
}

interface Outcome {
  status: string;
  posted: { number: number; body: string }[];
  warned: string[];
  prCreateCalls: number;
  armed: number;
  claudeCalls: number;
  verifierCalls: number;
}

/**
 * Drives the real completion attempt. The first pre-PR verifier call reports
 * {@link FINDING} unless `firstVerifier` says otherwise; the re-run's call
 * returns `rerunVerifier`, not checked by default. The recovery invocation fails with `claudeError` before it returns
 * a verdict.
 */
async function runWithRecoveryFailure(
  summary: string,
  claudeError: Error,
  rerunVerifier: PrePrVerifierResult = verifierNotChecked(),
  issueLabels: string[] = ["bug", "work-on"],
  firstVerifier: PrePrVerifierResult = verifierWithFinding(),
): Promise<Outcome> {
  const repoPath = await Deno.makeTempDir();
  const workDir = await Deno.makeTempDir();
  await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
    recursive: true,
  });
  await Deno.writeTextFile(`${repoPath}/${SUMMARY_REL}`, summary);

  const posted: { number: number; body: string }[] = [];
  const warned: string[] = [];
  let prCreateCalls = 0;
  let armed = 0;
  let claudeCalls = 0;
  let verifierCalls = 0;

  const config = buildDefaultWorkerConfig();
  config.workDir = workDir;
  const ctx: IssueContext = {
    repo: REPO,
    issueNumber: ISSUE,
    issueTitle: "Deliver the undelivered completion note",
    issueBody: ISSUE_BODY,
    issueLabels,
    issueComments: "",
    githubUser: "testbot",
    config,
  };
  const state: PhaseState = {
    branchName: `issue-${ISSUE}-undelivered-note`,
    baseBranch: "main",
    defaultBranch: "main",
    repoPath,
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };

  const deps = createMockDeps({
    logger: {
      warn: (message: string) => {
        warned.push(message);
      },
    },
    github: {
      createClient: () => stubClient(posted),
      runGhCommand: (args: string[]) => {
        if (args[0] === "pr" && args[1] === "create") prCreateCalls++;
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(JSON.stringify({ state: "OPEN" }));
        }
        return Promise.resolve(PR_URL);
      },
    },
    git: {
      runGitCommand: (
        cmdArgs: string[],
      ): Promise<
        Result<{ code: number; stdout: string; stderr: string }>
      > => {
        const ok = (stdout: string) =>
          Promise.resolve({
            ok: true as const,
            value: { code: 0, stdout, stderr: "" },
          });
        if (cmdArgs[0] === "rev-parse") return ok(`${SHA}\n`);
        if (cmdArgs[0] === "rev-list" && cmdArgs[1] === "--count") {
          return ok("1\n");
        }
        if (cmdArgs[0] === "diff" && cmdArgs.includes("--name-only")) {
          return ok("worker/deno/lib/summary_rule_gate_retry.ts\n");
        }
        return ok("");
      },
    },
    claude: {
      runClaudeWithRetry: () => {
        claudeCalls++;
        return Promise.resolve({ ok: false as const, error: claudeError });
      },
      runSummaryClaimQuestion: () =>
        Promise.resolve({
          ok: true as const,
          value: { exitCode: 0, output: "", timedOut: false },
        }),
      runPrePrVerifier: () => {
        verifierCalls++;
        return Promise.resolve(
          verifierCalls === 1 ? firstVerifier : rerunVerifier,
        );
      },
    },
    quality: {
      runQualityGate: () =>
        Promise.resolve({
          ok: true as const,
          value: {
            checks: [],
            summary: { text: "All checks passed", passed: true },
            passed: true,
            output: "",
          },
        }),
    },
    pr: {
      findExistingPrForIssue: () =>
        Promise.resolve({ ok: false, error: new Error("none") }),
      findExistingPrForBranch: () =>
        Promise.resolve({ ok: false as const, error: new Error("none") }),
      updatePrLabels: () => Promise.resolve({ ok: true, value: undefined }),
      finalisePr: () => {
        armed++;
        return Promise.resolve({
          ok: true,
          value: { result: AutoMergeResult.Enabled, message: "armed" },
        });
      },
    },
  });

  try {
    const result = await workOnIssueCompletion(ctx, state, deps);
    return {
      status: result.status,
      posted,
      warned,
      prCreateCalls,
      armed,
      claudeCalls,
      verifierCalls,
    };
  } finally {
    await Deno.remove(repoPath, { recursive: true });
    await Deno.remove(workDir, { recursive: true });
  }
}

const UNDELIVERED_INTRO =
  "The in-session note carrying the summary gates' findings could not be delivered, so the implementing run saw none of them.";

Deno.test(
  "completion - a note refused before it started: the PR comment carries the first report's finding and says the note was not delivered (Issue #5659)",
  async () => {
    const outcome = await runWithRecoveryFailure(
      SUMMARY_WITH_PLACEHOLDER,
      new HostDiskParkError(
        "ephemeral cargo root over budget (stub) — parked",
        false,
      ),
    );

    assertEquals(outcome.status, "continue");
    assertEquals(outcome.prCreateCalls, 1);
    assertEquals(outcome.armed, 1);
    assertEquals(outcome.claudeCalls, 1);
    assertEquals(outcome.verifierCalls, 2);
    const onPr = outcome.posted.filter((comment) => comment.number === 4412);
    assertEquals(onPr.length, 1);
    const body = onPr[0]!.body;
    assertStringIncludes(body, FINDING.problem);
    assertEquals(occurrences(body, "**Unfilled result placeholder.**"), 1);
    assertStringIncludes(body, UNDELIVERED_INTRO);
    assertStringIncludes(body, "auto-merge stays armed");
    assert(
      !body.includes("That run saw only the first run's findings"),
      "an undelivered note must not claim the run saw the first run's findings",
    );
    assert(
      !body.includes("was told about these findings once"),
      "the intro must not claim the run was given the re-run's findings (Issue #5656)",
    );
    assertEquals(
      outcome.warned.some((message) =>
        message.includes("refused before it started")
      ),
      true,
    );
  },
);

Deno.test(
  "completion - a note refused before it started and the re-run reports nothing: the first report is still posted (Issue #5659)",
  async () => {
    const outcome = await runWithRecoveryFailure(
      SUMMARY_WITHOUT_PLACEHOLDER,
      new HostDiskParkError(
        "ephemeral cargo root over budget (stub) — parked",
        false,
      ),
      verifierNotChecked(),
      // Not a bug: the reproduction-status gate would block the re-run too.
      ["work-on"],
    );

    assertEquals(outcome.status, "continue");
    assertEquals(outcome.prCreateCalls, 1);
    assertEquals(outcome.armed, 1);
    assertEquals(outcome.claudeCalls, 1);
    assertEquals(outcome.verifierCalls, 2);
    const onPr = outcome.posted.filter((comment) => comment.number === 4412);
    assertEquals(onPr.length, 1);
    const body = onPr[0]!.body;
    assertStringIncludes(body, FINDING.problem);
    assertStringIncludes(body, UNDELIVERED_INTRO);
    assertStringIncludes(body, "auto-merge stays armed");
    assertEquals(
      outcome.warned.some((message) =>
        message.includes("refused before it started")
      ),
      true,
    );
  },
);

Deno.test(
  "completion - a note refused before it started and the re-run's verifier rewords the same finding: the comment has one verifier section (Issue #5659)",
  async () => {
    const outcome = await runWithRecoveryFailure(
      SUMMARY_WITH_PLACEHOLDER,
      new HostDiskParkError(
        "ephemeral cargo root over budget (stub) — parked",
        false,
      ),
      verifierWithFinding(REWORDED_FINDING),
    );

    assertEquals(outcome.status, "continue");
    assertEquals(outcome.verifierCalls, 2);
    const onPr = outcome.posted.filter((comment) => comment.number === 4412);
    assertEquals(onPr.length, 1);
    const body = onPr[0]!.body;
    assertStringIncludes(body, FINDING.problem);
    assertEquals(
      occurrences(body, "**The pre-PR verifier found blocking problems.**"),
      1,
    );
    assert(
      !body.includes(REWORDED_FINDING.problem),
      "the re-run's reworded verifier section must not be posted as well",
    );
    assertEquals(occurrences(body, "**Unfilled result placeholder.**"), 1);
    assertStringIncludes(body, UNDELIVERED_INTRO);
  },
);

Deno.test(
  "completion - a note refused before it started and only the re-run's verifier reports: its finding reaches the comment once (Issue #5659)",
  async () => {
    const outcome = await runWithRecoveryFailure(
      SUMMARY_WITH_PLACEHOLDER,
      new HostDiskParkError(
        "ephemeral cargo root over budget (stub) — parked",
        false,
      ),
      verifierWithFinding(),
      ["bug", "work-on"],
      // The first attempt's verifier could not run, so the first report has
      // only the placeholder section; the re-run's verifier section is new.
      verifierNotChecked(),
    );

    assertEquals(outcome.status, "continue");
    assertEquals(outcome.verifierCalls, 2);
    const onPr = outcome.posted.filter((comment) => comment.number === 4412);
    assertEquals(onPr.length, 1);
    const body = onPr[0]!.body;
    assertEquals(occurrences(body, FINDING.problem), 1);
    assertEquals(
      occurrences(body, "**The pre-PR verifier found blocking problems.**"),
      1,
    );
    assertEquals(occurrences(body, "**Unfilled result placeholder.**"), 1);
    assertStringIncludes(body, UNDELIVERED_INTRO);
  },
);

Deno.test(
  "completion - an invocation that started and then failed keeps the re-run's comment (Issue #5659)",
  async () => {
    const started: Error[] = [
      new HostDiskParkError("stopped mid-run", true),
      new Error("agent exited 1"),
    ];
    for (const claudeError of started) {
      const outcome = await runWithRecoveryFailure(
        SUMMARY_WITH_PLACEHOLDER,
        claudeError,
      );

      assertEquals(outcome.status, "continue");
      assertEquals(outcome.prCreateCalls, 1);
      assertEquals(outcome.armed, 1);
      assertEquals(outcome.claudeCalls, 1);
      assertEquals(outcome.verifierCalls, 2);
      const onPr = outcome.posted.filter((comment) => comment.number === 4412);
      assertEquals(onPr.length, 1, claudeError.message);
      const body = onPr[0]!.body;
      assert(
        !body.includes(FINDING.problem),
        `the re-run's comment must not carry the first report's finding (${claudeError.message})`,
      );
      assertEquals(occurrences(body, "**Unfilled result placeholder.**"), 1);
      assertStringIncludes(
        body,
        "That run saw only the first run's findings, so a finding listed here may be new to it.",
      );
      assertEquals(body.includes("could not be delivered"), false);
      assertEquals(
        outcome.warned.some((message) =>
          message.includes("could not be delivered")
        ),
        false,
      );
      assertEquals(
        outcome.warned.some((message) =>
          message.includes(
            "The agent invocation carrying the in-session completion note failed",
          )
        ),
        true,
      );
    }
  },
);
