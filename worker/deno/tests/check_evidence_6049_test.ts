import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  CHECK_EVIDENCE_KEPT,
  type CheckedContent,
  type CheckEvidence,
  type CheckEvidenceRef,
  checkPolicy,
  type CheckRun,
  cleanCommit,
  passedChecks,
  recordCheckEvidence,
} from "../lib/check_evidence.ts";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { PrePushGateBlockedError } from "../lib/git_push.ts";
import { runGitCommand } from "../lib/git_timeout.ts";
import type { PhaseState } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { workOnIssueCompletion } from "../lib/phases/completion_phase.ts";
import {
  defaultPrePrVerifierDeps,
  type PrePrVerifierInput,
  releaseVerifierBuildArtefacts,
  runPrePrVerifier,
} from "../lib/pre_pr_verifier.ts";
import { computePromptHash } from "../lib/prompt_hash.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";
import { gitOk } from "./support/git_repo_fixture.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const content: CheckedContent = {
  repo: "owner/repo",
  commit: A,
  base: B,
  policy: "p",
};

function evidence(
  over: Partial<CheckEvidence> = {},
): Omit<CheckEvidence, "version"> {
  return {
    ...content,
    producer: { name: "pre-push-gate", runId: "run-1", attempt: 1 },
    recordedAt: new Date().toISOString(),
    checks: [{ command: "deno task unit", outcome: "passed" }],
    ...over,
  };
}

/** A work directory whose sibling store goes with it. */
async function withWorkDir(run: (workDir: string) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "check-evidence-" });
  try {
    await run(`${root}/work`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function recorded(
  workDir: string,
  over: Partial<CheckEvidence> = {},
): Promise<CheckEvidenceRef> {
  const out = await recordCheckEvidence(workDir, evidence(over));
  assert(out.ok, out.ok ? "" : out.error.message);
  return out.value;
}

Deno.test("a record is offered for the commit, base and checks it is about, and no other (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    const ref = await recorded(workDir);
    assertEquals(await passedChecks(ref, content), {
      ok: true,
      value: ["deno task unit"],
    });
    for (
      const [change, reason] of [
        // The same files squashed onto the base are another commit.
        [{ commit: "c".repeat(40) }, "another commit"],
        [{ base: "c".repeat(40) }, "the base has moved"],
        [{ policy: "q" }, "other checks were asked for"],
        [{ repo: "owner/other" }, "another repository's record"],
      ] as const
    ) {
      assertEquals(await passedChecks(ref, { ...content, ...change }), {
        ok: false,
        error: reason,
      });
    }
    assertEquals(await passedChecks({ ...ref, runId: "run-2" }, content), {
      ok: false,
      error: "another run's record",
    });
  });
});

Deno.test("only a check recorded as passed is offered as passed (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    const others: CheckRun[] = [
      "failed",
      "skipped",
      "unavailable",
      "cached",
      "unknown",
    ].map((outcome) => ({ command: outcome, outcome } as CheckRun));
    const mixed = await recorded(workDir, {
      checks: [...others, { command: "ok", outcome: "passed" }],
    });
    assertEquals(await passedChecks(mixed, content), {
      ok: true,
      value: ["ok"],
    });
    const none = await recorded(workDir, {
      producer: { name: "pre-push-gate", runId: "run-1", attempt: 2 },
      checks: others,
    });
    assertEquals((await passedChecks(none, content)).ok, false);
  });
});

Deno.test("an altered, malformed, oversized, old or missing record is refused (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    const ref = await recorded(workDir);
    const later = new Date(Date.now() + 7 * 60 * 60 * 1000);
    assertEquals(await passedChecks(ref, content, later), {
      ok: false,
      error: "the record is too old",
    });

    const text = await Deno.readTextFile(ref.path);
    await Deno.writeTextFile(ref.path, text.replace("unit", "other"));
    assertEquals(await passedChecks(ref, content), {
      ok: false,
      error: "the record was changed after it was written",
    });
    for (
      const bad of [
        "{",
        "null",
        "{}",
        text.replace('"version":1', '"version":2'),
        text.replace('"passed"', '"green"'),
      ]
    ) {
      await Deno.writeTextFile(ref.path, bad);
      assertEquals(
        await passedChecks(
          { ...ref, sha256: await computePromptHash(bad) },
          content,
        ),
        { ok: false, error: "the record is malformed" },
      );
    }
    await Deno.writeTextFile(ref.path, " ".repeat(200_000));
    assertEquals(await passedChecks(ref, content), {
      ok: false,
      error: "the record is too large",
    });
    await Deno.remove(ref.path);
    assertEquals(await passedChecks(ref, content), {
      ok: false,
      error: "the record is gone",
    });
  });
});

