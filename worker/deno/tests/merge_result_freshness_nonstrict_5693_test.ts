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
} from "../lib/pr_auto_merge.ts";
import { readStrictBasePolicy } from "../lib/required_branch_checks_4613.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { directMergePr } from "../lib/direct_merge.ts";

function reset() {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
}

// ---------------------------------------------------------------------------
// readStrictBasePolicy: the one strictness reader, shared with the refresh lane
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

/** The strictness reader's two reads: every page of rules, then the branch. */
const RULES_READ = [
  "api",
  "repos/o/r/rules/branches/main?per_page=100",
  "--paginate",
  "--slurp",
].join(" ");
const BRANCH_READ = "api repos/o/r/branches/main";

/** `GET /branches/{base}` with no classic required checks (GitHub's shape). */
const NO_CLASSIC = JSON.stringify({
  protection: {
    enabled: false,
    required_status_checks: {
      enforcement_level: "off",
      contexts: [],
      checks: [],
    },
  },
});

/** The same read where classic protection requires `gate`. */
const classic = (strict: boolean, contexts = ["gate"]) =>
  JSON.stringify({
    protection: {
      enabled: true,
      required_status_checks: { strict, contexts, checks: [] },
    },
  });

/** Answers the reader's reads for `o/r`'s `main` and rejects the rest. */
const policyFake =
  (rules: string | Error, branch = NO_CLASSIC) =>
  (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (joined === RULES_READ) {
      return rules instanceof Error
        ? Promise.reject(rules)
        : Promise.resolve(rules);
    }
    if (joined === BRANCH_READ) return Promise.resolve(branch);
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };

/** One `--slurp`ed page of rules. */
const rulesJson = (...rules: unknown[]) => JSON.stringify([rules]);

const isStrict = async (rules: string | Error, branch?: string) =>
  (await readStrictBasePolicy("o/r", "main", policyFake(rules, branch)))
    .strict;

Deno.test("readStrictBasePolicy - strict when any ruleset rule, on any page, or classic protection is strict", async () => {
  const others = [DELETION_RULE, PULL_REQUEST_RULE];
  assertEquals(await isStrict(rulesJson(...others, checksRule(true))), true);
  assertEquals(await isStrict(rulesJson(...others, checksRule(false))), false);
  assertEquals(
    await isStrict(rulesJson(checksRule(false), checksRule(true))),
    true,
  );
  assertEquals(
    await isStrict(JSON.stringify([[checksRule(false)], [checksRule(true)]])),
    true,
    "a strict rule on the second page counts",
  );
  assertEquals(await isStrict(rulesJson(...others)), false);
  assertEquals(await isStrict("[[]]"), false);
  assertEquals(
    await isStrict(rulesJson(checksRule(false)), classic(true)),
    true,
  );
  assertEquals(
    await isStrict(rulesJson(checksRule(false)), classic(false)),
    false,
  );
  assertEquals(await isStrict("[[]]", classic(true)), true);
  assertEquals(
    await isStrict("[[]]", classic(true, [])),
    false,
    "GitHub holds nothing where no check is required",
  );
});

Deno.test("readStrictBasePolicy - a malformed or failed read throws, never read as not strict", async () => {
  const rule = (parameters?: unknown) =>
    rulesJson({ type: "required_status_checks", parameters, ...SOURCE });
  for (
    const answer of [
      rule(),
      rule({ required_status_checks: [{ context: "gate" }] }),
      rule({ strict_required_status_checks_policy: "true" }),
      "{}",
      "",
      "not json at all",
    ]
  ) {
    await assertRejects(() => isStrict(answer), Error, undefined, answer);
  }
  await assertRejects(
    () => isStrict(new Error("HTTP 500")),
    Error,
    "HTTP 500",
  );
});

Deno.test("readStrictBasePolicy - a branch name with a slash is URL-encoded", async () => {
  const gh = (args: string[]): Promise<string> =>
    args[1] === "repos/o/r/rules/branches/release%2F1?per_page=100"
      ? Promise.resolve(rulesJson(checksRule(true)))
      : args[1] === "repos/o/r/branches/release%2F1"
      ? Promise.resolve(NO_CLASSIC)
      : Promise.reject(new Error(`Unexpected gh command: ${args.join(" ")}`));
  assertEquals(
    (await readStrictBasePolicy("o/r", "release/1", gh)).strict,
    true,
  );
});

// ---------------------------------------------------------------------------
// enableAutoMerge routing
// ---------------------------------------------------------------------------

type DirectFn = NonNullable<EnableAutoMergeOptions["directMergeFn"]>;

interface Harness {
  calls: string[][];
  run: (
    over: Partial<EnableAutoMergeOptions> & { strict?: boolean },
    directResult?: Awaited<ReturnType<DirectFn>>,
    opts?: { keepMemo?: boolean },
  ) => ReturnType<typeof enableAutoMerge>;
}

