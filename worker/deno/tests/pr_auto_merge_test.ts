/**
 * Tests for pr_auto_merge.ts — PR auto-merge management (Issue #915).
 *
 * Uses Australian English throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  _resetBaseProtectionMemo,
  autoMergeOutcomeNeedsComment,
  AutoMergeResult,
  buildArmingReasonComment,
  classifyAutoMergeFailure,
  enableAutoMerge,
  type EnableAutoMergeResult,
  finalisePr,
  isBasePolicyRefusal,
  isBaseProtected,
  isTransientError,
  logAutoMergeOutcome,
  MILESTONE_BEHIND_SYNC_MARKER,
  OPEN_CHILDREN_LOOKUP_MARKER,
  resetBehindSyncComments,
  resetOpenChildrenLookupComments,
} from "../lib/pr_auto_merge.ts";
import {
  _resetMilestoneBehindMemo,
  OPEN_CHILDREN_BLOCK_MARKER,
} from "../lib/milestone_children_gate.ts";
import { createMilestoneBranchName } from "../lib/git_branch.ts";
import type { LogContext, Logger } from "../types.ts";

// --- classifyAutoMergeFailure ---

Deno.test("pr_auto_merge - classifyAutoMergeFailure detects NotAllowed", () => {
  assertEquals(
    classifyAutoMergeFailure("Auto-merge is not allowed for this pull request"),
    AutoMergeResult.NotAllowed,
  );
  assertEquals(
    classifyAutoMergeFailure("not supported for this PR"),
    AutoMergeResult.NotAllowed,
  );
});

Deno.test("pr_auto_merge - classifyAutoMergeFailure detects NotEnabledOnRepo", () => {
  assertEquals(
    classifyAutoMergeFailure("auto-merge is not enabled on this repository"),
    AutoMergeResult.NotEnabledOnRepo,
  );
  assertEquals(
    classifyAutoMergeFailure("Auto-merge is not enabled"),
    AutoMergeResult.NotEnabledOnRepo,
  );
});

Deno.test("pr_auto_merge - classifyAutoMergeFailure returns Failed for unknown errors", () => {
  assertEquals(
    classifyAutoMergeFailure("Something unexpected happened"),
    AutoMergeResult.Failed,
  );
});

Deno.test("pr_auto_merge - classifyAutoMergeFailure handles combined messages correctly", () => {
  // "not allowed" + "is not enabled" should be NotEnabledOnRepo
  assertEquals(
    classifyAutoMergeFailure("Auto-merge is not enabled. Not allowed."),
    AutoMergeResult.NotEnabledOnRepo,
  );
});

// --- isTransientError ---

Deno.test("pr_auto_merge - isTransientError detects HTTP 5xx", () => {
  assertEquals(isTransientError("HTTP 502 Bad Gateway"), true);
  assertEquals(isTransientError("HTTP 503 Service Unavailable"), true);
});

Deno.test("pr_auto_merge - isTransientError detects timeout", () => {
  assertEquals(isTransientError("Connection timed out"), true);
  assertEquals(isTransientError("Request timeout"), true);
});

Deno.test("pr_auto_merge - isTransientError detects rate limit", () => {
  assertEquals(isTransientError("HTTP 429 Too Many Requests"), true);
  assertEquals(isTransientError("rate limit exceeded"), true);
});

Deno.test("pr_auto_merge - isTransientError returns false for permanent errors", () => {
  assertEquals(isTransientError("Not found"), false);
  assertEquals(isTransientError("Unauthorized"), false);
});

// --- enableAutoMerge ---

Deno.test("pr_auto_merge - enableAutoMerge returns Skipped when disabled", async () => {
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1,
    skipAutoMerge: true,
    ghCommandFn: async () => "",
  });
  assertEquals(result.result, AutoMergeResult.Skipped);
});

Deno.test("pr_auto_merge - enableAutoMerge returns Enabled on success", async () => {
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1,
    ghCommandFn: async () => "Enabled auto-merge",
    // A protected base is where GitHub's --auto genuinely waits for checks
    // (Issue #4375); an unprotected one takes the gated direct merge.
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
});

/**
 * A readable, protected, strict, unqueued base: what native `--auto` needs.
 * Its own name keeps the per-base memos away from other tests.
 */
const ARMABLE_BASE = {
  baseRefName: "armable",
  isBaseProtectedFn: () => Promise.resolve(true),
  isBaseStrictFn: () => Promise.resolve(true),
  isBaseMergeQueuedFn: () => Promise.resolve(false),
};

Deno.test("pr_auto_merge - auto-merge switched off on the repo takes the gated direct merge, and asks nobody to merge by hand (Issue #4304)", async () => {
  const comments: string[] = [];
  let directCalls = 0;
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    ghCommandFn: async () => {
      throw new Error("auto-merge is not enabled on this repository");
    },
    commentFn: async (_repo, _pr, body) => {
      comments.push(body);
    },
    directMergeFn: async () => {
      directCalls++;
      return { ok: true, value: { merged: true } };
    },
  });
  assertEquals(result.result, AutoMergeResult.MergedDirectly);
  assertEquals(directCalls, 1);
  assertEquals(comments, []);
});

Deno.test("pr_auto_merge - auto-merge switched off and the gate defers: retried next scan, no manual-merge note (Issue #4304)", async () => {
  const comments: string[] = [];
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    ghCommandFn: async () => {
      throw new Error("auto-merge is not enabled on this repository");
    },
    commentFn: async (_repo, _pr, body) => {
      comments.push(body);
    },
    directMergeFn: async () => ({
      ok: true,
      value: { merged: false, blocked: "checks_pending" },
    }),
  });
  assertEquals(result.result, AutoMergeResult.NotEnabledOnRepo);
  assertEquals(comments, []);
  assert(!/manual/i.test(result.message), result.message);
  assertStringIncludes(result.message, "checks_pending");
});

Deno.test("pr_auto_merge - enableAutoMerge returns NotAllowed for unprotected branch", async () => {
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    ghCommandFn: async () => {
      throw new Error("Auto-merge is not allowed for this pull request");
    },
  });
  assertEquals(result.result, AutoMergeResult.NotAllowed);
});

Deno.test("pr_auto_merge - enableAutoMerge retries on transient errors", async () => {
  let attempts = 0;
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    // Issue #4396: the milestone-base gate is exercised in its own tests; here
    // it is stubbed open so the scenario stays about what it was about.
    decideMilestoneBaseFn: async () => ({
      decision: "allow" as const,
      reason: "not-milestone-base" as const,
    }),
    headRefName: "issue-1-fix",
    maxRetries: 2,
    retryDelay: 0, // No delay for tests
    ghCommandFn: async () => {
      attempts++;
      if (attempts < 3) {
        throw new Error("HTTP 502 Bad Gateway");
      }
      return "Enabled";
    },
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(attempts, 3);
});

Deno.test("pr_auto_merge - enableAutoMerge returns Failed after max retries", async () => {
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    maxRetries: 1,
    retryDelay: 0,
    ghCommandFn: async () => {
      throw new Error("HTTP 500 Internal Server Error");
    },
  });
  assertEquals(result.result, AutoMergeResult.Failed);
});

// ---------------------------------------------------------------------------
// Milestone open-children merge gate (Issue #3909)
// ---------------------------------------------------------------------------

/** Milestone whose branch name is `milestone/m1` (createMilestoneBranchName). */
const GATE_MILESTONE = { number: 53, title: "M1" };
const GATE_BRANCH = "milestone/m1";
const GATE_PR = 900;

interface GateStubState {
  /** Open children returned by the milestone issues query. */
  openChildren: { number: number; title: string }[];
  /** Comment bodies already on the summary PR. */
  comments: string[];
  /** `gh pr merge` invocations. */
  merges: number;
  /** Comment bodies posted during the run. */
  posted: string[];
}

/**
 * Build a `gh` stub that answers every call the gate and the merge make,
 * against an in-memory PR whose head is the milestone branch.
 */
function createGateStub(state: GateStubState) {
  return async (args: string[]): Promise<string> => {
    const key = args.join(" ");

    if (key.includes("pr view") && key.includes("headRefName")) {
      return JSON.stringify({ headRefName: GATE_BRANCH });
    }
    if (key.includes("/milestones?state=open")) {
      return JSON.stringify([GATE_MILESTONE]);
    }
    if (key.includes("/issues?milestone=")) {
      return JSON.stringify(state.openChildren);
    }
    if (key.includes("pr list") && key.includes("--base")) {
      return "[]";
    }
    if (key.includes("/comments?per_page=")) {
      // Issue #1249: the dedup read projects the commenter, and only a
      // fleet-authored marker suppresses a repeat comment.
      return JSON.stringify(
        state.comments.map((body) => ({ author: "vibe-bot", body })),
      );
    }
    if (key.includes("pr comment")) {
      const bodyIdx = args.indexOf("--body");
      const body = args[bodyIdx + 1] ?? "";
      state.posted.push(body);
      state.comments.push(body);
      return "";
    }
    if (key.includes("pr merge")) {
      state.merges++;
      return "";
    }
    return "[]";
  };
}

