/**
 * Tests for checkout_update.ts — the host-side worker-checkout update and the
 * crash-loop escalation it inherited from the retired in-container bootstrap
 * reset (Issues #512, #513, #4204).
 *
 * Covers the "active development tree" diagnosis, the consecutive-failure
 * streak (one escalation per streak, cleared by a success), the streak file's
 * home under the log directory, and that an escalation problem never masks the
 * underlying update failure.
 *
 * Issue #624 adds the frozen path: the checkout is held at `pinned_ref` rather
 * than reset to `origin/<branch>`, the skip is logged with its mode and ref, a
 * checkout already on the pin does no git write, and a ref that does not
 * resolve fails loudly into the same streak.
 *
 * Issue #735 adds the discoverability line: an update that actually changed
 * the checkout names `VIBE_SKIP_CHECKOUT_UPDATE` — the opt-out that would have
 * preserved the overwritten work — and one that changed nothing stays quiet.
 *
 * Australian English spelling throughout (behaviour, organisation, authorised).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildCheckoutHostFailurePayload,
  CHECKOUT_UPDATE_ESCALATION_MIN_SPAN_SECONDS,
  CHECKOUT_UPDATE_ESCALATION_THRESHOLD,
  CHECKOUT_UPDATE_FAILURE_STREAK_FILE,
  checkoutOverwriteNotice,
  checkoutStreakEscalates,
  type CheckoutUpdateDeps,
  type CheckoutUpdateEscalationContext,
  type CheckoutUpdateStreak,
  createDefaultCheckoutUpdateDeps,
  diagnoseUpdateFailure,
  DIRECTORY_SERVICES_RETRY_DELAYS_MS,
  directoryServicesUid,
  emptyCheckoutStreak,
  gitStepExitStatus,
  invokeCheckoutUpdateFailureHook,
  parseCheckoutStreak,
  parseOriginRepo,
  resetCheckoutToDefaultBranch,
  runGitStepWithRetry,
  SKIP_CHECKOUT_UPDATE_ENV,
  updateCheckout,
} from "../lib/checkout_update.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import type { Result } from "../types.ts";
import {
  CONFIGURED_HOOK,
  HOOK_OK,
} from "./support/checkout_escalation_hook.ts";

/** The tag a frozen host is pinned to, and the commit it resolves to. */
const PINNED_REF = "v1.2.3";
const PINNED_SHA = "1111111111111111111111111111111111111111";
/** A commit that is *not* the pin — the checkout has drifted off it. */
const OTHER_SHA = "2222222222222222222222222222222222222222";

/** Build a recording dependency set with everything succeeding by default. */
function recordingDeps(
  order: string[],
  overrides: Partial<CheckoutUpdateDeps> = {},
): CheckoutUpdateDeps {
  return {
    resolveDefaultBranch: (_repoDir) => {
      order.push("resolveDefaultBranch");
      return Promise.resolve({ ok: true, value: "trunk" } as Result<string>);
    },
    resetToDefaultBranch: (_repoDir, _branch, _logDir) => {
      order.push("resetToDefaultBranch");
      return Promise.resolve({ ok: true, value: undefined } as Result<void>);
    },
    fetchOrigin: (_repoDir, _logDir) => {
      order.push("fetchOrigin");
      return Promise.resolve({ ok: true, value: undefined } as Result<void>);
    },
    resolveCommit: (_repoDir, ref) => {
      order.push(`resolveCommit:${ref}`);
      return Promise.resolve(ref === PINNED_REF ? PINNED_SHA : null);
    },
    readHeadCommit: (_repoDir) => {
      order.push("readHeadCommit");
      return Promise.resolve(OTHER_SHA);
    },
    checkoutPinnedRef: (_repoDir, _ref, _logDir) => {
      order.push("checkoutPinnedRef");
      return Promise.resolve({ ok: true, value: undefined } as Result<void>);
    },
    describeCheckoutState: (_repoDir) => {
      order.push("describeCheckoutState");
      return Promise.resolve(null);
    },
    readFailureStreak: (_logDir) => {
      order.push("readStreak");
      return Promise.resolve(emptyCheckoutStreak());
    },
    writeFailureStreak: (_logDir, streak) => {
      order.push(`writeStreak:${streak.count}`);
      return Promise.resolve();
    },
    now: () => NOW_SECONDS,
    readEscalationState: (_logDir) => {
      order.push("readEscalationState");
      return Promise.resolve({ escalatedStreak: 0, pending: null });
    },
    writeEscalationState: (_logDir, state) => {
      order.push(`writeEscalationState:${state.escalatedStreak}`);
      return Promise.resolve();
    },
    hostFailureHook: CONFIGURED_HOOK,
    escalate: (_context, _hook) => {
      order.push("escalate");
      return Promise.resolve(HOOK_OK);
    },
    log: (_logDir, message) => {
      order.push(`log:${message}`);
      return Promise.resolve();
    },
    emitEvent: (event) => {
      order.push(`event:${event.action}`);
      return Promise.resolve();
    },
    ...overrides,
  };
}

/** A fixed clock, so the escalation span rule is decided, never raced. */
const NOW_SECONDS = 1_700_000_000;

/**
 * A streak of `count` failures that began long enough ago to escalate.
 *
 * The span matters as much as the count since Issue #1017, so a test that
 * means "a real crash-loop" has to say when it started.
 */
function agedStreak(count: number): CheckoutUpdateStreak {
  return {
    count,
    firstFailureAt: NOW_SECONDS - 3 * 3600,
  };
}

