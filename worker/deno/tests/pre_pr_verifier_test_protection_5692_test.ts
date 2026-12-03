/**
 * The pre-PR verifier applies the same deterministic "test protection
 * removed" floor as the fleet reviewer (Issue #5692): a merge, conflict
 * resolution or repair that drops a base test or assertion blocks the PR even
 * when the model's reply is clean, unless the reply carries a test-change note.
 * Driven through `runPrePrVerifier` over real temporary git repositories.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import type { FileLoss } from "../lib/test_protection_scan.ts";
import {
  defaultPrePrVerifierDeps,
  prePrVerifierBlocked,
  type PrePrVerifierDeps,
  type PrePrVerifierResult,
  releaseVerifierBuildArtefacts,
  runPrePrVerifier,
} from "../lib/pre_pr_verifier.ts";
import { protectionLossFindings } from "../lib/test_protection_scan.ts";
import { gitOk } from "./support/git_repo_fixture.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";

const TEMPLATE = await Deno.readTextFile(
  new URL("../../../prompts/pr_review_brief/prompt.md", import.meta.url),
);
const CHECKOUT_PROMPTS = new URL("../../../prompts", import.meta.url).pathname;
const checkoutBundle = () =>
  loadTrustedCapabilityBundle(() => undefined, CHECKOUT_PROMPTS);

const TEST_FILE = "tests/calc_test.ts";
const MOVED_FILE = "tests/calc_more_test.ts";
const PROBLEM = "test protection removed with no review note";
const CHANGED = "changed but the review reported no test change";

const REJECTS = `Deno.test("rejects a negative amount", () => {
  assertThrows(() => add(-1, 1));
});
`;
const ADDS = `Deno.test("adds two numbers", () => {
  assertEquals(add(1, 2), 3);
  assertEquals(add(2, 2), 4);
});
`;
const ADDS_WEAKENED = `Deno.test("adds two numbers", () => {
  assertEquals(add(1, 2), 3);
});
`;
const ADDS_CHANGED = `Deno.test("adds two numbers", () => {
  assertEquals(add(1, 2), 3);
  assertEquals(add(2, 2), 5);
});
`;

function reply(
  testChanges = "none",
  testChangeNotes: unknown[] = [],
): string {
  return JSON.stringify({
    summary: "fine",
    findings: [],
    testChanges,
    testChangeNotes,
    checklist: [],
  });
}

async function newRepo() {
  const repo = await Deno.makeTempDir({ prefix: "test-protection-" });
  const g = (args: string[]) => gitOk(args, repo);
  await g(["init", "--quiet", "-b", "main"]);
  await g(["config", "user.email", "t@example.com"]);
  await g(["config", "user.name", "T"]);
  await g(["config", "commit.gpgsign", "false"]);
  const commit = async (files: Record<string, string | null>, msg: string) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) {
        await Deno.remove(`${repo}/${path}`);
        continue;
      }
      await Deno.mkdir(`${repo}/${path}`.replace(/\/[^/]*$/, ""), {
        recursive: true,
      });
      await Deno.writeTextFile(`${repo}/${path}`, text);
    }
    await g(["add", "-A"]);
    await g(["commit", "--quiet", "-m", msg]);
    return (await g(["rev-parse", "HEAD"])).trim();
  };
  return { repo, g, commit };
}

type Runner = PrePrVerifierDeps["runGit"];

async function verify(
  repo: string,
  baseRef: string,
  answer: string,
  changedFiles: string[],
  runGit?: Runner,
): Promise<PrePrVerifierResult> {
  const tmps: string[] = [];
  const deps: PrePrVerifierDeps = {
    ...defaultPrePrVerifierDeps,
    ...(runGit ? { runGit } : {}),
    releaseBuildArtefacts: (path) =>
      releaseVerifierBuildArtefacts(path, `${path}/../test-target-root`),
    loadTrustedCapabilityBundle: checkoutBundle,
    loadBrief: () => Promise.resolve({ ok: true, value: TEMPLATE }),
    makeTempDir: async () => {
      const d = await defaultPrePrVerifierDeps.makeTempDir();
      tmps.push(d);
      return d;
    },
    ask: () =>
      Promise.resolve({
        ok: true,
        value: {
          exitCode: 0,
          output: answer,
          timedOut: false,
        } as ClaudeRunResult,
      }),
  };
  try {
    return await runPrePrVerifier({
      repo: "owner/repo",
      issueNumber: 5692,
      issueTitle: "Preserve regression assertions",
      issueBody: "Keep tests.",
      repoPath: repo,
      baseRef,
      summaryPath: "docs/archive/pr-summaries/pr-summary-5692.md",
      summaryContent: "# Summary\n",
      changedFiles,
      timeoutSeconds: 60,
      logger: makeRecordingLogger().logger,
    }, deps);
  } finally {
    for (const tmp of tmps) {
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
    }
  }
}

function checked(result: PrePrVerifierResult) {
  assertEquals(result.status, "checked");
  if (result.status !== "checked") throw new Error("not checked");
  return result;
}

const scanFindings = (r: PrePrVerifierResult, file: string, text: string) =>
  checked(r).review.findings.filter((f) =>
    f.file === file && f.problem.includes(text)
  );

Deno.test("a merge that drops a recent base test blocks despite a clean reply", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    await commit({ [TEST_FILE]: ADDS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ "src/feature.ts": "export const x = 1;\n" }, "feature");
    await g(["checkout", "--quiet", "main"]);
    const baseTip = await commit({ [TEST_FILE]: ADDS + REJECTS }, "base gains");
    await g(["checkout", "--quiet", "feature"]);
    await g(["merge", "--no-commit", "--no-ff", "main"]);
    // The conflict resolution drops the base's new test.
    await Deno.writeTextFile(`${repo}/${TEST_FILE}`, ADDS);
    await g(["add", "-A"]);
    await g(["commit", "--quiet", "-m", "merge"]);
    const result = await verify(repo, baseTip, reply(), [TEST_FILE]);
    assertEquals(prePrVerifierBlocked(checked(result)), true);
    const found = scanFindings(result, TEST_FILE, PROBLEM);
    assertEquals(found.length, 1);
    assertStringIncludes(
      found[0]!.problem,
      'Deno.test("rejects a negative amount", () => {',
    );
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("an assertion removed from an existing test blocks, naming the assertion", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [TEST_FILE]: ADDS_WEAKENED }, "weaken");
    const result = await verify(repo, base, reply(), [TEST_FILE]);
    assertEquals(prePrVerifierBlocked(checked(result)), true);
    const found = scanFindings(result, TEST_FILE, PROBLEM);
    assertEquals(found.length, 1);
    assertStringIncludes(found[0]!.problem, "assertEquals(add(2, 2), 4);");
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("a test moved unchanged into a new test file is not a loss", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS + REJECTS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    const indented = REJECTS.split("\n").map((l) => l === "" ? l : `  ${l}`)
      .join("\n");
    await commit({
      [TEST_FILE]: ADDS,
      [MOVED_FILE]: `describe("more", () => {\n${indented}});\n`,
    }, "move");
    const result = await verify(repo, base, reply(), [TEST_FILE, MOVED_FILE]);
    assertEquals(scanFindings(result, TEST_FILE, PROBLEM), []);
    assertEquals(scanFindings(result, TEST_FILE, CHANGED), []);
    assertEquals(prePrVerifierBlocked(checked(result)), false);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("a removed assertion with a test-change note for that file raises no scan finding", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [TEST_FILE]: ADDS_WEAKENED }, "weaken");
    const note = {
      file: TEST_FILE,
      line: 3,
      change: "the second addition is covered by the first",
      kind: "obsolete",
      obsolete: "the doubled case",
      remaining: "adds two numbers",
    };
    const result = await verify(repo, base, reply("meaningful", [note]), [
      TEST_FILE,
    ]);
    assertEquals(scanFindings(result, TEST_FILE, PROBLEM), []);
    assertEquals(scanFindings(result, TEST_FILE, CHANGED), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("an assertion changed in place is a finding when the reply says none, not when it says tightened", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [TEST_FILE]: ADDS_CHANGED }, "repair");
    const none = await verify(repo, base, reply("none"), [TEST_FILE]);
    const found = scanFindings(none, TEST_FILE, CHANGED);
    assertEquals(found.length, 1);
    assertStringIncludes(found[0]!.problem, "assertEquals(add(2, 2), 4);");
    assertEquals(prePrVerifierBlocked(checked(none)), true);

    const tightened = await verify(repo, base, reply("tightened"), [
      TEST_FILE,
    ]);
    assertEquals(scanFindings(tightened, TEST_FILE, CHANGED), []);
    assertEquals(scanFindings(tightened, TEST_FILE, PROBLEM), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("a deleted test file is a loss unless its tests moved to another changed file", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS + REJECTS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [TEST_FILE]: null }, "delete");
    const gone = await verify(repo, base, reply(), [TEST_FILE]);
    const found = scanFindings(gone, TEST_FILE, PROBLEM);
    assertEquals(found.length, 1);
    assertStringIncludes(found[0]!.problem, 'Deno.test("adds two numbers"');

    await commit({ [MOVED_FILE]: ADDS + REJECTS }, "re-add elsewhere");
    const moved = await verify(repo, base, reply(), [TEST_FILE, MOVED_FILE]);
    assertEquals(scanFindings(moved, TEST_FILE, PROBLEM), []);
    assertEquals(prePrVerifierBlocked(checked(moved)), false);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("a merge-base that cannot run fails closed as not checked", async () => {
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [TEST_FILE]: ADDS }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [TEST_FILE]: ADDS_WEAKENED }, "weaken");
    const runGit: Runner = async (args, cwd) =>
      args[0] === "merge-base"
        ? { code: 1, stdout: "", stderr: "fatal: boom\n" }
        : await defaultPrePrVerifierDeps.runGit(args, cwd);
    const result = await verify(repo, base, reply(), [TEST_FILE], runGit);
    assertEquals(result.status, "not_checked");
    if (result.status !== "not_checked") return;
    assertStringIncludes(result.reason, "test-protection scan could not run");
    assertStringIncludes(result.reason, "boom");
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("a removed Kotlin @Test in FooTest.kt (not under test/) is blocked, as the fleet reviewer does", async () => {
  const kotlin = "app/FooTest.kt";
  const body = (extra: string) =>
    `class FooTest {\n    @Test\n    fun adds() {\n        assertEquals(3, add(1, 2))\n    }\n${extra}}\n`;
  const rejects =
    "\n    @Test\n    fun rejectsNegative() {\n        assertFailsWith<IllegalArgumentException> { add(-1, 1) }\n    }\n";
  const { repo, g, commit } = await newRepo();
  try {
    const base = await commit({ [kotlin]: body(rejects) }, "base");
    await g(["checkout", "--quiet", "-b", "feature"]);
    await commit({ [kotlin]: body("") }, "drop the test");
    const result = await verify(repo, base, reply(), [kotlin]);
    assertEquals(prePrVerifierBlocked(checked(result)), true);
    const found = scanFindings(result, kotlin, PROBLEM);
    assertEquals(found.length, 1);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("protectionLossFindings: a note suppresses, none flags an in-place change, tightened does not", () => {
  const files = new Map<string, FileLoss>([
    ["a_test.ts", { lost: ["assert(a)"], removed: ["assert(a)"] }],
    ["b_test.ts", { lost: ["assert(b)"], removed: [] }],
  ]);
  const none = protectionLossFindings(files, [], "none");
  assertEquals(none.map((f) => f.file), ["a_test.ts", "b_test.ts"]);
  assert(none[0]!.problem.startsWith(`${PROBLEM}: `));
  assertStringIncludes(none[0]!.problem, "`assert(a)`");
  assertEquals(
    none[1]!.problem,
    "test declarations or assertions changed but the review reported no test change: `assert(b)`",
  );
  assertEquals(none[0]!.line, 0);

  const tightened = protectionLossFindings(files, [], "tightened");
  assertEquals(tightened.map((f) => f.file), ["a_test.ts"]);

  const noted = protectionLossFindings(files, [{ file: "a_test.ts" }], "none");
  assertEquals(noted.map((f) => f.file), ["b_test.ts"]);
  assertEquals(
    protectionLossFindings(
      files,
      [{ file: "a_test.ts" }, { file: "b_test.ts" }],
      "none",
    ),
    [],
  );
});