Deno.test("a record is written once, bounded, redacted and private (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    const token = "ghp_" + "a1B2".repeat(9);
    const first = evidence({
      checks: [
        { command: `check --token ${token}`, outcome: "passed" },
        { command: "x".repeat(5000), outcome: "passed" },
      ],
    });
    const one = await recordCheckEvidence(workDir, first);
    assert(one.ok);
    assertEquals(await recordCheckEvidence(workDir, first), one);
    const text = await Deno.readTextFile(one.value.path);
    assert(!text.includes(token));
    assert(text.length < 2000);
    assertEquals((await Deno.stat(one.value.path)).mode! & 0o777, 0o600);

    const changed = await recordCheckEvidence(
      workDir,
      evidence({ checks: [{ command: "y", outcome: "passed" }] }),
    );
    assertEquals(changed.ok, false);
    assertEquals(await Deno.readTextFile(one.value.path), text);
  });
});

Deno.test("only the newest records are kept (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    let last: CheckEvidenceRef | undefined;
    for (let attempt = 1; attempt <= CHECK_EVIDENCE_KEPT + 3; attempt++) {
      last = await recorded(workDir, {
        producer: { name: "pre-push-gate", runId: "run-1", attempt },
      });
      await Deno.utime(last.path, attempt, attempt);
    }
    const dir = last!.path.slice(0, last!.path.lastIndexOf("/"));
    const names = (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name);
    assertEquals(names.length, CHECK_EVIDENCE_KEPT);
    assert(names.includes(last!.path.slice(dir.length + 1)));
    assert(!names.some((n) => n.endsWith("-1.json")));
  });
});

Deno.test("a store that cannot be written gives no reference (Issue #6049)", async () => {
  await withWorkDir(async (workDir) => {
    await Deno.writeTextFile(`${workDir}-approval-state`, "a file");
    assertEquals((await recordCheckEvidence(workDir, evidence())).ok, false);
  });
  assertEquals((await recordCheckEvidence("", evidence())).ok, false);
});

interface Repo {
  root: string;
  path: string;
  workDir: string;
  base: string;
  head: string;
}