function harness(): Harness {
  const h: Harness = {
    calls: [],
    run: (over, directResult = { ok: true, value: { merged: true } }, opts) => {
      if (!opts?.keepMemo) reset();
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
        directMergeFn: () => Promise.resolve(directResult),
        ...rest,
      });
    },
  };
  return h;
}

const armed = (h: Harness) => h.calls.some((a) => a.includes("--auto"));

Deno.test("non-strict required checks: merged directly, never --auto", async () => {
  const h = harness();
  const res = await h.run({ strict: false });
  assertEquals(res.result, AutoMergeResult.MergedDirectly);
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

Deno.test("strict required checks: native --auto is armed and no direct merge is made", async () => {
  const h = harness();
  const res = await h.run({ strict: true });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
});

Deno.test("merge-queued base with non-strict checks: no direct merge (the queue lands it)", async () => {
  const h = harness();
  const res = await h.run({
    strict: false,
    isBaseMergeQueuedFn: () => Promise.resolve(true),
  });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
});

Deno.test("milestone base, protected and non-strict: --auto as before", async () => {
  const h = harness();
  const res = await h.run({ strict: false, baseRefName: "milestone/foo" });
  assertEquals(res.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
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
});

Deno.test("a failed strictness read is not remembered: the next scan arms a strict base", async () => {
  reset();
  let reads = 0;
  const h = harness();
  const options = {
    isBaseStrictFn: () =>
      reads++ === 0
        ? Promise.reject(new Error("HTTP 502 bad gateway"))
        : Promise.resolve(true),
  };
  const behind = {
    ok: true as const,
    value: { merged: false, blocked: "behind_target" as const },
  };
  // Held behind and unarmed, which the refresh lane refuses on a strict base.
  const first = await h.run(options, behind, { keepMemo: true });
  assertEquals(first.result, AutoMergeResult.Deferred);
  assertEquals(armed(h), false);

  const second = await h.run(options, behind, { keepMemo: true });
  assertEquals(second.result, AutoMergeResult.Enabled);
  assertEquals(armed(h), true);
});

Deno.test("strictness is memoised per repo/base: a later answer is not used until the memo is reset", async () => {
  reset();
  let reads = 0;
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
    directMergeFn: () => Promise.resolve(merged),
  });
  const armedCalls = () => ghCalls.filter((a) => a.includes("--auto")).length;

  const first = await enableAutoMerge(optionsFor(5693));
  assertEquals(first.result, AutoMergeResult.MergedDirectly);

  // The memoised false is used, not the new true.
  const second = await enableAutoMerge(optionsFor(5694));
  assertEquals(second.result, AutoMergeResult.MergedDirectly);
  assertEquals(armedCalls(), 0);

  // After the memo is cleared the fresh true is used: native --auto is armed.
  _resetBaseProtectionMemo();
  const third = await enableAutoMerge(optionsFor(5695));
  assertEquals(third.result, AutoMergeResult.Enabled);
  assertEquals(armedCalls(), 1);
});

Deno.test("policy-inferred base: a failed mergeStateStatus read goes on to the direct merge and logs the cause", async () => {
  reset();
  const h = harness();
  const logged: string[] = [];
  const log = (message: string) => logged.push(message);
  await h.run(
    { isBaseProtectedFn: () => Promise.resolve(false), log },
    {
      ok: false,
      error: new Error("the base branch policy prohibits the merge"),
    },
    { keepMemo: true },
  );

  const res = await h.run(
    {
      log,
      ghCommandFn: (args) =>
        args.includes("mergeStateStatus")
          ? Promise.reject(new Error("HTTP 503 unavailable"))
          : Promise.resolve(""),
    },
    { ok: true, value: { merged: true } },
    { keepMemo: true },
  );
  assertEquals(res.result, AutoMergeResult.MergedDirectly, res.message);
  assertEquals(
    logged.some((m) => m.includes("HTTP 503 unavailable")),
    true,
    logged.join("\n"),
  );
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
// End to end: real isBaseProtected, readStrictBasePolicy, directMergePr and gate
// ---------------------------------------------------------------------------

const E2E_HEAD = "b".repeat(40);

/** What GitHub's refusal of a blocked PR's direct merge reads like. */
const GH_POLICY_REFUSAL =
  "X Pull request owner/repo#5693 is not mergeable: the base branch policy " +
  "prohibits the merge.";

/** An approval from outside the fleet, on the head. */
const OUTSIDE_APPROVAL = JSON.stringify([{
  author: { login: "a-human" },
  state: "APPROVED",
  submittedAt: "2026-12-01T00:00:00Z",
  commit: { oid: E2E_HEAD },
}]);

/**
 * A gh fake for a default-branch PR whose base has a non-strict
 * required_status_checks rule, CI green and no reviews. With `hiddenPolicy`
 * the rules endpoint shows no rule and the first merge is refused as GitHub
 * does. `scan` may be changed between scans. Anything it does not model is
 * rejected, so a stray call fails the test.
 */
function e2eGh(
  behindBy: number,
  branch = NO_CLASSIC,
  { hiddenPolicy = false, reviews = "[]" } = {},
) {
  const calls: string[][] = [];
  const scan = { behindBy, reviews, mergeStateStatus: "CLEAN" };
  let refuseMerge = hiddenPolicy;
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const joined = args.join(" ");
    if (
      args[0] === "api" && args[1] === "repos/owner/repo/rules/branches/main"
    ) {
      // The protection read, filtered to a type list.
      return Promise.resolve(
        hiddenPolicy ? "" : "deletion,pull_request,required_status_checks",
      );
    }
    if (args[1] === "repos/owner/repo/rules/branches/main?per_page=100") {
      return Promise.resolve(
        hiddenPolicy
          ? rulesJson()
          : rulesJson(DELETION_RULE, PULL_REQUEST_RULE, checksRule(false)),
      );
    }
    if (args[1] === "repos/owner/repo/branches/main") {
      return Promise.resolve(branch);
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
      if (joined.includes("--json reviews")) {
        return Promise.resolve(scan.reviews);
      }
      if (joined.includes("mergeStateStatus")) {
        return Promise.resolve(scan.mergeStateStatus);
      }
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
              baseRef: {
                compare: { aheadBy: 1, behindBy: scan.behindBy },
              },
            },
          },
        },
      }));
    }
    if (args[0] === "api" && args[1]?.includes("/compare/")) {
      return Promise.resolve(String(scan.behindBy));
    }
    if (args[0] === "pr" && args[1] === "merge") {
      if (refuseMerge && !args.includes("--auto")) {
        refuseMerge = false;
        return Promise.reject(new Error(GH_POLICY_REFUSAL));
      }
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };
  return { gh, calls, scan };
}