/** A resetToDefaultBranch override that always fails. */
function failingReset(order: string[]) {
  return (_repoDir: string, _branch: string, _logDir: string) => {
    order.push("resetToDefaultBranch");
    return Promise.resolve({
      ok: false,
      error: new Error("git checkout trunk failed (exit code 1)"),
    } as Result<void>);
  };
}

/** Baseline options pointing at a throwaway checkout and log directory. */
const OPTIONS = { repoDir: "/tmp/repo", logDir: "/tmp/logs" };

Deno.test("updateCheckout - a successful update clears the failure streak (Issue #4204)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      readFailureStreak: (_logDir) => Promise.resolve(agedStreak(2)),
    }),
  );

  assertEquals(outcome.ok, true);
  assertEquals(outcome.branch, "trunk");
  assertEquals(outcome.streak, 0);
  assertEquals(order.includes("writeStreak:0"), true);
  assertEquals(order.includes("escalate"), false);
});

Deno.test("updateCheckout - a failure on a development checkout names the collision (Issue #4204)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      resetToDefaultBranch: failingReset(order),
      describeCheckoutState: (_repoDir) =>
        Promise.resolve({ branch: "fix/some-feature", dirtyFiles: 3 }),
    }),
  );

  assertEquals(outcome.ok, false);
  const error = outcome.error ?? "";
  assertStringIncludes(error, "active development tree");
  assertStringIncludes(error, "fix/some-feature");
  assertStringIncludes(error, "3 uncommitted change");
  assertStringIncludes(error, "4204");
  // The enriched detail reaches run_core.log too, not only the return value.
  assert(
    order.some((entry) =>
      entry.startsWith("log:Checkout update failed") &&
      entry.includes("active development tree")
    ),
  );
});

Deno.test("updateCheckout - a clean on-branch failure keeps the plain git error (Issue #4204)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      resetToDefaultBranch: failingReset(order),
      describeCheckoutState: (_repoDir) =>
        Promise.resolve({ branch: "trunk", dirtyFiles: 0 }),
    }),
  );

  assertEquals(outcome.ok, false);
  assertEquals(
    (outcome.error ?? "").includes("active development tree"),
    false,
    "a clean checkout on the default branch is not a dev-tree collision",
  );
});

Deno.test("updateCheckout - the third consecutive failure escalates, once (Issue #4204)", async () => {
  // Streak 2 -> this failure makes 3 -> escalate.
  {
    const order: string[] = [];
    const outcome = await updateCheckout(
      OPTIONS,
      recordingDeps(order, {
        resetToDefaultBranch: failingReset(order),
        readFailureStreak: (_logDir) => Promise.resolve(agedStreak(2)),
      }),
    );
    assertEquals(outcome.ok, false);
    assertEquals(outcome.streak, CHECKOUT_UPDATE_ESCALATION_THRESHOLD);
    assertEquals(outcome.escalated, true);
    assertEquals(order.includes("writeStreak:3"), true);
    assertEquals(order.includes("escalate"), true);
  }

  // First failure (streak 0 -> 1): no escalation yet.
  {
    const order: string[] = [];
    const outcome = await updateCheckout(
      OPTIONS,
      recordingDeps(order, { resetToDefaultBranch: failingReset(order) }),
    );
    assertEquals(outcome.streak, 1);
    assertEquals(outcome.escalated, false);
    assertEquals(order.includes("writeStreak:1"), true);
    assertEquals(order.includes("escalate"), false);
  }

  // Fourth failure (streak 3 -> 4) after a delivered escalation — stay quiet.
  //
  // Issue #1018 changed what proves "already escalated": the streak count no
  // longer does, because an attempt that threw left nothing delivered. The
  // marker recorded on a successful send is what silences the rest of the
  // streak, so this case now states that marker instead of implying it from
  // the count (the retry half is covered in
  // checkout_update_escalation_spool_test.ts).
  {
    const order: string[] = [];
    const outcome = await updateCheckout(
      OPTIONS,
      recordingDeps(order, {
        resetToDefaultBranch: failingReset(order),
        readFailureStreak: (_logDir) => Promise.resolve(agedStreak(3)),
        readEscalationState: (_logDir) =>
          Promise.resolve({
            escalatedStreak: CHECKOUT_UPDATE_ESCALATION_THRESHOLD,
            pending: null,
          }),
      }),
    );
    assertEquals(outcome.streak, 4);
    assertEquals(order.includes("writeStreak:4"), true);
    assertEquals(
      order.includes("escalate"),
      false,
      "one escalation per streak — a crash-loop must not spam the repo",
    );
  }
});

Deno.test("updateCheckout - escalation problems never mask the update failure (Issue #4204)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      resetToDefaultBranch: failingReset(order),
      readFailureStreak: (_logDir) => Promise.resolve(agedStreak(2)),
      escalate: (_context, _hook) => {
        order.push("escalate");
        return Promise.reject(new Error("the hook seam blew up"));
      },
    }),
  );

  assertEquals(outcome.ok, false);
  assertEquals(outcome.escalated, false);
  assertStringIncludes(outcome.error ?? "", "git checkout trunk failed");
  // The escalation failure is logged, best-effort, and never thrown.
  assert(
    order.some((entry) =>
      entry.startsWith("log:") && entry.includes("escalation failed") &&
      entry.includes("the hook seam blew up")
    ),
  );
});

Deno.test("updateCheckout - an unresolvable default branch fails loud and counts a failure", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      resolveDefaultBranch: (_repoDir) =>
        Promise.resolve({
          ok: false,
          error: new Error("refs/remotes/origin/HEAD is unset"),
        } as Result<string>),
    }),
  );

  assertEquals(outcome.ok, false);
  assertEquals(outcome.branch, "");
  assertEquals(order.includes("resetToDefaultBranch"), false);
  assertStringIncludes(
    outcome.error ?? "",
    "cannot resolve the default branch",
  );
  assertStringIncludes(outcome.error ?? "", "--default-branch");
  assertEquals(outcome.streak, 1);
});

