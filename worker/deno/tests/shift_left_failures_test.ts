/**
 * Shift-left detection of repeated fleet PR CI failures (Issue #4610).
 *
 * A fleet PR that fails CI costs a CI run and a second agent session. When the
 * same locally runnable check fails on several fleet PRs, the babysitter files
 * one issue in the repository that owns the fix: VibeCoder when the local gate
 * already runs the tool (the fleet raised or pushed without a passing gate),
 * or the product repository when CI runs a check the local gate lacks.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  detectTool,
  emptyShiftLeftLedger,
  type FailureObservation,
  formatShiftLeftIssue,
  loadShiftLeftLedger,
  localGateRunsTool,
  normaliseCheckLabel,
  parseShiftLeftMarker,
  recordObservations,
  repeatedFailures,
  routeShiftLeftFix,
  runShiftLeftScan,
  SHIFT_LEFT_RETRY_RECHECK_MS,
  shiftLeftKey,
  type ShiftLeftLedger,
} from "../lib/shift_left_failures.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-01T01:00:00Z");

function obs(
  overrides: Partial<FailureObservation> = {},
): FailureObservation {
  return {
    repo: "owner/product",
    runId: 1,
    jobId: 1,
    prNumber: 10,
    headSha: "a".repeat(40),
    pushedBy: "fleet-bot",
    check: "rust-checks",
    step: "cargo clippy (warnings denied)",
    tool: "cargo clippy",
    codes: ["clippy::indexing_slicing"],
    observedAtMs: NOW - DAY,
    ...overrides,
  };
}

Deno.test("detectTool names the tool a CI step runs, most specific first", () => {
  assertEquals(detectTool("cargo clippy (warnings denied)"), "cargo clippy");
  assertEquals(
    detectTool("cargo mutants (the pull request's change)"),
    "cargo mutants",
  );
  assertEquals(detectTool("cargo llvm-cov (line coverage)"), "cargo llvm-cov");
  assertEquals(detectTool("Deno tests (shard 2 of 4)"), "deno test");
  assertEquals(detectTool("Deno type check"), "deno check");
  assertEquals(detectTool("Run markdownlint-cli2"), "markdownlint");
  assertEquals(detectTool("cargo fmt --check"), "cargo fmt");
  assertEquals(
    detectTool("deno task check:pr-summary"),
    "deno task check:pr-summary",
  );
  // Aggregators and deployment-state checks have no local tool: never counted.
  assertEquals(detectTool("Require every job to have succeeded"), null);
  assertEquals(
    detectTool(
      "Require the deployed bootstrap to carry this pull request's template",
    ),
    null,
  );
});

Deno.test("normaliseCheckLabel folds matrix shard numbers so shards share one signature", () => {
  assertEquals(
    normaliseCheckLabel("validate-scripts / validate (tests 2/4)"),
    normaliseCheckLabel("validate-scripts / validate (tests 3/4)"),
  );
  assertEquals(
    normaliseCheckLabel("Deno tests (shard 1 of 4)"),
    normaliseCheckLabel("Deno tests (shard 4 of 4)"),
  );
});

Deno.test("shiftLeftKey is stable, hides the repository name, and differs by repo", async () => {
  const a = await shiftLeftKey(
    "owner/private-repo",
    "rust-checks",
    "cargo clippy",
  );
  assertEquals(
    a,
    await shiftLeftKey("owner/private-repo", "rust-checks", "cargo clippy"),
  );
  assert(/^[0-9a-f]{16}$/.test(a));
  assert(!a.includes("private"));
  assert(
    a !== await shiftLeftKey("owner/other", "rust-checks", "cargo clippy"),
  );
});

Deno.test("recordObservations dedupes by job and drops observations outside the window", () => {
  const ledger = emptyShiftLeftLedger();
  recordObservations(ledger, [obs({ jobId: 1 }), obs({ jobId: 1 })], NOW);
  recordObservations(
    ledger,
    [obs({ jobId: 2, observedAtMs: NOW - 30 * DAY })],
    NOW,
  );
  assertEquals(ledger.observations.map((o) => o.jobId), [1]);
});

Deno.test("repeatedFailures needs the threshold of distinct PRs, not repeated runs on one PR", async () => {
  const ledger = emptyShiftLeftLedger();
  // Five failures on one PR: a fix loop, not a repeated pattern.
  recordObservations(
    ledger,
    [1, 2, 3, 4, 5].map((j) => obs({ jobId: j, prNumber: 7 })),
    NOW,
  );
  assertEquals(await repeatedFailures(ledger, NOW), []);
  recordObservations(
    ledger,
    [obs({ jobId: 6, prNumber: 8 }), obs({ jobId: 7, prNumber: 9 })],
    NOW,
  );
  const groups = await repeatedFailures(ledger, NOW);
  assertEquals(groups.length, 1);
  assertEquals(groups[0]!.prNumbers, [7, 8, 9]);
  assertEquals(groups[0]!.tool, "cargo clippy");
});

Deno.test("localGateRunsTool reads the local gate script for the tool", () => {
  const gate =
    'run_check "cargo clippy" cargo clippy --workspace -- -D warnings\n';
  assert(localGateRunsTool(gate, "cargo clippy"));
  assert(!localGateRunsTool(gate, "cargo mutants"));
  assert(!localGateRunsTool(null, "cargo clippy"));
  assert(
    localGateRunsTool(
      "deno task check:pr-summary",
      "deno task check:pr-summary",
    ),
  );
  assert(localGateRunsTool("deno test -A --parallel", "deno test"));
});

Deno.test("routing: covered by the local gate → VibeCoder; not covered → the product repository", () => {
  const gate = "cargo clippy --workspace\n";
  const covered = routeShiftLeftFix(
    { tool: "cargo clippy", pushers: ["fleet-bot"] },
    gate,
    ["babysitter[bot]"],
  );
  assertEquals(covered.target, "vibecoder");
  const uncovered = routeShiftLeftFix(
    { tool: "cargo mutants", pushers: ["fleet-bot"] },
    gate,
    ["babysitter[bot]"],
  );
  assertEquals(uncovered.target, "product");
});

Deno.test("routing: failures pushed by the babysitter are a VibeCoder fix even without a local gate", () => {
  const route = routeShiftLeftFix(
    {
      tool: "cargo mutants",
      pushers: ["babysitter[bot]", "babysitter[bot]", "fleet-bot"],
    },
    null,
    ["babysitter[bot]"],
  );
  assertEquals(route.target, "vibecoder");
  assertStringIncludes(route.reason, "babysitter");
});

Deno.test("a VibeCoder issue for a private source names neither the repository nor its PRs", async () => {
  const [group] = await repeatedFailures(
    seeded([7, 8, 9], "owner/secret-product"),
    NOW,
  );
  const { title, body } = formatShiftLeftIssue(group!, {
    target: "vibecoder",
    reason: "the local gate already runs `cargo clippy`",
  }, { sourcePublic: false });
  assert(!title.includes("secret-product"));
  assert(!body.includes("secret-product"));
  assert(!/#[789]\b/.test(body));
  assertStringIncludes(body, "cargo clippy");
  assertStringIncludes(body, "clippy::indexing_slicing");
  assertEquals(parseShiftLeftMarker(body), group!.key);
});

Deno.test("a VibeCoder issue does not point agents at a babysitter push with no local gate", async () => {
  const [group] = await repeatedFailures(
    seeded([7, 8, 9], "owner/secret-product"),
    NOW,
  );
  const { body } = formatShiftLeftIssue(group!, {
    target: "vibecoder",
    reason: "the local gate already runs `cargo clippy`",
  }, { sourcePublic: false });
  assertStringIncludes(body, "a targeted subset) and close it.");
  assert(!body.includes("babysitter push"));
});

Deno.test("a product-repository issue links its PRs and asks for a local equivalent", async () => {
  const [group] = await repeatedFailures(
    seeded([7, 8, 9], "owner/product"),
    NOW,
  );
  const { body } = formatShiftLeftIssue(group!, {
    target: "product",
    reason: "the local gate does not run `cargo clippy`",
  }, { sourcePublic: false });
  assertStringIncludes(body, "#7");
  assertStringIncludes(body, "quality.sh");
  assertEquals(parseShiftLeftMarker(body), group!.key);
});

function seeded(prs: number[], repo: string): ShiftLeftLedger {
  const ledger = emptyShiftLeftLedger();
  recordObservations(
    ledger,
    prs.map((pr, i) => obs({ repo, prNumber: pr, jobId: 100 + i })),
    NOW,
  );
  return ledger;
}

// ---------------------------------------------------------------------------
// End to end over a fake gh.
// ---------------------------------------------------------------------------

interface FakeGh {
  calls: string[][];
  gh: (args: string[]) => Promise<string>;
}

function fakeGh(opts: {
  existing?: {
    number: number;
    state: string;
    closedAt?: string;
    body: string;
    author?: { login: string };
  }[];
  gate?: string | null;
  /** Newer gh refuses job logs with terminal escapes unless given a flag. */
  refuseEscapes?: boolean;
  /** GitHub often leaves a run's `pull_requests` empty; find it by branch. */
  unlinkedRuns?: boolean;
  /** Job ids whose log is gone (HTTP 404). */
  missingLogs?: number[];
  /** Each run also fails a second locally runnable job (`cargo fmt`). */
  twoTools?: boolean;
  /** The failing job's name and its failing steps, in place of clippy's. */
  job?: { name: string; steps?: { name: string }[] };
  /** Actor (pusher) of each run, index-aligned with PRs 7, 8, 9. */
  pushers?: string[];
  /**
   * Triggering actor of each run when it was re-run by another account,
   * index-aligned with PRs 7, 8, 9; defaults to the run's actor.
   */
  rerunBy?: string[];
  /** Head branch of each run, index-aligned with PRs 7, 8, 9 (Issue #5437). */
  headBranches?: string[];
  /** Check names that failed on each PR's merge base, keyed by PR (Issue #5437). */
  baseFailing?: Record<number, string[]>;
  /** The merge-base read fails with this error. */
  mergeBaseError?: string;
  /** The base check-runs read fails with this error. */
  baseChecksError?: string;
  /**
   * Conclusions of the failed check's runs on each PR's head, keyed by PR;
   * defaults to the one failure (Issue #6525).
   */
  headChecks?: Record<number, (string | null)[]>;
  /** The head check-runs read fails with this error. */
  headChecksError?: string;
}): FakeGh {
  const calls: string[][] = [];
  // Each PR's head, and the merge base the head inherits from main.
  const headShaOf = (pr: number) => String(pr).repeat(40).slice(0, 40);
  const mergeBaseOf = (pr: number) => String(pr + 50).repeat(20);
  const runs = [7, 8, 9].map((pr, i) => ({
    id: pr * 10,
    created_at: new Date(NOW - DAY).toISOString(),
    head_sha: headShaOf(pr),
    head_branch: opts.headBranches?.[i] ?? `issue-${pr}`,
    actor: { login: opts.pushers?.[i] ?? "fleet-bot" },
    triggering_actor: {
      login: opts.rerunBy?.[i] ?? opts.pushers?.[i] ?? "fleet-bot",
    },
    pull_requests: opts.unlinkedRuns ? [] : [{ number: pr }],
  }));
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    if (path.includes("/actions/runs?")) {
      return Promise.resolve(runs.map((r) => JSON.stringify(r)).join("\n"));
    }
    const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobs) {
      const clippy = JSON.stringify({
        id: Number(jobs[1]) + 1,
        name: "rust-checks",
        steps: [{
          name: "cargo clippy (warnings denied)",
          conclusion: "failure",
        }],
        ...opts.job,
      });
      const fmt = JSON.stringify({
        id: Number(jobs[1]) + 2,
        name: "lint",
        steps: [{ name: "cargo fmt --check", conclusion: "failure" }],
      });
      return Promise.resolve(opts.twoTools ? `${clippy}\n${fmt}` : clippy);
    }
    const logJob = /\/actions\/jobs\/(\d+)\/logs/.exec(path);
    if (logJob && opts.missingLogs?.includes(Number(logJob[1]))) {
      return Promise.reject(new Error("gh: HTTP 404"));
    }
    const byBranch = /\/pulls\?state=all&head=[^:]+:issue-(\d+)&/.exec(path);
    if (byBranch) {
      // The base is answered only when the jq filter asks for `.base.ref`.
      const jqFilter = args[args.indexOf("--jq") + 1] ?? "";
      const asksForBase = jqFilter.includes(".base.ref");
      return Promise.resolve(
        JSON.stringify({
          number: Number(byBranch[1]),
          login: "fleet-bot",
          ...(asksForBase ? { base: "main" } : {}),
        }),
      );
    }
    if (/\/actions\/jobs\/\d+\/logs/.test(path)) {
      if (opts.refuseEscapes && !args.includes("--allow-escape-sequences")) {
        return Promise.reject(
          new Error(
            "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
          ),
        );
      }
      return Promise.resolve(
        "error: indexing may panic\n= note: `-D clippy::indexing-slicing` implied by `-D warnings`\n##[error]Process completed with exit code 101.\n",
      );
    }
    if (/\/pulls\/\d+$/.test(path)) {
      // The base is answered only when the jq filter asks for `.base.ref`.
      const jqFilter = args[args.indexOf("--jq") + 1] ?? "";
      const asksForBase = jqFilter.includes(".base.ref");
      return Promise.resolve(
        JSON.stringify({
          login: "fleet-bot",
          ...(asksForBase ? { base: "main" } : {}),
        }),
      );
    }
    const compare = /\/compare\/[^/]+\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare) {
      if (opts.mergeBaseError) {
        return Promise.reject(new Error(opts.mergeBaseError));
      }
      const pr = [7, 8, 9].find((p) => headShaOf(p) === compare[1]);
      if (pr === undefined) {
        return Promise.reject(new Error(`unexpected compare ${path}`));
      }
      return Promise.resolve(mergeBaseOf(pr));
    }
    const headRuns = /\/commits\/([0-9a-f]{40})\/check-runs\?check_name=/
      .exec(path);
    if (headRuns) {
      if (opts.headChecksError) {
        return Promise.reject(new Error(opts.headChecksError));
      }
      const pr = [7, 8, 9].find((p) => headShaOf(p) === headRuns[1]);
      if (pr === undefined) {
        return Promise.reject(new Error(`unexpected head check-runs ${path}`));
      }
      // Shaped as the jq filter of markPassedOnRetry leaves them.
      return Promise.resolve(
        JSON.stringify(opts.headChecks?.[pr] ?? ["failure"]),
      );
    }
    const baseRuns = /\/commits\/([0-9a-f]{40})\/check-runs\?/.exec(path);
    if (baseRuns) {
      if (opts.baseChecksError) {
        return Promise.reject(new Error(opts.baseChecksError));
      }
      const pr = [7, 8, 9].find((p) => mergeBaseOf(p) === baseRuns[1]);
      if (pr === undefined) {
        return Promise.reject(new Error(`unexpected check-runs ${path}`));
      }
      // The check runs as the jq filter of fetchFailedCheckRunsStrict shapes them.
      return Promise.resolve(
        JSON.stringify(
          (opts.baseFailing?.[pr] ?? []).map((name, i) => ({
            id: i + 1,
            name,
            status: "completed",
            conclusion: "failure",
          })),
        ),
      );
    }
    if (path.endsWith("/contents/quality.sh")) {
      return opts.gate === null
        ? Promise.reject(new Error("HTTP 404"))
        : Promise.resolve(opts.gate ?? "cargo clippy --workspace");
    }
    if (path === "repos/owner/product") return Promise.resolve("private");
    if (args[1]?.startsWith("search/issues?")) {
      return Promise.resolve(
        (opts.existing ?? []).map((i) =>
          JSON.stringify({ author: { login: "fleet-bot" }, ...i })
        ).join("\n"),
      );
    }
    if (args[0] === "issue" && args[1] === "create") {
      return Promise.resolve("https://github.com/owner/VibeCoder/issues/99");
    }
    if (args[0] === "issue" && args[1] === "comment") {
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { calls, gh };
}

