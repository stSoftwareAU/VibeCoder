/**
 * Issue #5856 — stop overengineering simple issues.
 *
 * GRQ-AutoTrader PR #8316 (consolidate two policy floors) grew to 112 commits
 * across 78 files, with most of its Quality runs cancelled by fresh pushes.
 * Two behaviours are pinned here:
 *
 *  - the periodic WIP checkpoint commits locally, and never pushes, while the
 *    branch already has an open PR under validation — each push restarts CI
 *    on that PR;
 *  - the issue and pr_feedback prompts ask for the smallest complete change
 *    and for one writer per PR at a time.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  startWipCheckpoints,
  WIP_CHECKPOINT_COMMIT_MESSAGE,
  type WipCheckpointOutcome,
} from "../lib/wip_checkpoint.ts";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

function checkpointHarness(localOnly: boolean, committed: boolean) {
  const pushes: string[] = [];
  const localCommits: string[] = [];
  const notified: WipCheckpointOutcome[] = [];
  const handle = startWipCheckpoints({
    repoPath: "/repo",
    branchName: "issue-5856-x",
    localOnly,
    pressureProbeIntervalMs: 0,
    onCheckpoint: (outcome) => {
      notified.push(outcome);
    },
    deps: {
      currentBranch: () => Promise.resolve("issue-5856-x"),
      commitAndPush: (branch) => {
        pushes.push(branch);
        return Promise.resolve({
          ok: true,
          value: {
            committedNewChanges: true,
            commitsPushed: 1,
            finalUnpushedCount: 0,
            finalUnpushedSource: "remote-head",
          },
        });
      },
      commitLocal: (message) => {
        localCommits.push(message);
        return Promise.resolve({ ok: true, value: { committed } });
      },
    },
  });
  return { handle, pushes, localCommits, notified };
}

Deno.test("wip_checkpoint - a branch with an open PR is checkpointed locally, never pushed (Issue #5856)", async () => {
  const h = checkpointHarness(true, true);
  try {
    const outcome = await h.handle.runNow();
    assertEquals(outcome.kind, "committed-locally");
    assertEquals(h.pushes, []);
    assertEquals(h.localCommits, [WIP_CHECKPOINT_COMMIT_MESSAGE]);
    assertEquals(h.notified.length, 1);
  } finally {
    h.handle.stop();
  }
});

Deno.test("wip_checkpoint - a clean tree with an open PR makes no commit and no push (Issue #5856)", async () => {
  const h = checkpointHarness(true, false);
  try {
    const outcome = await h.handle.runNow();
    assertEquals(outcome.kind, "clean");
    assertEquals(h.pushes, []);
  } finally {
    h.handle.stop();
  }
});

Deno.test("wip_checkpoint - a branch with no open PR still pushes its checkpoint (Issue #4170, #5856)", async () => {
  const h = checkpointHarness(false, true);
  try {
    const outcome = await h.handle.runNow();
    assertEquals(outcome.kind, "pushed");
    assertEquals(h.pushes, ["issue-5856-x"]);
    assertEquals(h.localCommits, []);
  } finally {
    h.handle.stop();
  }
});

const ISSUE_SCOPE_PHRASES = [
  "smallest complete change",
  "remove the obsolete path rather than add a parallel one",
  "speculative abstractions",
  "One writer per PR",
];

Deno.test("issue prompt Change Scope asks for the smallest complete change (Issue #5856)", async () => {
  const text = flat(
    section(await readRepoDoc("prompts/issue/prompt.md"), "Change Scope"),
  );
  for (const phrase of ISSUE_SCOPE_PHRASES) {
    assert(text.includes(phrase), `Change Scope is missing "${phrase}"`);
  }
});

Deno.test("pr_feedback prompt Change Scope asks for the smallest complete change and one writer (Issue #5856)", async () => {
  const text = flat(
    section(await readRepoDoc("prompts/pr_feedback/prompt.md"), "Change Scope"),
  );
  for (const phrase of ["smallest complete change", "One writer per PR"]) {
    assert(text.includes(phrase), `Change Scope is missing "${phrase}"`);
  }
});
