/**
 * Tests for the durable per-repository fast-failure tracker (Issue #1950).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import {
  backedOffRepos,
  clearRepoFastFailures,
  createFleetDiagnosticCache,
  DEFAULT_FAST_FAILURE_SECONDS,
  diagnosticErrorLine,
  type FleetDiagnosticCache,
  type FleetReleaseRef,
  formatRepoFastFailureSummary,
  isFastFailure,
  loadRepoFastFailureStates,
  lookupFleetDiagnosticBackOffs,
  ownersOfRepos,
  readRepoFastFailureFile,
  recordRepoFastFailure,
  recordRepoFastFailureDiagnostic,
  refreshRepoFastFailureBackOffs,
  repoFastFailurePath,
  resolveRepoFastFailurePolicy,
} from "../lib/repo_fast_failure_tracker.ts";
import { formatRepoFastFailureMarker } from "../lib/repo_fast_failure_issue.ts";
import { isRepoLevelBranchRejection } from "../lib/milestone_branch_rejection.ts";
import {
  detectFailureCategory,
  SECURITY_FIX_GATE_MARKER,
} from "../lib/failure_diagnosis.ts";
import { isSetupFault } from "../lib/coding_failure_ladder.ts";
import { detectHostFault } from "../lib/host_fault.ts";
import { inFlightParkReason } from "../lib/heavy_build_gate.ts";

const HOST = "test-host";
const REPO = "stSoftwareAU/example";

/**
 * PEM header pieces for the synthetic private-key fixture below.
 *
 * Assembled at run time rather than written as one literal so no commit in
 * this repository ever carries a contiguous private-key-shaped string for the
 * secret scanners to flag. The fixture is not a real key.
 */
const PEM_DASHES = "-".repeat(5);
const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");

/** A fixed clock so nothing in these tests depends on wall time. */
function clockAt(seconds: number): () => number {
  return () => seconds;
}

async function withWorkDir(
  fn: (workDir: string) => Promise<void>,
): Promise<void> {
  const workDir = await Deno.makeTempDir({ prefix: "fast-failure-" });
  try {
    await fn(workDir);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

/** Record one fast failure at `at`, returning the repository's new state. */
async function record(
  workDir: string,
  at: number,
  overrides: { repo?: string; phase?: string; message?: string } = {},
) {
  const result = await recordRepoFastFailure({
    workDir,
    hostname: HOST,
    nowSeconds: clockAt(at),
    repo: overrides.repo ?? REPO,
    failure: {
      phase: overrides.phase ?? "setup",
      message: overrides.message ?? "bootstrap failed\nquality.sh: not found",
      issueNumber: 7,
      elapsedSeconds: 12,
    },
  });
  assert(result.ok, `record failed: ${result.ok ? "" : result.error.message}`);
  return result.value;
}

Deno.test("isFastFailure - a sub-threshold failure counts", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure({ category: "internal_error", elapsedSeconds: 30 }, policy),
    true,
  );
});

Deno.test("isFastFailure - a long agent failure does not count", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure({ category: "internal_error", elapsedSeconds: 3300 }, policy),
    false,
  );
});

Deno.test("isFastFailure - zero_output counts however long it took", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure({ category: "zero_output", elapsedSeconds: 2000 }, policy),
    true,
  );
});

Deno.test("isFastFailure - host-wide causes never back off a repository", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure({ category: "rate_limit", elapsedSeconds: 3 }, policy),
    false,
  );
  assertEquals(
    isFastFailure({ category: "scheduled_release", elapsedSeconds: 3 }, policy),
    false,
  );
});

Deno.test("isFastFailure - an unknown elapsed time is not a fast failure", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(isFastFailure({ category: "internal_error" }, policy), false);
});

Deno.test("isFastFailure - a setup fault counts whatever the category or clock (Issue #2954)", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure(
      { category: "unknown", elapsedSeconds: 3600, setupFault: true },
      policy,
    ),
    true,
  );
  assertEquals(
    isFastFailure({ category: "unknown", elapsedSeconds: 3600 }, policy),
    false,
  );
});

Deno.test("isFastFailure - a setup fault never overrides a host-wide cause (Issue #2954)", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure(
      { category: "rate_limit", elapsedSeconds: 3, setupFault: true },
      policy,
    ),
    false,
  );
  assertEquals(
    isFastFailure(
      { category: "scheduled_release", elapsedSeconds: 3, setupFault: true },
      policy,
    ),
    false,
  );
});

/**
 * The tally comment on Issue #4388. The fleet recorded a host-disk stop,
 * 182 seconds into execute, as a fast failure of this repository.
 */
const HOST_DISK_FLOOR_MESSAGE =
  "Claude execution failed: manager call failed after 2 attempt(s): " +
  "host disk below its floor — host (estimated from the launcher's reading " +
  "1 min ago) 41.4 GB free (9.0%) of 460.4 GB, floor 46.0 GB — below the " +
  "floor; a repository build or test would grow host disk further, so it " +
  "waits until the host recovers (Issue #3178)";

Deno.test("isFastFailure - a host-disk stop is not a repository fast failure (Issue #4388)", () => {
  const policy = resolveRepoFastFailurePolicy();
  const candidate = {
    category: "internal_error" as const,
    elapsedSeconds: 182,
    message: HOST_DISK_FLOOR_MESSAGE,
    setupFault: isSetupFault({
      phase: "execute",
      reason: HOST_DISK_FLOOR_MESSAGE,
      category: "internal_error",
    }),
  };
  // The issue is not blamed (a host fault), and the repository is not
  // backed off. Those two decisions must not collapse into one.
  assertEquals(candidate.setupFault, true);
  assertEquals(
    detectHostFault(HOST_DISK_FLOOR_MESSAGE, "internal_error"),
    "disk-full",
  );
  assertEquals(isFastFailure(candidate, policy), false);
  assertEquals(
    isFastFailure(
      { ...candidate, elapsedSeconds: 10, setupFault: false },
      policy,
    ),
    false,
  );
  assertEquals(
    isFastFailure(
      { ...candidate, category: "zero_output", elapsedSeconds: 10 },
      policy,
    ),
    false,
  );
});