Deno.test("pr_auto_merge - blocks summary-PR auto-merge while milestone has open children", async () => {
  const state: GateStubState = {
    openChildren: [{ number: 3866, title: "Child still open" }],
    comments: [],
    merges: 0,
    posted: [],
  };
  const logs: string[] = [];

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: createGateStub(state),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    log: (message) => logs.push(message),
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  // The irreversible step never ran.
  assertEquals(state.merges, 0);
  // Exactly one explanatory comment, carrying the idempotency marker.
  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, OPEN_CHILDREN_BLOCK_MARKER);
  assertStringIncludes(state.posted[0]!, "#3866");
  // Issue #2479: a genuine block keeps the gate's own comment and adds none.
  assertEquals(state.posted[0]!.includes(OPEN_CHILDREN_LOOKUP_MARKER), false);
  assertEquals(result.blockCommented, true);
  // Issue #4063: waiting on open children is the normal state of a summary
  // PR, so the gate does not log through its warning sink; the outcome
  // message carries the line and `logAutoMergeOutcome` writes it ONCE, at
  // INFO, with no embedded "WARNING: " prefix.
  assertEquals(logs, []);
  assertStringIncludes(result.message, "owner/repo#900");
  assertStringIncludes(result.message, "#53");
  assertStringIncludes(result.message, "#3866");
  assertEquals(result.message.includes("WARNING"), false, result.message);
  const sink: { level: string; message: string }[] = [];
  logAutoMergeOutcome(
    {
      info: (m: string) => void sink.push({ level: "info", message: m }),
      warn: (m: string) => void sink.push({ level: "warn", message: m }),
    },
    "owner/repo",
    GATE_PR,
    result,
  );
  assertEquals(sink.length, 1);
  assertEquals(sink[0]!.level, "info");
  assertEquals(sink[0]!.message.includes("WARNING"), false, sink[0]!.message);
});

Deno.test("pr_auto_merge - merges summary PR when open-children count is zero", async () => {
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: createGateStub(state),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(state.merges, 1);
  assertEquals(state.posted.length, 0);
});

Deno.test("pr_auto_merge - repeat scan cycle with children still open posts no duplicate comment", async () => {
  const state: GateStubState = {
    openChildren: [{ number: 3866, title: "Child still open" }],
    comments: [],
    merges: 0,
    posted: [],
  };
  const ghFn = createGateStub(state);

  for (let cycle = 0; cycle < 3; cycle++) {
    const result = await enableAutoMerge({
      repo: "owner/repo",
      prNumber: GATE_PR,
      headRefName: GATE_BRANCH,
      ghCommandFn: ghFn,
      log: () => {},
      authorOptions: { fleetAuthors: ["vibe-bot"] },
    });
    assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  }

  assertEquals(state.merges, 0);
  assertEquals(state.posted.length, 1);
});

Deno.test("pr_auto_merge - resolves the head branch itself when the caller omits it", async () => {
  const state: GateStubState = {
    openChildren: [{ number: 3866, title: "Child still open" }],
    comments: [],
    merges: 0,
    posted: [],
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    ghCommandFn: createGateStub(state),
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.merges, 0);
});

// ---------------------------------------------------------------------------
// Milestone declared-dependency merge hold (Issue #3014)
// ---------------------------------------------------------------------------

interface DependencyStubState {
  /** Comment bodies already on the summary PR. */
  comments: string[];
  /** `gh pr merge` invocations. */
  merges: number;
  /** Comment bodies posted during the run. */
  posted: string[];
}

/**
 * Build a `gh` stub for a summary PR with zero open children but one member
 * ("#3866") declaring `Depends on #50`, with #50 still open.
 */
function createDependencyStub(state: DependencyStubState) {
  return async (args: string[]): Promise<string> => {
    const key = args.join(" ");

    if (key.includes("pr view") && key.includes("headRefName")) {
      return JSON.stringify({ headRefName: GATE_BRANCH });
    }
    if (key.includes("/milestones?state=open")) {
      return JSON.stringify([GATE_MILESTONE]);
    }
    if (key.includes("/issues?milestone=53&state=all")) {
      return JSON.stringify([
        { number: 3866, title: "Member", body: "Depends on #50" },
      ]);
    }
    if (key.includes("/issues?milestone=")) {
      return "[]";
    }
    if (key.includes("/issues/50")) {
      return JSON.stringify({ number: 50, state: "open" });
    }
    if (key.includes("pr list") && key.includes("--base")) {
      return "[]";
    }
    if (key.includes("/comments?per_page=")) {
      return JSON.stringify(
        state.comments.map((body) => ({ author: "vibe-bot", body })),
      );
    }
    if (key.includes("pr comment")) {
      const bodyIdx = args.indexOf("--body");
      const body = args[bodyIdx + 1] ?? "";
      state.posted.push(body);
      state.comments.push(body);
      return "";
    }
    if (key.includes("pr merge")) {
      state.merges++;
      return "";
    }
    return "[]";
  };
}

Deno.test("pr_auto_merge - blocks summary-PR auto-merge on a pending declared dependency", async () => {
  const state: DependencyStubState = { comments: [], merges: 0, posted: [] };
  const logs: string[] = [];

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: createDependencyStub(state),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    log: (message) => logs.push(message),
  });

  assertEquals(result.result, AutoMergeResult.BlockedPendingDependencies);
  assertEquals(state.merges, 0);
  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, "#3866 depends on #50");
  assertEquals(result.blockCommented, true);
  // Issue #4063: a declared dependency not merged yet is a normal wait —
  // one INFO line from `logAutoMergeOutcome`, none through the warning sink.
  assertEquals(logs, []);
  assertStringIncludes(result.message, "owner/repo#900");
  assertStringIncludes(result.message, "#3866 depends on #50");
  assertEquals(result.message.includes("WARNING"), false, result.message);
  const sink: { level: string; message: string }[] = [];
  logAutoMergeOutcome(
    {
      info: (m: string) => void sink.push({ level: "info", message: m }),
      warn: (m: string) => void sink.push({ level: "warn", message: m }),
    },
    "owner/repo",
    GATE_PR,
    result,
  );
  assertEquals(sink.map((l) => l.level), ["info"]);
});

Deno.test("pr_auto_merge - a failed dependency lookup names the dependencies, not the open-children count", async () => {
  resetOpenChildrenLookupComments();
  const state: DependencyStubState = { comments: [], merges: 0, posted: [] };
  const base = createDependencyStub(state);
  // The open-children read succeeds (empty); only the declared-dependency
  // read (the `/issues/50` lookup) fails (Issue #3024 review).
  const ghFn = async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("/issues/50")) {
      throw new Error("HTTP 502 Bad Gateway");
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, "the declared dependencies");
  assertEquals(state.posted[0]!.includes("open-children count"), false);
  assertStringIncludes(state.posted[0]!, "HTTP 502 Bad Gateway");
});

Deno.test("pr_auto_merge - a later cycle's different failing stage gets its own comment, not latched out by an earlier stage (Issue #3024 review)", async () => {
  resetOpenChildrenLookupComments();
  const state: DependencyStubState = { comments: [], merges: 0, posted: [] };
  const base = createDependencyStub(state);
  let cycle = 0;
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    // Cycle 0: the open-children read fails transiently. (Narrowed to the
    // issues query, not the `/milestones?state=open` lookup it shares the
    // substring with.)
    if (
      cycle === 0 && key.includes("issues?milestone=") &&
      key.includes("state=open")
    ) {
      throw new Error("HTTP 502 Bad Gateway (open-children)");
    }
    // Cycle 1: open-children now reads fine (empty), but the declared-
    // dependency read (`/issues/50`) fails instead.
    if (cycle === 1 && key.includes("/issues/50")) {
      throw new Error("HTTP 502 Bad Gateway (declared-dependency)");
    }
    return await base(args);
  };

  const result1 = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: ghFn,
    log: () => {},
  });
  assertEquals(result1.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, "the open-children count");

  cycle = 1;
  const result2 = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: ghFn,
    log: () => {},
  });
  assertEquals(result2.result, AutoMergeResult.BlockedOpenChildren);
  // Before the fix, the per-PR latch (keyed without the stage) treated the
  // open-children explanation as covering this failure too, so no second
  // comment was posted and the PR kept blaming the wrong unreadable state.
  assertEquals(state.posted.length, 2);
  assertStringIncludes(state.posted[1]!, "the declared dependencies");
  assertEquals(state.posted[1]!.includes("open-children count"), false);
});

Deno.test("pr_auto_merge - does not repost the pending-dependencies comment when the marker is already present", async () => {
  const state: DependencyStubState = { comments: [], merges: 0, posted: [] };
  const ghFn = createDependencyStub(state);

  for (let cycle = 0; cycle < 3; cycle++) {
    const result = await enableAutoMerge({
      repo: "owner/repo",
      prNumber: GATE_PR,
      headRefName: GATE_BRANCH,
      ghCommandFn: ghFn,
      log: () => {},
      authorOptions: { fleetAuthors: ["vibe-bot"] },
    });
    assertEquals(result.result, AutoMergeResult.BlockedPendingDependencies);
  }

  assertEquals(state.merges, 0);
  assertEquals(state.posted.length, 1);
});

/** A `gh` stub whose milestone-children query always fails (Issue #2479). */
function createUnreadableChildrenStub(state: GateStubState) {
  const base = createGateStub(state);
  return async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("/issues?milestone=")) {
      throw new Error("HTTP 502 Bad Gateway");
    }
    return await base(args);
  };
}

