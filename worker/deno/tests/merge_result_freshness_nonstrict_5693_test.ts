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

function reset() {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
}

// ---------------------------------------------------------------------------
// isBaseStrict
// ---------------------------------------------------------------------------

const SOURCE = {
  ruleset_source_type: "Repository",
  ruleset_source: "o/r",
  ruleset_id: 21019403,
};

/** A required_status_checks rule shaped like GitHub's real answer. */
const checksRule = (strict: boolean) => ({
  type: "required_status_checks",
  parameters: {
    strict_required_status_checks_policy: strict,
    do_not_enforce_on_create: true,
    required_status_checks: [{ context: "gate" }],
  },
  ...SOURCE,
});

const DELETION_RULE = { type: "deletion", ...SOURCE };

const PULL_REQUEST_RULE = {
  type: "pull_request",
  parameters: {
    required_approving_review_count: 0,
    dismiss_stale_reviews_on_push: false,
    required_reviewers: [],
    require_code_owner_review: false,
    dismissal_restriction: { enabled: false, allowed_actors: [] },
    require_last_push_approval: false,
    required_review_thread_resolution: false,
    require_extra_approval_for_unattributed_changes: true,
    allowed_merge_methods: ["squash"],
  },
  ...SOURCE,
};

/** A fake that answers the rules read for `o/r`'s `main` and rejects the rest. */
function rulesFake(out: string | Error, asked: string[][] = []) {
  return (args: string[]): Promise<string> => {
    asked.push(args);
    if (
      args.length === 2 && args[0] === "api" &&
      args[1] === "repos/o/r/rules/branches/main"
    ) {
      return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
    }
    return Promise.reject(
      new Error(`Unexpected gh command: ${args.join(" ")}`),
    );
  };
}

const rulesJson = (...rules: unknown[]) => JSON.stringify(rules);

Deno.test("isBaseStrict - a real-shaped strict rule is true, the same rule non-strict is false", async () => {
  assertEquals(
    await isBaseStrict(
      "o/r",
      "main",
      rulesFake(
        rulesJson(DELETION_RULE, PULL_REQUEST_RULE, checksRule(true)),
      ),
    ),
    true,
  );
  assertEquals(
    await isBaseStrict(
      "o/r",
      "main",
      rulesFake(
        rulesJson(DELETION_RULE, PULL_REQUEST_RULE, checksRule(false)),
      ),
    ),
    false,
  );
});

Deno.test("isBaseStrict - two required_status_checks rules, one strict, is true", async () => {
  assertEquals(
    await isBaseStrict(
      "o/r",
      "main",
      rulesFake(rulesJson(checksRule(false), checksRule(true))),
    ),
    true,
  );
});

Deno.test("isBaseStrict - no required_status_checks rule is false", async () => {
  assertEquals(
    await isBaseStrict(
      "o/r",
      "main",
      rulesFake(rulesJson(DELETION_RULE, PULL_REQUEST_RULE)),
    ),
    false,
  );
  assertEquals(await isBaseStrict("o/r", "main", rulesFake("[]")), false);
});

Deno.test("isBaseStrict - a malformed answer is null, never read as not strict", async () => {
  const noParameters = { type: "required_status_checks", ...SOURCE };
  const noPolicy = {
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "gate" }] },
    ...SOURCE,
  };
  const stringPolicy = {
    type: "required_status_checks",
    parameters: { strict_required_status_checks_policy: "true" },
    ...SOURCE,
  };
  assertEquals(
    await isBaseStrict("o/r", "main", rulesFake(rulesJson(noParameters))),
    null,
  );
  assertEquals(
    await isBaseStrict("o/r", "main", rulesFake(rulesJson(noPolicy))),
    null,
  );
  assertEquals(
    await isBaseStrict("o/r", "main", rulesFake(rulesJson(stringPolicy))),
    null,
  );
  assertEquals(await isBaseStrict("o/r", "main", rulesFake("{}")), null);
  assertEquals(await isBaseStrict("o/r", "main", rulesFake("")), null);
  assertEquals(
    await isBaseStrict("o/r", "main", rulesFake("not json at all")),
    null,
  );
});