const HOST_DISK_PARK_MESSAGE =
  "host disk below its floor — host (estimated from the launcher's reading 0 min ago) " +
  "44.0 GB free (9.6%) of 460.4 GB, floor 46.0 GB — below the floor — ephemeral " +
  "cargo root refresh in progress\n\n### Diagnostics\n- Elapsed: 2224s\n- Clarity: assessed as clear";

Deno.test("isFastFailure - an execute-phase host_disk park is not a repository fast failure (Issue #5237)", () => {
  const policy = resolveRepoFastFailurePolicy();
  const message = HOST_DISK_PARK_MESSAGE;
  const candidate = {
    category: "host_disk" as const,
    elapsedSeconds: 2224,
    message,
    setupFault: isSetupFault({
      phase: "execute",
      reason: message,
      category: "host_disk",
    }),
  };
  // Positive control: the setup-fault route is the one being reached.
  assertEquals(candidate.setupFault, true);
  assertEquals(isFastFailure(candidate, policy), false);
  assertEquals(
    isFastFailure({ ...candidate, elapsedSeconds: 10 }, policy),
    false,
  );
  // The category alone decides, with no message to inspect.
  assertEquals(
    isFastFailure({ ...candidate, message: undefined }, policy),
    false,
  );
  // Control: only host_disk is exempted.
  assertEquals(
    isFastFailure(
      {
        ...candidate,
        category: "clone_corrupt",
        setupFault: isSetupFault({
          phase: "execute",
          reason: message,
          category: "clone_corrupt",
        }),
      },
      policy,
    ),
    true,
  );
});

Deno.test("isFastFailure - the cargo-budget parks in Discovery #2422 do not back off the repository", () => {
  const policy = resolveRepoFastFailurePolicy();
  for (
    const [elapsedSeconds, free, shortfall] of [
      [79, "58.2", "12.9"],
      [522, "64.3", "6.8"],
    ] as const
  ) {
    const deferral = `ephemeral cargo root over budget (${free} GB free, ` +
      `floor 46.0 GB + headroom 25.0 GB) — pruned 0.0 GB of idle target ` +
      `dirs and ${shortfall} GB is still short, so cargo builds wait for CI ` +
      `(Issue #3178 budget; Issue #4326 skip)`;
    const message = "Claude execution failed: manager call failed after 2 " +
      `attempt(s): ${inFlightParkReason(deferral)}`;
    assertEquals(
      isFastFailure({
        category: "internal_error",
        elapsedSeconds,
        message,
        setupFault: true,
      }, policy),
      false,
    );
  }
});

Deno.test("isFastFailure - a security-fix gate that quotes the disk floor stays the issue's failure (Issue #4388)", () => {
  const policy = resolveRepoFastFailurePolicy();
  const message = `${SECURITY_FIX_GATE_MARKER}: ${HOST_DISK_FLOOR_MESSAGE}`;
  assertEquals(detectHostFault(message, "internal_error"), null);
  assertEquals(
    isFastFailure(
      {
        category: "security_fix_gate",
        elapsedSeconds: 10,
        message,
        setupFault: false,
      },
      policy,
    ),
    true,
  );
});

Deno.test("isFastFailure - a setup fault with no elapsed time still counts (Issue #2954)", () => {
  const policy = resolveRepoFastFailurePolicy();
  assertEquals(
    isFastFailure({ category: "unknown", setupFault: true }, policy),
    true,
  );
});

Deno.test("isFastFailure - honours a configured fast_failure_seconds", () => {
  const policy = resolveRepoFastFailurePolicy({ fastFailureSeconds: 300 });
  assertEquals(
    isFastFailure({ category: "internal_error", elapsedSeconds: 120 }, policy),
    true,
  );
});

Deno.test("resolveRepoFastFailurePolicy - guards invalid operator values", () => {
  const policy = resolveRepoFastFailurePolicy({
    fastFailureSeconds: -1,
    threshold: 0,
    windowHours: Number.NaN,
  });
  assertEquals(policy.fastFailureSeconds, DEFAULT_FAST_FAILURE_SECONDS);
  assertEquals(policy.threshold, 3);
  assertEquals(policy.windowSeconds, 24 * 3600);
});

Deno.test("diagnosticErrorLine - keeps the last non-empty line", () => {
  assertEquals(
    diagnosticErrorLine("starting\n\ndeno: command not found\n\n"),
    "deno: command not found",
  );
});

Deno.test("diagnosticErrorLine - a multi-line secret is redacted even though one line is kept", () => {
  const message = [
    "cloning the repo",
    `${PEM_DASHES}BEGIN RSA ${PEM_LABEL}${PEM_DASHES}`,
    "MIIEowIBAAKCAQEAx7Vn9kCk3nR2yQ1sWq8pLd4fThisIsNotARealKeyAtAll==",
    `${PEM_DASHES}END RSA ${PEM_LABEL}${PEM_DASHES}`,
  ].join("\n");
  const line = diagnosticErrorLine(message);
  // The BEGIN marker is on a line the selection drops, so the rule only
  // fires when the whole message is redacted first (Issue #1257).
  assert(!line.includes("PRIVATE KEY"), `leaked: ${line}`);
});

Deno.test("diagnosticErrorLine - bounds a very long line", () => {
  const line = "x".repeat(5000);
  assert(diagnosticErrorLine(line).length <= 400);
});

