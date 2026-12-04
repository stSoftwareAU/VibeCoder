/**
 * Fleet reviewers and CI-repair agents reconcile a change with the current
 * trusted contracts (Issue #5694). Each scenario the issue names is driven
 * through the production route that carries it: the fleet gate and post step,
 * the pre-PR verifier prompt, the CI-fix prompt, the merge Repair Mode prompt,
 * the declined-rebase prompt and the coding guidelines a CI-fix run receives.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  pass,
  type SearchPr,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { reviewForPost } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { decideOutcome } from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { buildPrePrVerifierPrompt } from "../lib/pre_pr_verifier.ts";
import { buildCiFixPrompt } from "../lib/prompt_builder.ts";
import { buildRebasePassPrompt } from "../lib/branch_conflict_pass.ts";
import { CONTRACT_TRIAGE_REPAIR_RULE } from "../lib/contract_triage_rule.ts";
import { DELIVERED_FIX_REPAIR_RULE } from "../lib/delivered_fix_guard.ts";
import { INTENT_CHECKLIST } from "../lib/repo_intent.ts";
import {
  type MergeConflictAgentRequest,
  runMergeConflictAgent,
} from "../lib/merge_conflict_agent.ts";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import type { Logger, Result } from "../types.ts";
import {
  excerpt,
  flat,
  flatWholeFile,
  readRepoDoc,
  section,
  splitSection,
} from "./support/markdown_docs.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const RULE = "the sizing rule is owned by sizeOrder and nothing else";

// ---- the fleet gate, with a CI-green PR -----------------------------------

const b64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)));

const greenPr: SearchPr = {
  number: 7,
  title: "PR 7",
  url: "https://github.com/acme/app/pull/7",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  autoMergeRequest: { enabledAt: "2026-10-05T00:00:00Z" },
  headRefOid: "head-7",
  baseRefName: "main",
  repository: {
    nameWithOwner: "acme/app",
    defaultBranchRef: { name: "main" },
  },
  author: { login: "VibeCoderST" },
  commits: {
    nodes: [{
      commit: {
        statusCheckRollup: { state: "SUCCESS" },
        checkSuites: { nodes: [] },
      },
    }],
  },
  reviews: { nodes: [] },
};

async function gateEntry() {
  const intent = `# Intent\n${RULE}\n`;
  const gh = (args: string[]): Promise<string> => {
    if (args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ ...greenPr, body: "" }],
          },
        },
      }));
    }
    if (args[1]?.endsWith("/files")) {
      return Promise.resolve(JSON.stringify([{
        filename: "src/report.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
      }]));
    }
    if (args[1]?.includes("/contents/INTENT.md")) {
      return Promise.resolve(JSON.stringify({
        type: "file",
        size: new TextEncoder().encode(intent).length,
        encoding: "base64",
        content: b64(intent),
      }));
    }
    if (args[1]?.includes("/contents/")) {
      return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
    }
    if (args[1]?.endsWith("/comments")) return Promise.resolve("[]");
    return Promise.resolve("");
  };
  const dir = await Deno.makeTempDir();
  try {
    const { ready } = await pass(
      new Set(["acme/app"]),
      new Set(["VibeCoderST"]),
      "nleck",
      { gh, dir },
    );
    assertEquals(ready.length, 1, "the CI-green PR is ready for review");
    return ready[0]!;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

type Entry = Awaited<ReturnType<typeof gateEntry>>;

/** A reply with no findings and one verdict for every expected item. */
function reply(entry: Entry, verdicts: (index: number) => [string, string]) {
  return {
    summary: "Reviewed against INTENT.md.",
    findings: [],
    testChanges: "none",
    checklist: entry.checklistState.expected.map((e, index) => {
      const [verdict, note] = verdicts(index);
      return { checklist: e.checklist, item: e.item, verdict, note };
    }),
  };
}

const post = (entry: Entry, raw: unknown) =>
  reviewForPost(raw, {
    checklistState: entry.checklistState,
    previousFindings: [],
  });

// ---- the pre-PR verifier prompt, rendered from the shared brief ------------