Deno.test("updateCheckout - a named branch is used as given and origin/HEAD is not consulted", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    { ...OPTIONS, defaultBranch: "release" },
    recordingDeps(order),
  );

  assertEquals(outcome.ok, true);
  assertEquals(outcome.branch, "release");
  assertEquals(order.includes("resolveDefaultBranch"), false);
});

Deno.test("updateCheckout - the streak file lives under the log directory (Issue #513)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "checkout_update_streak_" });
  try {
    const logDir = `${tmp}/logs`;
    const streakFile = `${logDir}/${CHECKOUT_UPDATE_FAILURE_STREAK_FILE}`;
    const options = { repoDir: `${tmp}/repo`, logDir, defaultBranch: "trunk" };
    // Only the git, GitHub and clock side effects are stubbed: the streak
    // really is read from and written to disk. The clock advances an hour
    // between launches, which is the cadence the escalation was written for.
    let clock = NOW_SECONDS;
    const failing: Partial<CheckoutUpdateDeps> = {
      resetToDefaultBranch: () =>
        Promise.resolve({
          ok: false,
          error: new Error("git fetch origin failed (exit code 128)"),
        } as Result<void>),
      describeCheckoutState: () => Promise.resolve(null),
      hostFailureHook: CONFIGURED_HOOK,
      escalate: () => Promise.resolve(HOOK_OK),
      now: () => clock,
    };

    const first = await updateCheckout(options, failing);
    assertEquals(first.streak, 1);
    assertEquals(
      parseCheckoutStreak(await Deno.readTextFile(streakFile)),
      { count: 1, firstFailureAt: NOW_SECONDS },
    );

    clock = NOW_SECONDS + 3600;
    const second = await updateCheckout(options, failing);
    assertEquals(second.streak, 2);
    // The start is the streak's, not this failure's — every failure in one
    // ongoing condition is measured from the same moment (Issue #1017).
    assertEquals(
      parseCheckoutStreak(await Deno.readTextFile(streakFile)),
      { count: 2, firstFailureAt: NOW_SECONDS },
    );

    clock = NOW_SECONDS + 2 * 3600;
    const third = await updateCheckout(options, failing);
    assertEquals(third.streak, CHECKOUT_UPDATE_ESCALATION_THRESHOLD);
    assertEquals(third.escalated, true);

    // A success resets the count to zero, so the next blip starts over.
    const recovered = await updateCheckout(options, {
      ...failing,
      resetToDefaultBranch: () =>
        Promise.resolve({ ok: true, value: undefined } as Result<void>),
    });
    assertEquals(recovered.ok, true);
    assertEquals(
      parseCheckoutStreak(await Deno.readTextFile(streakFile)),
      emptyCheckoutStreak(),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// A transient host fault is not a crash-loop (Issue #1017)
// ---------------------------------------------------------------------------

const UID_FAILURE =
  "cannot update /Users/nigelleck/src/VibeCoder to origin/main: git fetch " +
  "origin failed (exit code 128): No user exists for uid 501\nfatal: Could " +
  "not read from remote repository.";

Deno.test("diagnoseUpdateFailure - a uid-lookup failure is a host fault, not an access-rights one (Issue #1017)", () => {
  const detail = diagnoseUpdateFailure(UID_FAILURE, "main", null);

  // Names what it actually is, and the uid it could not resolve.
  assertStringIncludes(detail, "directory services");
  assertStringIncludes(detail, "uid 501");
  assertStringIncludes(detail, "clears on its own");
  // And says what it is NOT, because that is where the operator went looking:
  // git's own boilerplate sent them to deploy keys and SSH agents, and there
  // was nothing wrong with either.
  assertStringIncludes(detail, "neither a credentials nor a network fault");
  // The original error survives, so nothing an operator had is taken away.
  assertStringIncludes(detail, "exit code 128");
});

Deno.test("diagnoseUpdateFailure - the uid diagnosis wins over the development-tree one (Issue #1017)", () => {
  // A dirty checkout is not why this failed, so it must not be offered as the
  // explanation - the host could not read the passwd entry either way.
  const detail = diagnoseUpdateFailure(UID_FAILURE, "main", {
    branch: "wip",
    dirtyFiles: 4,
  });
  assertStringIncludes(detail, "directory services");
  assertEquals(detail.includes("active development tree"), false);
});

Deno.test("directoryServicesUid - names the uid, and only for this condition (Issue #1017)", () => {
  assertEquals(directoryServicesUid("No user exists for uid 501"), "501");
  assertEquals(directoryServicesUid("No user exists for uid 1000"), "1000");
  assertEquals(
    directoryServicesUid("Permission denied (publickey)"),
    null,
  );
  assertEquals(directoryServicesUid(""), null);
});

Deno.test("runGitStepWithRetry - retries the uid-lookup failure until it clears (Issue #1017)", async () => {
  const calls: string[][] = [];
  const slept: number[] = [];
  let attempt = 0;
  const attempted = await runGitStepWithRetry(
    ["fetch", "origin"],
    "/tmp/repo",
    {
      run: (args) => {
        calls.push(args);
        attempt++;
        return Promise.resolve(
          attempt < 3
            ? {
              ok: true as const,
              value: {
                code: 128,
                stdout: "",
                stderr: "No user exists for uid 501\n",
              },
            }
            : { ok: true as const, value: { code: 0, stdout: "", stderr: "" } },
        );
      },
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
    },
  );

  assert(attempted.result.ok);
  assertEquals(attempted.result.value.code, 0);
  assertEquals(calls.length, 3, "the step is retried until the host recovers");
  assertEquals(slept, DIRECTORY_SERVICES_RETRY_DELAYS_MS.slice(0, 2));
  // A recovery that nobody can see is indistinguishable from a condition that
  // never happened, and this one is worth knowing recurred.
  assertEquals(attempted.notes.length, 2);
  assertStringIncludes(attempted.notes[0] ?? "", "uid 501");
});

Deno.test("runGitStepWithRetry - every other failure is returned at once (Issue #1017)", async () => {
  const calls: string[][] = [];
  const attempted = await runGitStepWithRetry(
    ["fetch", "origin"],
    "/tmp/repo",
    {
      run: (args) => {
        calls.push(args);
        return Promise.resolve({
          ok: true as const,
          value: {
            code: 128,
            stdout: "",
            stderr: "Permission denied (publickey).",
          },
        });
      },
      sleep: () => Promise.reject(new Error("must not wait")),
    },
  );

  assert(attempted.result.ok);
  assertEquals(attempted.result.value.code, 128);
  assertEquals(calls.length, 1, "a real fault must not be retried");
  assertEquals(attempted.notes, []);
});

Deno.test("runGitStepWithRetry - a condition that never clears gives up, bounded (Issue #1017)", async () => {
  const calls: string[][] = [];
  const slept: number[] = [];
  const attempted = await runGitStepWithRetry(
    ["fetch", "origin"],
    "/tmp/repo",
    {
      run: (args) => {
        calls.push(args);
        return Promise.resolve({
          ok: true as const,
          value: {
            code: 128,
            stdout: "",
            stderr: "No user exists for uid 501",
          },
        });
      },
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
    },
  );

  assert(attempted.result.ok);
  assertEquals(attempted.result.value.code, 128);
  assertEquals(calls.length, DIRECTORY_SERVICES_RETRY_DELAYS_MS.length + 1);
  assertEquals(slept, [...DIRECTORY_SERVICES_RETRY_DELAYS_MS]);
  // No "retrying" line survives a step that kept failing: the failure reports
  // itself, and a retry note beside it would read as though the retry helped.
  assertEquals(attempted.notes, []);
});

Deno.test("resetCheckoutToDefaultBranch - the real update sequence rides the retry (Issue #1017)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "checkout_update_retry_" });
  try {
    const attempts: string[] = [];
    let fetches = 0;
    const reset = await resetCheckoutToDefaultBranch(
      `${tmp}/repo`,
      "main",
      tmp,
      {
        run: (args) => {
          attempts.push(args.join(" "));
          if (args[0] === "fetch" && ++fetches === 1) {
            return Promise.resolve({
              ok: true as const,
              value: {
                code: 128,
                stdout: "",
                stderr:
                  "No user exists for uid 501\nfatal: Could not read from remote repository.",
              },
            });
          }
          return Promise.resolve({
            ok: true as const,
            value: { code: 0, stdout: "", stderr: "" },
          });
        },
        sleep: () => Promise.resolve(),
      },
    );

    // The production sequence, not a helper in isolation: the transient
    // uid-lookup failure is absorbed and the whole update completes, so this
    // run never reaches the failure streak at all.
    assertEquals(reset.ok, true);
    assertEquals(fetches, 2, "the fetch is retried, once");
    assertEquals(attempts.slice(1, 5), [
      "fetch origin",
      "checkout main",
      "reset --hard origin/main",
      "clean -fd",
    ]);

    // Issue #1443 appended the scoped ignored clean, because `-fd` leaves
    // ignored paths standing. Asserted by its own shape rather than by
    // calling the builder, so this cannot agree with a builder that changed.
    const sequence = attempts.slice(1);
    assertEquals(
      sequence.length,
      5,
      "the sequence ends with the ignored clean",
    );
    assert(sequence[4]!.startsWith("clean -ffdx -- "), sequence[4]);
    assertStringIncludes(sequence[4]!, ":(glob)**/node_modules");

    // And the recovery is on the record an operator already reads for this
    // update, rather than being silently absorbed.
    assertStringIncludes(
      await Deno.readTextFile(`${tmp}/pull.log`),
      "could not resolve uid 501",
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("checkoutStreakEscalates - the count alone is not persistence (Issue #1017)", () => {
  const span = CHECKOUT_UPDATE_ESCALATION_MIN_SPAN_SECONDS;

  // The live case: three failures eight seconds apart, one transient glitch.
  assertEquals(
    checkoutStreakEscalates(
      { count: 3, firstFailureAt: NOW_SECONDS - 8 },
      NOW_SECONDS,
    ),
    false,
  );
  // Three across three hours is the crash-loop this escalation was written
  // for, and still fires - so the change cannot be satisfied by never
  // escalating.
  assertEquals(
    checkoutStreakEscalates(
      { count: 3, firstFailureAt: NOW_SECONDS - 3 * 3600 },
      NOW_SECONDS,
    ),
    true,
  );
  // Exactly on the span, and one second under it.
  assertEquals(
    checkoutStreakEscalates(
      { count: 3, firstFailureAt: NOW_SECONDS - span },
      NOW_SECONDS,
    ),
    true,
  );
  assertEquals(
    checkoutStreakEscalates(
      { count: 3, firstFailureAt: NOW_SECONDS - span + 1 },
      NOW_SECONDS,
    ),
    false,
  );
  // The count still has to be met, however long the span.
  assertEquals(
    checkoutStreakEscalates(
      { count: 2, firstFailureAt: NOW_SECONDS - 86_400 },
      NOW_SECONDS,
    ),
    false,
  );
  // An unknown start does not veto: silencing a host running stale code is
  // the worse of the two errors.
  assertEquals(
    checkoutStreakEscalates({ count: 3, firstFailureAt: 0 }, NOW_SECONDS),
    true,
  );
});

Deno.test("parseCheckoutStreak - reads the pre-#1017 file without crashing (Issue #1017)", () => {
  // The format every worker wrote before this change. A launcher that died
  // parsing its own state file would be worse than the bug it was fixing.
  assertEquals(parseCheckoutStreak("3\n"), { count: 3, firstFailureAt: 0 });
  assertEquals(parseCheckoutStreak("0\n"), emptyCheckoutStreak());
  // The current format, round-tripped.
  assertEquals(
    parseCheckoutStreak(JSON.stringify({ count: 2, firstFailureAt: 99 })),
    { count: 2, firstFailureAt: 99 },
  );
  // Anything that stops the file meaning what it says reads as no streak.
  for (const rubbish of ["", "   ", "not a number", "[1,2]", "{}", "null"]) {
    assertEquals(parseCheckoutStreak(rubbish), emptyCheckoutStreak());
  }
  // A negative or nonsense start is not a start.
  assertEquals(
    parseCheckoutStreak(JSON.stringify({ count: 4, firstFailureAt: -7 })),
    { count: 4, firstFailureAt: 0 },
  );
});

Deno.test("updateCheckout - three failures inside a minute do not escalate (Issue #1017)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "checkout_update_burst_" });
  try {
    const logDir = `${tmp}/logs`;
    const options = { repoDir: `${tmp}/repo`, logDir, defaultBranch: "main" };
    const escalations: number[] = [];
    // The observed burst: 09:47:44, 09:47:48, 09:47:52.
    const stamps = [NOW_SECONDS, NOW_SECONDS + 4, NOW_SECONDS + 8];
    let run = 0;
    const failing: Partial<CheckoutUpdateDeps> = {
      resetToDefaultBranch: () =>
        Promise.resolve({
          ok: false,
          error: new Error(
            "git fetch origin failed (exit code 128): No user exists for uid 501",
          ),
        } as Result<void>),
      describeCheckoutState: () => Promise.resolve(null),
      hostFailureHook: CONFIGURED_HOOK,
      escalate: (context) => {
        escalations.push(context.streak);
        return Promise.resolve(HOOK_OK);
      },
      now: () => stamps[run++] ?? NOW_SECONDS,
    };

    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      outcomes.push(await updateCheckout(options, failing));
    }

    assertEquals(outcomes.map((outcome) => outcome.streak), [1, 2, 3]);
    assertEquals(
      escalations,
      [],
      "a streak exhausted faster than the condition can clear is not persistence",
    );
    // The diagnosis still reaches the log, so the condition is not silent -
    // it is simply not escalated.
    assertStringIncludes(outcomes[2]?.error ?? "", "directory services");
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("diagnoseUpdateFailure - enriches only an actual development tree", () => {
  const bare = "git checkout trunk failed (exit code 1)";
  assertEquals(diagnoseUpdateFailure(bare, "trunk", null), bare);
  assertEquals(
    diagnoseUpdateFailure(bare, "trunk", { branch: "trunk", dirtyFiles: 0 }),
    bare,
  );
  assertStringIncludes(
    diagnoseUpdateFailure(bare, "trunk", { branch: "trunk", dirtyFiles: 2 }),
    "active development tree",
  );
  assertStringIncludes(
    diagnoseUpdateFailure(bare, "trunk", { branch: "wip", dirtyFiles: 0 }),
    "active development tree",
  );
});

// ============================================================================
// The opt-out is named where it matters (Issue #735)
// ============================================================================

Deno.test("checkoutOverwriteNotice - names the opt-out only when the checkout changed (Issue #735)", () => {
  const repoDir = "/tmp/repo";
  const unchanged = checkoutOverwriteNotice(
    repoDir,
    { head: OTHER_SHA, dirtyFiles: 0 },
    { head: OTHER_SHA, dirtyFiles: 0 },
  );
  assertEquals(unchanged, "", "an update that overwrote nothing says nothing");

  const moved = checkoutOverwriteNotice(
    repoDir,
    { head: OTHER_SHA, dirtyFiles: 0 },
    { head: PINNED_SHA, dirtyFiles: 0 },
  );
  assertStringIncludes(moved, repoDir);
  assertStringIncludes(moved, SKIP_CHECKOUT_UPDATE_ENV);

  const discarded = checkoutOverwriteNotice(
    repoDir,
    { head: OTHER_SHA, dirtyFiles: 3 },
    { head: OTHER_SHA, dirtyFiles: 0 },
  );
  assertStringIncludes(discarded, "3 uncommitted change(s) discarded");
  assertStringIncludes(discarded, SKIP_CHECKOUT_UPDATE_ENV);

  // Unreadable state is never guessed at: no state, no claim.
  assertEquals(
    checkoutOverwriteNotice(
      repoDir,
      { head: null, dirtyFiles: null },
      { head: PINNED_SHA, dirtyFiles: 0 },
    ),
    "",
  );
  // Work that appeared during the update is not work the update discarded.
  assertEquals(
    checkoutOverwriteNotice(
      repoDir,
      { head: OTHER_SHA, dirtyFiles: 0 },
      { head: OTHER_SHA, dirtyFiles: 2 },
    ),
    "",
  );
});

Deno.test("updateCheckout - an update that moved the checkout logs the opt-out (Issue #735)", async () => {
  const order: string[] = [];
  // Two reads: the snapshot before the update, and the one after it.
  const heads = [OTHER_SHA, PINNED_SHA];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      readHeadCommit: (_repoDir) => {
        order.push("readHeadCommit");
        return Promise.resolve(heads.shift() ?? PINNED_SHA);
      },
      describeCheckoutState: (_repoDir) =>
        Promise.resolve({ branch: "trunk", dirtyFiles: 0 }),
    }),
  );

  assertEquals(outcome.ok, true);
  assertStringIncludes(outcome.overwriteNotice, SKIP_CHECKOUT_UPDATE_ENV);
  assert(
    order.some((entry) =>
      entry.startsWith("log:") && entry.includes(SKIP_CHECKOUT_UPDATE_ENV)
    ),
    "the hint must reach run_core.log, not only the command's message",
  );
});

Deno.test("updateCheckout - an update that changed nothing keeps quiet (Issue #735)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    OPTIONS,
    recordingDeps(order, {
      describeCheckoutState: (_repoDir) =>
        Promise.resolve({ branch: "trunk", dirtyFiles: 0 }),
    }),
  );

  assertEquals(outcome.ok, true);
  assertEquals(outcome.overwriteNotice, "");
  assertEquals(
    order.some((entry) => entry.includes(SKIP_CHECKOUT_UPDATE_ENV)),
    false,
  );
});

Deno.test("parseOriginRepo - reads owner/repo from SSH and HTTPS origins", () => {
  assertEquals(
    parseOriginRepo("git@github.com:stSoftwareAU/VibeCoder.git"),
    "stSoftwareAU/VibeCoder",
  );
  assertEquals(
    parseOriginRepo("https://github.com/stSoftwareAU/VibeCoder"),
    "stSoftwareAU/VibeCoder",
  );
  assertEquals(parseOriginRepo("https://example.com/not/github"), null);
});

// ============================================================================
// Frozen mode — hold the checkout at the pinned ref (Issue #624, part of #583)
// ============================================================================

/** Options for a frozen host pinned to {@link PINNED_REF}. */
const FROZEN_OPTIONS = {
  ...OPTIONS,
  updateMode: "frozen" as const,
  pinnedRef: PINNED_REF,
};

Deno.test("updateCheckout - frozen holds the checkout at the pinned ref and never resets to origin (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(FROZEN_OPTIONS, recordingDeps(order));

  assertEquals(outcome.ok, true);
  assertEquals(outcome.mode, "frozen");
  assertEquals(outcome.ref, PINNED_REF);
  assertEquals(outcome.branch, "");
  // Fetch first — a tag pushed since the last launch must resolve — then the
  // pin. The default branch is neither resolved nor reset to.
  assertEquals(order.includes("fetchOrigin"), true);
  assertEquals(order.includes("checkoutPinnedRef"), true);
  assertEquals(order.includes("resetToDefaultBranch"), false);
  assertEquals(order.includes("resolveDefaultBranch"), false);
  assert(
    order.indexOf("fetchOrigin") < order.indexOf("checkoutPinnedRef"),
    "the fetch must precede the checkout of the pin",
  );
});

Deno.test("updateCheckout - frozen logs the skipped update with its mode and ref (Issue #624)", async () => {
  const order: string[] = [];
  await updateCheckout(FROZEN_OPTIONS, recordingDeps(order));

  assertEquals(
    order.includes(
      `log:Checkout update skipped: update_mode=frozen, pinned to ${PINNED_REF}`,
    ),
    true,
    "the skip must be stated in run_core.log, never silent",
  );
});

Deno.test("updateCheckout - frozen accepts a commit SHA as the pin (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    { ...OPTIONS, updateMode: "frozen", pinnedRef: PINNED_SHA },
    recordingDeps(order, {
      resolveCommit: (_repoDir, ref) => {
        order.push(`resolveCommit:${ref}`);
        return Promise.resolve(ref === PINNED_SHA ? PINNED_SHA : null);
      },
    }),
  );

  assertEquals(outcome.ok, true);
  assertEquals(outcome.ref, PINNED_SHA);
  assertEquals(order.includes("checkoutPinnedRef"), true);
  assert(
    order.includes(
      `log:Checkout update skipped: update_mode=frozen, pinned to ${PINNED_SHA}`,
    ),
  );
});