Deno.test("diagnosticErrorLine - Git checkout's Aborting trailer preserves its cause", async () => {
  await withWorkDir(async (workDir) => {
    const repo = `${workDir}/repo`;
    await Deno.mkdir(repo);
    const runGit = async (args: string[]) => {
      const result = await new Deno.Command("git", {
        args: [...NO_HOST_HOOKS_ARGS, ...args],
        cwd: repo,
        env: NO_HOST_GIT_CONFIG,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    };

    await runGit(["init", "-b", "main"]);
    await runGit(["config", "user.name", "Test"]);
    await runGit(["config", "user.email", "test@example.invalid"]);
    await Deno.writeTextFile(`${repo}/tracked.txt`, "base\n");
    await runGit(["add", "tracked.txt"]);
    await runGit(["commit", "-m", "initial"]);
    await runGit(["checkout", "-b", "other"]);
    await Deno.writeTextFile(`${repo}/tracked.txt`, "other\n");
    await runGit(["commit", "-am", "other"]);
    await runGit(["checkout", "main"]);
    await Deno.writeTextFile(`${repo}/tracked.txt`, "local edit\n");

    const refusal = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, "checkout", "-B", "feature", "other"],
      env: NO_HOST_GIT_CONFIG,
      cwd: repo,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(refusal.code, 1);
    const stderr = new TextDecoder().decode(refusal.stderr);
    assertStringIncludes(stderr, "Your local changes");
    assertStringIncludes(stderr, "Aborting");

    const detail = diagnosticErrorLine(stderr);
    assertStringIncludes(detail, "Your local changes");
    assertEquals(
      detail.includes("Aborting"),
      false,
      "the generic trailer is not diagnostic",
    );
  });
});

Deno.test("diagnosticErrorLine - a checkout refused over untracked files keeps its cause", async () => {
  await withWorkDir(async (workDir) => {
    const repo = `${workDir}/repo`;
    await Deno.mkdir(repo);
    const runGit = async (args: string[], expectedCode = 0) => {
      const result = await new Deno.Command("git", {
        args: [...NO_HOST_HOOKS_ARGS, ...args],
        cwd: repo,
        env: NO_HOST_GIT_CONFIG,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stderr = new TextDecoder().decode(result.stderr);
      assertEquals(result.code, expectedCode, stderr);
      return stderr;
    };

    await runGit(["init", "-b", "main"]);
    await runGit(["config", "user.name", "Test"]);
    await runGit(["config", "user.email", "test@example.invalid"]);
    await Deno.writeTextFile(`${repo}/base.txt`, "base\n");
    await runGit(["add", "base.txt"]);
    await runGit(["commit", "-m", "initial"]);
    await runGit(["checkout", "-b", "other"]);
    await Deno.writeTextFile(`${repo}/newfile.txt`, "other\n");
    await runGit(["add", "newfile.txt"]);
    await runGit(["commit", "-m", "other"]);
    await runGit(["checkout", "main"]);
    await Deno.writeTextFile(`${repo}/newfile.txt`, "untracked\n");

    const stderr = await runGit(["checkout", "-B", "feature", "other"], 1);
    assertStringIncludes(stderr, "untracked working tree files would be");
    assertStringIncludes(stderr, "Please move or remove them");
    assertStringIncludes(stderr, "Aborting");

    const detail = diagnosticErrorLine(stderr);
    assertStringIncludes(
      detail,
      "untracked working tree files would be overwritten",
    );
    assertEquals(detail.includes("Please move or remove"), false);
    assertEquals(detail.includes("Aborting"), false);
  });
});

Deno.test("diagnosticErrorLine - a refusal listing more paths than the window keeps its cause (PR #4816 review)", async () => {
  await withWorkDir(async (workDir) => {
    const repo = `${workDir}/repo`;
    await Deno.mkdir(repo);
    const runGit = async (args: string[], expectedCode = 0) => {
      const result = await new Deno.Command("git", {
        args: [...NO_HOST_HOOKS_ARGS, ...args],
        cwd: repo,
        env: NO_HOST_GIT_CONFIG,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stderr = new TextDecoder().decode(result.stderr);
      assertEquals(result.code, expectedCode, stderr);
      return stderr;
    };
    const names = Array.from({ length: 30 }, (_, i) => `f${i}.txt`);

    await runGit(["init", "-b", "main"]);
    await runGit(["config", "user.name", "Test"]);
    await runGit(["config", "user.email", "test@example.invalid"]);
    for (const name of names) {
      await Deno.writeTextFile(`${repo}/${name}`, "base\n");
    }
    await runGit(["add", "."]);
    await runGit(["commit", "-m", "initial"]);
    await runGit(["checkout", "-b", "other"]);
    for (const name of names) {
      await Deno.writeTextFile(`${repo}/${name}`, "other\n");
    }
    await runGit(["commit", "-am", "other"]);
    await runGit(["checkout", "main"]);
    for (const name of names) {
      await Deno.writeTextFile(`${repo}/${name}`, "local\n");
    }

    const stderr = await runGit(["checkout", "-B", "feature", "other"], 1);
    assertStringIncludes(stderr, "would be overwritten by checkout");
    assertStringIncludes(stderr, "Aborting");
    assertEquals(
      stderr.split("\n").filter((l) => l.startsWith("\t")).length,
      30,
    );

    const raw = diagnosticErrorLine(stderr);
    assertStringIncludes(raw, "would be overwritten by checkout");
    assertEquals(raw.includes("Aborting"), false);

    // The setup path's wrapping: two start points, each refusal quoted.
    const wrapped = "Failed to create feature branch 'issue-1' from 'main': " +
      `git checkout -B issue-1 origin/main exited 1: ${stderr.trim()}; ` +
      `git checkout -B issue-1 main exited 1: ${stderr.trim()}`;
    const detail = diagnosticErrorLine(wrapped);
    assertStringIncludes(detail, "would be overwritten by checkout");
    assertEquals(detail.includes("Aborting"), false);
  });
});

Deno.test("diagnosticErrorLine - a refused merge keeps its cause, not the advice and Aborting", () => {
  const stderr =
    "error: Your local changes to the following files would be overwritten by merge:\n\ttracked.txt\nPlease commit your changes or stash them before you merge.\nAborting";
  const detail = diagnosticErrorLine(stderr);
  assertStringIncludes(detail, "Your local changes");
  assertEquals(
    detail.includes("Aborting"),
    false,
    "the generic trailer is not diagnostic",
  );
  assertEquals(
    detail.includes("Please commit"),
    false,
    "the merge advice is not diagnostic",
  );
});

Deno.test("recordRepoFastFailure - three failures in the window back the repo off", async () => {
  await withWorkDir(async (workDir) => {
    const first = await record(workDir, 1_000);
    assertEquals(first.count, 1);
    assertEquals(first.backedOff, false);

    const second = await record(workDir, 2_000);
    assertEquals(second.count, 2);
    assertEquals(second.backedOff, false);

    const third = await record(workDir, 3_000);
    assertEquals(third.count, 3);
    assertEquals(third.backedOff, true);
    // The back-off lapses when the threshold-th newest event decays.
    assertEquals(third.backedOffUntil, 1_000 + 24 * 3600);
    assertEquals(third.lastPhase, "setup");
    assertEquals(third.lastDetail, "quality.sh: not found");
  });
});

Deno.test("recordRepoFastFailure - one fast failure then successes leaves the repo alone", async () => {
  await withWorkDir(async (workDir) => {
    const state = await record(workDir, 1_000);
    assertEquals(state.backedOff, false);

    const cleared = await clearRepoFastFailures({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_100),
      repo: REPO,
    });
    assert(cleared.ok);
    assertEquals(cleared.value, true);

    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_200),
    });
    assertEquals(blocked.size, 0);

    const states = await loadRepoFastFailureStates({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_200),
    });
    assertEquals(states.length, 0);
  });
});