async function scan(
  fake: FakeGh,
  ledger = emptyShiftLeftLedger(),
  repos = ["owner/product"],
) {
  const logs: string[] = [];
  await runShiftLeftScan({
    repos,
    fleetAuthors: ["fleet-bot"],
    babysitterLogins: ["babysitter[bot]"],
    vibeCoderRepo: "owner/VibeCoder",
    ledger,
    nowMs: NOW,
    execute: true,
    gh: fake.gh,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    withWriteScope: (_repo, action) => action(),
  });
  return { ledger, logs };
}

Deno.test("scan: a clippy failure on three fleet PRs that the local gate runs files one VibeCoder issue", async () => {
  const fake = fakeGh({});
  const { ledger } = await scan(fake);
  const creates = fake.calls.filter((c) =>
    c[0] === "issue" && c[1] === "create"
  );
  assertEquals(creates.length, 1);
  assertEquals(
    creates[0]![creates[0]!.indexOf("--repo") + 1],
    "owner/VibeCoder",
  );
  const body = creates[0]![creates[0]!.indexOf("--body") + 1]!;
  assert(!body.includes("owner/product"));
  assertEquals(Object.values(ledger.filings)[0]?.issueNumber, 99);

  // A second pass with nothing new writes nothing.
  const again = fakeGh({});
  await scan(again, ledger);
  assertEquals(
    again.calls.filter((c) =>
      c[0] === "issue" && (c[1] === "create" || c[1] === "comment")
    ).length,
    0,
  );
});