Deno.test("isBaseStrict - a gh failure rejects with its cause", async () => {
  await assertRejects(
    () => isBaseStrict("o/r", "main", rulesFake(new Error("HTTP 500"))),
    Error,
    "HTTP 500",
  );
});

Deno.test("isBaseStrict - a branch name with a slash is URL-encoded in the rules path", async () => {
  const fake = (args: string[]): Promise<string> =>
    args.length === 2 && args[0] === "api" &&
      args[1] === "repos/o/r/rules/branches/release%2F1"
      ? Promise.resolve(rulesJson(checksRule(true)))
      : Promise.reject(new Error(`Unexpected gh command: ${args.join(" ")}`));
  assertEquals(await isBaseStrict("o/r", "release/1", fake), true);
});

Deno.test("isBaseStrict - an invalid repo slug or branch is null and makes no gh call (injection guard)", async () => {
  let calls = 0;
  const gh = () => {
    calls++;
    return Promise.resolve("[]");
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
  run: (
    over: Partial<EnableAutoMergeOptions> & { strict?: boolean | null },
    directResult?: Awaited<ReturnType<DirectFn>>,
  ) => ReturnType<typeof enableAutoMerge>;
}

function harness(): Harness {
  const h: Harness = {
    calls: [],
    direct: [],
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
        isBaseStrictFn: () =>
          Promise.resolve(strict === undefined ? false : strict),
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
  const logged: string[] = [];
  const res = await h.run({
    strict: null,
    log: (message: string) => logged.push(message),
  });
  assertEquals(res.result, AutoMergeResult.MergedDirectly);
  assertEquals(h.direct[0]?.baseEnforcesRequiredChecks, true);
  assertEquals(armed(h), false);
  assertEquals(
    logged.some((m) =>
      m.includes("are strict (the answer was unreadable)") &&
      m.includes("main")
    ),
    true,
    logged.join("\n"),
  );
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

Deno.test("milestone base, protected and non-strict: --auto as before", async () => {
  const h = harness();
  const res = await h.run({ strict: false, baseRefName: "milestone/foo" });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
  assertEquals(h.direct.length, 0);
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

Deno.test("strictness is memoised per repo/base: a later answer is not used until the memo is reset", async () => {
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
    // false on the first call, true on every later call.
    isBaseStrictFn: () => Promise.resolve(reads++ > 0),
    ghCommandFn: (args) => {
      ghCalls.push(args);
      return Promise.resolve("");
    },
    directMergeFn: (_r, _n, _g, _gate, options) => {
      direct.push(options);
      return Promise.resolve(merged);
    },
  });
  const armedCalls = () => ghCalls.filter((a) => a.includes("--auto")).length;

  const first = await enableAutoMerge(optionsFor(5693));
  assertEquals(first.result, AutoMergeResult.MergedDirectly);
  assertEquals(direct.length, 1);

  // The memoised false is used, not the new true.
  const second = await enableAutoMerge(optionsFor(5694));
  assertEquals(second.result, AutoMergeResult.MergedDirectly);
  assertEquals(direct.length, 2);
  assertEquals(direct.every((o) => o?.baseEnforcesRequiredChecks), true);
  assertEquals(armedCalls(), 0);

  // After the memo is cleared the fresh true is used: native --auto is armed.
  _resetBaseProtectionMemo();
  const third = await enableAutoMerge(optionsFor(5695));
  assertEquals(third.result, AutoMergeResult.Enabled);
  assertEquals(direct.length, 2);
  assertEquals(armedCalls(), 1);
});

// ---------------------------------------------------------------------------
// directMergePr on a default-branch target
// ---------------------------------------------------------------------------

function defaultBranchGh(behindBy: number) {
  const state = { merged: false };
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (args[0] === "pr" && args[1] === "view" && joined.includes("reviews")) {
      return Promise.resolve("[]");
    }
    if (args[0] === "pr" && args[1] === "view") return Promise.resolve("main");
    if (joined.includes("default_branch")) return Promise.resolve("main");
    if (args[0] === "api" && args[1]?.includes("/reviews")) {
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

// ---------------------------------------------------------------------------
// End to end: real isBaseProtected, isBaseStrict, directMergePr and gate
// ---------------------------------------------------------------------------

const E2E_HEAD = "b".repeat(40);

/**
 * A gh fake for a default-branch PR whose base has a non-strict
 * required_status_checks rule, CI green and no reviews. Anything it does not
 * model is rejected, so a stray call fails the test.
 */
function e2eGh(behindBy: number) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const joined = args.join(" ");
    if (
      args[0] === "api" && args[1] === "repos/owner/repo/rules/branches/main"
    ) {
      // The protection read filters to a type list; the strictness read does
      // not, and gets the rules themselves.
      return Promise.resolve(
        args.includes("--jq")
          ? "deletion,pull_request,required_status_checks"
          : rulesJson(DELETION_RULE, PULL_REQUEST_RULE, checksRule(false)),
      );
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (joined.includes("headRefOid,commits")) {
        return Promise.resolve(
          JSON.stringify({ headSha: E2E_HEAD, committedDate: null }),
        );
      }
      if (joined.includes("baseRefName,headRefName,isCrossRepository")) {
        return Promise.resolve(JSON.stringify({
          baseRefName: "main",
          headRefName: "issue-5693-thing",
          isCrossRepository: false,
        }));
      }
      if (joined.includes(".baseRefName")) return Promise.resolve("main");
      if (joined.includes("--json reviews")) return Promise.resolve("[]");
    }
    if (joined.includes("default_branch")) return Promise.resolve("main");
    if (args[0] === "api" && args[1] === "graphql") {
      const query = args.join(" ");
      if (query.includes("statusCheckRollup")) {
        return Promise.resolve(JSON.stringify({
          data: {
            repository: {
              n0: {
                commits: {
                  nodes: [{
                    commit: {
                      oid: E2E_HEAD,
                      checkSuites: { nodes: [] },
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: {
                          nodes: [{
                            __typename: "CheckRun",
                            databaseId: 11,
                            name: "gate",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                          }],
                        },
                      },
                    },
                  }],
                },
              },
            },
          },
        }));
      }
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            p0: {
              mergeable: "MERGEABLE",
              reviewDecision: "",
              baseRef: { compare: { aheadBy: 1, behindBy } },
            },
          },
        },
      }));
    }
    if (args[0] === "api" && args[1]?.includes("/compare/")) {
      return Promise.resolve(String(behindBy));
    }
    if (args[0] === "pr" && args[1] === "merge") return Promise.resolve("");
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };
  return { gh, calls };
}

function e2eRun(gh: (args: string[]) => Promise<string>) {
  reset();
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
    isBaseMergeQueuedFn: async () => false,
    ghCommandFn: gh,
  });
}

Deno.test("end to end: a non-strict default branch merges directly, pinned to the head, with no --auto", async () => {
  const { gh, calls } = e2eGh(0);
  const res = await e2eRun(gh);
  assertEquals(res.result, AutoMergeResult.MergedDirectly, res.message);
  const merges = calls.filter((a) => a[0] === "pr" && a[1] === "merge");
  assertEquals(merges.length, 1);
  const merge = merges[0]!;
  assertEquals(merge[merge.indexOf("--match-head-commit") + 1], E2E_HEAD);
  assertEquals(merge.includes("--auto"), false);
});

Deno.test("end to end: a non-strict default branch with the head behind the base is deferred with no merge", async () => {
  const { gh, calls } = e2eGh(3);
  const res = await e2eRun(gh);
  assertEquals(res.result, AutoMergeResult.Deferred, res.message);
  assertEquals(calls.some((a) => a[0] === "pr" && a[1] === "merge"), false);
});
