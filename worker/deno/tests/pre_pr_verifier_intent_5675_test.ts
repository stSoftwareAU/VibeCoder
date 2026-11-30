/** The pre-PR verifier reads INTENT.md at the base ref only (Issue #5675). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import {
  defaultPrePrVerifierDeps,
  type PrePrVerifierDeps,
  releaseVerifierBuildArtefacts,
  runPrePrVerifier,
} from "../lib/pre_pr_verifier.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";
import { gitOk } from "./support/git_repo_fixture.ts";

const TEMPLATE = await Deno.readTextFile(
  new URL("../../../prompts/pr_review_brief/prompt.md", import.meta.url),
);
const BASE_RULE = "config.json is the sole control of behaviour";
const HEAD_RULE = "environment variables may also steer behaviour";
const CLEAN = JSON.stringify({
  summary: "fine",
  findings: [],
  testChanges: "none",
});

async function makeRepo(withIntent: boolean) {
  const repo = await Deno.makeTempDir({ prefix: "pre-pr-5675-repo-" });
  const g = (args: string[]) => gitOk(args, repo);
  await g(["init", "--quiet", "-b", "main"]);
  await g(["config", "user.email", "t@example.com"]);
  await g(["config", "user.name", "T"]);
  await g(["config", "commit.gpgsign", "false"]);
  await Deno.writeTextFile(`${repo}/a.ts`, "export const a = 1;\n");
  if (withIntent) {
    await Deno.writeTextFile(`${repo}/INTENT.md`, `${BASE_RULE}\n`);
  }
  await g(["add", "."]);
  await g(["commit", "--quiet", "-m", "base"]);
  const baseSha = (await g(["rev-parse", "HEAD"])).trim();
  await g(["checkout", "--quiet", "-b", "feature"]);
  await Deno.writeTextFile(`${repo}/a.ts`, "export const a = 2;\n");
  if (withIntent) {
    await Deno.writeTextFile(`${repo}/INTENT.md`, `${HEAD_RULE}\n`);
  }
  await g(["commit", "--quiet", "-am", "head"]);
  return {
    repo,
    baseSha,
    cleanup: () => Deno.remove(repo, { recursive: true }),
  };
}

async function run(
  f: { repo: string; baseSha: string },
  runGit?: PrePrVerifierDeps["runGit"],
) {
  const prompts: string[] = [];
  const deps: PrePrVerifierDeps = {
    ...defaultPrePrVerifierDeps,
    releaseBuildArtefacts: (path) =>
      releaseVerifierBuildArtefacts(path, `${path}/../test-target-root`),
    loadTrustedCapabilityBundle: () =>
      loadTrustedCapabilityBundle(
        () => undefined,
        new URL("../../../prompts", import.meta.url).pathname,
      ),
    ask: (o) => {
      prompts.push(o.prompt);
      return Promise.resolve({
        ok: true as const,
        value: {
          exitCode: 0,
          output: `Review:\n${CLEAN}`,
          timedOut: false,
        } as never,
      });
    },
    loadBrief: () => Promise.resolve({ ok: true, value: TEMPLATE }),
    ...(runGit ? { runGit } : {}),
  };
  const result = await runPrePrVerifier({
    repo: "owner/repo",
    issueNumber: 5675,
    issueTitle: "Title",
    issueBody: "Body",
    repoPath: f.repo,
    baseRef: f.baseSha,
    summaryPath: "docs/archive/pr-summaries/pr-summary-5675.md",
    summaryContent: "# Summary\nClaims.\n",
    changedFiles: ["a.ts", "INTENT.md"],
    timeoutSeconds: 60,
    logger: makeRecordingLogger().logger,
  }, deps);
  return { result, prompts };
}

Deno.test("verifier: the base INTENT.md rule is in the prompt and the head copy is not", async () => {
  const f = await makeRepo(true);
  try {
    const { result, prompts } = await run(f);
    assertEquals(result.status, "checked");
    assertEquals(prompts.length, 1);
    assertStringIncludes(prompts[0]!, BASE_RULE);
    assert(!prompts[0]!.includes(HEAD_RULE));
  } finally {
    await f.cleanup();
  }
});

Deno.test("verifier: no INTENT.md still checks, with no intent section", async () => {
  const f = await makeRepo(false);
  try {
    const { result, prompts } = await run(f);
    assertEquals(result.status, "checked");
    assert(!prompts[0]!.includes("Owner's design intent"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("verifier: an INTENT.md that git cannot read is not checked and nothing is asked", async () => {
  const f = await makeRepo(true);
  try {
    const real = defaultPrePrVerifierDeps.runGit;
    const { result, prompts } = await run(
      f,
      (args, cwd) =>
        args[0] === "show" && args[1]?.endsWith(":INTENT.md")
          ? Promise.resolve({
            code: 128,
            stdout: "",
            stderr: "fatal: unable to read tree object\n",
          })
          : real(args, cwd),
    );
    assertEquals(result.status, "not_checked");
    if (result.status === "not_checked") {
      assertStringIncludes(result.reason, "INTENT.md");
      assertStringIncludes(result.reason, "unable to read tree object");
    }
    assertEquals(prompts.length, 0);
  } finally {
    await f.cleanup();
  }
});