Deno.test("pr_auto_merge - blocks the merge when the open-children count cannot be read", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const logs: string[] = [];

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: createUnreadableChildrenStub(state),
    log: (message) => logs.push(message),
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.merges, 0);
  assertStringIncludes(logs[0]!, "could not be read");
  // Issue #2479: an unreadable count must not leave the PR unarmed in
  // silence — exactly one comment names the failed lookup and the retry.
  assertEquals(result.blockCommented, true);
  assertEquals(state.posted.length, 1);
  assertStringIncludes(state.posted[0]!, OPEN_CHILDREN_LOOKUP_MARKER);
  assertStringIncludes(state.posted[0]!, "could not be read");
  assertStringIncludes(state.posted[0]!, "HTTP 502 Bad Gateway");
  assertStringIncludes(state.posted[0]!, "retries");
});

Deno.test("pr_auto_merge - repeated sweeps over an unreadable count post one comment", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const ghFn = createUnreadableChildrenStub(state);

  for (let cycle = 0; cycle < 3; cycle++) {
    const result = await enableAutoMerge({
      repo: "owner/repo",
      prNumber: GATE_PR,
      headRefName: GATE_BRANCH,
      ghCommandFn: ghFn,
      log: () => {},
    });
    assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  }

  assertEquals(state.merges, 0);
  // Issue #2479: the sweep explains itself once, not every cycle.
  assertEquals(state.posted.length, 1);
});

Deno.test("pr_auto_merge - a failed lookup comment post is reported, not swallowed", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const base = createUnreadableChildrenStub(state);
  const ghFn = async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("pr comment")) {
      throw new Error("HTTP 403 Forbidden");
    }
    return await base(args);
  };
  const logs: string[] = [];

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: ghFn,
    log: (message) => logs.push(message),
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 0);
  // Absence of a success marker is not success: nothing was said on the PR.
  assertEquals(result.blockCommented, false);
  assert(logs.some((line) => line.includes("HTTP 403 Forbidden")));
});

Deno.test("pr_auto_merge - a failed genuine-block comment post is reported too", async () => {
  const state: GateStubState = {
    openChildren: [{ number: 3866, title: "Child still open" }],
    comments: [],
    merges: 0,
    posted: [],
  };
  const base = createGateStub(state);
  const ghFn = async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("pr comment")) {
      throw new Error("HTTP 403 Forbidden");
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: GATE_BRANCH,
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 0);
  // Issue #2479: an unconfirmed gate comment is not an explained block.
  assertEquals(result.blockCommented, false);
});

Deno.test("pr_auto_merge - a marker-shaped milestone title cannot forge a marker", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const base = createUnreadableChildrenStub(state);
  // Attacker-writable title carrying the gate's own dedup marker.
  const hostileTitle = `M1 ${OPEN_CHILDREN_BLOCK_MARKER}`;
  const hostileBranch = createMilestoneBranchName(hostileTitle);
  const ghFn = async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("/milestones?state=open")) {
      return JSON.stringify([{ number: 53, title: hostileTitle }]);
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: hostileBranch,
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  // The forged marker must not survive into a fleet-authored comment, or a
  // later marker read would treat the block as already explained.
  assertEquals(state.posted[0]!.includes(OPEN_CHILDREN_BLOCK_MARKER), false);
  assertStringIncludes(state.posted[0]!, OPEN_CHILDREN_LOOKUP_MARKER);
});

// Posted in the target repo, which autolinks a bare `#N` to its own issue or PR.
Deno.test("pr_auto_merge - an unreadable open-children reason has no bare #N and links the milestone (Issue #4081)", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const base = createUnreadableChildrenStub(state);
  // A backtick in the title must not break out of its code span.
  const title = "Q3 `rollout`";
  const ghFn = async (args: string[]): Promise<string> => {
    if (args.join(" ").includes("/milestones?state=open")) {
      return JSON.stringify([{ number: 53, title }]);
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: createMilestoneBranchName(title),
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  const body = state.posted[0]!;
  assertEquals(body.includes("#53"), false, body);
  assertEquals(/Issue #\d/.test(body), false, body);
  assertStringIncludes(body, "https://github.com/owner/repo/milestone/53");
  assertStringIncludes(body, "`Q3 'rollout'`");
});

// A detail without the `milestone #N` phrase is posted verbatim.
Deno.test("pr_auto_merge - an unreadable open-PRs read posts its detail verbatim, as it has no milestone #N phrase (Issue #4081)", async () => {
  resetOpenChildrenLookupComments();
  const state: GateStubState = {
    openChildren: [],
    comments: [],
    merges: 0,
    posted: [],
  };
  const base = createGateStub(state);
  const title = "Q3 rollout";
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("/milestones?state=open")) {
      return JSON.stringify([{ number: 53, title }]);
    }
    if (key.includes("pr list") && key.includes("--base")) {
      throw new Error("HTTP 502 Bad Gateway");
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: createMilestoneBranchName(title),
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  const body = state.posted[0]!;
  // The detail names the branch, not `milestone #53`, so it is left as written.
  assertStringIncludes(body, "Failed to read open PRs targeting milestone/");
  assertStringIncludes(body, "in owner/repo: HTTP 502 Bad Gateway");
  assertEquals(body.includes("this milestone"), false, body);
});

// Posted in the target repo, which autolinks a bare `#N` to its own issue or PR.
Deno.test("pr_auto_merge - an unreadable declared-dependencies reason has no bare #N and links the milestone (Issue #4081)", async () => {
  resetOpenChildrenLookupComments();
  const state: DependencyStubState = { comments: [], merges: 0, posted: [] };
  const base = createDependencyStub(state);
  const title = "Q3 `rollout`";
  // The open-children read succeeds; only the declared-dependency read fails.
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("/milestones?state=open")) {
      return JSON.stringify([{ number: 53, title }]);
    }
    if (key.includes("/issues/50")) {
      throw new Error("HTTP 502 Bad Gateway");
    }
    return await base(args);
  };

  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: GATE_PR,
    headRefName: createMilestoneBranchName(title),
    ghCommandFn: ghFn,
    log: () => {},
  });

  assertEquals(result.result, AutoMergeResult.BlockedOpenChildren);
  assertEquals(state.posted.length, 1);
  const body = state.posted[0]!;
  assertEquals(body.includes("#53"), false, body);
  assertEquals(/Issue #\d/.test(body), false, body);
  assertStringIncludes(body, "the declared dependencies");
  assertStringIncludes(body, "https://github.com/owner/repo/milestone/53");
  assertStringIncludes(body, "`Q3 'rollout'`");
  // Positive control: the target-repo dependency number is not rewritten.
  assertStringIncludes(body, "#50");
});

Deno.test("pr_auto_merge - an ordinary fix PR is unaffected by the milestone gate", async () => {
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 42,
    headRefName: "issue-3909-block-auto-merge",
    baseRefName: "main",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    // Issue #4424: the merge-queue lookup is a memoised read of its own; it is
    // stubbed unqueued so only the gate's and the merge's calls are counted.
    isBaseMergeQueuedFn: async () => false,
    ghCommandFn: async (args: string[]) => {
      calls.push(args);
      return "";
    },
  });

  assertEquals(result.result, AutoMergeResult.Enabled);
  // Exactly one gh call — the merge. The gate costs nothing here.
  assertEquals(calls.length, 1);
  assertEquals(calls[0]![1], "merge");
});

// ---------------------------------------------------------------------------
// Issue #4375: an unprotected base never gets a blind `--auto`
// ---------------------------------------------------------------------------

Deno.test("pr_auto_merge - unprotected base: the PR is routed through the gated direct merge and DEFERRED while checks run; `--auto` is never issued (Issue #4375)", async () => {
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 4363,
    // Issue #4396: the milestone-base gate is exercised in its own tests; here
    // it is stubbed open so the scenario stays about what it was about.
    decideMilestoneBaseFn: async () => ({
      decision: "allow" as const,
      reason: "not-milestone-base" as const,
    }),
    baseRefName: "milestone/4290-x",
    isBaseProtectedFn: async () => false,
    ghCommandFn: async (args) => {
      calls.push(args);
      return "";
    },
    directMergeFn: async () => ({
      ok: true,
      value: { merged: false, blocked: "checks_pending" },
    }),
  });
  assertEquals(result.result, AutoMergeResult.Deferred);
  assertEquals(result.message.includes("checks_pending"), true, result.message);
  assertEquals(
    calls.some((a) => a.includes("--auto")),
    false,
    "GitHub's --auto merges immediately on an unprotected base and must not be used",
  );
});

Deno.test("pr_auto_merge - unprotected base: when the gate is green the PR merges directly (SHA-pinned) (Issue #4375)", async () => {
  let directCalls = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 7,
    // Issue #4396: the milestone-base gate is exercised in its own tests; here
    // it is stubbed open so the scenario stays about what it was about.
    decideMilestoneBaseFn: async () => ({
      decision: "allow" as const,
      reason: "not-milestone-base" as const,
    }),
    baseRefName: "milestone/x",
    isBaseProtectedFn: async () => false,
    ghCommandFn: async () => "",
    directMergeFn: async () => {
      directCalls++;
      return { ok: true, value: { merged: true } };
    },
  });
  assertEquals(result.result, AutoMergeResult.MergedDirectly);
  assertEquals(directCalls, 1);
});

