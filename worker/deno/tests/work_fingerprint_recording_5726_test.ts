/**
 * Work fingerprint recording (Issue #5726): each preserved run records a hash
 * of the branch tree, so a later run can tell a productive timeout from a
 * repeat of identical work.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  appendAttempt,
  describeAttemptOutcome,
  formatAttemptBlock,
  parseAttemptBlock,
  parseReleaseAttemptFromBody,
  renderHeartbeatBody,
} from "../lib/heartbeat_storage.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";
import { preserveRunWip } from "../lib/phases/run_wip_preservation.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type { PhaseState } from "../lib/issue_worker_types.ts";
import { handoverFilePath } from "../lib/preserved_wip_branch.ts";

const FP = "0123456789ab";
const TOKEN_TEXT = "no PR (`timeout`, phase `execute`) work=" + FP;

function noPr(workFingerprint?: string): RunOutcome {
  return {
    kind: "no_pr",
    category: "timeout",
    phase: "execute",
    elapsedSeconds: 3500,
    message: "Claude timed out",
    preservedWip: {
      branch: "issue-1-x",
      ...(workFingerprint ? { workFingerprint } : {}),
    },
  };
}

Deno.test("describeAttemptOutcome appends the work fingerprint token only when recorded (Issue #5726)", () => {
  assertStringIncludes(describeAttemptOutcome(noPr(FP)), TOKEN_TEXT);
  assertEquals(
    describeAttemptOutcome(noPr()),
    "no PR (`timeout`, phase `execute`)",
  );
});

Deno.test("the work fingerprint round-trips through the release body and the tally (Issue #5726)", () => {
  const body = renderHeartbeatBody({
    machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
    host: "vibe-coder-1",
    epoch: 0,
    released: true,
    outcome: noPr(FP),
  }, () => 1_700_000_000);
  assertStringIncludes(body, `Work fingerprint: work=${FP}.`);
  const attempt = parseReleaseAttemptFromBody(body);
  assert(attempt);
  assertStringIncludes(attempt.text, "work=" + FP);

  // A tally block renders from the second attempt onwards.
  const later = { ...attempt, epoch: attempt.epoch + 120 };
  const tally = parseAttemptBlock(
    formatAttemptBlock(appendAttempt(appendAttempt(null, attempt), later)),
  );
  assertEquals(tally?.total, 2);
  assertStringIncludes(tally?.attempts[1]?.text ?? "", "work=" + FP);
});

const join = (...parts: string[]) => parts.join("/");

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return dec.decode(out.stdout) + (out.success ? "" : dec.decode(out.stderr));
}

async function commit(repo: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(join(repo, path.split("/").slice(0, -1).join("/")), {
      recursive: true,
    });
    await Deno.writeTextFile(join(repo, path), text);
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "c");
}

Deno.test("preserveRunWip records a stable fingerprint that ignores only the handover note (Issue #5726)", async () => {
  const repo = await Deno.makeTempDir({ prefix: "fp5726-" });
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.name", "T");
    await git(repo, "config", "user.email", "t@example.com");
    const issue = 77;
    await commit(repo, { "src/a.ts": "a\n" });
    // A checkpoint commit ahead of the start SHA routes through
    // resolvePreservedWip.
    const start = (await git(repo, "rev-parse", "HEAD")).trim();
    await commit(repo, { "src/b.ts": "b\n" });
    const first = await withStart(repo, issue, start);
    assert(/^[0-9a-f]{12}$/.test(first as string), String(first));

    await commit(repo, { [handoverFilePath(issue)]: "note one\n" });
    const withNote = await withStart(repo, issue, start);
    assertEquals(withNote, first);

    await commit(repo, { [handoverFilePath(issue)]: "note two\n" });
    assertEquals(await withStart(repo, issue, start), first);

    await commit(repo, { "src/c.ts": "c\n" });
    const changed = await withStart(repo, issue, start);
    assert(/^[0-9a-f]{12}$/.test(changed as string));
    assert(changed !== first);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

async function withStart(
  repo: string,
  issue: number,
  start: string,
): Promise<unknown> {
  const state: PhaseState = {
    branchName: "issue-branch",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: repo,
    clarityStatus: "assessed_clear",
    claudeOutput: "",
    executeStartTime: Date.now(),
    baselineQualityPassed: true,
    baselineQualityOutput: "",
    executeStartHeadSha: start,
  };
  const deps = createMockDeps({
    git: {
      runGitCommand: (async (args: string[], opts?: { cwd?: string }) => {
        const out = await new Deno.Command("git", {
          args,
          cwd: opts?.cwd ?? repo,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        const dec = new TextDecoder();
        return {
          ok: true,
          value: {
            code: out.code,
            stdout: dec.decode(out.stdout),
            stderr: dec.decode(out.stderr),
          },
        };
      }) as never,
    },
  });
  await preserveRunWip({
    state,
    deps,
    issueNumber: issue,
    inspectWorkingTree: false,
    buildMessage: () => "wip",
  });
  return state.preservedWip?.workFingerprint;
}