const issueWrites = (fake: FakeGh) =>
  fake.calls.filter((c) =>
    c[0] === "issue" && (c[1] === "create" || c[1] === "comment")
  );

Deno.test("scan: failures whose heads the owner pushed file nothing (Issue #5320)", async () => {
  const fake = fakeGh({
    pushers: ["owner-human", "owner-human", "owner-human"],
  });
  await scan(fake);
  assertEquals(issueWrites(fake).length, 0);
});

Deno.test("scan: one owner-pushed head leaves two fleet-pushed PRs below the threshold (Issue #5320)", async () => {
  const fake = fakeGh({ pushers: ["fleet-bot", "fleet-bot", "owner-human"] });
  await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    0,
  );
});

Deno.test("scan: heads the babysitter pushed still count (Issue #5320)", async () => {
  const fake = fakeGh({
    pushers: ["babysitter[bot]", "babysitter[bot]", "babysitter[bot]"],
  });
  await scan(fake);
  const creates = fake.calls.filter((c) =>
    c[0] === "issue" && c[1] === "create"
  );
  assertEquals(creates.length, 1);
  assertEquals(
    creates[0]![creates[0]!.indexOf("--repo") + 1],
    "owner/VibeCoder",
  );
});

Deno.test("scan: pusher matching is case-insensitive (Issue #5320)", async () => {
  const fake = fakeGh({ pushers: ["Fleet-Bot", "FLEET-BOT", "fleet-bot"] });
  await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    1,
  );
});