Deno.test("recordRepoFastFailure - counters survive a restart (a fresh read of the sidecar)", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);

    // A restart is simply another process reading the same sidecar path.
    const file = await readRepoFastFailureFile(workDir, HOST);
    assert(typeof file !== "string", `sidecar unusable: ${file}`);
    assertEquals(file.repos[REPO]?.failures.length, 2);

    const third = await record(workDir, 3_000);
    assertEquals(third.count, 3);
    assertEquals(third.backedOff, true);
  });
});

Deno.test("recordRepoFastFailure - a decayed record drops its diagnostic pointer so the next break files again", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    await recordRepoFastFailureDiagnostic({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_000),
      repo: REPO,
      diagnosticRepo: "stSoftwareAU/VibeCoder",
      diagnosticIssue: 4242,
    });

    // A full window later the events have decayed. The record — pointer and
    // all — must go with them, or the next back-off silently files nothing.
    const later = 3_000 + 24 * 3600 + 1;
    const fresh = await record(workDir, later);
    assertEquals(fresh.count, 1);
    assertEquals(fresh.diagnosticIssue, undefined);

    await record(workDir, later + 10);
    const tripped = await record(workDir, later + 20);
    assertEquals(tripped.backedOff, true);
    assertEquals(tripped.diagnosticIssue, undefined);
  });
});

Deno.test("backedOffRepos - the back-off decays once the window lapses", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    const third = await record(workDir, 3_000);
    assertEquals(third.backedOff, true);

    const duringWindow = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_500),
    });
    assertEquals([...duringWindow], [REPO]);

    // One second past the oldest event's expiry only two remain — under the
    // threshold, so the repository is claimable again.
    const afterDecay = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_000 + 24 * 3600 + 1),
    });
    assertEquals(afterDecay.size, 0);
  });
});

Deno.test("backedOffRepos - only the failing repository is backed off", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    await record(workDir, 3_100, { repo: "stSoftwareAU/healthy" });

    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_200),
    });
    assertEquals([...blocked], [REPO]);
  });
});

Deno.test("formatRepoFastFailureSummary - names the count and the back-off", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    const states = await loadRepoFastFailureStates({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_100),
    });
    const line = formatRepoFastFailureSummary(states);
    assert(line !== null);
    assertStringIncludes(line, `${REPO}: 3 fast failures`);
    assertStringIncludes(line, "backed off until");
  });
});

Deno.test("formatRepoFastFailureSummary - a healthy fleet adds no line", () => {
  assertEquals(formatRepoFastFailureSummary([]), null);
  assertEquals(formatRepoFastFailureSummary([], new Map(), new Map()), null);
});

Deno.test("formatRepoFastFailureSummary - names a released, unapplied or pending fleet release", () => {
  const refusals =
    "48 admin-only repair refusals scoped to their action, 0 repository or unknown failures (threshold 3)";
  const release = (
    outcome: FleetReleaseRef["outcome"],
    cause?: string,
  ): Map<string, FleetReleaseRef> =>
    new Map([[REPO, {
      repo: REPO,
      diagnosticRepo: REPO,
      diagnosticIssue: 99,
      actionScoped: 48,
      repositoryCount: 0,
      threshold: 3,
      outcome,
      ...(cause === undefined ? {} : { cause }),
    }]]);

  assertEquals(
    formatRepoFastFailureSummary([], undefined, release("released")),
    `repo-fast-failures: ${REPO}: fleet back-off released — ${refusals} (${REPO}#99)`,
  );
  assertEquals(
    formatRepoFastFailureSummary(
      [],
      undefined,
      release("failed", "edit failed: HTTP 403: refused"),
    ),
    `repo-fast-failures: ${REPO}: fleet back-off not applied — ${refusals}; ` +
      `release write pending: edit failed: HTTP 403: refused (${REPO}#99)`,
  );
  assertEquals(
    formatRepoFastFailureSummary([], undefined, release("skipped")),
    `repo-fast-failures: ${REPO}: fleet back-off not applied — ${refusals}; ` +
      `release skipped: tally body changed (${REPO}#99)`,
  );
  assertEquals(
    formatRepoFastFailureSummary(
      [{ repo: REPO, count: 2, backedOff: false }],
      undefined,
      release("released"),
    ),
    `repo-fast-failures: ${REPO}: 2 fast failures, fleet back-off released — ` +
      `${refusals} (${REPO}#99)`,
  );
});

Deno.test("refreshRepoFastFailureBackOffs - a closed diagnostic releases the repository", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    const attached = await recordRepoFastFailureDiagnostic({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_000),
      repo: REPO,
      diagnosticRepo: "stSoftwareAU/VibeCoder",
      diagnosticIssue: 4242,
    });
    assert(attached.ok);

    const probed: string[] = [];
    const cleared = await refreshRepoFastFailureBackOffs({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_000),
      isIssueClosed: (repo, issueNumber) => {
        probed.push(`${repo}#${issueNumber}`);
        return Promise.resolve(true);
      },
    });
    assertEquals(cleared, [REPO]);
    assertEquals(probed, ["stSoftwareAU/VibeCoder#4242"]);

    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_100),
    });
    assertEquals(blocked.size, 0);
  });
});