Deno.test("updateCheckout - frozen does no git write when HEAD is already the pin (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    FROZEN_OPTIONS,
    recordingDeps(order, {
      readHeadCommit: (_repoDir) => {
        order.push("readHeadCommit");
        return Promise.resolve(PINNED_SHA);
      },
    }),
  );

  assertEquals(outcome.ok, true);
  assertEquals(order.includes("checkoutPinnedRef"), false, "no checkout");
  assertEquals(order.includes("fetchOrigin"), false, "not even a fetch");
  // Still stated: a no-op launch says which ref the host is holding at.
  assertEquals(
    order.includes(
      `log:Checkout update skipped: update_mode=frozen, pinned to ${PINNED_REF}`,
    ),
    true,
  );
});

Deno.test("updateCheckout - frozen fails loud on a pinned ref that does not resolve (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    { ...OPTIONS, updateMode: "frozen", pinnedRef: "v9.9.9-typo" },
    recordingDeps(order, {
      resolveCommit: (_repoDir, ref) => {
        order.push(`resolveCommit:${ref}`);
        return Promise.resolve(null);
      },
    }),
  );

  assertEquals(outcome.ok, false);
  const error = outcome.error ?? "";
  assertStringIncludes(error, "v9.9.9-typo");
  assertStringIncludes(error, "pinned_ref");
  assertStringIncludes(error, ".config.json");
  assertEquals(order.includes("checkoutPinnedRef"), false);
  assertEquals(outcome.streak, 1, "a bad pin counts towards the crash-loop");
});