// GitHub rewrites a run's `triggering_actor` to whoever re-ran it; `actor`
// stays the pusher (PR #5325 review). The babysitter re-runs cancelled runs on
// a fleet PR's head whoever pushed it.
Deno.test("scan: owner-pushed heads the fleet re-ran file nothing (Issue #5320)", async () => {
  const fake = fakeGh({
    pushers: ["owner-human", "owner-human", "owner-human"],
    rerunBy: ["fleet-bot", "fleet-bot", "fleet-bot"],
  });
  await scan(fake);
  assertEquals(issueWrites(fake).length, 0);
});

Deno.test("scan: fleet-pushed heads the owner re-ran still file one issue (Issue #5320)", async () => {
  const fake = fakeGh({
    pushers: ["fleet-bot", "fleet-bot", "fleet-bot"],
    rerunBy: ["owner-human", "owner-human", "owner-human"],
  });
  await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    1,
  );
});

Deno.test("scan: the runs listing asks GitHub for each run's actor (Issue #5320)", async () => {
  // The fake returns whole run objects whatever `--jq` asks for, so this pins
  // the projection the two tests above rely on reaching production.
  const fake = fakeGh({});
  await scan(fake);
  const list = fake.calls.find((c) =>
    c.some((a) => a.startsWith("repos/") && a.includes("/actions/runs?"))
  );
  const jq = list?.[list.indexOf("--jq") + 1] ?? "";
  assertEquals(jq.includes("actor: {login: .actor.login}"), true, jq);
});