Deno.test("refreshRepoFastFailureBackOffs - an open diagnostic leaves the back-off standing", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    await recordRepoFastFailureDiagnostic({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_000),
      repo: REPO,
      diagnosticRepo: "stSoftwareAU/VibeCoder",
      diagnosticIssue: 4242,
    });

    let probes = 0;
    const cleared = await refreshRepoFastFailureBackOffs({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_000),
      isIssueClosed: () => {
        probes += 1;
        return Promise.resolve(false);
      },
    });
    assertEquals(cleared, []);
    assertEquals(probes, 1);

    // Probed again inside the recheck interval: no second GitHub call.
    await refreshRepoFastFailureBackOffs({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_100),
      isIssueClosed: () => {
        probes += 1;
        return Promise.resolve(false);
      },
    });
    assertEquals(probes, 1);

    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_200),
    });
    assertEquals([...blocked], [REPO]);
  });
});

Deno.test("refreshRepoFastFailureBackOffs - an unreadable diagnostic is not treated as closed", async () => {
  await withWorkDir(async (workDir) => {
    await record(workDir, 1_000);
    await record(workDir, 2_000);
    await record(workDir, 3_000);
    await recordRepoFastFailureDiagnostic({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(3_000),
      repo: REPO,
      diagnosticRepo: "stSoftwareAU/VibeCoder",
      diagnosticIssue: 4242,
    });

    const logs: string[] = [];
    const cleared = await refreshRepoFastFailureBackOffs({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_000),
      isIssueClosed: () => Promise.reject(new Error("gh exploded")),
      log: (message) => logs.push(message),
    });
    assertEquals(cleared, []);
    assert(logs.some((line) => line.includes("back-off for")));

    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(10_100),
    });
    assertEquals([...blocked], [REPO]);
  });
});

Deno.test("readRepoFastFailureFile - an absent sidecar is distinguished from a corrupt one", async () => {
  await withWorkDir(async (workDir) => {
    assertEquals(await readRepoFastFailureFile(workDir, HOST), "absent");

    await Deno.writeTextFile(repoFastFailurePath(workDir, HOST), "{ not json");
    assertEquals(await readRepoFastFailureFile(workDir, HOST), "unparseable");

    await Deno.writeTextFile(
      repoFastFailurePath(workDir, HOST),
      JSON.stringify({ schema: 99, host: HOST, updatedAt: "", repos: {} }),
    );
    assertEquals(await readRepoFastFailureFile(workDir, HOST), "future-schema");
  });
});

Deno.test("recordRepoFastFailure - a corrupt sidecar is reported, never silently reset", async () => {
  await withWorkDir(async (workDir) => {
    await Deno.writeTextFile(repoFastFailurePath(workDir, HOST), "{ not json");
    const warnings: string[] = [];
    const result = await recordRepoFastFailure({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_000),
      repo: REPO,
      failure: { phase: "setup", message: "boom" },
      warn: (message) => warnings.push(message),
    });
    assert(result.ok);
    assertEquals(result.value.count, 1);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "unparseable");
  });
});

Deno.test("repoFastFailurePath - a hostile hostname cannot escape the work directory", () => {
  assertEquals(
    repoFastFailurePath("/work", "../../etc/passwd"),
    "/work/repo_fast_failures_.._.._etc_passwd.json",
  );
});

/**
 * The push refusal GRQ-FX-validation answered every milestone claim with
 * (Issue #2034), as it reaches the tracker: git's own summary line is last,
 * and the reason sits above it.
 */
const PUSH_REFUSAL = [
  "Failed to push milestone branch milestone/scan-20260910 to origin:",
  "remote: error: GH013: Repository rule violations found for refs/heads/milestone/scan-20260910.",
  "remote: ",
  "remote: - 5 of 6 required status checks are expected.",
  "remote: ",
  "To https://github.com/stSoftwareAU/GRQ-FX-validation.git",
  " ! [remote rejected]   Develop -> milestone/scan-20260910 (push declined due to repository rule violations)",
  "error: failed to push some refs to 'https://github.com/stSoftwareAU/GRQ-FX-validation.git'",
].join("\n");

Deno.test("diagnosticErrorLine - a push failure records the refusal, not git's summary line (Issue #2034)", () => {
  const detail = diagnosticErrorLine(PUSH_REFUSAL);
  assertStringIncludes(detail, "push declined due to repository rule");
  assertEquals(
    detail.includes("failed to push some refs"),
    false,
    "git's summary line names the repository and nothing else",
  );
  // The line kept is one a reader — and the repo-level classifier — can act on.
  assertEquals(isRepoLevelBranchRejection(detail), true);
});

Deno.test("diagnosticErrorLine - git's trailing hints do not displace the rejection (Issue #2034)", () => {
  const detail = diagnosticErrorLine([
    " ! [rejected]        issue-7 -> issue-7 (fetch first)",
    "error: failed to push some refs to 'origin'",
    "hint: Updates were rejected because the remote contains work that you do",
    "hint: not have locally. Integrate the remote changes before pushing again.",
  ].join("\n"));
  assertStringIncludes(detail, "[rejected]");
  assertStringIncludes(detail, "fetch first");
});

Deno.test("diagnosticErrorLine - an all-summary tail still records its last line (Issue #2034)", () => {
  // Nothing informative survives the filter, so the record keeps what there
  // was: an imperfect line beats an empty one.
  const summaryOnly = "error: failed to push some refs to 'origin'";
  assertEquals(diagnosticErrorLine(summaryOnly), summaryOnly);
  assertEquals(diagnosticErrorLine(""), "");
});

// The release message a GRQ-AutoTrader run left when the agent API refused it
// for payment (Issue #2590): the agent's last output is fenced inside a
// collapsible block, so the text's final lines are markdown scaffolding.
const PAYMENT_REFUSAL = [
  "No code changes and no useful output from Claude",
  "",
  "### Diagnostics",
  "- Elapsed: 13s",
  "- Clarity: assessed as clear",
  "",
  "<details>",
  "<summary>Last output from Claude (click to expand)</summary>",
  "",
  "```",
  'API Error: 402 {"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low to access the Anthropic API."}}',
  "```",
  "",
  "</details>",
].join("\n");

Deno.test("diagnosticErrorLine - markdown scaffolding does not displace the agent's error (Issue #2590)", () => {
  const detail = diagnosticErrorLine(PAYMENT_REFUSAL);
  assertStringIncludes(detail, "API Error: 402");
  assertEquals(detail.includes("</details>"), false);
});