Deno.test("updateCheckout - frozen escalates a pin that keeps failing to resolve (Issue #624)", async () => {
  const order: string[] = [];
  const deps = recordingDeps(order, {
    resolveCommit: (_repoDir, _ref) => Promise.resolve(null),
    readFailureStreak: (_logDir) =>
      Promise.resolve(agedStreak(CHECKOUT_UPDATE_ESCALATION_THRESHOLD - 1)),
  });

  const outcome = await updateCheckout(FROZEN_OPTIONS, deps);

  assertEquals(outcome.ok, false);
  assertEquals(outcome.streak, CHECKOUT_UPDATE_ESCALATION_THRESHOLD);
  assertEquals(outcome.escalated, true);
  assertEquals(order.includes("escalate"), true);
});

Deno.test("updateCheckout - frozen with no pinned ref fails loud naming the field (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    { ...OPTIONS, updateMode: "frozen" },
    recordingDeps(order),
  );

  assertEquals(outcome.ok, false);
  assertStringIncludes(outcome.error ?? "", "pinned_ref");
  assertEquals(order.includes("checkoutPinnedRef"), false);
  assert(
    order.some((entry) =>
      entry.startsWith("log:Checkout update skipped: update_mode=frozen")
    ),
    "even a mis-configured frozen host says what it did",
  );
});

