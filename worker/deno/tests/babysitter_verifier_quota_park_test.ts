/**
 * A spent provider quota in the babysitter's review verifier is a park, not a
 * pass failure. On 29 November 2026 the Claude subscription window ran out on
 * every fleet host. The verifier's model refused to run, its empty reply was
 * read as "no JSON object in review", and every babysitter pass exited 1 and
 * turned GRQ-health red, although a spent quota is normal (Issue #5072).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import {
  defaultPrePrVerifierDeps,
  type PrePrVerifierDeps,
  type PrePrVerifierResult,
  runPrePrVerifier,
  VERIFIER_QUOTA_REASON,
} from "../lib/pre_pr_verifier.ts";
import { verifyBabysitterReviews } from "../lib/babysitter_review_verifier.ts";
import { BabysitterParked } from "../lib/babysitter_retry_state.ts";
import { verifierOutageFailure } from "../commands/fleet_pr_babysitter.ts";
import { gitOk } from "./support/git_repo_fixture.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";

const TEMPLATE = await Deno.readTextFile(
  new URL("../../../prompts/pr_review_brief/prompt.md", import.meta.url),
);

async function makeRepo() {
  const repo = await Deno.makeTempDir({ prefix: "verifier-quota-" });
  const g = (args: string[]) => gitOk(args, repo);
  await g(["init", "--quiet", "-b", "main"]);
  await g(["config", "user.email", "t@example.com"]);
  await g(["config", "user.name", "T"]);
  await g(["config", "commit.gpgsign", "false"]);
  await Deno.writeTextFile(`${repo}/a.ts`, "export const a = 1;\n");
  await g(["add", "."]);
  await g(["commit", "--quiet", "-m", "base"]);
  const baseSha = (await g(["rev-parse", "HEAD"])).trim();
  await g(["checkout", "--quiet", "-b", "feature"]);
  await Deno.writeTextFile(`${repo}/a.ts`, "export const a = 2;\n");
  await g(["commit", "--quiet", "-am", "head"]);
  return { repo, baseSha };
}

function deps(
  ask: PrePrVerifierDeps["ask"],
  tmps: string[],
): PrePrVerifierDeps {
  return {
    ...defaultPrePrVerifierDeps,
    loadTrustedCapabilityBundle: () =>
      loadTrustedCapabilityBundle(
        () => undefined,
        new URL("../../../prompts", import.meta.url).pathname,
      ),
    ask,
    loadBrief: () => Promise.resolve({ ok: true, value: TEMPLATE }),
    makeTempDir: async () => {
      const d = await defaultPrePrVerifierDeps.makeTempDir();
      tmps.push(d);
      return d;
    },
    releaseBuildArtefacts: () => Promise.resolve({ bytes: 0, errors: [] }),
  };
}

const QUOTA_RUN = {
  exitCode: 1,
  output: "",
  timedOut: false,
  usageLimit: { waitSeconds: 3600 },
} as unknown as ClaudeRunResult;

Deno.test("a verifier run refused for a spent quota is not checked for that reason", async () => {
  const { repo, baseSha } = await makeRepo();
  const tmps: string[] = [];
  try {
    const result = await runPrePrVerifier({
      repo: "owner/repo",
      issueNumber: 821,
      issueTitle: "Title",
      issueBody: "Body",
      repoPath: repo,
      baseRef: baseSha,
      summaryPath: "docs/archive/pr-summaries/pr-summary-821.md",
      summaryContent: "# Summary\nClaims.\n",
      changedFiles: ["a.ts"],
      timeoutSeconds: 60,
      logger: makeRecordingLogger().logger,
    }, deps(() => Promise.resolve({ ok: true, value: QUOTA_RUN }), tmps));
    assertEquals(result.status, "not_checked");
    assert(result.status === "not_checked");
    assertStringIncludes(result.reason, VERIFIER_QUOTA_REASON);
  } finally {
    await Deno.remove(repo, { recursive: true });
    for (const t of tmps) {
      await Deno.remove(t, { recursive: true }).catch(() => {});
    }
  }
});

async function outageFor(result: PrePrVerifierResult): Promise<string> {
  const [outcome] = await verifyBabysitterReviews({
    repo: "stSoftwareAU/NEAT-AI-core",
    prNumber: 821,
    repoPath: "/tmp/checkout",
    title: "t",
    body: "b",
    baseRef: "origin/main",
    reviews: [{ id: 1, body: "**`a.ts:1`**: problem\n\n**Fix:** fix it" }],
    timeoutSeconds: 60,
    logger: makeRecordingLogger().logger,
  }, { verify: () => Promise.resolve(result) });
  assert(outcome?.unavailable);
  return outcome.reason;
}

Deno.test("a spent verifier quota parks the repair instead of failing the pass", async () => {
  const outage = await outageFor({
    status: "not_checked",
    reason:
      `${VERIFIER_QUOTA_REASON} (the window reopens 2026-12-01T01:00:00.000Z)`,
  });
  assert(verifierOutageFailure(outage) instanceof BabysitterParked);
});

Deno.test("any other verifier outage still fails the pass", async () => {
  const outage = await outageFor({
    status: "not_checked",
    reason: "verifier reply was not usable: no JSON object in review",
  });
  const failure = verifierOutageFailure(outage);
  assertFalse(failure instanceof BabysitterParked);
  assertEquals(failure.blockerClass, "infrastructure");
});