Deno.test("diagnosticErrorLine - a fenced block keeps its content, not the fence (Issue #2590)", () => {
  assertEquals(
    diagnosticErrorLine("```text\ndeno: command not found\n```"),
    "deno: command not found",
  );
});

Deno.test("isFastFailure - an agent-API payment refusal is not the repository's fault (Issue #2590)", () => {
  const category = detectFailureCategory(PAYMENT_REFUSAL);
  assertEquals(
    isFastFailure(
      { category, elapsedSeconds: 13 },
      resolveRepoFastFailurePolicy(),
    ),
    false,
  );
});

Deno.test("recordRepoFastFailure - the stored detail names why the push was refused (Issue #2034)", async () => {
  await withWorkDir(async (workDir) => {
    const state = await record(workDir, 1_000, { message: PUSH_REFUSAL });
    assertEquals(state.lastPhase, "setup");
    assertStringIncludes(
      state.lastDetail ?? "",
      "push declined due to repository rule",
    );
  });
});

// ---------------------------------------------------------------------------
// Composition (Issue #2598): the message `handle_no_changes` really publishes
// ---------------------------------------------------------------------------
//
// #2598 was the #2590 symptom on stSoftwareAU/GRQ, filed 14 minutes before the
// #2590 fix merged: a host whose Anthropic credit ran out died in
// `handle_no_changes` with `API Error: 402`, counted three fast failures and
// backed the repository off, and the issue's "Last error" read `</details>`.
// The tests above use a hand-written copy of the message; these build it with
// the worker's own formatter, so a change to that format cannot quietly move
// the 402 off a line start or out from under the scaffolding filter.

import { formatDetailedFailureMessage } from "../lib/failure_message.ts";
import { redactedTail } from "../lib/redacted_text.ts";

function noChangesFailure(lastOutput: string): string {
  return formatDetailedFailureMessage(
    "No code changes and no useful output from Claude",
    {
      elapsedSeconds: 14,
      clarityStatus: "clear",
      outputSize: lastOutput.length,
      // The phase's own snippet: the last 500 characters, redacted.
      lastOutputSnippet: redactedTail(lastOutput, 500),
    },
  );
}

Deno.test("composition - a 402 in handle_no_changes' real message is not the repository's fast failure (Issue #2598)", () => {
  const message = noChangesFailure(
    'API Error: 402 {"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low to access the Anthropic API."}}',
  );
  const category = detectFailureCategory(message);
  assertEquals(
    isFastFailure(
      { category, elapsedSeconds: 14 },
      resolveRepoFastFailurePolicy(undefined),
    ),
    false,
  );
  const detail = diagnosticErrorLine(message);
  assertStringIncludes(detail, "API Error: 402");
  assert(!/details/i.test(detail), `detail was scaffolding: ${detail}`);
});

Deno.test("composition - a genuine setup fault in the same message shape still counts (Issue #2598)", () => {
  const message = noChangesFailure("bash: deno: command not found");
  const category = detectFailureCategory(message);
  assertEquals(
    isFastFailure(
      { category, elapsedSeconds: 14 },
      resolveRepoFastFailurePolicy(undefined),
    ),
    true,
  );
  assertEquals(diagnosticErrorLine(message), "bash: deno: command not found");
});

Deno.test("diagnosticErrorLine - with no last output the detail is the failure reason, not a Diagnostics bullet (Issue #5249)", () => {
  const message = formatDetailedFailureMessage(
    "Claude timed out without creating changes",
    { elapsedSeconds: 40, outputSize: 0, clarityStatus: "clear" },
  );
  assertEquals(
    diagnosticErrorLine(message),
    "Claude timed out without creating changes",
  );
});

Deno.test("diagnosticErrorLine - a fuller Diagnostics block still yields the reason, not a bullet (Issue #5249)", () => {
  const message = formatDetailedFailureMessage(
    "host disk below its floor: 2.1 GiB free, needs 5 GiB",
    {
      elapsedSeconds: 2224,
      timedOut: true,
      outputSize: 0,
      timeoutSeconds: 2400,
      rawExitCode: 137,
      clarityStatus: "assessed_clear",
      baselineQualityPassed: false,
    },
  );
  assertEquals(
    diagnosticErrorLine(message),
    "host disk below its floor: 2.1 GiB free, needs 5 GiB",
  );
});

Deno.test("recordRepoFastFailure - the stored detail is the reason above the Diagnostics block (Issue #5249)", async () => {
  await withWorkDir(async (workDir) => {
    const message = formatDetailedFailureMessage(
      "Claude timed out without creating changes",
      { elapsedSeconds: 40, outputSize: 0, clarityStatus: "clear" },
    );
    const state = await record(workDir, 1_000, { message });
    assertEquals(
      state.lastDetail,
      "Claude timed out without creating changes",
    );
  });
});

Deno.test("diagnosticErrorLine - a bullet outside a Diagnostics block is still kept (Issue #5249)", () => {
  assertEquals(
    diagnosticErrorLine("lint failed:\n- missing: foo.ts"),
    "- missing: foo.ts",
  );
});

Deno.test("diagnosticErrorLine - a message that is only a Diagnostics block still records its last line (Issue #5249)", () => {
  assertEquals(
    diagnosticErrorLine("### Diagnostics\n- Elapsed: 3s"),
    "- Elapsed: 3s",
  );
});

Deno.test("diagnosticErrorLine - git's discovery-boundary trailer does not displace the cause (Issue #2848)", () => {
  // What git prints when a run's cwd holds no repository on a mounted volume:
  // the last line names an environment variable, never the directory.
  const detail = diagnosticErrorLine([
    "Failed to set up repo stSoftwareAU/VibeCoder: Could not repair the fetch refspec:",
    "fatal: not a git repository (or any parent up to mount point /home/vibe/auto-issue-work)",
    "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
  ].join("\n"));
  assertStringIncludes(detail, "fatal: not a git repository");
  assertEquals(detail.includes("GIT_DISCOVERY_ACROSS_FILESYSTEM"), false);
});

// ---------------------------------------------------------------------------
// Fleet-wide diagnostic back-offs (Issue #2955)
// ---------------------------------------------------------------------------