Deno.test("updateCheckout - frozen still pins when the fetch fails but the ref resolves locally (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    FROZEN_OPTIONS,
    recordingDeps(order, {
      fetchOrigin: (_repoDir, _logDir) => {
        order.push("fetchOrigin");
        return Promise.resolve({
          ok: false,
          error: new Error("git fetch origin failed (exit code 128)"),
        } as Result<void>);
      },
    }),
  );

  assertEquals(outcome.ok, true, "an offline host still runs its pinned code");
  assertEquals(order.includes("checkoutPinnedRef"), true);
  assert(
    order.some((entry) =>
      entry.startsWith("log:Fetch failed while holding") &&
      entry.includes(PINNED_REF)
    ),
    "the fetch failure is said out loud, not swallowed",
  );
});

Deno.test("updateCheckout - frozen fails loud when the fetch fails and the ref is unknown locally (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(
    FROZEN_OPTIONS,
    recordingDeps(order, {
      resolveCommit: (_repoDir, _ref) => Promise.resolve(null),
      fetchOrigin: (_repoDir, _logDir) =>
        Promise.resolve({
          ok: false,
          error: new Error("git fetch origin failed (exit code 128)"),
        } as Result<void>),
    }),
  );

  assertEquals(outcome.ok, false);
  assertStringIncludes(outcome.error ?? "", PINNED_REF);
  assertEquals(order.includes("checkoutPinnedRef"), false);
});