async function verifierPrompt(): Promise<string> {
  return flatWholeFile(buildPrePrVerifierPrompt({
    template: await readRepoDoc("prompts/pr_review_brief/prompt.md"),
    repo: "owner/repo",
    issueNumber: 5694,
    issueTitle: "Title",
    issueBody: "Body",
    checkoutPath: "/tmp/checkout",
    baseSha: "b".repeat(40),
    headSha: "h".repeat(40),
    summaryPath: "docs/archive/pr-summaries/pr-summary-5694.md",
    changedFiles: ["src/report.ts"],
    reviewChecklists: "",
    closureItems: [],
    callerChecks: { expected: [], notes: [] },
  }));
}

// ---- the repair prompts ----------------------------------------------------

async function ciFixPrompt() {
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "42",
    checkName: "unit tests",
    annotationDetails:
      "sizeOrder test failed: expected 10 but got 12 in tests/size_test.ts",
    annotations: [{
      message: "expected 10 but got 12",
      title: "test failure",
      path: "tests/size_test.ts",
    }],
    promptsDir: PROMPTS_DIR,
  });
  assert(result.ok, "the CI-fix prompt builds");
  return result.value;
}

function silentLogger(): Logger {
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

async function mergePrompt(withRepair: boolean): Promise<string> {
  const prompts: string[] = [];
  const runAgent: MergeConflictAgentRequest["runAgent"] = (options) => {
    prompts.push(options.prompt);
    return Promise.resolve<Result<ClaudeRunResult>>({
      ok: true,
      value: { output: "ok", exitCode: 0, timedOut: false } as ClaudeRunResult,
    });
  };
  const workDir = await Deno.makeTempDir();
  try {
    const outcome = await runMergeConflictAgent({
      repo: "acme/app",
      target: { kind: "branch", intoBranch: "milestone/168-execution" },
      baseBranch: "main",
      conflictedFiles: withRepair ? [] : ["docs/development.md"],
      workDir,
      promptsDir: PROMPTS_DIR,
      logger: silentLogger(),
      ...(withRepair
        ? {
          repair: {
            round: 1,
            maxRounds: 2,
            failingCommand: "deno task test failed (exit 1)",
            output: "size_test.ts: expected 10 but got 12",
            mergedCommitSubjects: ["Issue #9: change the sizing rule"],
          },
        }
        : {}),
      runAgent,
    });
    assertEquals(outcome.ok, true);
    return prompts[0]!;
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

// ---- scenarios -------------------------------------------------------------

Deno.test("a green but contradictory PR is blocked on the intent checklist (Issue #5694)", async () => {
  const entry = await gateEntry();
  assertEquals(entry.checklistState.problem, null);
  assertStringIncludes(entry.reviewChecklists, RULE);
  assertStringIncludes(
    flatWholeFile(entry.reviewChecklists),
    "A `missing` verdict needs that concrete evidence",
  );

  // CI is green and the reviewer raised no finding, yet the contradiction
  // recorded as `missing` on the first intent item still blocks.
  const sent = post(
    entry,
    reply(
      entry,
      (i) =>
        i === 0
          ? ["missing", `the report recomputes the rule "${RULE}" itself`]
          : ["not applicable", "no tests changed"],
    ),
  );
  assertEquals(decideOutcome(sent, []), "changes_requested");
  const blocking = sent.checklist.filter((c) => c.verdict === "missing");
  assertEquals(blocking.length, 1);
  assertEquals(blocking[0]!.checklist, INTENT_CHECKLIST);
  assertStringIncludes(blocking[0]!.note, RULE);

  assertStringIncludes(
    await verifierPrompt(),
    "A change that contradicts a current contract is a blocking finding even when CI is green.",
  );
});

Deno.test("an approved supersession is not a contradiction (Issue #5694)", async () => {
  const entry = await gateEntry();
  const sent = post(
    entry,
    reply(entry, () => [
      "met",
      "the base INTENT.md approves this contract change and the change follows it",
    ]),
  );
  assertEquals(sent.findings, []);
  assertEquals(decideOutcome(sent, []), "approved");

  assertStringIncludes(
    await verifierPrompt(),
    "a change that follows such an approval is not a contradiction",
  );
  assertStringIncludes(
    flatWholeFile((await ciFixPrompt()).prompt),
    flatWholeFile(CONTRACT_TRIAGE_REPAIR_RULE),
  );
  assertStringIncludes(
    flatWholeFile((await ciFixPrompt()).prompt),
    "explicitly authorised by this branch's governing issue and not changed again on the base since that issue was filed",
  );
});

Deno.test("an old failing test is triaged, not reverted over the current rule (Issue #5694)", async () => {
  const rule = flatWholeFile(CONTRACT_TRIAGE_REPAIR_RULE);

  const ciFix = await ciFixPrompt();
  assert(!ciFix.prompt.includes("{{CONTRACT_TRIAGE_REPAIR_RULE}}"));
  const ciFlat = flatWholeFile(ciFix.prompt);
  assertStringIncludes(ciFlat, rule);
  assert(
    ciFlat.indexOf(rule) >
      ciFlat.indexOf(flatWholeFile(DELIVERED_FIX_REPAIR_RULE)),
    "the CI-fix prompt orders the triage rule after the delivered-fix rule",
  );

  const repair = flatWholeFile(await mergePrompt(true));
  assertStringIncludes(repair, `4. ${rule}`);
  const at = repair.indexOf(rule);
  assert(at > repair.indexOf(flatWholeFile(DELIVERED_FIX_REPAIR_RULE)));
  assert(at < repair.indexOf("5. Add or update the tests"));

  const rebase = buildRebasePassPrompt({
    branch: "issue-1-x",
    baseRef: "origin/main",
    detail: "declined",
  });
  assertStringIncludes(flatWholeFile(rebase), `- ${rule}`);

  // Literal expectations, not derived from the constant: each route must
  // carry the requirement sentences the triage rule states.
  const rebaseFlat = flatWholeFile(rebase);
  const routes: [string, string][] = [
    ["CI-fix", ciFlat],
    ["merge repair", repair],
    ["declined rebase", rebaseFlat],
  ];
  const requirements = [
    "read the current trusted contracts — the base ref's INTENT.md where the repository has one, the contract identifiers and invariants its code, tests and docs already name",
    "(1) an obsolete expectation",
    "(2) a genuine production regression",
    "(3) an infrastructure failure",
    "never revert the current rule to make an old test pass",
    "never delete an older feature's test",
  ];
  for (const [route, text] of routes) {
    for (const requirement of requirements) {
      assertStringIncludes(
        text,
        requirement,
        `the ${route} route carries: ${requirement}`,
      );
    }
  }
});

Deno.test("a non-repair merge-conflict run does not carry the repair triage rule (Issue #5694)", async () => {
  const prompt = flatWholeFile(await mergePrompt(false));
  assert(!prompt.includes(flatWholeFile(CONTRACT_TRIAGE_REPAIR_RULE)));
  assert(!prompt.includes("Repair Mode"));
});

Deno.test("a duplicated calculation is caught: consumers serve the decision value (Issue #5694)", async () => {
  assertStringIncludes(
    await verifierPrompt(),
    "So is a new or changed consumer, display or report that computes a business rule itself instead of calling the rule's owner, or shows a value other than the one the decision path uses.",
  );

  const guidelines = flatWholeFile((await ciFixPrompt()).systemPrompt);
  assertStringIncludes(
    guidelines,
    "**Consumers and displays serve the decision value.**",
  );
  assertStringIncludes(
    guidelines,
    "a parity test drives each affected production entry point with the same inputs",
  );

  const bulletOf = (text: string, heading: string) => {
    const body = section(text, heading);
    const start = body.indexOf(
      "- **Consumers and displays serve the decision value.**",
    );
    assert(start >= 0, "the bullet is present");
    const [bullet] = splitSection(excerpt(body, start), /\n- \*\*/);
    return flat(bullet!);
  };
  const standards = bulletOf(
    await readRepoDoc("CODING-STANDARDS.md"),
    "Coding Principles",
  );
  const template = bulletOf(
    await readRepoDoc("prompts/coding_guidelines/prompt.md"),
    "General Coding Principles",
  );
  assertEquals(standards, template);
});

Deno.test("an independent feature is not rejected as a contradiction (Issue #5694)", async () => {
  const entry = await gateEntry();
  assertStringIncludes(
    flatWholeFile(entry.reviewChecklists),
    "never `missing`",
  );
  assertStringIncludes(
    flatWholeFile(entry.reviewChecklists),
    "item 2 is still judged on its own",
  );
  const sent = post(
    entry,
    reply(entry, () => [
      "not applicable",
      "an independent feature; no INTENT.md passage is touched",
    ]),
  );
  assertEquals(sent.findings, []);
  assertEquals(decideOutcome(sent, []), "approved");

  assertStringIncludes(
    await verifierPrompt(),
    "on an older feature the change does not touch",
  );
});