const FLEET_OWNER = "stSoftwareAU";
const GH_SEARCH_ARGS = (owner: string) => [
  "search",
  "issues",
  "VIBE_REPO_FAST_FAILURE",
  "--owner",
  owner,
  "--state",
  "open",
  "--match",
  "body",
  "--json",
  "number,body,author,repository,state",
  "--limit",
  "100",
];

function fleetSearchRow(overrides: {
  number?: number;
  repo?: string;
  author?: string | null;
  state?: string;
  repository?: string;
} = {}) {
  return {
    number: overrides.number ?? 99,
    body: formatRepoFastFailureMarker(overrides.repo ?? REPO),
    author: overrides.author === null
      ? null
      : { login: overrides.author ?? "vibe-bot" },
    state: overrides.state ?? "open",
    repository: {
      nameWithOwner: overrides.repository ?? (overrides.repo ?? REPO),
    },
  };
}

function fleetLogs() {
  const warn: string[] = [];
  return {
    warn: (message: string) => warn.push(message),
    warnings: warn,
  };
}

Deno.test("backedOffRepos - an open fleet-authored diagnostic backs off a repo with no local failures", async () => {
  await withWorkDir(async (workDir) => {
    const logs = fleetLogs();
    const cache = createFleetDiagnosticCache();
    let calls = 0;
    const blocked = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_000),
      fleetDiagnostics: {
        owners: () => [FLEET_OWNER],
        fleetAuthors: ["vibe-bot"],
        cache,
        warn: logs.warn,
        ghCommandFn: (args) => {
          calls += 1;
          assertEquals(args, GH_SEARCH_ARGS(FLEET_OWNER));
          return Promise.resolve(JSON.stringify([fleetSearchRow()]));
        },
      },
    });
    assertEquals([...blocked], [REPO]);
    assertEquals(calls, 1);
  });
});

Deno.test("lookupFleetDiagnosticBackOffs - a non-fleet author's marker is ignored", async () => {
  await withWorkDir(async () => {
    const logs = fleetLogs();
    const cache = createFleetDiagnosticCache();
    const result = await lookupFleetDiagnosticBackOffs({
      owners: () => [FLEET_OWNER],
      fleetAuthors: ["vibe-bot"],
      cache,
      warn: logs.warn,
      nowSeconds: clockAt(1_000),
      ghCommandFn: () =>
        Promise.resolve(
          JSON.stringify([fleetSearchRow({ author: "random-human" })]),
        ),
    });
    assertEquals(result.backedOff.size, 0);
  });
});

Deno.test("lookupFleetDiagnosticBackOffs - a closed marker issue does not back off the repo", async () => {
  await withWorkDir(async () => {
    const logs = fleetLogs();
    const cache = createFleetDiagnosticCache();
    const result = await lookupFleetDiagnosticBackOffs({
      owners: () => [FLEET_OWNER],
      fleetAuthors: ["vibe-bot"],
      cache,
      warn: logs.warn,
      nowSeconds: clockAt(1_000),
      ghCommandFn: () =>
        Promise.resolve(
          JSON.stringify([fleetSearchRow({ state: "closed" })]),
        ),
    });
    assertEquals(result.backedOff.size, 0);
  });
});

Deno.test("backedOffRepos - fleet lookups are cached for 600s, then re-checked; closing lifts the back-off", async () => {
  await withWorkDir(async (workDir) => {
    const logs = fleetLogs();
    const cache: FleetDiagnosticCache = createFleetDiagnosticCache();
    let calls = 0;
    let response = JSON.stringify([fleetSearchRow()]);
    const fleetDiagnostics = {
      owners: () => [FLEET_OWNER],
      fleetAuthors: ["vibe-bot"],
      cache,
      warn: logs.warn,
      ghCommandFn: (_args: string[]) => {
        calls += 1;
        return Promise.resolve(response);
      },
    };

    const first = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_000),
      fleetDiagnostics,
    });
    assertEquals([...first], [REPO]);
    assertEquals(calls, 1);

    const second = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_300),
      fleetDiagnostics,
    });
    assertEquals([...second], [REPO]);
    assertEquals(calls, 1, "within 600s, no second gh call");

    response = JSON.stringify([]);
    const third = await backedOffRepos({
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(1_000 + 600 + 1),
      fleetDiagnostics,
    });
    assertEquals(calls, 2, "past 600s, a second gh call is made");
    assertEquals(third.size, 0, "closing the diagnostic lifts the back-off");
  });
});

Deno.test("lookupFleetDiagnosticBackOffs - a gh failure after a good lookup keeps the cached set and warns", async () => {
  await withWorkDir(async () => {
    const logs = fleetLogs();
    const cache = createFleetDiagnosticCache();
    const options = {
      owners: () => [FLEET_OWNER],
      fleetAuthors: ["vibe-bot"],
      cache,
      warn: logs.warn,
    };

    const good = await lookupFleetDiagnosticBackOffs({
      ...options,
      nowSeconds: clockAt(1_000),
      ghCommandFn: () => Promise.resolve(JSON.stringify([fleetSearchRow()])),
    });
    assertEquals([...good.backedOff.keys()], [REPO]);

    const failed = await lookupFleetDiagnosticBackOffs({
      ...options,
      nowSeconds: clockAt(1_000 + 600 + 1),
      ghCommandFn: () => Promise.reject(new Error("gh exploded")),
    });
    assertEquals([...failed.backedOff.keys()], [REPO]);
    assertEquals(failed.failedOwners, []);
    assert(logs.warnings.some((line) => line.includes("gh exploded")));
  });
});

Deno.test("lookupFleetDiagnosticBackOffs - a gh failure with no cached set reports the owner as failed", async () => {
  await withWorkDir(async () => {
    const logs = fleetLogs();
    const cache = createFleetDiagnosticCache();
    const result = await lookupFleetDiagnosticBackOffs({
      owners: () => [FLEET_OWNER],
      fleetAuthors: ["vibe-bot"],
      cache,
      warn: logs.warn,
      nowSeconds: clockAt(1_000),
      ghCommandFn: () => Promise.reject(new Error("gh exploded")),
    });
    assertEquals(result.backedOff.size, 0);
    assertEquals(result.failedOwners, [FLEET_OWNER]);
    assert(logs.warnings.some((line) => line.includes("gh exploded")));
  });
});