Deno.test("updateCheckout - an absent update mode is dynamic and unchanged (Issue #624)", async () => {
  const order: string[] = [];
  const outcome = await updateCheckout(OPTIONS, recordingDeps(order));

  assertEquals(outcome.ok, true);
  assertEquals(outcome.mode, "dynamic");
  assertEquals(outcome.ref, "");
  assertEquals(outcome.branch, "trunk");
  assertEquals(order.includes("resetToDefaultBranch"), true);
  assertEquals(order.includes("checkoutPinnedRef"), false);
  assertEquals(order.includes("fetchOrigin"), false);
  assert(order.includes(`log:Updating ${OPTIONS.repoDir} to origin/trunk`));
});

Deno.test("resetCheckoutToDefaultBranch - a tokenised remote URL never reaches pull.log (Issue #1258)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "checkout_update_redact_" });
  const token = `ghs_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
  try {
    const reset = await resetCheckoutToDefaultBranch(
      `${tmp}/repo`,
      "main",
      tmp,
      {
        run: (args) => {
          if (args[0] !== "fetch") {
            return Promise.resolve({
              ok: true as const,
              value: { code: 0, stdout: "", stderr: "" },
            });
          }
          // git's canonical carrier for the credential: the remote URL echoed
          // back inside its own error text.
          return Promise.resolve({
            ok: true as const,
            value: {
              code: 0,
              stdout: "",
              stderr:
                `remote: Repository not found.\nfatal: could not read from ` +
                `https://x-access-token:${token}@github.com/owner/repo.git\n`,
            },
          });
        },
        sleep: () => Promise.resolve(),
      },
    );

    assertEquals(reset.ok, true);
    const pullLog = await Deno.readTextFile(`${tmp}/pull.log`);
    assertEquals(
      pullLog.includes(token),
      false,
      "the token must not survive into pull.log",
    );
    assertStringIncludes(pullLog, "***REDACTED***");
    // The diagnostic itself is preserved — only the credential is masked.
    assertStringIncludes(pullLog, "remote: Repository not found.");
    assertStringIncludes(pullLog, "github.com/owner/repo.git");
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// The host_failure payload the crash-loop now reports (Issue #2110)
// ---------------------------------------------------------------------------

/** The streak start these payload tests measure from. */
const STREAK_STARTED_AT = 1_700_000_000;

/** A crash-loop as the update hands it to the hook. */
function escalationContext(
  overrides: Partial<CheckoutUpdateEscalationContext> = {},
): CheckoutUpdateEscalationContext {
  return {
    repoDir: "/srv/VibeCoder",
    logDir: "/srv/logs",
    streak: 3,
    streakStartedAt: STREAK_STARTED_AT,
    attempt: 2,
    error: "cannot update /srv/VibeCoder to origin/main: git fetch origin " +
      "failed (exit code 128): Could not resolve hostname github.com",
    checkout: { branch: "fix/local", dirtyFiles: 4 },
    ...overrides,
  };
}

