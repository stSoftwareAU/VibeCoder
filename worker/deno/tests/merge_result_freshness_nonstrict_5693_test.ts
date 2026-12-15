/**
 * Merge-result freshness on a base whose required checks are not strict
 * (Issue #5693).
 *
 * With `strict_required_status_checks_policy` false and no merge queue,
 * GitHub's native `--auto` can land a head that is behind the base, so such a
 * base takes the gated, SHA-pinned direct merge, whose final recheck defers a
 * behind head. Strictness that cannot be read is treated as not strict.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  _resetBaseProtectionMemo,
  AutoMergeResult,
  enableAutoMerge,
  type EnableAutoMergeOptions,
  isBaseStrict,
} from "../lib/pr_auto_merge.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { type DirectMergeOptions, directMergePr } from "../lib/direct_merge.ts";

const STRICT_JQ =
  '[.[] | select(.type == "required_status_checks") | .parameters.strict_required_status_checks_policy == true] | any';

function reset() {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
}

// ---------------------------------------------------------------------------
// isBaseStrict
// ---------------------------------------------------------------------------

Deno.test("isBaseStrict - reads true, false, unreadable and failure, asking the effective-rules endpoint", async () => {
  const asked: string[][] = [];
  const answer = (out: string | Error) => (args: string[]) => {
    asked.push(args);
    return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
  };
  assertEquals(await isBaseStrict("o/r", "main", answer("true\n")), true);
  assertEquals(await isBaseStrict("o/r", "main", answer("false")), false);
  assertEquals(await isBaseStrict("o/r", "main", answer("")), null);
  await assertRejects(
    () => isBaseStrict("o/r", "main", answer(new Error("HTTP 500"))),
    Error,
    "HTTP 500",
  );
  assertEquals(asked[0], [
    "api",
    "repos/o/r/rules/branches/main",
    "--jq",
    STRICT_JQ,
  ]);
  assertEquals(
    asked.length,
    4,
  );
  asked.length = 0;
  await isBaseStrict("o/r", "release/1", answer("true"));
  assertEquals(asked[0]![1], "repos/o/r/rules/branches/release%2F1");
});

Deno.test("isBaseStrict - an invalid repo slug or branch is null with no gh call", async () => {
  let calls = 0;
  const gh = () => {
    calls++;
    return Promise.resolve("true");
  };
  assertEquals(await isBaseStrict("not a slug", "main", gh), null);
  assertEquals(await isBaseStrict("o/r", "bad branch;rm", gh), null);
  assertEquals(calls, 0);
});

// ---------------------------------------------------------------------------
// enableAutoMerge routing
// ---------------------------------------------------------------------------

type DirectFn = NonNullable<EnableAutoMergeOptions["directMergeFn"]>;

interface Harness {
  calls: string[][];
  direct: Array<DirectMergeOptions | undefined>;
  strictReads: number;
  run: (
    over: Partial<EnableAutoMergeOptions> & { strict?: boolean | null },
    directResult?: Awaited<ReturnType<DirectFn>>,
  ) => ReturnType<typeof enableAutoMerge>;
}

function harness(): Harness {
  const h: Harness = {
    calls: [],
    direct: [],
    strictReads: 0,
    run: (over, directResult = { ok: true, value: { merged: true } }) => {
      reset();
      const { strict, ...rest } = over;
      return enableAutoMerge({
        repo: "owner/repo",
        prNumber: 5693,
        baseRefName: "main",
        headRefName: "issue-5693-thing",
        decideMilestoneBaseFn: () =>
          Promise.resolve({
            decision: "allow" as const,
            reason: "not-milestone-base" as const,
          }),
        isBaseProtectedFn: () => Promise.resolve(true),
        isBaseMergeQueuedFn: () => Promise.resolve(false),
        isBaseStrictFn: () => {
          h.strictReads++;
          return Promise.resolve(strict === undefined ? false : strict);
        },
        ghCommandFn: (args) => {
          h.calls.push(args);
          return Promise.resolve("");
        },
        directMergeFn: (_r, _n, _g, _gate, options) => {
          h.direct.push(options);
          return Promise.resolve(directResult);
        },
        ...rest,
      });
    },
  };
  return h;
}

const armed = (h: Harness) => h.calls.some((a) => a.includes("--auto"));

Deno.test("non-strict required checks: gated direct merge with baseEnforcesRequiredChecks, never --auto", async () => {
  const h = harness();
  const res = await h.run({ strict: false });
  assertEquals(res.result, AutoMergeResult.MergedDirectly);
  assertEquals(h.direct.length, 1);
  assertEquals(h.direct[0]?.baseEnforcesRequiredChecks, true);
  assertEquals(armed(h), false);
  assertEquals(res.message.includes("unprotected"), false, res.message);
  assertStringIncludes(res.message, "#5693");
});

Deno.test("non-strict required checks: a head behind the base is deferred, never armed", async () => {
  const h = harness();
  const res = await h.run(
    { strict: false },
    { ok: true, value: { merged: false, blocked: "behind_target" } },
  );
  assertEquals(res.result, AutoMergeResult.Deferred);
  assertEquals(res.directMergeDeferred, true);
  assertStringIncludes(res.message, "behind_target");
  assertEquals(res.message.includes("unprotected"), false, res.message);
  assertEquals(armed(h), false);
});

Deno.test("unknown strictness is treated as not strict: direct path, no --auto", async () => {
  const h = harness();
  const res = await h.run({ strict: null });
  assertEquals(res.result, AutoMergeResult.MergedDirectly);
  assertEquals(h.direct[0]?.baseEnforcesRequiredChecks, true);
  assertEquals(armed(h), false);
});

Deno.test("strict required checks: native --auto is armed and no direct merge is made", async () => {
  const h = harness();
  const res = await h.run({ strict: true });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(h.direct.length, 0);
  assertEquals(armed(h), true);
});

Deno.test("merge-queued base with non-strict checks: no direct merge (the queue lands it)", async () => {
  const h = harness();
  await h.run({
    strict: false,
    isBaseMergeQueuedFn: () => Promise.resolve(true),
  });
  assertEquals(h.direct.length, 0);
});

Deno.test("milestone base, protected and non-strict: --auto as before, strictness never read", async () => {
  const h = harness();
  const res = await h.run({ strict: false, baseRefName: "milestone/foo" });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
  assertEquals(h.direct.length, 0);
  assertEquals(h.strictReads, 0);
});

Deno.test("non-strict route: a base-policy refusal is deferred, never armed, and quoted", async () => {
  const h = harness();
  const refusal = "the base branch policy prohibits the merge";
  const res = await h.run(
    { strict: false },
    { ok: false, error: new Error(refusal) },
  );
  assertEquals(res.result, AutoMergeResult.Deferred);
  assertEquals(res.directMergeDeferred, true);
  assertStringIncludes(res.message, refusal);
  assertEquals(armed(h), false);
});

Deno.test("strictness read that throws: direct path, no --auto, and the cause is logged", async () => {
  const h = harness();
  const logged: string[] = [];
  const res = await h.run({
    isBaseStrictFn: () => Promise.reject(new Error("HTTP 502 bad gateway")),
    log: (message: string) => logged.push(message),
  });
  assertEquals(res.result, AutoMergeResult.MergedDirectly);
  assertEquals(h.direct.length, 1);
  assertEquals(h.direct[0]?.baseEnforcesRequiredChecks, true);
  assertEquals(armed(h), false);
  assertEquals(
    logged.some((m) => m.includes("HTTP 502 bad gateway")),
    true,
    logged.join("\n"),
  );
  assertEquals(
    logged.filter((m) => m.includes("strict")).length,
    1,
    logged.join("\n"),
  );
  assertEquals(
    logged.some((m) => m.includes("the answer was unreadable")),
    false,
    logged.join("\n"),
  );
});

Deno.test("strictness is memoised per repo/base: two PRs read it once, a reset reads it again", async () => {
  reset();
  let reads = 0;
  const direct: Array<DirectMergeOptions | undefined> = [];
  const ghCalls: string[][] = [];
  const merged: Awaited<ReturnType<DirectFn>> = {
    ok: true,
    value: { merged: true },
  };
  const optionsFor = (prNumber: number): EnableAutoMergeOptions => ({
    repo: "owner/repo",
    prNumber,
    baseRefName: "main",
    headRefName: `issue-5693-pr-${prNumber}`,
    decideMilestoneBaseFn: () =>
      Promise.resolve({
        decision: "allow" as const,
        reason: "not-milestone-base" as const,
      }),
    isBaseProtectedFn: () => Promise.resolve(true),
    isBaseMergeQueuedFn: () => Promise.resolve(false),
    isBaseStrictFn: () => {
      reads++;
      return Promise.resolve(false);
    },
    ghCommandFn: (args) => {
      ghCalls.push(args);
      return Promise.resolve("");
    },
    directMergeFn: (_r, _n, _g, _gate, options) => {
      direct.push(options);
      return Promise.resolve(merged);
    },
  });
  const first = await enableAutoMerge(optionsFor(5693));
  const second = await enableAutoMerge(optionsFor(5694));
  assertEquals(first.result, AutoMergeResult.MergedDirectly);
  assertEquals(second.result, AutoMergeResult.MergedDirectly);
  assertEquals(reads, 1);
  assertEquals(direct.length, 2);
  assertEquals(direct.every((o) => o?.baseEnforcesRequiredChecks), true);
  assertEquals(ghCalls.some((a) => a.includes("--auto")), false);

  // Control: after the memo is cleared, the next PR reads strictness again.
  _resetBaseProtectionMemo();
  await enableAutoMerge(optionsFor(5695));
  assertEquals(reads, 2);
});

// ---------------------------------------------------------------------------
// directMergePr on a default-branch target
// ---------------------------------------------------------------------------

function defaultBranchGh(behindBy: number) {
  const state = { merged: false, reviewsRead: false };
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (args[0] === "pr" && args[1] === "view") return Promise.resolve("main");
    if (joined.includes("default_branch")) return Promise.resolve("main");
    if (args[0] === "api" && args[1]?.includes("/reviews")) {
      state.reviewsRead = true;
      return Promise.resolve("[]");
    }
    if (args[0] === "api" && args[1]?.includes("/compare/")) {
      return Promise.resolve(String(behindBy));
    }
    if (args[0] === "pr" && args[1] === "merge") {
      state.merged = true;
      return Promise.resolve("Merged");
    }
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };
  return { state, gh };
}

const gate = () =>
  Promise.resolve({
    ok: true as const,
    value: {
      allowed: true as const,
      headSha: "a".repeat(40),
      headRefName: "issue-5693-thing",
      baseRefName: "main",
      headIsSameRepository: true,
    },
  });

const noQueue = () => Promise.resolve(false);

Deno.test("directMergePr - baseEnforcesRequiredChecks lets a default-branch PR merge with no outside approval when level", async () => {
  const { state, gh } = defaultBranchGh(0);
  const result = await directMergePr("owner/repo", 7, gh, gate, {
    baseEnforcesRequiredChecks: true,
    isBaseMergeQueuedFn: noQueue,
  });
  assertEquals(result, { ok: true, value: { merged: true } });
  assertEquals(state.merged, true);
  assertEquals(state.reviewsRead, false);
});

Deno.test("directMergePr - baseEnforcesRequiredChecks still defers a head behind the base, with no merge", async () => {
  const { state, gh } = defaultBranchGh(2);
  const result = await directMergePr("owner/repo", 7, gh, gate, {
    baseEnforcesRequiredChecks: true,
    isBaseMergeQueuedFn: noQueue,
  });
  assertEquals(result, {
    ok: true,
    value: { merged: false, blocked: "behind_target" },
  });
  assertEquals(state.merged, false);
});

Deno.test("directMergePr - control: without the option a default-branch target is refused (Issue #2416)", async () => {
  const { state, gh } = defaultBranchGh(0);
  const result = await directMergePr("owner/repo", 7, gh, gate, {
    isBaseMergeQueuedFn: noQueue,
  });
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "targets the default branch");
  }
  assertEquals(state.merged, false);
});