Deno.test("scan: owner-pushed observations already in the ledger do not count (Issue #5320)", async () => {
  const ledger = emptyShiftLeftLedger();
  recordObservations(
    ledger,
    [7, 8, 9].map((pr) =>
      obs({
        jobId: 1000 + pr,
        runId: 1000 + pr,
        prNumber: pr,
        pushedBy: "owner-human",
      })
    ),
    NOW,
  );
  const fake = fakeGh({
    pushers: ["owner-human", "owner-human", "owner-human"],
  });
  await scan(fake, ledger);
  assertEquals(issueWrites(fake).length, 0);
});

Deno.test("scan: a tool the local gate lacks files the issue in the product repository", async () => {
  const fake = fakeGh({ gate: null });
  await scan(fake);
  const creates = fake.calls.filter((c) =>
    c[0] === "issue" && c[1] === "create"
  );
  assertEquals(creates.length, 1);
  assertEquals(creates[0]![creates[0]!.indexOf("--repo") + 1], "owner/product");
});

Deno.test("scan: an open issue with the marker gets a comment instead of a duplicate", async () => {
  const key = await shiftLeftKey(
    "owner/product",
    "rust-checks",
    "cargo clippy (warnings denied)",
  );
  const fake = fakeGh({
    existing: [{
      number: 42,
      state: "OPEN",
      body: `<!-- VIBE_SHIFT_LEFT:${key} -->`,
    }],
  });
  await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    0,
  );
  const comments = fake.calls.filter((c) =>
    c[0] === "issue" && c[1] === "comment"
  );
  assertEquals(comments.length, 1);
  assertEquals(comments[0]![2], "42");
});

Deno.test("scan: a dry run records and reports but writes nothing", async () => {
  const fake = fakeGh({});
  const logs: string[] = [];
  await runShiftLeftScan({
    repos: ["owner/product"],
    fleetAuthors: ["fleet-bot"],
    babysitterLogins: ["babysitter[bot]"],
    vibeCoderRepo: "owner/VibeCoder",
    ledger: emptyShiftLeftLedger(),
    nowMs: NOW,
    execute: false,
    gh: fake.gh,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    withWriteScope: (_repo, action) => action(),
  });
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] !== "list").length,
    0,
  );
  assert(logs.some((l) => l.includes("would file")));
});

function createsIn(fake: FakeGh): string[] {
  return fake.calls
    .filter((c) => c[0] === "issue" && c[1] === "create")
    .map((c) => c[c.indexOf("--repo") + 1]!);
}

Deno.test("scan: filed issues carry the idle-task label so the fleet works them", async () => {
  const fake = fakeGh({});
  await scan(fake);
  const create = fake.calls.find((c) => c[0] === "issue" && c[1] === "create")!;
  const labels = create.flatMap((a, i) =>
    create[i - 1] === "--label" ? [a] : []
  );
  assert(labels.includes("idle-task"), `labels: ${labels}`);
});

Deno.test("scan: a check missing locally in two repositories is generic, filed once in VibeCoder", async () => {
  const fake = fakeGh({ gate: null });
  await scan(fake, emptyShiftLeftLedger(), ["owner/product", "owner/other"]);
  assertEquals(createsIn(fake), ["owner/VibeCoder"]);
  const create = fake.calls.find((c) => c[0] === "issue" && c[1] === "create")!;
  const body = create[create.indexOf("--body") + 1]!;
  assert(!body.includes("owner/product") && !body.includes("owner/other"));
  assertStringIncludes(body, "2 repositories");
});