Deno.test("pr_auto_merge - unknown base protection (lookup failed) is treated as unprotected: gated path, no `--auto` (Issue #4375)", async () => {
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 8,
    baseRefName: "some-branch",
    isBaseProtectedFn: async () => null,
    ghCommandFn: async (args) => {
      calls.push(args);
      return "";
    },
    directMergeFn: async () => ({
      ok: true,
      value: { merged: false, blocked: "head_too_recent" },
    }),
  });
  assertEquals(result.result, AutoMergeResult.Deferred);
  assertEquals(calls.some((a) => a.includes("--auto")), false);
});

Deno.test("pr_auto_merge - isBaseProtected reads the effective branch rules: required_status_checks → protected; none → not; lookup error → null (Issue #4375)", async () => {
  assertEquals(
    await isBaseProtected(
      "o/r",
      "Develop",
      async () => "pull_request,required_status_checks,deletion",
    ),
    true,
  );
  assertEquals(
    await isBaseProtected("o/r", "milestone/x", async () => ""),
    false,
  );
  assertEquals(
    await isBaseProtected("o/r", "milestone/x", async () => {
      throw new Error("HTTP 404");
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// Issue #4396 / #3433 / #4304: a PR bound for a rolled-up milestone branch is
// never merged there or moved to the default branch — it is closed and its
// issue redone, never left on hold for a human
// ---------------------------------------------------------------------------

Deno.test("pr_auto_merge - a base whose rollup already merged: disarm, no retarget, no merge, closed and redone (Issue #4304)", async () => {
  const calls: string[][] = [];
  const abandoned: Array<{ prNumber: number; branchName: string }> = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 3371,
    headRefName: "issue-3300-tidy",
    baseRefName: "milestone/clean-up",
    isBaseProtectedFn: async () => false,
    directMergeFn: async () => {
      throw new Error("must not merge into the orphan branch");
    },
    getDefaultBranchFn: async () => ({ ok: true, value: "Develop" }),
    decideMilestoneBaseFn: async () => ({
      decision: "block",
      reason: "rollup-merged",
      milestoneBranch: "milestone/clean-up",
      rollupPrNumber: 3125,
      detail:
        "rollup PR #3125 (milestone/clean-up → Develop) merged at 2026-06-30T02:27:52Z",
    }),
    ghCommandFn: async (args) => {
      calls.push(args);
      return "";
    },
    authorOptions: { fleetAuthors: ["vibe-bot"] },
    abandonFn: async (request) => {
      abandoned.push({
        prNumber: request.prNumber,
        branchName: request.branchName,
      });
      return {
        outcome: "abandoned",
        issueNumber: 3300,
        label: { kept: "work-on" },
      };
    },
  });
  assertEquals(result.result, AutoMergeResult.HeldRouteClosed);
  assert(result.message.includes("#3125"), result.message);
  assertEquals(abandoned, [{ prNumber: 3371, branchName: "issue-3300-tidy" }]);
  assert(
    !calls.some((c) => c[0] === "pr" && c[1] === "edit"),
    "the PR is never retargeted",
  );
  assert(
    calls.some((c) =>
      c.join(" ") === "pr merge 3371 --repo owner/repo --disable-auto"
    ),
    "auto-merge is disarmed",
  );
  assert(
    !calls.some((c) =>
      c[0] === "pr" && c[1] === "merge" && c.includes("--auto")
    ),
    "no --auto merge issued",
  );
  assert(
    !calls.some((c) =>
      c[0] === "pr" && c[1] === "comment" &&
      /a human|by hand|manually/i.test(c.join(" "))
    ),
    "nobody is asked to act",
  );
});

// ---------------------------------------------------------------------------
// Issue #3433: a milestone-fix head must sit on a milestone base
// ---------------------------------------------------------------------------

function fixRuleRun(head: string, base: string) {
  const calls: string[][] = [];
  let direct = 0;
  const promise = enableAutoMerge({
    repo: "owner/repo",
    prNumber: 41,
    baseRefName: base,
    headRefName: head,
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    directMergeFn: async () => {
      direct++;
      return { merged: true } as never;
    },
    decideMilestoneBaseFn: async () => ({
      decision: "allow",
      milestoneBranch: base,
    } as never),
    // Answers like a same-repository fleet fix head on a milestone base: the
    // head is in this repository, the default branch is `main`, and the
    // milestone branch is behind it (content-only, so the arm is a squash).
    // Issue #3596: an unreadable same-repository answer is not armed.
    ghCommandFn: async (args) => {
      calls.push(args);
      if (args.join(" ").includes("isCrossRepository")) return "false";
      if (args[0] === "api" && args[1] === "repos/owner/repo") return "main";
      if (args.includes(".merge_base_commit.sha")) return "a".repeat(40);
      if (args.includes(".status")) return "behind";
      return "";
    },
  });
  return { calls, promise, direct: () => direct };
}

Deno.test("pr_auto_merge - milestone-fix head on the default branch is held, never armed (Issue #3433)", async () => {
  const r = fixRuleRun("milestone-fix/clean-up/pr-40-ci", "main");
  const result = await r.promise;
  assertEquals(result.result, AutoMergeResult.HeldBaseRetargeted);
  assert(r.calls.some((c) => c.includes("--disable-auto")), "disarmed");
  assert(
    !r.calls.some((c) => c.includes("--auto")),
    "no --auto issued",
  );
  assertEquals(r.direct(), 0);
});

Deno.test("pr_auto_merge - milestone-fix head on a milestone base is not held (Issue #3433)", async () => {
  const r = fixRuleRun("milestone-fix/clean-up/pr-40-ci", "milestone/clean-up");
  const result = await r.promise;
  assert(result.result !== AutoMergeResult.HeldBaseRetargeted, result.message);
  assert(!r.calls.some((c) => c.includes("--disable-auto")));
  assert(r.calls.some((c) => c.includes("--auto")), "armed as normal");
});

Deno.test("pr_auto_merge - a milestone-fix head whose base cannot be read is deferred, never armed (Issue #3433)", async () => {
  const calls: string[][] = [];
  let direct = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 41,
    headRefName: "milestone-fix/clean-up/pr-40-ci",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    directMergeFn: async () => {
      direct++;
      return { merged: true } as never;
    },
    decideMilestoneBaseFn: async () => ({ decision: "allow" } as never),
    ghCommandFn: async (args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        throw new Error("HTTP 502");
      }
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Deferred, result.message);
  assertEquals(result.deferral, "fix-base-unreadable");
  assert(!anyCallHas(calls, "--auto"), "no --auto issued");
  assert(!anyCallHas(calls, "--disable-auto"), "nothing disarmed");
  assertEquals(direct, 0);
});

function anyCallHas(calls: string[][], flag: string): boolean {
  return calls.some((c) => c.includes(flag));
}

Deno.test("pr_auto_merge - a non-fix head on the default branch is not held by the fix rule (Issue #3433)", async () => {
  const r = fixRuleRun("issue-9-x", "main");
  const result = await r.promise;
  assert(result.result !== AutoMergeResult.HeldBaseRetargeted, result.message);
  assert(!r.calls.some((c) => c.includes("--disable-auto")));
});

// ---------------------------------------------------------------------------
// Issue #1779 / #2460: a milestone branch behind the default branch is
// reported, but the child is armed anyway — the merge waits for the base's
// required checks, and for a level branch only if the base requires that.
// ---------------------------------------------------------------------------

/** gh stub for a healthy, open milestone whose branch is `behindBy` behind. */
function ghForBehindMilestone(
  behindBy: number,
  calls: string[][],
): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    calls.push(args);
    const key = args.join(" ");
    if (key.includes("/compare/")) return `${behindBy}\n`;
    if (key.includes("pr list") && key.includes("--head")) return "[]";
    if (key.includes("/milestones?state=all")) {
      return JSON.stringify([{ number: 9, title: "Sync", state: "open" }]);
    }
    return "";
  };
}

Deno.test("pr_auto_merge - a milestone base behind the default branch is ARMED anyway, silently when no sync hook is supplied (Issue #2460)", async () => {
  _resetMilestoneBehindMemo();
  _resetBaseProtectionMemo();
  const calls: string[][] = [];
  let directMerges = 0;
  let comments = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1779,
    headRefName: "issue-1779-child",
    baseRefName: "milestone/1730-sync",
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: true as const, value: "Develop" }),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(3, calls),
    commentFn: async () => {
      comments++;
    },
    directMergeFn: async () => {
      directMerges++;
      return { ok: true as const, value: { merged: true } };
    },
  });

  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(
    result.deferral,
    "milestone-behind",
    "the behind base is still recorded for logging",
  );
  assertEquals(
    directMerges,
    0,
    "a behind milestone base is armed, never side-picked",
  );
  assertEquals(comments, 0, "without a sync hook there is nothing to report");
  assertEquals(
    calls.some((a) => a.includes("--auto")),
    true,
    "GitHub auto-merge is armed over the behind base",
  );
  assertEquals(
    calls.some((a) => a.includes("--add-label")),
    false,
    "arming a behind base applies no label",
  );
});

