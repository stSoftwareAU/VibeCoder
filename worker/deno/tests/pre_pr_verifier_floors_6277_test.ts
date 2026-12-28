/**
 * Issue #6277: the pre-PR verifier passed fleet PRs that the fleet reviewer
 * then sent back. These tests cover the three fixes:
 *
 * - the verifier floor scan turns patterns the reviewer refused (a recorder
 *   assertion, a shared temp path, a capped listing) into checklist items the
 *   verifier's reply must answer, so an unanswered item blocks;
 * - the run-stats comment records what the verifier did, so a later miss can
 *   be attributed;
 * - (in `completion_phase_pre_pr_verifier_3395_test.ts`) the worker no longer
 *   hands the verifier the host's coding model.
 *
 * The diffs reproduce the lines the reviewer cited on PRs #5974, #5967 and
 * #5995.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  scanVerifierFloors,
  VERIFIER_FLOOR_CHECKLIST,
  verifierFloorItem,
  verifierFloorReview,
} from "../lib/verifier_floor_scan.ts";
import {
  buildPrePrVerifierStatsLine,
  publicReason,
  recordPrePrVerifier,
} from "../lib/pre_pr_verifier_record.ts";
import { buildIssueRunStatsComment } from "../lib/issue_run_stats_comment.ts";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import {
  defaultPrePrVerifierDeps,
  prePrVerifierBlocked,
  type PrePrVerifierDeps,
  type PrePrVerifierResult,
  releaseVerifierBuildArtefacts,
  runPrePrVerifier,
} from "../lib/pre_pr_verifier.ts";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import { gitOk } from "./support/git_repo_fixture.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";

/** A unified diff adding `lines` as a new file. */
function added(file: string, lines: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

const TEST = "worker/deno/tests/intake_test.ts";
const LIB = "worker/deno/lib/detach.ts";

Deno.test("floor scan - a test asserting a read recorder is an item (PR #5974)", () => {
  const notes = scanVerifierFloors(added(TEST, [
    'Deno.test("created successor is not re-read", async () => {',
    "  await runIntake(fake);",
    "  assertEquals(fake.successorReads, []);",
    "});",
  ]));
  assertEquals(notes, [{
    file: TEST,
    lines: [3],
    kind: "recorder-assertion",
  }]);
});

Deno.test("floor scan - an assertion whose argument starts on the next row is read (PR #5967)", () => {
  const notes = scanVerifierFloors(added(TEST, [
    "  assert(",
    "    requestedUrls.every((url) => url === REPO_URL),",
    "  );",
  ]));
  assertEquals(notes.map((n) => [n.kind, n.lines]), [[
    "recorder-assertion",
    [1],
  ]]);
});

Deno.test("floor scan - an outcome assertion, a comment and a removed line are not items", () => {
  const diff = [
    `diff --git a/${TEST} b/${TEST}`,
    `--- a/${TEST}`,
    `+++ b/${TEST}`,
    "@@ -1,2 +1,3 @@",
    "-  assertEquals(fake.calls.length, 1);",
    '+  assertEquals(await runIntake(fake), { kind: "split", successor: 77 });',
    "+  // assertEquals(fake.calls, []) is how-testing; see CODING-STANDARDS.",
    '+  assertEquals(fake.parentBody(), "# Done");',
    "   });",
    "",
  ].join("\n");
  assertEquals(scanVerifierFloors(diff), []);
});

Deno.test("floor scan - a test naming the shared temp directory is an item, its own temp dir is not", () => {
  const notes = scanVerifierFloors(added(TEST, [
    'const state = "/tmp/vibe-approval-state";',
    'const root = Deno.env.get("TMPDIR") ?? "/tmp";',
    'const cache = sharedTmpStateDir("vibe-label-cache");',
    'const dir = await Deno.makeTempDir({ prefix: "/tmp/x-" });',
  ]));
  assertEquals(notes, [{ file: TEST, lines: [1, 2, 3], kind: "shared-temp" }]);
});

Deno.test("floor scan - a capped listing in source is an item; a paginated one and a test fixture are not (PR #5995)", () => {
  const diff = added(LIB, [
    "const all = await fetchAllIssues(o.repo, o.cache, 200, o.ghCommandFn);",
    'const ids = await gh(["issue", "list", "--limit", "100"]);',
    'const every = await gh(["api", "--paginate", "--limit", "100"]);',
    "const page = await fetchIssue(o.repo, 7);",
  ]) + added(TEST, ['const fake = gh(["issue", "list", "--limit", "5"]);']);
  assertEquals(scanVerifierFloors(diff), [{
    file: LIB,
    lines: [1, 2],
    kind: "bounded-listing",
  }]);
});

Deno.test("floor scan - items name each line, and cap the lines they name", () => {
  const rows = Array.from(
    { length: 7 },
    (_, i) => `  assertEquals(fake.calls[${i}], "x");`,
  );
  const [note] = scanVerifierFloors(added(TEST, rows));
  assert(note);
  const item = verifierFloorItem(note);
  assertStringIncludes(item, `${TEST} line(s) 1, 2, 3, 4, 5 and 2 more`);
  const review = verifierFloorReview([note]);
  assertStringIncludes(
    review.markdown,
    `Checklist \`${VERIFIER_FLOOR_CHECKLIST}\``,
  );
  assertEquals(review.state.expected, [{
    checklist: VERIFIER_FLOOR_CHECKLIST,
    item,
  }]);
  assertEquals(verifierFloorReview([]).markdown, "");
});

// ---------------------------------------------------------------------------
// Through runPrePrVerifier, over a real git diff.
// ---------------------------------------------------------------------------

const TEMPLATE = await Deno.readTextFile(
  new URL("../../../prompts/pr_review_brief/prompt.md", import.meta.url),
);
const CHECKOUT_PROMPTS = new URL("../../../prompts", import.meta.url).pathname;
const REPO_TEST = "tests/intake_test.ts";
const RECORDER_TEST =
  `Deno.test("created successor is not re-read", async () => {
  assertEquals(await runIntake(fake), "split");
  assertEquals(fake.successorReads, []);
});
`;

function reply(checklist: unknown[] = []): string {
  return JSON.stringify({
    summary: "fine",
    findings: [],
    testChanges: "none",
    checklist,
  });
}

async function verifyAdding(text: string, answer: string) {
  const repo = await Deno.makeTempDir({ prefix: "verifier-floor-6277-" });
  const tmps: string[] = [];
  let prompt = "";
  const g = (args: string[]) => gitOk(args, repo);
  try {
    await g(["init", "--quiet", "-b", "main"]);
    await g(["config", "user.email", "t@example.com"]);
    await g(["config", "user.name", "T"]);
    await g(["config", "commit.gpgsign", "false"]);
    await Deno.writeTextFile(`${repo}/README.md`, "app\n");
    await g(["add", "-A"]);
    await g(["commit", "--quiet", "-m", "base"]);
    const baseSha = (await g(["rev-parse", "HEAD"])).trim();
    await g(["checkout", "--quiet", "-b", "feature"]);
    await Deno.mkdir(`${repo}/tests`, { recursive: true });
    await Deno.writeTextFile(`${repo}/${REPO_TEST}`, text);
    await g(["add", "-A"]);
    await g(["commit", "--quiet", "-m", "head"]);
    const deps: PrePrVerifierDeps = {
      ...defaultPrePrVerifierDeps,
      releaseBuildArtefacts: (path) =>
        releaseVerifierBuildArtefacts(path, `${path}/../test-target-root`),
      loadTrustedCapabilityBundle: () =>
        loadTrustedCapabilityBundle(() => undefined, CHECKOUT_PROMPTS),
      loadBrief: () => Promise.resolve({ ok: true, value: TEMPLATE }),
      makeTempDir: async () => {
        const d = await defaultPrePrVerifierDeps.makeTempDir();
        tmps.push(d);
        return d;
      },
      ask: (o) => {
        prompt = o.prompt;
        return Promise.resolve({
          ok: true,
          value: {
            exitCode: 0,
            output: answer,
            timedOut: false,
          } as ClaudeRunResult,
        });
      },
    };
    const result = await runPrePrVerifier({
      repo: "owner/repo",
      issueNumber: 6277,
      issueTitle: "Split the intake",
      issueBody: "Split the intake.",
      repoPath: repo,
      baseRef: baseSha,
      summaryPath: "docs/archive/pr-summaries/pr-summary-6277.md",
      summaryContent: "# Summary\n",
      changedFiles: [REPO_TEST],
      timeoutSeconds: 60,
      logger: makeRecordingLogger().logger,
    }, deps);
    return { prompt, result };
  } finally {
    for (const tmp of tmps) {
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
    }
    await Deno.remove(repo, { recursive: true });
  }
}

Deno.test("verifier - a recorder assertion blocks until the reply judges it, and passes when judged met", async () => {
  const [note] = scanVerifierFloors(
    added(REPO_TEST, RECORDER_TEST.split("\n")),
  );
  assert(note);
  const item = verifierFloorItem(note);

  const silent = await verifyAdding(RECORDER_TEST, reply());
  assertStringIncludes(silent.prompt, item);
  assertEquals(silent.result.status, "checked");
  assertEquals(prePrVerifierBlocked(silent.result), true);

  const missing = await verifyAdding(
    RECORDER_TEST,
    reply([{
      checklist: VERIFIER_FLOOR_CHECKLIST,
      item,
      verdict: "missing",
      note: "asserts that the successor was not read back",
    }]),
  );
  assertEquals(prePrVerifierBlocked(missing.result), true);

  const met = await verifyAdding(
    RECORDER_TEST,
    reply([{
      checklist: VERIFIER_FLOOR_CHECKLIST,
      item,
      verdict: "met",
      note: "successorReads is the store the fake service keeps",
    }]),
  );
  assertEquals(prePrVerifierBlocked(met.result), false);
});

Deno.test("verifier - an outcome-only test adds no floor item", async () => {
  const { prompt, result } = await verifyAdding(
    `Deno.test("splits", async () => {\n  assertEquals(await runIntake(fake), "split");\n});\n`,
    reply(),
  );
  assertEquals(prompt.includes(VERIFIER_FLOOR_CHECKLIST), false);
  assertEquals(prePrVerifierBlocked(result), false);
});

// ---------------------------------------------------------------------------
// The run-stats record.
// ---------------------------------------------------------------------------

const RUN = {
  exitCode: 0,
  output: "",
  timedOut: false,
  runStats: {
    servedModels: ["claude-opus-5-6"],
    requestedModel: "claude-opus-5-6",
    effort: "high",
    provider: "claude",
    wallClockMs: 1000,
    toolCallCounts: { Read: 9, Bash: 4 },
  },
} as unknown as ClaudeRunResult;

Deno.test("run stats - a checked verifier run names its findings, provider, model, effort and shell commands", () => {
  const result: PrePrVerifierResult = {
    status: "checked",
    review: {
      summary: "s",
      findings: [{ file: "a.ts", line: 1, problem: "p" }],
      testChanges: "none",
      testChangeNotes: [],
      unrelatedIssues: [],
      checklist: [],
      closure: [],
    },
    run: RUN,
  };
  assertEquals(
    buildPrePrVerifierStatsLine(recordPrePrVerifier(result)),
    "- **Pre-PR verifier:** checked, 1 blocking finding(s) · provider `claude` · requested `claude-opus-5-6` · served `claude-opus-5-6` · effort `high` · shell commands 4",
  );
});

Deno.test("run stats - a checked run that blocked on a missing checklist item does not read as clean", () => {
  const result: PrePrVerifierResult = {
    status: "checked",
    review: {
      summary: "s",
      findings: [],
      testChanges: "none",
      testChangeNotes: [],
      unrelatedIssues: [],
      checklist: [{
        checklist: VERIFIER_FLOOR_CHECKLIST,
        item: "x",
        verdict: "missing",
        note: "asserts the read recorder",
      }],
      closure: [],
    },
  };
  assertEquals(prePrVerifierBlocked(result), true);
  assertEquals(
    buildPrePrVerifierStatsLine(recordPrePrVerifier(result)),
    "- **Pre-PR verifier:** checked, 0 blocking finding(s) and 1 missing checklist item(s)",
  );
});

Deno.test("run stats - a not-checked reason is published only up to its first colon", () => {
  const record = recordPrePrVerifier({
    status: "not_checked",
    reason: "verifier run failed: token ghp_secret in stderr",
  });
  assertEquals(
    buildPrePrVerifierStatsLine(record),
    "- **Pre-PR verifier:** not checked — verifier run failed",
  );
  assertEquals(publicReason("a\nb `c`: d"), "a b  c");
});

Deno.test("run stats - the comment carries the verifier line, and omits it when the run never reached the verifier", () => {
  const claudeResults = [{ runStats: RUN.runStats }];
  const withLine = buildIssueRunStatsComment({
    phase: "issue",
    claudeResults,
    prePrVerifier: recordPrePrVerifier({
      status: "skipped",
      reason: "no PR summary file loaded",
    }),
  });
  assertStringIncludes(
    withLine,
    "\n- **Pre-PR verifier:** skipped — no PR summary file loaded",
  );
  const without = buildIssueRunStatsComment({ phase: "issue", claudeResults });
  assertEquals(without.includes("Pre-PR verifier"), false);
});