function e2eRun(
  gh: (args: string[]) => Promise<string>,
  { keepMemo = false, ...over }:
    & { keepMemo?: boolean }
    & Partial<EnableAutoMergeOptions> = {},
) {
  if (!keepMemo) reset();
  return enableAutoMerge({
    fleetAuthors: ["vibe-bot"],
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
    ...over,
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

Deno.test("end to end: a non-strict ruleset with strict classic protection arms native --auto", async () => {
  const { gh, calls } = e2eGh(3, classic(true));
  const res = await e2eRun(gh);
  assertEquals(res.result, AutoMergeResult.Enabled, res.message);
  const merges = calls.filter((a) => a[0] === "pr" && a[1] === "merge");
  assertEquals(merges.length, 1);
  assertEquals(merges[0]!.includes("--auto"), true);
});

const mergeCalls = (calls: string[][]) =>
  calls.filter((a) => a[0] === "pr" && a[1] === "merge");

/** The first scan of a hidden-policy base: an approved PR, refused by GitHub. */
async function inferHiddenPolicy() {
  const fake = e2eGh(0, undefined, {
    hiddenPolicy: true,
    reviews: OUTSIDE_APPROVAL,
  });
  const first = await e2eRun(fake.gh);
  assertEquals(first.result, AutoMergeResult.Deferred, first.message);
  assertEquals(first.directMergeDeferred, true);
  assertStringIncludes(first.message, GH_POLICY_REFUSAL);
  assertEquals(fake.calls.some((a) => a.includes("--auto")), false);
  fake.calls.length = 0;
  return fake;
}

Deno.test("end to end: a policy-inferred base defers a head behind the base, and merges a level one pinned to it", async () => {
  const { gh, calls, scan } = await inferHiddenPolicy();

  scan.behindBy = 3;
  const behind = await e2eRun(gh, { keepMemo: true });
  assertEquals(behind.result, AutoMergeResult.Deferred, behind.message);
  assertStringIncludes(behind.message, "behind_target");
  assertEquals(mergeCalls(calls), []);

  scan.behindBy = 0;
  const level = await e2eRun(gh, { keepMemo: true });
  assertEquals(level.result, AutoMergeResult.MergedDirectly, level.message);
  const merges = mergeCalls(calls);
  assertEquals(merges.length, 1);
  const merge = merges[0]!;
  assertEquals(merge[merge.indexOf("--match-head-commit") + 1], E2E_HEAD);
  assertEquals(merge.includes("--auto"), false);
});

Deno.test("end to end: a policy-inferred default branch with no outside approval is held unapproved", async () => {
  const { gh, calls, scan } = await inferHiddenPolicy();

  scan.reviews = "[]";
  const res = await e2eRun(gh, { keepMemo: true });
  assertEquals(res.result, AutoMergeResult.Deferred, res.message);
  assertStringIncludes(res.message, "no approving review from outside");
  assertEquals(mergeCalls(calls), []);
});

Deno.test("end to end: a base whose strict checks are only in classic protection arms --auto, level or behind, and is never merged directly", async () => {
  for (const behindBy of [0, 3]) {
    const { gh, calls } = e2eGh(behindBy, classic(true), {
      hiddenPolicy: true,
      reviews: OUTSIDE_APPROVAL,
    });
    const res = await e2eRun(gh);
    assertEquals(res.result, AutoMergeResult.Enabled, res.message);
    assertEquals(mergeCalls(calls).map((a) => a.includes("--auto")), [true]);
  }
});

Deno.test("end to end: classic protection that is strict but names no check takes the gated merge, never --auto", async () => {
  const { gh, calls } = e2eGh(0, classic(true, []), {
    hiddenPolicy: true,
    reviews: OUTSIDE_APPROVAL,
  });
  const res = await e2eRun(gh);
  assertEquals(res.result, AutoMergeResult.Deferred, res.message);
  assertEquals(mergeCalls(calls).some((a) => a.includes("--auto")), false);
});

// ---------------------------------------------------------------------------
// The caller's merge method and the gate's reason
// ---------------------------------------------------------------------------

Deno.test("mergeMethod - the gated direct merge of an ordinary head uses it", async () => {
  for (const mergeMethod of ["--merge", "--rebase"] as const) {
    const { gh, calls } = e2eGh(0);
    const res = await e2eRun(gh, { mergeMethod });
    assertEquals(res.result, AutoMergeResult.MergedDirectly, res.message);
    const [merge, ...others] = mergeCalls(calls);
    assertEquals(others, []);
    assertEquals(merge!.includes(mergeMethod), true, merge!.join(" "));
    assertEquals(merge!.includes("--squash"), false);
  }
});

Deno.test("mergeMethod - native --auto of an ordinary head uses it, and squashes without it", async () => {
  for (
    const [mergeMethod, expected] of [
      ["--merge", "--merge"],
      ["--rebase", "--rebase"],
      [undefined, "--squash"],
    ] as const
  ) {
    const h = harness();
    await h.run({ strict: true, ...(mergeMethod ? { mergeMethod } : {}) });
    const [merge] = mergeCalls(h.calls);
    assertEquals(merge!.slice(-2), ["--auto", expected]);
  }
});

Deno.test("mergeMethod - kept by the direct merge taken when auto-merge is off on the repo", async () => {
  const { gh, calls } = e2eGh(0, classic(true), { reviews: OUTSIDE_APPROVAL });
  const res = await e2eRun(
    (args) =>
      args.includes("--auto")
        ? Promise.reject(new Error("Auto merge is not enabled for this repo"))
        : gh(args),
    { mergeMethod: "--rebase" },
  );
  assertEquals(res.result, AutoMergeResult.MergedDirectly, res.message);
  const [merge] = mergeCalls(calls);
  assertEquals(merge!.includes("--rebase"), true, merge!.join(" "));
});

Deno.test("mergeMethod - a milestone sync head keeps its merge commit on both routes", async () => {
  const head = "sync/milestone-foo";
  const h = harness();
  await h.run({
    strict: true,
    headRefName: head,
    baseRefName: "milestone/foo",
    mergeMethod: "--rebase",
    ghCommandFn: (args) => {
      h.calls.push(args);
      return Promise.resolve(
        args.includes("isCrossRepository") ? "false" : "",
      );
    },
  });
  assertEquals(mergeCalls(h.calls)[0]!.slice(-2), ["--auto", "--merge"]);

  const { gh } = defaultBranchGh(0);
  const calls: string[][] = [];
  await directMergePr(
    "owner/repo",
    7,
    (args) => {
      calls.push(args);
      return gh(args);
    },
    async () => {
      const outcome = await gate();
      return { ...outcome, value: { ...outcome.value, headRefName: head } };
    },
    {
      baseEnforcesRequiredChecks: true,
      isBaseMergeQueuedFn: noQueue,
      mergeMethod: "--rebase",
    },
  );
  assertEquals(mergeCalls(calls)[0]!.includes("--merge"), true);
  assertEquals(mergeCalls(calls)[0]!.includes("--rebase"), false);
});

Deno.test("blocked - the gate's reason is surfaced on the deferred outcome", async () => {
  const h = harness();
  for (
    const blocked of [
      "behind_target",
      "default_branch_unapproved",
      "changes_requested",
      "merge_queue",
    ] as const
  ) {
    const res = await h.run(
      { strict: false },
      { ok: true, value: { merged: false, blocked } },
    );
    assertEquals(res.result, AutoMergeResult.Deferred, res.message);
    assertEquals(res.blocked, blocked);
  }
});
