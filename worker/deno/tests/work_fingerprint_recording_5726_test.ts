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
import { outcomeForResult } from "../lib/issue_worker.ts";
import { decideSelfHealRecovery } from "../lib/self_heal_recovery.ts";
import { preserveRunWip } from "../lib/phases/run_wip_preservation.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type { PhaseState } from "../lib/issue_worker_types.ts";
import { handoverFilePath } from "../lib/preserved_wip_branch.ts";

const FP = "0123456789ab";
const TOKEN_TEXT = "no PR (`timeout`, phase `execute`) work=" + FP;

function noPr(
  workFingerprint?: string,
  message = "Claude timed out",
): RunOutcome {
  return {
    kind: "no_pr",
    category: "timeout",
    phase: "execute",
    elapsedSeconds: 3500,
    message,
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

const head = async (repo: string) =>
  (await git(repo, "rev-parse", "HEAD")).trim();

Deno.test("preserveRunWip records a stable fingerprint that ignores only the handover note (Issue #5726)", async () => {
  const repo = await Deno.makeTempDir({ prefix: "fp5726-" });
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.name", "T");
    await git(repo, "config", "user.email", "t@example.com");
    const issue = 77;
    await commit(repo, { "src/a.ts": "a\n" });

    // Run 1: a checkpoint commit ahead of its own start SHA.
    let start = await head(repo);
    await commit(repo, { "src/b.ts": "b\n" });
    const first = await runPreserve(repo, issue, start, false);
    assert(/^[0-9a-f]{12}$/.test(first as string), String(first));

    // Run 2: starts at the tip, resumed, changes nothing but the note.
    start = await head(repo);
    await commit(repo, { [handoverFilePath(issue)]: "note one\n" });
    assertEquals(await runPreserve(repo, issue, start, true), first);

    // Run 3: resumed, changes nothing at all - the no-progress case. Only
    // the fingerprint is recorded: nothing was preserved, so no WIP branch is
    // named and no draft continuation PR follows.
    start = await head(repo);
    assertEquals(await runPreserve(repo, issue, start, true), first);
    assertEquals(lastRun.preserved, undefined);
    assertEquals(lastRun.statePreserved, undefined);
    assertEquals(lastRun.stateWorkFingerprint, first);

    // Run 4: only the note changes again.
    start = await head(repo);
    await commit(repo, { [handoverFilePath(issue)]: "note two\n" });
    assertEquals(await runPreserve(repo, issue, start, true), first);

    // Run 5: real work changes the fingerprint.
    start = await head(repo);
    await commit(repo, { "src/c.ts": "c\n" });
    const changed = await runPreserve(repo, issue, start, true);
    assert(/^[0-9a-f]{12}$/.test(changed as string));
    assert(changed !== first);

    // A fresh (non-resumed) run that changed nothing names no branch.
    start = await head(repo);
    assertEquals(await runPreserve(repo, issue, start, false), undefined);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("parseReleaseAttemptFromBody ignores a look-alike fingerprint outside the worker's WIP line (Issue #5726)", () => {
  const render = (message: string) =>
    renderHeartbeatBody({
      machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
      host: "vibe-coder-1",
      epoch: 0,
      released: true,
      outcome: noPr(undefined, message),
    }, () => 1_700_000_000);
  const quoted = "**Work in progress:** x Work fingerprint: work=" + FP + ".";
  const quotedBody = render(`boom ${quoted} tail`);
  assert(!parseReleaseAttemptFromBody(quotedBody)?.text.includes("work="));
  const bare = render(`saw work=${FP} in the log`);
  assert(!parseReleaseAttemptFromBody(bare)?.text.includes("work="));
  // A WIP line without a fingerprint, plus a quoting detail: still none.
  const withWip = renderHeartbeatBody({
    machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
    host: "vibe-coder-1",
    epoch: 0,
    released: true,
    outcome: noPr(undefined, `boom ${quoted}`),
  }, () => 1_700_000_000);
  assert(!parseReleaseAttemptFromBody(withWip)?.text.includes("work="));
  // The real rendered line still parses.
  const real = renderHeartbeatBody({
    machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
    host: "vibe-coder-1",
    epoch: 0,
    released: true,
    outcome: noPr(FP, `boom ${quoted}`),
  }, () => 1_700_000_000);
  assertStringIncludes(
    parseReleaseAttemptFromBody(real)?.text ?? "",
    "work=" + FP,
  );
});

/** What the last {@link runPreserve} call returned and left on the state. */
const lastRun: {
  preserved?: unknown;
  statePreserved?: unknown;
  stateWorkFingerprint?: string;
  state?: PhaseState;
} = {};

/** One simulated run: `start` is HEAD when the run began, as execute_phase sets it. */
async function runPreserve(
  repo: string,
  issue: number,
  start: string,
  resumed: boolean,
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
    resumedFromCheckpoint: resumed,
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
  const result = await preserveRunWip({
    state,
    deps,
    issueNumber: issue,
    inspectWorkingTree: false,
    buildMessage: () => "wip",
    handover: { cause: "scheduled-release", elapsedSeconds: 1 },
  });
  lastRun.preserved = result.preserved;
  lastRun.statePreserved = state.preservedWip;
  lastRun.stateWorkFingerprint = state.workFingerprint;
  lastRun.state = state;
  return state.preservedWip?.workFingerprint ?? state.workFingerprint;
}

Deno.test("an unchanged resumed run's fingerprint round-trips without naming a WIP branch (Issue #5726)", () => {
  const outcome: RunOutcome = {
    kind: "no_pr",
    category: "timeout",
    phase: "execute",
    elapsedSeconds: 3500,
    message: "Claude timed out",
    workFingerprint: FP,
  };
  assertStringIncludes(describeAttemptOutcome(outcome), TOKEN_TEXT);
  const body = renderHeartbeatBody({
    machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
    host: "vibe-coder-1",
    epoch: 0,
    released: true,
    outcome,
  }, () => 1_700_000_000);
  assert(!body.includes("**Work in progress:**"), body);
  assertStringIncludes(body, `**Work fingerprint:** work=${FP}.`);
  assertStringIncludes(
    parseReleaseAttemptFromBody(body)?.text ?? "",
    "work=" + FP,
  );
});

Deno.test("an unchanged resumed timeout reaches the release and drives decompose through the run state (Issue #5726)", async () => {
  const repo = await Deno.makeTempDir({ prefix: "fp5726-flow-" });
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.name", "T");
    await git(repo, "config", "user.email", "t@example.com");
    await commit(repo, { "src/a.ts": "a\n" });
    // Run 1: real work, preserved on the branch.
    let start = await head(repo);
    await commit(repo, { "src/b.ts": "b\n" });
    await runPreserve(repo, 88, start, false);
    // Run 2 and 3: resumed and unchanged, as the open draft PR leaves them.
    const attempts = [];
    for (let i = 0; i < 2; i++) {
      start = await head(repo);
      await runPreserve(repo, 88, start, true);
      const state = lastRun.state!;
      assertEquals(state.preservedWip, undefined, "nothing was preserved");
      // The real state to outcome hop, then the real release render and parse.
      const outcome = outcomeForResult(
        {
          success: false,
          phase: "execute",
          reason: "Claude timed out",
          category: "timeout",
        } as never,
        state,
        Date.now() - 3_500_000,
      );
      assert(outcome.kind === "no_pr");
      assertEquals(outcome.workFingerprint, state.workFingerprint);
      const body = renderHeartbeatBody({
        machineId: "vibe-coder-1-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
        host: "vibe-coder-1",
        epoch: i,
        released: true,
        outcome,
      }, () => 1_700_000_000);
      assertStringIncludes(
        body,
        `**Work fingerprint:** work=${state.workFingerprint}.`,
      );
      const attempt = parseReleaseAttemptFromBody(body);
      assert(attempt);
      assertStringIncludes(attempt.text, `work=${state.workFingerprint}`);
      attempts.push(attempt);
    }
    // The written tally feeds the decision.
    const decision = decideSelfHealRecovery({
      attempts,
      analysisOnly: false,
      longJobLabels: [],
      planningHandoffAvailable: true,
      oversizedByClarity: false,
      branchCriteria: null,
    });
    assertEquals(decision.action, "decompose");
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});