Deno.test("pr_auto_merge - a milestone base level with the default branch still arms auto-merge (Issue #1779)", async () => {
  _resetMilestoneBehindMemo();
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1780,
    headRefName: "issue-1780-child",
    baseRefName: "milestone/1730-sync",
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: true as const, value: "Develop" }),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(0, calls),
  });

  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(
    calls.some((a) => a.includes("--auto")),
    true,
    "a synced milestone base is armed exactly as before",
  );
});

Deno.test("pr_auto_merge - arming over a behind base logs as a success, not a warning (Issue #2460)", async () => {
  _resetMilestoneBehindMemo();
  _resetBaseProtectionMemo();
  const lines: Array<{ level: string; message: string }> = [];
  const unused = () => {};
  const logger = {
    info: (message: string, _c?: LogContext) =>
      void lines.push({ level: "info", message }),
    warn: (message: string, _c?: LogContext) =>
      void lines.push({ level: "warn", message }),
    error: unused,
    debug: unused,
    security: unused,
    skipReason: unused,
    timing: unused,
    scanSummary: unused,
    workerSummary: unused,
  } as unknown as Logger;

  const outcome = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1781,
    headRefName: "issue-1781-child",
    baseRefName: "milestone/1730-sync",
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: true as const, value: "Develop" }),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(2, []),
  });
  logAutoMergeOutcome(logger, "owner/repo", 1781, outcome);

  assertEquals(lines.length, 1);
  assertEquals(lines[0]!.level, "info", "arming is not a warning");
  assertStringIncludes(lines[0]!.message, "Auto-merge enabled");
});

Deno.test("pr_auto_merge - two children of one behind milestone cost ONE compare call (Issue #1779)", async () => {
  _resetMilestoneBehindMemo();
  _resetBaseProtectionMemo();
  const calls: string[][] = [];
  const gh = ghForBehindMilestone(5, calls);
  for (const prNumber of [1, 2]) {
    const result = await enableAutoMerge({
      repo: "owner/repo",
      prNumber,
      headRefName: `issue-${prNumber}-child`,
      baseRefName: "milestone/1730-sync",
      getDefaultBranchFn: () =>
        Promise.resolve({ ok: true as const, value: "Develop" }),
      isBaseProtectedFn: async () => true,
      isBaseStrictFn: () => Promise.resolve(true),
      ghCommandFn: gh,
    });
    assertEquals(result.result, AutoMergeResult.Enabled);
  }
  assertEquals(
    calls.filter((a) => a.join(" ").includes("/compare/")).length,
    1,
    "the milestone compare is memoised across the sweep",
  );
});

Deno.test("pr_auto_merge - a default-branch base makes no milestone compare call (Issue #1779)", async () => {
  _resetMilestoneBehindMemo();
  const calls: string[][] = [];
  await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 3,
    headRefName: "issue-3-child",
    baseRefName: "Develop",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(9, calls),
  });
  assertEquals(
    calls.some((a) => a.join(" ").includes("/compare/")),
    false,
    "a non-milestone base costs no extra call",
  );
});

Deno.test("pr_auto_merge - the gate seam still governs: an injected behind decision arms without any compare call (Issue #2460)", async () => {
  _resetBaseProtectionMemo();
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 4,
    headRefName: "issue-4-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "defer" as const,
        reason: "milestone-behind" as const,
        milestoneBranch: "milestone/1730-sync",
        behindBy: 1,
        detail: "milestone/1730-sync is 1 commit behind Develop",
      }),
    ghCommandFn: async (args: string[]) => {
      calls.push(args);
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(result.deferral, "milestone-behind");
  assertEquals(
    calls.some((a) => a.join(" ").includes("/compare/")),
    false,
    "the injected gate decision replaces the compare call",
  );
  assertEquals(
    calls.some((a) => a.includes("--auto")),
    true,
  );
});

Deno.test("pr_auto_merge - the milestone sync PR is still armed while its base is behind (Issue #1779)", async () => {
  _resetMilestoneBehindMemo();
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1782,
    headRefName: "sync/milestone-1730-sync",
    baseRefName: "milestone/1730-sync",
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: true as const, value: "Develop" }),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(6, calls),
  });

  assertEquals(
    result.result,
    AutoMergeResult.Enabled,
    "deferring the sync PR for being behind would deadlock the milestone",
  );
  assertEquals(calls.some((a) => a.includes("--auto")), true);
});

Deno.test("pr_auto_merge - an armed outcome still names the behind base so callers do not escalate it (Issue #2460)", async () => {
  _resetMilestoneBehindMemo();
  _resetBaseProtectionMemo();
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 1783,
    headRefName: "issue-1783-child",
    baseRefName: "milestone/1730-sync",
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: true as const, value: "Develop" }),
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: ghForBehindMilestone(3, []),
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(result.deferral, "milestone-behind");
  assertEquals(
    autoMergeOutcomeNeedsComment(result),
    false,
    "an armed child needs no #2457 comment",
  );
});

// ---------------------------------------------------------------------------
// Draft PRs (Issue #1800)
// ---------------------------------------------------------------------------

/** GitHub's refusal, as `gh pr merge --auto` surfaces it on #1794. */
const DRAFT_REFUSAL =
  "gh command failed (exit 1): GraphQL: Pull Request is still a draft (mergePullRequest)";

Deno.test("pr_auto_merge - classifyAutoMergeFailure recognises a draft refusal (Issue #1800)", () => {
  assertEquals(classifyAutoMergeFailure(DRAFT_REFUSAL), AutoMergeResult.Draft);
  assertEquals(
    classifyAutoMergeFailure("HTTP 502 Bad Gateway"),
    AutoMergeResult.Failed,
  );
});

Deno.test("pr_auto_merge - arming a draft is a typed non-failure: no retries, no comment, logged at info (Issue #1800)", async () => {
  let mergeCalls = 0;
  let commented = false;
  const result = await enableAutoMerge({
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 1794,
    baseRefName: "milestone/1653-x",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: async () => ({
      decision: "allow" as const,
      reason: "not-milestone-base" as const,
    }),
    ghCommandFn: async (args) => {
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCalls++;
        throw new Error(DRAFT_REFUSAL);
      }
      return "";
    },
    commentFn: async () => {
      commented = true;
    },
    maxRetries: 3,
    retryDelay: 0,
  });
  assertEquals(result.result, AutoMergeResult.Draft);
  assertStringIncludes(result.message, "it is a draft");
  assertEquals(mergeCalls, 1, "a draft refusal is permanent — never retried");
  assertEquals(commented, false);

  const sink: { level: string; message: string }[] = [];
  logAutoMergeOutcome(
    {
      info: (m: string) => void sink.push({ level: "info", message: m }),
      warn: (m: string) => void sink.push({ level: "warn", message: m }),
    },
    "stSoftwareAU/VibeCoder",
    1794,
    result,
  );
  assertEquals(sink.length, 1);
  assertEquals(sink[0]!.level, "info");
  assertStringIncludes(sink[0]!.message, "Auto-merge draft");
});

// ---------------------------------------------------------------------------
// A policy GitHub enforces that the rules endpoint does not show (Issue #1763)
// ---------------------------------------------------------------------------

/** GRQ-FX#58's refusal, as `directMergePr` surfaces it. */
const POLICY_REFUSAL =
  "Failed to merge PR #58 in stSoftwareAU/GRQ-FX: gh command failed (exit 1): " +
  "X Pull request stSoftwareAU/GRQ-FX#58 is not mergeable: the base branch " +
  "policy prohibits the merge.";

Deno.test("pr_auto_merge - isBasePolicyRefusal recognises the rules refusals and nothing else (Issue #1763)", () => {
  assertEquals(isBasePolicyRefusal(POLICY_REFUSAL), true);
  assertEquals(
    isBasePolicyRefusal(
      "remote: error: GH013: Repository rule violations found for refs/heads/Develop.",
    ),
    true,
  );
  assertEquals(isBasePolicyRefusal("HTTP 502 Bad Gateway"), false);
  assertEquals(isBasePolicyRefusal("Pull request is not mergeable"), false);
  assertEquals(isBasePolicyRefusal("merge conflict"), false);
});

/** GRQ-FX#58's shape: an apparently unprotected base that refuses the merge. */
function hiddenPolicyBase(baseRefName: string) {
  const seen = {
    calls: [] as string[][],
    logged: [] as string[],
    refuse: true,
    mergeStateStatus: "BLOCKED",
  };
  const opts = {
    repo: "stSoftwareAU/GRQ-FX",
    baseRefName,
    headRefName: "issue-57-fix",
    isBaseProtectedFn: async () => false,
    // The rules endpoint reports no strict rule for a hidden-policy base.
    isBaseStrictFn: () => Promise.resolve(false),
    directMergeFn: async () => {
      return seen.refuse
        ? { ok: false as const, error: new Error(POLICY_REFUSAL) }
        : { ok: true as const, value: { merged: true } };
    },
    ghCommandFn: async (args: string[]) => {
      seen.calls.push(args);
      return args.includes("mergeStateStatus") ? seen.mergeStateStatus : "";
    },
    log: (m: string) => seen.logged.push(m),
  };
  const armed = () => seen.calls.some((a) => a.includes("--auto"));
  const warnings = () =>
    seen.logged.filter((m) => m.includes("policy-protected"));
  return { seen, opts, armed, warnings };
}