/** A clone one commit ahead of `origin/main`, with a PR summary. */
async function withRepo(run: (repo: Repo) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "check-evidence-" });
  try {
    const path = `${root}/repo`;
    await Deno.mkdir(`${path}/docs/archive/pr-summaries`, { recursive: true });
    const g = async (...args: string[]) => (await gitOk(args, path)).trim();
    await g("init", "--quiet", "-b", "main");
    await g("config", "user.email", "t@example.com");
    await g("config", "user.name", "T");
    await g("config", "commit.gpgsign", "false");
    await Deno.writeTextFile(`${path}/a.ts`, "export const a = 1;\n");
    await g("add", ".");
    await g("commit", "--quiet", "-m", "base");
    const base = await g("rev-parse", "HEAD");
    await g("update-ref", "refs/remotes/origin/main", base);
    await g("checkout", "--quiet", "-b", "issue-6049");
    await Deno.writeTextFile(`${path}/a.ts`, "export const a = 2;\n");
    await Deno.writeTextFile(
      `${path}/docs/archive/pr-summaries/pr-summary-6049.md`,
      "## Summary\n\nChanges a. Closes #6049.\n\n## Test Plan\n\n- by hand\n",
    );
    await g("add", ".");
    await g("commit", "--quiet", "-m", "head");
    const head = await g("rev-parse", "HEAD");
    await run({ root, path, workDir: `${root}/work`, base, head });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("files that differ from the commit are not that commit's evidence (Issue #6049)", async () => {
  await withRepo(async ({ path, head }) => {
    assertEquals(await cleanCommit(path, runGitCommand), head);
    await Deno.writeTextFile(`${path}/new.ts`, "x\n");
    assertEquals(await cleanCommit(path, runGitCommand), null);
    await Deno.remove(`${path}/new.ts`);
    await Deno.writeTextFile(`${path}/a.ts`, "export const a = 3;\n");
    assertEquals(await cleanCommit(path, runGitCommand), null);
    assertEquals(await cleanCommit("/nonexistent", runGitCommand), null);
  });
});

/** The prompt and log of a verifier run over `repo`. */
async function verify(
  repo: Repo,
  checkEvidence?: PrePrVerifierInput["checkEvidence"],
) {
  const { logger, records } = makeRecordingLogger();
  let prompt = "";
  const result = await runPrePrVerifier({
    repo: "owner/repo",
    issueNumber: 6049,
    issueTitle: "Title",
    issueBody: "Body",
    repoPath: repo.path,
    baseRef: "origin/main",
    summaryPath: "docs/archive/pr-summaries/pr-summary-6049.md",
    summaryContent: "# Summary\n",
    changedFiles: ["a.ts"],
    timeoutSeconds: 60,
    logger,
    ...(checkEvidence ? { checkEvidence } : {}),
  }, {
    ...defaultPrePrVerifierDeps,
    activeProviderId: () => "claude",
    releaseBuildArtefacts: (path) =>
      releaseVerifierBuildArtefacts(path, `${repo.root}/targets`),
    loadTrustedCapabilityBundle: () =>
      loadTrustedCapabilityBundle(
        () => undefined,
        new URL("../../../prompts", import.meta.url).pathname,
      ),
    ask: (options) => {
      prompt = options.prompt;
      return Promise.resolve({
        ok: true,
        value: {
          exitCode: 0,
          output: '{"summary":"ok","findings":[],"testChanges":"none"}',
          timedOut: false,
        } as ClaudeRunResult,
      });
    },
  });
  assertEquals(result.status, "checked");
  return { prompt, log: JSON.stringify(records) };
}

const HEADING = "## Checks The Worker Already Ran";

Deno.test("the verifier is told what passed on its commit, and reviews as before without it (Issue #6049)", async () => {
  await withRepo(async (repo) => {
    const over = { commit: repo.head, base: repo.base };
    const ref = await recorded(repo.workDir, over);
    const given = await verify(repo, { ref, policy: "p" });
    assertStringIncludes(given.prompt, HEADING);
    assertStringIncludes(given.prompt, "- deno task unit");

    const normalise = (prompt: string) =>
      prompt.replace(/\/[^\s`]*\/checkout/g, "CHECKOUT")
        .replace(/[0-9a-f]{12,}|\b[0-9A-Z_-]{8,}\b/gi, "ID");
    const without = await verify(repo);
    assert(!without.prompt.includes(HEADING));

    const stale = await recorded(repo.workDir, {
      ...over,
      base: "c".repeat(40),
      producer: { name: "pre-push-gate", runId: "run-1", attempt: 2 },
    });
    const refused = await verify(repo, { ref: stale, policy: "p" });
    assertEquals(normalise(refused.prompt), normalise(without.prompt));
    assertStringIncludes(refused.log, "the base has moved");
  });
});

/** Run the completion phase; returns what the verifier was given. */
async function complete(
  repo: Repo,
  gate: () => Promise<boolean>,
): Promise<PrePrVerifierInput[]> {
  const config = buildDefaultWorkerConfig();
  config.workDir = repo.workDir;
  await Deno.mkdir(repo.workDir, { recursive: true });
  const inputs: PrePrVerifierInput[] = [];
  const state: PhaseState = {
    branchName: "issue-6049",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: repo.path,
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
    prePushRetryAttempted: true,
  };
  await workOnIssueCompletion(
    {
      repo: "owner/repo",
      issueNumber: 6049,
      issueTitle: "Title",
      issueBody: "Body",
      issueLabels: [],
      issueComments: "",
      githubUser: "testbot",
      config,
    },
    state,
    createMockDeps({
      git: {
        runGitCommand,
        recordCheckEvidence,
        gateUnpushedCommits: async () =>
          await gate()
            ? {
              ok: true,
              value: { kind: "passed", checksRun: ["deno task unit"] },
            }
            : { ok: false, error: new PrePushGateBlockedError("red") },
      },
      claude: {
        runPrePrVerifier: (input: PrePrVerifierInput) => {
          inputs.push(input);
          return Promise.resolve({ status: "not_checked", reason: "test" });
        },
      },
    }),
  );
  return inputs;
}

Deno.test("the completion phase hands the verifier its passed gate, and only for the files it checked (Issue #6049)", async () => {
  await withRepo(async (repo) => {
    const [input] = await complete(repo, () => Promise.resolve(true));
    assert(input?.checkEvidence);
    assertEquals(
      await passedChecks(input.checkEvidence.ref, {
        repo: "owner/repo",
        commit: repo.head,
        base: repo.base,
        policy: await checkPolicy([]),
      }),
      { ok: true, value: ["deno task unit"] },
    );
  });
  await withRepo(async (repo) => {
    // A file changed while the gate ran: which version passed is not known.
    const [input] = await complete(repo, async () => {
      await Deno.writeTextFile(`${repo.path}/a.ts`, "export const a = 9;\n");
      return true;
    });
    assert(input);
    assertEquals(input.checkEvidence, undefined);
  });
  await withRepo(async (repo) => {
    assertEquals(await complete(repo, () => Promise.resolve(false)), []);
  });
});