Deno.test("scan: a check missing locally in one repository is that repository's issue", async () => {
  const fake = fakeGh({ gate: null });
  await scan(fake);
  assertEquals(createsIn(fake), ["owner/product"]);
});

Deno.test("scan: a job log gh refuses for terminal escapes is fetched again with the flag", async () => {
  const fake = fakeGh({ refuseEscapes: true });
  const { ledger } = await scan(fake);
  assertEquals(ledger.observations.length, 3);
  assertEquals(createsIn(fake), ["owner/VibeCoder"]);
});

Deno.test("scan: a run with no linked PR is matched to its PR by head branch", async () => {
  const fake = fakeGh({ unlinkedRuns: true });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.map((o) => o.prNumber).sort((a, b) => a - b),
    [7, 8, 9],
  );
});

Deno.test("scan: a failing step that names no tool is not blamed on the job's tool (Issue #6092)", async () => {
  const fake = fakeGh({
    job: { name: "shellcheck", steps: [{ name: "Run script tests" }] },
  });
  const { ledger } = await scan(fake);
  assertEquals(ledger.observations, []);
  assert(!fake.calls.some((c) => c[0] === "issue" && c[1] === "create"));
});

Deno.test("scan: a job that names no failing step is known by its own name (Issue #6092)", async () => {
  const fake = fakeGh({ job: { name: "shellcheck", steps: [] } });
  const { ledger } = await scan(fake);
  assertEquals(ledger.observations.map((o) => o.tool), [
    "shellcheck",
    "shellcheck",
    "shellcheck",
  ]);
});

Deno.test("scan: one job whose log is gone is skipped, the rest still count", async () => {
  const fake = fakeGh({ missingLogs: [71] });
  const { ledger, logs } = await scan(fake);
  assertEquals(ledger.observations.length, 2);
  assert(!logs.some((l) => l.includes("scan of owner/product failed")));
});

Deno.test("scan: a marker in an issue someone outside the fleet wrote does not silence the detector", async () => {
  const key = await shiftLeftKey(
    "owner/product",
    "rust-checks",
    "cargo clippy (warnings denied)",
  );
  const fake = fakeGh({
    existing: [{
      number: 13,
      state: "open",
      body: `<!-- VIBE_SHIFT_LEFT:${key} -->`,
      author: { login: "stranger" },
    }],
  });
  await scan(fake);
  assertEquals(createsIn(fake), ["owner/VibeCoder"]);
});

Deno.test("scan: a pass inspects a bounded number of runs and the next pass resumes without re-reading them", async () => {
  const ledger = emptyShiftLeftLedger();
  const run = (fake: FakeGh, nowMs: number) =>
    runShiftLeftScan({
      repos: ["owner/product"],
      fleetAuthors: ["fleet-bot"],
      babysitterLogins: ["babysitter[bot]"],
      vibeCoderRepo: "owner/VibeCoder",
      ledger,
      nowMs,
      execute: false,
      gh: fake.gh,
      log: () => {},
      warn: () => {},
      withWriteScope: (_repo, action) => action(),
      maxRunsPerRepo: 2,
    });
  const first = fakeGh({});
  await run(first, NOW);
  assertEquals(ledger.observations.length, 2);
  const second = fakeGh({});
  await run(second, NOW + 60_000);
  assertEquals(ledger.observations.length, 3);
  const jobReads = second.calls.filter((c) =>
    c.some((a) => /\/actions\/runs\/\d+\/jobs/.test(a))
  );
  assertEquals(jobReads.length, 1);
});

Deno.test("scan: several checks the local gate already runs, in one repository, are one VibeCoder issue", async () => {
  // They share one cause (the fleet pushed without a passing local gate), so
  // one issue lists every tool rather than one near-duplicate per tool.
  const fake = fakeGh({
    twoTools: true,
    gate: "cargo clippy --workspace\ncargo fmt --all -- --check",
  });
  await scan(fake);
  assertEquals(createsIn(fake), ["owner/VibeCoder"]);
  const create = fake.calls.find((c) => c[0] === "issue" && c[1] === "create")!;
  const body = create[create.indexOf("--body") + 1]!;
  assertStringIncludes(body, "cargo clippy");
  assertStringIncludes(body, "cargo fmt");
});

// Issue #5437: a PR inherits a red default branch, so its failures there are
// not the PR's local-gate misses.
Deno.test("scan: a run on a milestone sync branch is not observed, while an identical feature-branch run is (Issue #5437)", async () => {
  const fake = fakeGh({
    headBranches: ["sync/milestone-foo", "issue-8", "issue-9"],
  });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.map((o) => o.prNumber).sort((a, b) => a - b),
    [8, 9],
  );
});