Deno.test("buildCheckoutHostFailurePayload - names the condition, the streak and the attempt (Issue #2110)", () => {
  const payload = buildCheckoutHostFailurePayload(
    escalationContext(),
    "grq-23",
  );

  assertEquals(payload.host, "grq-23");
  assertEquals(payload.condition, "checkout_update");
  assertEquals(payload.phase, "checkout_update");
  assertEquals(payload.consecutiveFailures, 3);
  assertEquals(
    payload.streakStartedAt,
    new Date(STREAK_STARTED_AT * 1000).toISOString(),
  );
  // One report per streak: a retry is a further attempt, not a further
  // delivery, which is what `attempt` says and `delivery` does not.
  assertEquals(payload.delivery, { kind: "first", count: 1 });
  assertEquals(payload.attempt, 2);
  assertEquals(payload.checkout, { branch: "fix/local", dirtyFiles: 4 });
  assertStringIncludes(payload.detail ?? "", "Could not resolve hostname");
  assertEquals(
    payload.lastExitStatus,
    128,
    "the git step's own exit status reaches the hook",
  );
});

Deno.test("buildCheckoutHostFailurePayload - omits what the host could not observe (Issue #2110)", () => {
  const payload = buildCheckoutHostFailurePayload(
    escalationContext({
      checkout: null,
      error: "cannot resolve the default branch of /srv/VibeCoder: no " +
        "origin/HEAD (pass --default-branch to name it)",
    }),
    "grq-23",
  );

  assertEquals(
    payload.lastExitStatus,
    undefined,
    "a failure with no observed exit status never invents one",
  );
  assertEquals(payload.checkout, undefined);
});

Deno.test("buildCheckoutHostFailurePayload - redacts a tokenised remote before the hook sees it (Issue #1258)", () => {
  // Split so the fixture is not itself a credential a scanner must flag.
  const token = `ghs_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
  const payload = buildCheckoutHostFailurePayload(
    escalationContext({
      error: "git fetch origin failed (exit code 128): could not read " +
        `https://x-access-token:${token}@github.com/owner/repo.git`,
    }),
    "grq-23",
  );

  assertEquals(
    (payload.detail ?? "").includes(token),
    false,
    "a hook the operator wrote never receives the token git leaked",
  );
});

Deno.test("buildCheckoutHostFailurePayload - an unknown streak start falls back to now (Issue #2110)", () => {
  const fixedMs = Date.UTC(2026, 0, 2, 3, 4, 5);
  const payload = buildCheckoutHostFailurePayload(
    escalationContext({ streakStartedAt: 0 }),
    "grq-23",
    () => fixedMs,
  );

  assertEquals(payload.streakStartedAt, new Date(fixedMs).toISOString());
});

Deno.test("gitStepExitStatus - reads git's own status, and only a real one (Issue #2110)", () => {
  assertEquals(
    gitStepExitStatus("git clean -fd failed (exit code 1): permission denied"),
    1,
  );
  assertEquals(gitStepExitStatus("git fetch failed (exit code 128)"), 128);
  assertEquals(
    gitStepExitStatus("pinned_ref v9.9.9 does not resolve"),
    undefined,
  );
  assertEquals(gitStepExitStatus("exit code 3"), undefined);
});

Deno.test("createDefaultCheckoutUpdateDeps - a caller that names no hook escalates nowhere (Issue #2110)", () => {
  // The documented default. A caller that knows nothing about this host's
  // `callbacks` block must escalate nowhere and say so locally, never guess a
  // path and invoke it.
  assertEquals(createDefaultCheckoutUpdateDeps().hostFailureHook, {
    kind: "none",
  });

  const configured = createDefaultCheckoutUpdateDeps(CONFIGURED_HOOK);
  assertEquals(configured.hostFailureHook, CONFIGURED_HOOK);
});

Deno.test("invokeCheckoutUpdateFailureHook - a hook that cannot be spawned comes back non-ok, never thrown (Issue #2110)", async () => {
  // The production `escalate` seam. Its whole contract is that the transport
  // failure the caller has to retry arrives as a *status*: a hook path that
  // does not exist must not throw out of the update, or the checkout failure
  // it is reporting would be masked by the reporting of it.
  const invocation = await invokeCheckoutUpdateFailureHook({
    repoDir: "/tmp/checkout",
    logDir: "/tmp/logs",
    streak: 3,
    streakStartedAt: 1_600_000_000,
    error: "git fetch origin failed (exit code 128)",
    checkout: null,
    attempt: 1,
  }, {
    path: `${Deno.makeTempDirSync()}/no-such-host-failure-hook.sh`,
    timeoutSeconds: 5,
  });

  assertEquals(invocation.event, "host_failure");
  assert(
    invocation.status !== "ok",
    "an unspawnable hook never reports delivery",
  );
});

Deno.test("invokeCheckoutUpdateFailureHook - a hook that takes delivery reports ok (Issue #2110)", async () => {
  const dir = await Deno.makeTempDir();
  const hook = `${dir}/host-failure.sh`;
  await writeExecutableScript(hook, "#!/bin/sh\nexit 0\n");

  const invocation = await invokeCheckoutUpdateFailureHook({
    repoDir: "/tmp/checkout",
    logDir: "/tmp/logs",
    streak: 3,
    streakStartedAt: 1_600_000_000,
    error: "git fetch origin failed (exit code 128)",
    checkout: { branch: "Develop", dirtyFiles: 0 },
    attempt: 2,
  }, { path: hook, timeoutSeconds: 10 });

  assertEquals(invocation.status, "ok");
  assertEquals(invocation.exitCode, 0);
  await Deno.remove(dir, { recursive: true });
});