Deno.test("lookupFleetDiagnosticBackOffs - unparsable output is treated as a failure", async () => {
  await withWorkDir(async () => {
    for (const bad of ["not json", "{}"]) {
      const logs = fleetLogs();
      const cache = createFleetDiagnosticCache();
      const result = await lookupFleetDiagnosticBackOffs({
        owners: () => [FLEET_OWNER],
        fleetAuthors: ["vibe-bot"],
        cache,
        warn: logs.warn,
        nowSeconds: clockAt(1_000),
        ghCommandFn: () => Promise.resolve(bad),
      });
      assertEquals(result.backedOff.size, 0);
      assertEquals(result.failedOwners, [FLEET_OWNER]);
      assert(logs.warnings.length === 1, `expected one warning for ${bad}`);
    }
  });
});

Deno.test("ownersOfRepos - dedupes and skips malformed slugs", () => {
  assertEquals(
    ownersOfRepos([
      "stSoftwareAU/VibeCoder",
      "stSoftwareAU/example",
      "other/repo",
      "malformed",
      "too/many/slashes",
      "",
    ]),
    ["other", "stSoftwareAU"],
  );
});

Deno.test("formatRepoFastFailureSummary - names a fleet-only repo and returns null for empty input", () => {
  assertEquals(formatRepoFastFailureSummary([], new Map()), null);
  const fleet = new Map([
    [REPO, { repo: REPO, diagnosticRepo: REPO, diagnosticIssue: 42 }],
  ]);
  const line = formatRepoFastFailureSummary([], fleet);
  assert(line !== null);
  assertStringIncludes(line, `${REPO}: backed off fleet-wide (${REPO}#42)`);
});

Deno.test("isFastFailure - a repository-admin repair never counts, whatever the flags (Issue #5727)", () => {
  const policy = resolveRepoFastFailurePolicy();
  for (
    const flags of [
      { category: "internal_error" as const },
      { category: "zero_output" as const },
      { category: "unknown" as const, setupFault: true },
    ]
  ) {
    assertEquals(
      isFastFailure(
        { ...flags, elapsedSeconds: 12, phase: "admin_only_repair" },
        policy,
      ),
      false,
    );
    // Control: the same candidate in the setup phase is the repository's.
    assertEquals(
      isFastFailure({ ...flags, elapsedSeconds: 12, phase: "setup" }, policy),
      true,
    );
  }
});

Deno.test("loadRepoFastFailureStates - admin-repair events recorded before Issue #5727 no longer back off", async () => {
  await withWorkDir(async (workDir) => {
    const now = 1_800_000_000;
    const events = (phase: string) =>
      [10, 20, 30].map((n) => ({
        at: now - n,
        phase,
        detail: "404 Not Found",
        issueNumber: 7,
        elapsedSeconds: 12,
      }));
    const write = (repo: string, phase: string) =>
      Deno.writeTextFile(
        repoFastFailurePath(workDir, HOST),
        JSON.stringify({
          schema: 1,
          host: HOST,
          updatedAt: "",
          repos: { [repo]: { failures: events(phase) } },
        }),
      );
    const options = {
      workDir,
      hostname: HOST,
      nowSeconds: clockAt(now),
    };
    await write("stSoftwareAU/a", "admin_only_repair");
    assertEquals(await loadRepoFastFailureStates(options), []);
    assertEquals((await backedOffRepos(options)).size, 0);

    await write("stSoftwareAU/a", "setup");
    const states = await loadRepoFastFailureStates(options);
    assertEquals(states.length, 1);
    assertEquals(states[0]!.count, 3);
    assertEquals(states[0]!.backedOff, true);
  });
});

Deno.test("recordRepoFastFailure - admin-repair events do not touch other repositories or setup counts (Issue #5727)", async () => {
  await withWorkDir(async (workDir) => {
    const now = 1_800_000_000;
    for (let i = 0; i < 3; i++) {
      await record(workDir, now - i, {
        repo: "stSoftwareAU/a",
        phase: "admin_only_repair",
      });
    }
    const other = await record(workDir, now, { repo: "stSoftwareAU/b" });
    assertEquals(other.count, 1);
    const same = await record(workDir, now, { repo: "stSoftwareAU/a" });
    assertEquals(same.count, 1);
    assertEquals(same.backedOff, false);
    const options = { workDir, hostname: HOST, nowSeconds: clockAt(now) };
    assertEquals((await backedOffRepos(options)).size, 0);
  });
});

Deno.test("recordRepoFastFailure - action history survives mutations without evicting setup evidence or keeping a stale diagnostic", async () => {
  await withWorkDir(async (workDir) => {
    const now = 1_800_000_000;
    const options = { workDir, hostname: HOST, nowSeconds: clockAt(now) };
    for (let i = 0; i < 3; i++) await record(workDir, now - 100 - i);
    for (let i = 0; i < 25; i++) {
      await record(workDir, now - i, { phase: "admin_only_repair" });
    }
    const states = await loadRepoFastFailureStates(options);
    assertEquals(states.map((s) => [s.count, s.backedOff]), [[3, true]]);
    const stored = await readRepoFastFailureFile(workDir, HOST);
    assert(typeof stored !== "string");
    assertEquals(
      stored.repos[REPO]!.failures.filter((e) => e.phase === "setup").length,
      3,
    );
    assertEquals(
      stored.repos[REPO]!.failures.filter((e) =>
        e.phase === "admin_only_repair"
      ).length,
      20,
    );

    const otherRepo = "stSoftwareAU/action-only";
    await record(workDir, now, { repo: otherRepo, phase: "admin_only_repair" });
    const attached = await recordRepoFastFailureDiagnostic({
      ...options,
      repo: otherRepo,
      diagnosticRepo: otherRepo,
      diagnosticIssue: 99,
    });
    assert(attached.ok);
    const newSetup = await record(workDir, now, { repo: otherRepo });
    assertEquals(newSetup.count, 1);
    assertEquals(newSetup.backedOff, false);
    assertEquals(newSetup.diagnosticIssue, undefined);
    const history = await readRepoFastFailureFile(workDir, HOST);
    assert(typeof history !== "string");
    assertEquals(
      history.repos[otherRepo]!.failures.map((e) => e.phase).sort(),
      ["admin_only_repair", "setup"],
    );
  });
});