Deno.test("scan: a run on the red-default-branch repair branch is not observed, while the others are (Issue #5437)", async () => {
  const fake = fakeGh({
    headBranches: [
      "fix/red-default-branch-abc123",
      "issue-8",
      "issue-9",
    ],
  });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.map((o) => o.prNumber).sort((a, b) => a - b),
    [8, 9],
  );
});

// Issue #5437: a check that already failed on a PR's base commit was red before
// the PR, so the PR's failure of it is not a local-gate miss.
Deno.test("scan: a check that failed on the base commit is not observed, while the same check on a green base is (Issue #5437)", async () => {
  const fake = fakeGh({ baseFailing: { 7: ["rust-checks"] } });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.map((o) => o.prNumber).sort((a, b) => a - b),
    [8, 9],
  );
});

Deno.test("scan: an unlinked run whose merge base failed the same check is not observed, while an identical unlinked run on a green base is (Issue #5437)", async () => {
  // The PR is found by head branch, so its base comes from the by-branch lookup.
  const fake = fakeGh({
    unlinkedRuns: true,
    baseFailing: { 7: ["rust-checks"] },
  });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.map((o) => o.prNumber).sort((a, b) => a - b),
    [8, 9],
  );
});

Deno.test("scan: a PR's job whose check is red on the base only for another check is still observed (Issue #5437)", async () => {
  const fake = fakeGh({
    twoTools: true,
    baseFailing: { 7: ["rust-checks"] },
  });
  const { ledger } = await scan(fake);
  assertEquals(
    ledger.observations.filter((o) => o.prNumber === 7).map((o) => o.check),
    ["lint"],
  );
  assertEquals(ledger.observations.length, 5);
});

Deno.test("scan: a merge-base read that fails keeps the job counted and logs the cause (Issue #5437)", async () => {
  const fake = fakeGh({ mergeBaseError: "gh: HTTP 502 compare unavailable" });
  const { ledger, logs } = await scan(fake);
  assertEquals(ledger.observations.length, 3);
  assert(
    logs.some((l) =>
      l.includes("run 70") && l.includes("HTTP 502 compare unavailable")
    ),
    `logs: ${logs}`,
  );
});

Deno.test("scan: a linked PR whose response has no user.login fails loudly, naming the field (Issue #5437)", async () => {
  const fake = fakeGh({});
  const gh = (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    if (/\/pulls\/\d+$/.test(path)) {
      return Promise.resolve(JSON.stringify({ base: "main" }));
    }
    return fake.gh(args);
  };
  const { logs } = await scan({ calls: fake.calls, gh });
  assert(
    logs.some((l) =>
      l.includes("shift-left scan of owner/product failed") &&
      l.includes("pulls/7 response has no user.login")
    ),
    `logs: ${logs}`,
  );
});

Deno.test("scan: a base check-runs read that fails keeps the job counted and logs the cause (Issue #5437)", async () => {
  const fake = fakeGh({
    baseChecksError: "gh: HTTP 500 check-runs unavailable",
  });
  const { ledger, logs } = await scan(fake);
  assertEquals(ledger.observations.length, 3);
  assert(
    logs.some((l) =>
      l.includes("run 70") && l.includes("HTTP 500 check-runs unavailable")
    ),
    `logs: ${logs}`,
  );
});

// ---------------------------------------------------------------------------
// A failure the same head later passed was intermittent (Issue #6525).
// ---------------------------------------------------------------------------

const headCheckReads = (fake: FakeGh) =>
  fake.calls.filter((c) =>
    c.some((a) => /\/commits\/[0-9a-f]{40}\/check-runs\?check_name=/.test(a))
  );

Deno.test("scan: a failure that passed on a re-run of the same head is not counted, leaving two PRs below the threshold (Issue #6525)", async () => {
  const fake = fakeGh({ headChecks: { 8: ["failure", "success"] } });
  const { ledger, logs } = await scan(fake);
  assertEquals(issueWrites(fake).length, 0);
  const pr8 = ledger.observations.find((o) => o.prNumber === 8);
  assertEquals(pr8?.passedOnRetry, true);
  assert(
    logs.some((l) => l.includes("PR #8") && l.includes("intermittent")),
    logs.join("\n"),
  );
  // The lookup names the failed check on that PR's head.
  const read = headCheckReads(fake).find((c) =>
    c.some((a) => a.includes("8".repeat(40)))
  );
  assert(read, "PR #8's head check runs were read");
  assertStringIncludes(
    read.find((a) => a.includes("check_name="))!,
    `check_name=${encodeURIComponent("rust-checks")}&filter=all`,
  );
});