Deno.test("pr_auto_merge - a direct merge GitHub refuses as policy-prohibited holds a base not known strict and marks it protected for the cycle (Issues #1763, #5693)", async () => {
  _resetBaseProtectionMemo();
  const { seen, opts, armed, warnings } = hiddenPolicyBase("Develop");

  const first = await enableAutoMerge({ ...opts, prNumber: 58 });
  // Native `--auto` could land a head behind a non-strict base, so it is held.
  assertEquals(first.result, AutoMergeResult.Deferred, first.message);
  assertEquals(first.directMergeDeferred, true);
  assertEquals(armed(), false);
  assertEquals(warnings().length, 1);
  assertStringIncludes(warnings()[0]!, "stSoftwareAU/GRQ-FX 'Develop'");
  assertStringIncludes(warnings()[0]!, "Issue #1763");

  // While GitHub reports the next PR blocked: it is held without another
  // direct merge, and there is no second warning.
  const second = await enableAutoMerge({ ...opts, prNumber: 59 });
  assertEquals(second.result, AutoMergeResult.Deferred, second.message);
  assertEquals(second.directMergeDeferred, true);
  assertStringIncludes(second.message, "blocked by the base's policy");
  assertEquals(armed(), false);
  assertEquals(warnings().length, 1);

  // Once GitHub answers CLEAN the gated direct merge lands it.
  seen.mergeStateStatus = "CLEAN";
  seen.refuse = false;
  const third = await enableAutoMerge({ ...opts, prNumber: 59 });
  assertEquals(third.result, AutoMergeResult.MergedDirectly, third.message);
  assertEquals(armed(), false);
  _resetBaseProtectionMemo();
});

Deno.test("pr_auto_merge - a policy refusal on a base whose strictness became readable arms auto-merge (Issues #1763, #5693)", async () => {
  _resetBaseProtectionMemo();
  const { opts, armed, warnings } = hiddenPolicyBase("Develop");
  // The first strictness read fails, so the direct merge is tried and refused.
  let reads = 0;
  const strict = {
    ...opts,
    isBaseStrictFn: () =>
      ++reads === 1
        ? Promise.reject(new Error("HTTP 502"))
        : Promise.resolve(true),
  };

  const first = await enableAutoMerge({ ...strict, prNumber: 58 });
  assertEquals(first.result, AutoMergeResult.Enabled, first.message);
  assertEquals(armed(), true);
  assertStringIncludes(warnings()[0]!, "arming GitHub auto-merge");

  const second = await enableAutoMerge({ ...strict, prNumber: 59 });
  assertEquals(second.result, AutoMergeResult.Enabled, second.message);
  _resetBaseProtectionMemo();
});

Deno.test("pr_auto_merge - a policy refusal on a milestone base arms auto-merge (Issue #1763)", async () => {
  _resetBaseProtectionMemo();
  const { opts, armed } = hiddenPolicyBase("milestone/x");

  const result = await enableAutoMerge({
    ...opts,
    prNumber: 58,
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "allow" as const,
        reason: "route-open" as const,
      }),
  });
  assertEquals(result.result, AutoMergeResult.Enabled, result.message);
  assertEquals(armed(), true);
  _resetBaseProtectionMemo();
});

Deno.test("pr_auto_merge - any other direct-merge failure on an unprotected base is still Failed, and the base stays unprotected (Issue #1763)", async () => {
  _resetBaseProtectionMemo();
  const calls: string[][] = [];
  let directCalls = 0;
  const opts = {
    repo: "owner/repo",
    baseRefName: "Develop",
    isBaseProtectedFn: async () => false,
    directMergeFn: async () => {
      directCalls++;
      return {
        ok: false as const,
        error: new Error("Failed to merge PR #9 in owner/repo: HTTP 502"),
      };
    },
    ghCommandFn: async (args: string[]) => {
      calls.push(args);
      return "";
    },
    log: () => {},
  };

  const first = await enableAutoMerge({ ...opts, prNumber: 9 });
  assertEquals(first.result, AutoMergeResult.Failed);
  assertEquals(calls.some((a) => a.includes("--auto")), false);

  const second = await enableAutoMerge({ ...opts, prNumber: 10 });
  assertEquals(second.result, AutoMergeResult.Failed);
  assertEquals(directCalls, 2);
  _resetBaseProtectionMemo();
});

// ---------------------------------------------------------------------------
// In-cycle sync then re-arm (Issue #2005)
// ---------------------------------------------------------------------------

const BEHIND_ONCE = {
  decision: "defer" as const,
  reason: "milestone-behind" as const,
  milestoneBranch: "milestone/1730-sync",
  behindBy: 1,
  detail: "milestone/1730-sync is 1 commit behind Develop",
};

Deno.test("pr_auto_merge - a clean in-cycle sync arms a behind child (Issue #2005)", async () => {
  resetBehindSyncComments();
  let gateCalls = 0;
  const comments: string[] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 42,
    headRefName: "issue-42-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => {
      gateCalls++;
      return Promise.resolve(
        gateCalls === 1
          ? BEHIND_ONCE
          : { decision: "allow" as const, reason: "route-open" as const },
      );
    },
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "synced" as const,
        detail: "merged default down",
      }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async (args) => {
      if (args.includes("--auto")) return "ok";
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(gateCalls, 2);
  assertEquals(comments.length, 0, "a clean sync does not comment");
});

Deno.test("pr_auto_merge - a conflicting in-cycle sync arms the child anyway and posts the reason (Issue #2460)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  let autoCalls = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 43,
    headRefName: "issue-43-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "unresolved conflict on src/foo.ts",
      }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async (args) => {
      if (args.includes("--auto")) autoCalls++;
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(
    result.deferral,
    "milestone-behind",
    "the behind base is still recorded for logging",
  );
  assertEquals(autoCalls, 1, "a conflicting sync still arms the child");
  assertEquals(comments.length, 1);
  assertStringIncludes(comments[0]!, MILESTONE_BEHIND_SYNC_MARKER);
  assertStringIncludes(comments[0]!, "unresolved conflict on src/foo.ts");
  assertStringIncludes(
    comments[0]!,
    "Auto-merge is armed anyway",
    "the comment states the arming outcome the run actually produced",
  );
  assertEquals(
    autoMergeOutcomeNeedsComment(result),
    false,
    "the #2457 reporting adds nothing to the one sync-reason comment",
  );
});

Deno.test("pr_auto_merge - an unmeasurable behind-count posts 'could not be measured', not 'still behind' (Issue #2824)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  let autoCalls = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 45,
    headRefName: "issue-45-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "the behind-count could not be read",
        unmeasured: "git rev-list --count origin/milestone/x..origin/Develop " +
          "exited 128: warning: ignoring broken ref " +
          "refs/remotes/origin/Develop",
      }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async (args) => {
      if (args.includes("--auto")) autoCalls++;
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(autoCalls, 1, "an unmeasured behind-count still arms the child");
  assertEquals(comments.length, 1);
  assertStringIncludes(comments[0]!, MILESTONE_BEHIND_SYNC_MARKER);
  assertStringIncludes(comments[0]!, "could not be measured");
  assertStringIncludes(
    comments[0]!,
    "ignoring broken ref refs/remotes/origin/Develop",
  );
  assert(
    !comments[0]!.includes("still behind"),
    "an unmeasured behind-count must not claim the branch is still behind",
  );
});

Deno.test("pr_auto_merge - a backtick in the unmeasured reason cannot break out of the code span (Issue #2824)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 46,
    headRefName: "issue-46-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "the behind-count could not be read",
        unmeasured: "git said `oops` and\nquit",
      }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async () => "",
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(comments.length, 1);
  assert(
    !comments[0]!.includes("`oops`"),
    "a backtick in the reason must not survive into the comment raw",
  );
  assertStringIncludes(comments[0]!, "git said 'oops' and quit");
});

Deno.test("pr_auto_merge - a failed first protection read cannot tell the PR 'not armed' then arm it (Issue #5693)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  let reads = 0;
  const comments: string[] = [];
  const calls: string[][] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 5693,
    headRefName: "issue-5693-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: () => Promise.resolve(++reads === 1 ? null : true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({ status: "deferred" as const, detail: "conflict" }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async (args) => {
      calls.push(args);
      return "";
    },
  });
  assertStringIncludes(comments.join("\n"), "Auto-merge is not armed");
  assertEquals(calls.some((a) => a.includes("--auto")), false);
  assertEquals(result.result, AutoMergeResult.Deferred);
});

Deno.test("pr_auto_merge - a behind base with no required checks is held, not armed or side-picked (Issue #2460)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  let autoCalls = 0;
  let directMergeCalls = 0;
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 44,
    headRefName: "issue-44-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => false,
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "unresolved conflict on src/foo.ts",
      }),
    directMergeFn: async () => {
      directMergeCalls++;
      return { ok: true as const, value: { merged: true } };
    },
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async (args) => {
      if (args.includes("--auto")) autoCalls++;
      return "";
    },
  });
  assertEquals(result.result, AutoMergeResult.Deferred);
  assertEquals(result.deferral, "milestone-behind");
  assertEquals(autoCalls, 0, "an unprotected base must not be armed");
  assertEquals(directMergeCalls, 0, "nor side-picked onto the stale tip");
  assertEquals(comments.length, 1, "the sync reason is still posted once");
  assertStringIncludes(
    comments[0]!,
    "Auto-merge is not armed",
    "a held PR is never told it was armed (fail loud, never falsely green)",
  );
  assertEquals(
    autoMergeOutcomeNeedsComment(result),
    false,
    "the #2457 reporting adds nothing to the one sync-reason comment",
  );
});

