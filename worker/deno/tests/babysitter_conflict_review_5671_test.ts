/** A conflicting PR with a change request gets the review repair (Issue #5671). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  pass,
  repairFailureIdentity,
} from "../commands/fleet_pr_babysitter.ts";
import {
  type BabysitterRetryRecord,
  listBabysitterRetryStates,
  saveBabysitterRetryState,
} from "../lib/babysitter_retry_state.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { basePr, harness, HEAD, REPO } from "./support/babysitter_harness.ts";

async function withState<T>(
  action: (stateDir: string) => Promise<T>,
): Promise<T> {
  const root = await Deno.makeTempDir();
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await action(`${root}/state`);
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    await Deno.remove(root, { recursive: true });
  }
}

const REVIEW_IDENTITY = repairFailureIdentity("requested review changes", [
  { id: 10, state: "CHANGES_REQUESTED", user: { login: "reviewer" } },
]);

const conflicting = (over: Record<string, unknown> = {}) =>
  basePr({
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
    ...over,
  });

function reviewRecord(
  over: Partial<BabysitterRetryRecord> = {},
  prNumber = 1,
): BabysitterRetryRecord {
  return {
    version: 2,
    repo: REPO,
    prNumber,
    failureIdentity: REVIEW_IDENTITY,
    observedHead: HEAD,
    blockerClass: "unknown",
    lastOutcome: "no-progress",
    attempts: { infrastructure: 0, substantive: 3 },
    nextEligibleAt: null,
    nextAction: "wait",
    pushedHead: null,
    reconciliation: "repair-needed",
    ...over,
  };
}

const paused = () => ({
  escalation: { issue: `${REPO}#900`, at: new Date().toISOString() },
});
const cooling = () => ({
  nextEligibleAt: new Date(Date.now() + 3_600_000).toISOString(),
});

Deno.test("a conflicting PR with a change request gets one review repair that merges the base (Issue #5671)", async () => {
  await withState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = conflicting();
    h.state.mergeBaseResult = { kind: "merged", tree: "c".repeat(40) };
    h.state.changes = true;
    h.state.agents.push({});
    await h.attempt();
    assertEquals(h.state.sessions, 1);
    assertEquals(h.state.mergeBaseCalls.length, 1);
    const prompt = h.state.prompts[0]!;
    assertStringIncludes(prompt, "After addressing the review");
    assertStringIncludes(prompt, "already merged the latest main");
    assert(!prompt.includes("For merge conflicts, focus solely"));
    assertEquals(h.state.pushed, 1);
  });
});

Deno.test("a paused review incident still gets the conflict repair (Issue #5671)", async () => {
  await withState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = conflicting();
    h.state.mergeBaseResult = { kind: "merged", tree: "c".repeat(40) };
    h.state.changes = true;
    h.state.agents.push({});
    await saveBabysitterRetryState(
      stateDir,
      reviewRecord({ ...paused() }),
    );
    await h.attempt();
    assertEquals(h.state.sessions, 1);
    assertStringIncludes(
      h.state.prompts[0]!,
      "For merge conflicts, focus solely",
    );
    const states = await listBabysitterRetryStates(stateDir, REPO);
    const review = states.find((s) => s.failureIdentity === REVIEW_IDENTITY);
    assert(review?.escalation !== undefined);
    assert(states.some((s) => s.failureIdentity === "merge conflict"));
  });
});

Deno.test("a paused review incident on a mergeable PR is not repaired (Issue #5671)", async () => {
  await withState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = conflicting({
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
    });
    h.state.changes = true;
    h.state.agents.push({});
    await saveBabysitterRetryState(stateDir, reviewRecord({ ...paused() }));
    await h.attempt();
    assertEquals(h.state.sessions, 0);
    assertEquals(h.state.pushed, 0);
  });
});

Deno.test("a cooling-down review incident gets no merge-only fallback (Issue #5671)", async () => {
  await withState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = conflicting();
    h.state.mergeBaseResult = { kind: "merged", tree: "c".repeat(40) };
    h.state.changes = true;
    h.state.agents.push({});
    await saveBabysitterRetryState(stateDir, reviewRecord({ ...cooling() }));
    await h.attempt();
    assertEquals(h.state.sessions, 0);
    assertEquals(h.state.pushed, 0);
  });
});

async function queuedRepairs(
  record: Partial<BabysitterRetryRecord>,
): Promise<number> {
  const login = "fleet-babysitter[bot]";
  return await withState(async (stateDir) => {
    const root = stateDir.slice(0, -"/state".length);
    await saveBabysitterRetryState(stateDir, reviewRecord(record, 7));
    let repairs = 0;
    const config = {
      ...buildDefaultWorkerConfig(),
      fleetPrAuthors: [login],
      serviceAccounts: [],
      repoConfig: {},
    };
    await pass(
      true,
      login,
      {} as unknown as Parameters<typeof pass>[2],
      config as unknown as Parameters<typeof pass>[3],
      `${root}/.config.json`,
      [REPO],
      undefined,
      undefined,
      {
        gh: (args) =>
          Promise.resolve(JSON.stringify(
            args[0] === "pr" && args[1] === "list"
              ? [{
                ...basePr({
                  number: 7,
                  author: { login },
                  mergeable: "CONFLICTING",
                  mergeStateStatus: "DIRTY",
                  reviewDecision: "CHANGES_REQUESTED",
                  statusCheckRollup: [],
                }),
                mergedAt: null,
                autoMergeRequest: null,
              }]
              : args[0] === "api" && args.join(" ").includes("/reviews")
              ? [[{
                id: 10,
                state: "CHANGES_REQUESTED",
                user: { login: "reviewer" },
              }]]
              : args[0] === "pr" && args[1] === "view"
              ? {}
              : [],
          )),
        tempDir: root,
        stateDir,
        hostId: "host",
        repair: () => {
          repairs++;
          return Promise.resolve();
        },
      },
    );
    return repairs;
  });
}

Deno.test("pass queues the conflict repair for a paused review incident, not for a cooling one (Issue #5671)", async () => {
  assertEquals(await queuedRepairs({ ...paused() }), 1);
  assertEquals(await queuedRepairs({ ...cooling() }), 0);
});