Deno.test("scan: a re-run that failed again or is still running keeps every failure counted (Issue #6525)", async () => {
  const fake = fakeGh({
    headChecks: { 7: ["failure", "failure"], 8: ["failure", null] },
  });
  const { ledger } = await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    1,
  );
  assert(ledger.observations.every((o) => !o.passedOnRetry));
  assert(ledger.observations.every((o) => o.retryCheckedMs === NOW));
});

Deno.test("scan: a head check-runs read that fails keeps the failure counted and logs the cause (Issue #6525)", async () => {
  const fake = fakeGh({
    headChecksError: "gh: HTTP 502 check-runs unavailable",
  });
  const { logs } = await scan(fake);
  assertEquals(
    fake.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    1,
  );
  assert(
    logs.some((l) =>
      l.includes("failure is counted") && l.includes("HTTP 502")
    ),
    logs.join("\n"),
  );
});

Deno.test("scan: a group below the threshold reads no head check runs (Issue #6525)", async () => {
  const fake = fakeGh({ pushers: ["fleet-bot", "fleet-bot", "owner-human"] });
  await scan(fake);
  assertEquals(headCheckReads(fake).length, 0);
});

function scanAt(fake: FakeGh, ledger: ShiftLeftLedger, nowMs: number) {
  return runShiftLeftScan({
    repos: ["owner/product"],
    fleetAuthors: ["fleet-bot"],
    babysitterLogins: ["babysitter[bot]"],
    vibeCoderRepo: "owner/VibeCoder",
    ledger,
    nowMs,
    execute: true,
    gh: fake.gh,
    log: () => {},
    warn: () => {},
    withWriteScope: (_repo, action) => action(),
  });
}

Deno.test("scan: a green re-run found once is kept in the ledger and not looked up again (Issue #6525)", async () => {
  const first = fakeGh({ headChecks: { 8: ["success"] } });
  const { ledger } = await scan(first);
  assertEquals(issueWrites(first).length, 0);

  // Well past the recheck interval, a fake that now answers failure for
  // every head neither revives PR 8's failure nor is asked about it.
  const later = fakeGh({});
  await scanAt(later, ledger, NOW + 2 * SHIFT_LEFT_RETRY_RECHECK_MS);
  assertEquals(issueWrites(later).length, 0);
  assertEquals(
    headCheckReads(later).filter((c) =>
      c.some((a) => a.includes("8".repeat(40)))
    ).length,
    0,
  );
});

Deno.test("scan: a lookup that found no pass is asked again only after the recheck interval (Issue #6525)", async () => {
  const first = fakeGh({});
  const { ledger } = await scan(first);
  assertEquals(headCheckReads(first).length, 3);

  const soon = fakeGh({});
  await scanAt(soon, ledger, NOW + SHIFT_LEFT_RETRY_RECHECK_MS - 1);
  assertEquals(headCheckReads(soon).length, 0);

  // After the interval the re-run has had time to finish: PR 7 passed it,
  // so only two PRs count and nothing more is written.
  const later = fakeGh({ headChecks: { 7: ["failure", "success"] } });
  await scanAt(later, ledger, NOW + SHIFT_LEFT_RETRY_RECHECK_MS);
  assertEquals(headCheckReads(later).length, 3);
  assertEquals(
    ledger.observations.find((o) => o.prNumber === 7)?.passedOnRetry,
    true,
  );
  assertEquals(issueWrites(later).length, 0);
});

Deno.test("scan: a ledger written before Issue #6525, with no re-run fields, still counts its failures and is checked for green re-runs", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/shift-left-ledger.json`;
    // The observation shape saved before this change: no passedOnRetry and
    // no retryCheckedMs. The job ids are the ones the fake reports, so the
    // scan reads them as already observed.
    const old = {
      version: 1,
      observations: [7, 8, 9].map((pr) => ({
        repo: "owner/product",
        runId: pr * 10,
        jobId: pr * 10 + 1,
        prNumber: pr,
        headSha: String(pr).repeat(40).slice(0, 40),
        pushedBy: "fleet-bot",
        check: "rust-checks",
        step: "cargo clippy (warnings denied)",
        tool: "cargo clippy",
        codes: ["clippy::indexing_slicing"],
        observedAtMs: NOW - DAY,
      })),
      filings: {},
      lastScanMs: {},
    };
    await Deno.writeTextFile(path, JSON.stringify(old));

    const green = fakeGh({ headChecks: { 9: ["success"] } });
    const { ledger } = await scan(green, await loadShiftLeftLedger(path));
    assertEquals(ledger.observations.length, 3);
    assertEquals(issueWrites(green).length, 0);
    assertEquals(
      ledger.observations.find((o) => o.prNumber === 9)?.passedOnRetry,
      true,
    );

    const red = fakeGh({});
    await scan(red, await loadShiftLeftLedger(path));
    assertEquals(
      red.calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
      1,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