// Posted in the target repo, which autolinks a bare `#N` to its own issue or PR.
Deno.test("pr_auto_merge - the armed in-cycle sync reason has no bare #N in the posted body (Issue #4081)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 43,
    headRefName: "issue-43-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "unresolved conflict on src/foo.ts",
      }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async () => "",
  });
  assertEquals(result.result, AutoMergeResult.Enabled);
  assertEquals(comments.length, 1);
  assertStringIncludes(comments[0]!, "Auto-merge is armed anyway");
  assertEquals(comments[0]!.match(/#\d+/g), null, comments[0]);
  assertEquals(comments[0]!.includes("Issue #"), false, comments[0]);
});

// Posted in the target repo, which autolinks a bare `#N` to its own issue or PR.
Deno.test("pr_auto_merge - the unarmed in-cycle sync reason has no bare #N in the posted body (Issue #4081)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 44,
    headRefName: "issue-44-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => false,
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "unresolved conflict on src/foo.ts",
      }),
    directMergeFn: async () => ({ ok: true as const, value: { merged: true } }),
    commentFn: async (_r, _n, body) => {
      comments.push(body);
    },
    ghCommandFn: async () => "",
  });
  assertEquals(result.result, AutoMergeResult.Deferred);
  assertEquals(comments.length, 1);
  assertStringIncludes(comments[0]!, "Auto-merge is not armed");
  assertEquals(comments[0]!.match(/#\d+/g), null, comments[0]);
  assertEquals(comments[0]!.includes("Issue #"), false, comments[0]);
});

Deno.test("pr_auto_merge - a failed in-cycle sync comments once per PR per cycle (Issue #2005)", async () => {
  resetBehindSyncComments();
  _resetBaseProtectionMemo();
  const comments: string[] = [];
  const opts = {
    repo: "owner/repo",
    headRefName: "issue-44-child",
    baseRefName: "milestone/1730-sync",
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () => Promise.resolve(BEHIND_ONCE),
    syncBehindMilestone: () =>
      Promise.resolve({
        status: "deferred" as const,
        detail: "conflict",
      }),
    commentFn: async (_r: string, _n: number, body: string) => {
      comments.push(body);
    },
    ghCommandFn: async () => "",
  };
  await enableAutoMerge({ ...opts, prNumber: 44 });
  await enableAutoMerge({ ...opts, prNumber: 44 });
  assertEquals(comments.length, 1);
  await enableAutoMerge({ ...opts, prNumber: 45 });
  assertEquals(comments.length, 2, "a sibling PR still gets the reason");
});

/**
 * Arm one PR through the real `enableAutoMerge`, answering the comment list
 * with `comments` (or rejecting it when `comments` is an Error). Returns the
 * outcome and every argv issued (Issue #4291).
 */
async function armWithComments(
  comments: string | Error,
  fleetAuthors?: readonly string[],
): Promise<{ outcome: EnableAutoMergeResult; issued: string[][] }> {
  const issued: string[][] = [];
  const outcome = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 7,
    baseRefName: "main",
    headRefName: "issue-7-change",
    ...(fleetAuthors ? { fleetAuthors } : {}),
    // A protected base, so GitHub's own auto-merge is armed.
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    ghCommandFn: async (args) => {
      issued.push(args);
      if (args.some((arg) => arg.endsWith("/comments"))) {
        if (comments instanceof Error) throw comments;
        return comments;
      }
      return "Enabled auto-merge";
    },
  });
  return { outcome, issued };
}

const OPEN_PREPR_RECORD = JSON.stringify([{
  author: "vibe-bot",
  body:
    '<!-- vibe-prepr-review state="changes_requested" -->\n\npre-PR review requested changes: 1 findings',
}]);

for (
  const [name, comments, fleet] of [
    ["the fleet set is missing", "[]", undefined],
    ["the comment list cannot be read", new Error("HTTP 502"), ["vibe-bot"]],
    ["a pre-PR review record is unresolved", OPEN_PREPR_RECORD, ["vibe-bot"]],
  ] as const
) {
  Deno.test(`pr_auto_merge - enableAutoMerge arms when ${name} (Issue #4291)`, async () => {
    const { outcome, issued } = await armWithComments(comments, fleet);
    assertEquals(outcome.result, AutoMergeResult.Enabled, outcome.message);
    assert(
      issued.some((args) => args.includes("--auto")),
      "the CI quality gate is the only merge gate, so the PR must be armed",
    );
    assertEquals(
      issued.some((args) => args.includes("--disable-auto")),
      false,
      "nothing may disarm the PR",
    );
  });
}

// ---------------------------------------------------------------------------
// finalisePr returns the real arming outcome, and latch refusals never retry
// (Issue #2457)
// ---------------------------------------------------------------------------

Deno.test("pr_auto_merge - finalisePr returns the real outcome, not a constant ok:true (Issue #2457)", async () => {
  const result = await finalisePr({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    maxRetries: 1,
    retryDelay: 0,
    fleetAuthors: ["vibe-bot"],
    ghCommandFn: async (args) => {
      if (args.some((arg) => arg.endsWith("/comments"))) return "[]";
      throw new Error("HTTP 500 Internal Server Error");
    },
  });
  assert(result.ok, "finalisePr still reports ok for a Failed arming");
  assertEquals(result.value.result, AutoMergeResult.Failed);
  assertStringIncludes(result.value.message, "Could not enable auto-merge");
});

Deno.test("pr_auto_merge - finalisePr reports Skipped as a typed outcome (Issue #2457)", async () => {
  const result = await finalisePr({
    repo: "owner/repo",
    prNumber: 1,
    skipAutoMerge: true,
    ghCommandFn: async () => "",
  });
  assert(result.ok);
  assertEquals(result.value.result, AutoMergeResult.Skipped);
});

Deno.test("pr_auto_merge - finalisePr reports Enabled on success (Issue #2457)", async () => {
  const result = await finalisePr({
    repo: "owner/repo",
    prNumber: 1,
    isBaseProtectedFn: async () => true,
    isBaseStrictFn: () => Promise.resolve(true),
    fleetAuthors: ["vibe-bot"],
    ghCommandFn: async (args) => {
      if (args.some((arg) => arg.endsWith("/comments"))) return "[]";
      return "Enabled";
    },
  });
  assert(result.ok);
  assertEquals(result.value.result, AutoMergeResult.Enabled);
});

Deno.test("pr_auto_merge - a latched gh refusal never retries and is marked latched (Issue #2457)", async () => {
  let mergeCalls = 0;
  const result = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 1,
    maxRetries: 3,
    retryDelay: 60, // A retry would sleep for a minute; the latch must skip it.
    ghCommandFn: async (args) => {
      if (args.includes("--auto")) mergeCalls++;
      throw new Error(
        "gh command skipped: GraphQL primary quota exhausted (API rate " +
          "limit already exceeded) — at 2026-09-21 10:00:00 AEST (in 5m 0s)",
      );
    },
  });
  assertEquals(result.result, AutoMergeResult.Failed);
  assertEquals(result.latched, true);
  assertEquals(mergeCalls, 1, "a latched refusal must not be retried in-run");
  // The message carries the reset time, which the reason comment surfaces.
  assertStringIncludes(result.message, "2026-09-21 10:00:00 AEST");
});

Deno.test("pr_auto_merge - autoMergeOutcomeNeedsComment covers Failed, NotAllowed, and unhandled Deferred (Issue #2457)", () => {
  // A bare refusal or a deferral nothing else explained gets the comment.
  const commented: Array<[AutoMergeResult, string]> = [
    [AutoMergeResult.Failed, "failed"],
    [AutoMergeResult.NotAllowed, "not allowed"],
  ];
  for (const [code, msg] of commented) {
    assertEquals(
      autoMergeOutcomeNeedsComment({ result: code, message: msg }),
      true,
    );
  }
  // A plain Deferred (route-gate #477) has no other explanation posted.
  assertEquals(
    autoMergeOutcomeNeedsComment({
      result: AutoMergeResult.Deferred,
      message: "left on branch",
    }),
    true,
  );
  const quiet: AutoMergeResult[] = [
    AutoMergeResult.Enabled,
    AutoMergeResult.Skipped,
    AutoMergeResult.MergedDirectly,
    AutoMergeResult.Draft,
    AutoMergeResult.NotEnabledOnRepo,
    AutoMergeResult.BlockedOpenChildren,
    AutoMergeResult.HeldRouteClosed,
    AutoMergeResult.HeldBaseRetargeted,
    AutoMergeResult.ClosedRetargetedSync,
  ];
  for (const code of quiet) {
    assertEquals(
      autoMergeOutcomeNeedsComment({ result: code, message: "m" }),
      false,
      code,
    );
  }
});

Deno.test("pr_auto_merge - deliberate holds stay silent (Issue #2457)", () => {
  // #4375/#1082 gated direct-merge hold: a chosen hold, never `--auto`.
  assertEquals(
    autoMergeOutcomeNeedsComment({
      result: AutoMergeResult.Deferred,
      directMergeDeferred: true,
      message: "held on default branch",
    }),
    false,
  );
  // #2005 milestone-behind deferral already posts its own reason.
  assertEquals(
    autoMergeOutcomeNeedsComment({
      result: AutoMergeResult.Deferred,
      deferral: "milestone-behind",
      message: "milestone behind",
    }),
    false,
  );
});

Deno.test("pr_auto_merge - buildArmingReasonComment names the reason and the sweep retry (Issue #2457)", () => {
  const body = buildArmingReasonComment({
    result: AutoMergeResult.Failed,
    message: "Could not enable auto-merge: HTTP 500",
  });
  assertStringIncludes(body, "Auto-merge was not armed on this PR");
  assertStringIncludes(body, "HTTP 500");
  assertStringIncludes(body, "The Auto-Merge sweep retries.");

  const latched = buildArmingReasonComment({
    result: AutoMergeResult.Failed,
    latched: true,
    message: "Could not enable auto-merge: gh command skipped: primary quota",
  });
  assertStringIncludes(latched, "no further auto-merge attempt was made");
});

/**
 * The comment is posted on the target repo, which autolinks a bare `#N`
 * (Issue #4183). The outcome message keeps the VibeCoder citation for logs;
 * the comment may name only this PR.
 */
function assertArmingCommentCitesOnlyThisPr(
  outcome: EnableAutoMergeResult,
  prNumber: number,
): void {
  assert(
    autoMergeOutcomeNeedsComment(outcome),
    `${outcome.result} ${outcome.deferral ?? ""} should be commented`,
  );
  assert(
    /\(Issue #\d+\)/.test(outcome.message),
    `the logged message keeps its citation: ${outcome.message}`,
  );
  const body = buildArmingReasonComment(outcome);
  assertEquals(/Issue #\d+/.test(body), false, body);
  assertEquals(/stSoftwareAU\/VibeCoder#\d+/.test(body), false, body);
  const cited = [...body.matchAll(/#(\d+)/g)].map((match) => match[1]);
  assert(cited.length > 0, `the comment should still name PR #${prNumber}`);
  for (const number of cited) {
    assertEquals(number, String(prNumber), body);
  }
}

Deno.test("pr_auto_merge - an arming-reason comment cites no VibeCoder issue (Issue #4183)", async () => {
  const notAllowed = await enableAutoMerge({
    ...ARMABLE_BASE,
    repo: "owner/repo",
    prNumber: 12,
    ghCommandFn: () =>
      Promise.reject(
        new Error("Auto-merge is not allowed for this pull request"),
      ),
  });
  assertEquals(notAllowed.result, AutoMergeResult.NotAllowed);
  assertArmingCommentCitesOnlyThisPr(notAllowed, 12);

  const deferred = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 13,
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "defer" as const,
        reason: "lookup-failed" as const,
        milestoneBranch: "milestone/route",
        detail: "the milestone route could not be read",
      }),
    ghCommandFn: () => Promise.resolve(""),
  });
  assertEquals(deferred.result, AutoMergeResult.Deferred);
  assertEquals(deferred.deferral, undefined);
  assertArmingCommentCitesOnlyThisPr(deferred, 13);

  const fixBase = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 41,
    headRefName: "milestone-fix/clean-up/pr-40-ci",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({ decision: "allow" } as never),
    ghCommandFn: (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.reject(new Error("HTTP 502"));
      }
      return Promise.resolve("");
    },
  });
  assertEquals(fixBase.deferral, "fix-base-unreadable");
  assertArmingCommentCitesOnlyThisPr(fixBase, 41);

  const syncUnreadableBase = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 42,
    headRefName: "sync/milestone-clean-up",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({ decision: "allow" } as never),
    ghCommandFn: (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.reject(new Error("HTTP 502"));
      }
      return Promise.resolve("");
    },
  });
  assertEquals(syncUnreadableBase.deferral, "sync-base-unreadable");
  assertStringIncludes(syncUnreadableBase.message, "Issue #3614");
  assertArmingCommentCitesOnlyThisPr(syncUnreadableBase, 42);

  const syncUnreadableDefault = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 43,
    headRefName: "sync/milestone-clean-up",
    baseRefName: "main",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({ decision: "allow" } as never),
    getDefaultBranchFn: () =>
      Promise.resolve({ ok: false, error: new Error("502 Bad Gateway") }),
    ghCommandFn: () => Promise.resolve(""),
  });
  assertEquals(syncUnreadableDefault.deferral, "sync-base-unreadable");
  assertStringIncludes(syncUnreadableDefault.message, "Issue #1967");
  assertArmingCommentCitesOnlyThisPr(syncUnreadableDefault, 43);

  const syncHeadUnread = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 44,
    headRefName: "sync/milestone-clean-up",
    baseRefName: "main",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({ decision: "allow" } as never),
    getDefaultBranchFn: () => Promise.resolve({ ok: true, value: "main" }),
    ghCommandFn: (args) => {
      if (args.join(" ").includes("isCrossRepository")) {
        return Promise.resolve("");
      }
      return Promise.resolve("");
    },
  });
  assertEquals(syncHeadUnread.deferral, "sync-base-unreadable");
  assertStringIncludes(syncHeadUnread.message, "Issue #1967");
  assertArmingCommentCitesOnlyThisPr(syncHeadUnread, 44);

  const fixHeadUnread = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 51,
    headRefName: "milestone-fix/863/pr-40-takeover-abc",
    baseRefName: "milestone/863",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "allow" as const,
        reason: "not-milestone-base" as const,
      }),
    ghCommandFn: (args) => {
      if (args.join(" ").includes("isCrossRepository")) {
        return Promise.resolve("");
      }
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve("milestone/863");
      }
      return Promise.resolve("");
    },
  });
  assertEquals(fixHeadUnread.result, AutoMergeResult.Failed);
  assertStringIncludes(fixHeadUnread.message, "Issue #3596");
  assertArmingCommentCitesOnlyThisPr(fixHeadUnread, 51);

  const fixMethodUnread = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 52,
    headRefName: "milestone-fix/863/pr-40-takeover-abc",
    baseRefName: "milestone/863",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "allow" as const,
        reason: "not-milestone-base" as const,
      }),
    ghCommandFn: (args) => {
      if (args.join(" ").includes("isCrossRepository")) {
        return Promise.resolve("false");
      }
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve("milestone/863");
      }
      if (args.includes(".default_branch")) return Promise.resolve("main");
      if (args.includes(".merge_base_commit.sha")) {
        return Promise.reject(new Error("HTTP 502"));
      }
      return Promise.resolve("");
    },
  });
  assertEquals(fixMethodUnread.result, AutoMergeResult.Failed);
  assertStringIncludes(fixMethodUnread.message, "Issue #3596");
  assertArmingCommentCitesOnlyThisPr(fixMethodUnread, 52);
});

// ---------------------------------------------------------------------------
// An unreadable base branch fails closed (Issue #5693)
// ---------------------------------------------------------------------------

/** Arm an ordinary head whose base the caller did not supply. */
async function armWithBaseRead(baseRead: () => Promise<string>) {
  _resetBaseProtectionMemo();
  const calls: string[][] = [];
  const logged: string[] = [];
  const result = await enableAutoMerge({
    repo: "owner/repo",
    prNumber: 5693,
    headRefName: "issue-5693-thing",
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseStrictFn: () => Promise.resolve(true),
    isBaseMergeQueuedFn: () => Promise.resolve(false),
    log: (message: string) => logged.push(message),
    ghCommandFn: (args) => {
      calls.push(args);
      return args.includes("baseRefName") ? baseRead() : Promise.resolve("");
    },
  });
  _resetBaseProtectionMemo();
  const merges = calls.filter((a) => a[0] === "pr" && a[1] === "merge");
  return { result, merges, said: [result.message, ...logged].join("\n") };
}

for (
  const [name, baseRead, cause] of [
    [
      "rejected",
      () => Promise.reject(new Error("HTTP 502 bad gateway")),
      "HTTP 502 bad gateway",
    ],
    ["empty", () => Promise.resolve("\n"), "empty base branch name"],
  ] as const
) {
  Deno.test(`pr_auto_merge - a base read that is ${name} is deferred, neither armed nor merged, and says why (Issue #5693)`, async () => {
    const { result, merges, said } = await armWithBaseRead(baseRead);
    assertEquals(result.result, AutoMergeResult.Deferred, result.message);
    assertEquals(result.deferral, "base-unreadable");
    assertEquals(merges, []);
    assertStringIncludes(said, cause);
  });
}

Deno.test("pr_auto_merge - control: a readable protected strict base is armed (Issue #5693)", async () => {
  const { result, merges } = await armWithBaseRead(() =>
    Promise.resolve("main")
  );
  assertEquals(result.result, AutoMergeResult.Enabled, result.message);
  assertEquals(merges.length, 1);
  assertEquals(merges[0]!.includes("--auto"), true);
});
