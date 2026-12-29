import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  prCompletionReportCommand,
  runPrCompletionCollect,
} from "../commands/pr_completion_report.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { GhJson } from "../lib/pr_completion_snapshot.ts";
import type { WorkerConfig } from "../types.ts";

Deno.test("pr-completion-report --issue-throughput collects completed-issue evidence", async () => {
  let issueReads = 0;
  const dir = await Deno.makeTempDir();
  try {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "issue-throughput": true,
        repos: "org/repo",
        "audit-dir": dir,
        start: "2026-11-01T00:00:00Z",
        end: "2026-11-08T00:00:00Z",
        "expected-revision": "a".repeat(40),
      },
      { ...buildDefaultWorkerConfig(), repos: ["org/repo"] },
      async (path) => {
        if (path === "repos/org/repo") return { default_branch: "main" };
        if (path.includes("issues?state=closed")) issueReads++;
        if (path.includes("issues?state=open")) {
          return [
            { number: 7, labels: [{ name: "work-on" }], body: "" },
            { number: 8, labels: [{ name: "question" }], body: "" },
          ];
        }
        return [];
      },
    );
    assertEquals(result.success, true, result.message);
    assertEquals(issueReads, 1);
    assertEquals(result.data?.report.issueThroughput?.uniqueCompletedIssues, 0);
    // Issue #5989: the same run says what is left, approved issues only.
    assertEquals(result.data?.report.census.items, [{
      kind: "issue",
      repo: "org/repo",
      number: 7,
      class: "in-progress",
      reasons: [],
    }]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report reads a snapshot and returns dated metrics", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const inputPath = `${dir}/snapshot.json`;
    await Deno.writeTextFile(
      inputPath,
      JSON.stringify({
        cohort: {
          start: "2026-10-01T00:00:00Z",
          end: "2026-11-01T00:00:00Z",
          observedAt: "2026-11-02T00:00:00Z",
        },
        prs: [],
        actions: [],
        blockers: [],
        ciRuns: [],
        regressions: [],
        deployments: [],
        expectedDeployment: {
          components: ["worker"],
          revision: "abc",
          policyFingerprint: "a".repeat(64),
          maxHeartbeatAgeHours: 2,
        },
      }),
    );
    const result = await prCompletionReportCommand.execute(
      { input: inputPath },
      {} as WorkerConfig,
    );
    assertEquals(result.success, true);
    assertStringIncludes(result.message, '"unattendedWithin24Hours": null');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report fails loudly for a missing input path", async () => {
  const result = await prCompletionReportCommand.execute(
    { input: "/missing" },
    {} as WorkerConfig,
  );
  assertEquals(result.success, false);
  assertStringIncludes(result.message, "pr-completion-report failed:");
  assert(result.exitCode === undefined);
});

Deno.test("pr-completion-report needs exactly one of --input or --collect, naming both", async () => {
  const neither = await prCompletionReportCommand.execute(
    {},
    {} as WorkerConfig,
  );
  assertEquals(neither.success, false);
  assertStringIncludes(neither.message, "--input");
  assertStringIncludes(neither.message, "--collect");

  const both = await prCompletionReportCommand.execute(
    { input: "/missing", collect: true },
    {} as WorkerConfig,
  );
  assertEquals(both.success, false);
  assertStringIncludes(both.message, "--input");
  assertStringIncludes(both.message, "--collect");
});

Deno.test("pr-completion-report --collect fails loudly without a repository list", async () => {
  const result = await prCompletionReportCommand.execute(
    { collect: true },
    {} as WorkerConfig,
  );
  assertEquals(result.success, false);
  assertStringIncludes(result.message, "--repos");
});

Deno.test("pr-completion-report --collect treats an empty config repo list as no repository list, and uses a non-empty one", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  const empty = await runPrCompletionCollect(
    { collect: true },
    { repos: [] } as unknown as WorkerConfig,
    gh,
    () => "abcdef0123456789",
  );
  assertEquals(empty.success, false);
  assertStringIncludes(empty.message, "--repos");
  // With a configured repo the repository list is accepted, so the run moves
  // on to the revision check instead.
  const configured = await runPrCompletionCollect(
    { collect: true },
    { repos: ["org/repo"] } as unknown as WorkerConfig,
    gh,
    () => undefined,
  );
  assertStringIncludes(configured.message, "--expected-revision");
});

Deno.test("pr-completion-report --collect fails loudly without an expected revision", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  const result = await runPrCompletionCollect(
    { collect: true, repos: "org/repo" },
    {} as WorkerConfig,
    gh,
    () => undefined,
  );
  assertEquals(result.success, false);
  assertStringIncludes(result.message, "--expected-revision");
});

Deno.test("pr-completion-report --collect rejects a --max-prs-per-repo that is not a positive integer", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (const value of ["0", "-1", "two", "1.5", true]) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "max-prs-per-repo": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false, `value ${String(value)}`);
    assertStringIncludes(
      result.message,
      "--max-prs-per-repo must be a positive integer",
    );
  }
});

Deno.test("pr-completion-report --collect rejects an invalid CI call budget", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (const value of ["-1", "two", "1.5", true, ""]) {
    const result = await runPrCompletionCollect(
      {
        repos: "org/repo",
        "expected-revision": "rev1",
        "ci-call-budget": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false);
    assertStringIncludes(
      result.message,
      "--ci-call-budget must be a non-negative integer",
    );
  }
});

Deno.test("pr-completion-report --collect passes the CI call budget to the collector", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) {
        return path.includes("page=1")
          ? [{
            number: 1,
            state: "open",
            created_at: "2026-10-20T00:00:00Z",
            merged_at: null,
            closed_at: null,
            title: "Change",
            body: "",
            labels: [],
            base: { ref: "main" },
            head: { ref: "issue-1", sha: "sha1" },
          }]
          : [];
      }
      if (
        path.startsWith("repos/org/repo/pulls/") ||
        path.startsWith("repos/org/repo/issues/")
      ) return [];
      throw new Error(`unexpected CI request: ${path}`);
    };
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "audit-dir": dir,
        repos: "org/repo",
        "expected-revision": "rev1",
        start: "2026-10-01T00:00:00Z",
        end: "2026-11-01T00:00:00Z",
        "ci-call-budget": "0",
      },
      { repos: ["org/repo"] } as unknown as WorkerConfig,
      gh,
    );
    assertEquals(result.success, true, result.message);
    assertStringIncludes(
      result.message,
      "CI history truncated; collection call budget exhausted",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --collect passes --max-prs-per-repo to the collector and reports the truncation", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const auditDir = `${dir}/audit`;
    await Deno.mkdir(auditDir);
    const open = (number: number) => ({
      number,
      state: "open",
      created_at: "2026-10-20T00:00:00Z",
      merged_at: null,
      closed_at: null,
      title: `Change ${number}`,
      body: "",
      labels: [],
      base: { ref: "main" },
      head: { ref: `issue-${number}`, sha: `sha${number}` },
    });
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) {
        return path.includes("page=1") ? [open(1), open(2)] : [];
      }
      if (path.startsWith("repos/org/repo/pulls/")) return [];
      if (path.startsWith("repos/org/repo/issues/")) return [];
      if (path.includes("/check-runs?")) {
        return { total_count: 0, check_runs: [] };
      }
      if (path.includes("/actions/runs?")) {
        return { total_count: 0, workflow_runs: [] };
      }
      throw new Error(`unrouted gh path: ${path}`);
    };
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "audit-dir": auditDir,
        repos: "org/repo",
        "expected-revision": "rev1",
        start: "2026-10-01T00:00:00Z",
        end: "2026-11-01T00:00:00Z",
        "max-prs-per-repo": "1",
      },
      { repos: ["org/repo"] } as unknown as WorkerConfig,
      gh,
    );
    assertEquals(result.success, true);
    assertEquals(result.data?.truncatedRepos, ["org/repo"]);
    assertEquals(result.data?.report.coverage.truncatedRepos, ["org/repo"]);
    assertStringIncludes(result.message, "TRUNCATED: org/repo");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --collect writes a snapshot that --input reproduces", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const auditDir = `${dir}/audit`;
    await Deno.mkdir(auditDir);
    const target = `${dir}/snapshot.json`;
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) return [];
      throw new Error(`unrouted gh path: ${path}`);
    };
    const config = { repos: ["org/repo"] } as unknown as WorkerConfig;
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "audit-dir": auditDir,
        "expected-revision": "rev1",
        start: "2026-10-01T00:00:00Z",
        end: "2026-11-01T00:00:00Z",
        "write-snapshot": target,
      },
      config,
      gh,
    );
    assertEquals(result.success, true);
    assertStringIncludes(result.message, "coverage: audit dir");
    assertStringIncludes(result.message, '"prCount": 0');
    assertEquals(result.data?.truncatedRepos, []);

    const reread = await prCompletionReportCommand.execute(
      { input: target },
      {} as WorkerConfig,
    );
    assertEquals(reread.success, true);
    assertStringIncludes(reread.message, '"prCount": 0');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --collect rejects a --review-log that names no file", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (const value of [true, ",", " , "]) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "review-log": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false, `value ${String(value)}`);
    assertStringIncludes(
      result.message,
      "--review-log <log.jsonl,...> must name at least one file",
    );
  }
});

Deno.test("pr-completion-report --collect notes a --review-log it cannot read, and notes the missing review-log source when none is given", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const auditDir = `${dir}/audit`;
    await Deno.mkdir(auditDir);
    const missing = `${dir}/logs/absent.jsonl`;
    const open = {
      number: 1,
      state: "open",
      created_at: "2026-10-20T00:00:00Z",
      merged_at: null,
      closed_at: null,
      title: "Change 1",
      body: "",
      labels: [],
      base: { ref: "main" },
      head: { ref: "issue-1", sha: "sha1" },
    };
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) {
        return path.includes("page=1") ? [open] : [];
      }
      if (path.startsWith("repos/org/repo/pulls/1/reviews")) {
        return [{
          id: 601,
          state: "APPROVED",
          body: "",
          submitted_at: "2026-10-20T01:00:00Z",
          user: { id: 7001, login: "review-bot[bot]" },
        }];
      }
      if (path.startsWith("repos/org/repo/pulls/")) return [];
      if (path.startsWith("repos/org/repo/issues/")) return [];
      if (path.includes("/check-runs?")) {
        return { total_count: 0, check_runs: [] };
      }
      if (path.includes("/actions/runs?")) {
        return { total_count: 0, workflow_runs: [] };
      }
      throw new Error(`unrouted gh path: ${path}`);
    };
    const args = {
      collect: true,
      "audit-dir": auditDir,
      repos: "org/repo",
      "expected-revision": "rev1",
      start: "2026-10-01T00:00:00Z",
      end: "2026-11-01T00:00:00Z",
    };
    const config = { repos: ["org/repo"] } as unknown as WorkerConfig;

    const withLog = await runPrCompletionCollect(
      { ...args, "review-log": missing },
      config,
      gh,
    );
    assertEquals(withLog.success, true);
    assert(
      withLog.data?.coverageNotes.includes(
        `review log ${missing} is missing; skipped`,
      ),
    );
    assertStringIncludes(withLog.message, `coverage: review log ${missing}`);

    const withoutLog = await runPrCompletionCollect(args, config, gh);
    assertEquals(withoutLog.success, true);
    assertEquals(withoutLog.data?.report.delivery.reviewRounds, 0);
    assertStringIncludes(
      withoutLog.message,
      "coverage: 1 review event on 1 PR had no review-log source",
    );

    const attributed = await runPrCompletionCollect(
      { ...args, "human-actor-id": "7001" },
      config,
      gh,
    );
    assertEquals(attributed.success, true);
    assertEquals(
      attributed.data?.report.delivery.reviewRounds,
      1,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --collect rejects a non-numeric --human-actor-id before any read", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (const value of ["alice", "1,bot", "0x2", true]) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "human-actor-id": value,
      },
      {} as WorkerConfig,
      gh,
    );
    assertEquals(result.success, false, `value ${String(value)}`);
    assertStringIncludes(result.message, "--human-actor-id must be");
  }
});

Deno.test("pr-completion-report --collect refuses a bad --max-heartbeat-age-hours or --end before any read", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (const value of ["0", "-2", "soon"]) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "max-heartbeat-age-hours": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false, `value ${value}`);
    assertStringIncludes(
      result.message,
      "--max-heartbeat-age-hours must be a positive number",
    );
  }
  const badEnd = await runPrCompletionCollect(
    {
      collect: true,
      repos: "org/repo",
      "expected-revision": "rev1",
      end: "2026-11-01",
    },
    {} as WorkerConfig,
    gh,
    () => undefined,
  );
  assertEquals(badEnd.success, false);
  assertStringIncludes(
    badEnd.message,
    "--end must be a UTC (Z) ISO timestamp",
  );
});

Deno.test("pr-completion-report --collect names the snapshot path when it cannot be written", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const auditDir = `${dir}/audit`;
    await Deno.mkdir(auditDir);
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) return [];
      throw new Error(`unrouted gh path: ${path}`);
    };
    // The parent directory does not exist, so the atomic write must fail.
    const target = `${dir}/no-such-dir/snapshot.json`;
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "audit-dir": auditDir,
        repos: "org/repo",
        "expected-revision": "rev1",
        "write-snapshot": target,
      },
      { repos: ["org/repo"] } as unknown as WorkerConfig,
      gh,
    );
    assertEquals(result.success, false);
    assertStringIncludes(
      result.message,
      `could not write snapshot ${target}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --input refuses a non-string value as a missing path", async () => {
  for (const value of [42, true]) {
    const result = await prCompletionReportCommand.execute(
      { input: value },
      {} as WorkerConfig,
    );
    assertEquals(result.success, false, `value ${String(value)}`);
    assertStringIncludes(result.message, "--input <path> is required");
  }
});

/** The one refusal message for a malformed or a duplicate --expected-inventory. */
const INVENTORY_REFUSAL =
  "--expected-inventory must be a unique comma-separated list of hostId/component entries";

Deno.test("pr-completion-report --collect refuses a malformed --expected-inventory entry before any read, with the inventory message", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  // Each value is malformed: no slash, an empty host, an empty component, an
  // upper-case component, a space in the host, or a flag with no value.
  for (
    const value of [
      "host-a",
      "/worker",
      "host-a/",
      "host-a/Worker",
      "host a/worker",
      true,
    ]
  ) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "expected-inventory": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false, `value ${String(value)}`);
    assertStringIncludes(result.message, INVENTORY_REFUSAL);
  }
});

Deno.test("pr-completion-report --collect refuses a duplicate --expected-inventory entry before any read, with the inventory message", async () => {
  const gh: GhJson = () => Promise.reject(new Error("must not be called"));
  for (
    const value of [
      "host-a/worker,host-a/worker",
      "host-a/worker, host-a/worker",
    ]
  ) {
    const result = await runPrCompletionCollect(
      {
        collect: true,
        repos: "org/repo",
        "expected-revision": "rev1",
        "expected-inventory": value,
      },
      {} as WorkerConfig,
      gh,
      () => undefined,
    );
    assertEquals(result.success, false, `value ${value}`);
    assertStringIncludes(result.message, INVENTORY_REFUSAL);
  }
});

Deno.test("pr-completion-report --collect accepts legal --expected-inventory entries and passes them into the report", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const auditDir = `${dir}/audit`;
    await Deno.mkdir(auditDir);
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) return [];
      throw new Error(`unrouted gh path: ${path}`);
    };
    const config = { repos: ["org/repo"] } as unknown as WorkerConfig;
    const collect = (inventory: string) =>
      runPrCompletionCollect(
        {
          collect: true,
          "audit-dir": auditDir,
          "expected-revision": "rev1",
          start: "2026-10-01T00:00:00Z",
          end: "2026-11-01T00:00:00Z",
          "expected-inventory": inventory,
        },
        config,
        gh,
      );
    // A single legal entry has the same shape as the refused ones above.
    const single = await collect("host-a/worker");
    assertEquals(single.success, true);
    assertEquals(
      single.data?.report.deployment.expectedHostComponents,
      ["host-a/worker"],
    );
    // Several distinct entries, in any order, all reach the report, sorted.
    const several = await collect("host-b/reviewer, host-a/worker");
    assertEquals(several.success, true);
    assertEquals(
      several.data?.report.deployment.expectedHostComponents,
      ["host-a/worker", "host-b/reviewer"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A study protocol whose windows fit the fixed collection cohort below. */
const STUDY_PROTOCOL = {
  version: 1,
  publicRepos: ["org/repo"],
  before: { start: "2026-10-10T00:00:00Z", end: "2026-10-15T00:00:00Z" },
  after: { start: "2026-10-18T00:00:00Z", end: "2026-10-25T00:00:00Z" },
  cutoff: "2026-10-26T00:00:00Z",
  prEvidence: [],
  adjudications: [],
  regression: null,
};

Deno.test("pr-completion-report --study failures name the cause", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) return [];
      throw new Error(`unrouted gh path: ${path}`);
    };
    const input = `${dir}/snapshot.json`;
    const collect = {
      collect: true,
      "audit-dir": dir,
      repos: "org/repo",
      "expected-revision": "rev1",
      start: "2026-10-01T00:00:00Z",
      end: "2026-11-01T00:00:00Z",
    };
    const config = { repos: ["org/repo"] } as unknown as WorkerConfig;
    const written = await runPrCompletionCollect(
      { ...collect, "write-snapshot": input },
      config,
      gh,
    );
    assertEquals(written.success, true, written.message);
    const misordered = `${dir}/misordered.json`;
    await Deno.writeTextFile(
      misordered,
      JSON.stringify({ ...STUDY_PROTOCOL, after: STUDY_PROTOCOL.before }),
    );
    for (
      const [study, cause] of [
        [`${dir}/absent-study.json`, "absent-study.json"],
        [misordered, "study windows must be ordered and non-overlapping"],
      ] as const
    ) {
      for (
        const result of [
          await prCompletionReportCommand.execute(
            { input, study },
            {} as WorkerConfig,
          ),
          await runPrCompletionCollect({ ...collect, study }, config, gh),
        ]
      ) {
        assertEquals(result.success, false);
        assertStringIncludes(result.message, "pr-completion-report failed: ");
        assertStringIncludes(result.message, cause);
      }
    }
    const study = `${dir}/study.json`;
    await Deno.writeTextFile(study, JSON.stringify(STUDY_PROTOCOL));
    const target = `${dir}/no-such-dir/snapshot.json`;
    const unwritten = await runPrCompletionCollect(
      { ...collect, study, "write-snapshot": target },
      config,
      gh,
    );
    assertEquals(unwritten.success, false);
    assertStringIncludes(
      unwritten.message,
      `could not write snapshot ${target}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pr-completion-report --collect --study prints only the study and sends coverage notices to stderr", async () => {
  const dir = await Deno.makeTempDir();
  const originalError = console.error;
  const stderr: string[] = [];
  try {
    const study = `${dir}/study.json`;
    await Deno.writeTextFile(study, JSON.stringify(STUDY_PROTOCOL));
    const ledger = `${dir}/private-ledger.jsonl`;
    await Deno.writeTextFile(ledger, "not json\n");
    const reviewLog = `${dir}/log.jsonl`;
    await Deno.writeTextFile(
      reviewLog,
      JSON.stringify({
        at: "2026-10-12T01:00:00Z",
        repo: "org/repo",
        number: 1,
        title: "Change 1",
        url: "u",
        headSha: "sha1",
        outcome: "changes_requested",
        summary: "s",
        findings: [{ file: "a.ts", line: 1, problem: "broken" }],
        testChangeNotes: [],
        removedTests: [],
      }) + "\n",
    );
    const pr = (number: number) => ({
      number,
      state: "open",
      created_at: "2026-10-12T00:00:00Z",
      merged_at: null,
      closed_at: null,
      title: `Change ${number}`,
      body: "",
      labels: [],
      base: { ref: "main" },
      head: { ref: `issue-${number}`, sha: `sha${number}` },
    });
    const gh: GhJson = async (path) => {
      if (path === "repos/org/repo") return { default_branch: "main" };
      if (path.startsWith("repos/org/repo/pulls?")) {
        return path.includes("page=1") ? [pr(1), pr(2)] : [];
      }
      if (path === "repos/org/repo/pulls/1") {
        return { additions: 3, deletions: 1, user: { login: "Fleet-Bot" } };
      }
      if (path.startsWith("repos/org/repo/pulls/1/reviews")) {
        return [{
          id: 601,
          state: "CHANGES_REQUESTED",
          body: "",
          submitted_at: "2026-10-12T01:00:00Z",
          user: { id: 7001, login: "review-bot[bot]" },
        }];
      }
      if (path.startsWith("repos/org/repo/pulls/")) return [];
      if (path.startsWith("repos/org/repo/issues/")) return [];
      if (path.includes("/check-runs?")) {
        return { total_count: 0, check_runs: [] };
      }
      if (path.includes("/actions/runs?")) {
        return { total_count: 0, workflow_runs: [] };
      }
      throw new Error(`unrouted gh path: ${path}`);
    };
    const snapshot = `${dir}/snapshot.json`;
    console.error = (...args: unknown[]) => void stderr.push(args.join(" "));
    const result = await runPrCompletionCollect(
      {
        collect: true,
        "audit-dir": dir,
        repos: "org/repo",
        "expected-revision": "rev1",
        start: "2026-10-01T00:00:00Z",
        end: "2026-11-01T00:00:00Z",
        "max-prs-per-repo": "1",
        "review-log": reviewLog,
        "lifecycle-ledger": ledger,
        "write-snapshot": snapshot,
        study,
      },
      {
        repos: ["org/repo"],
        fleetPrAuthors: ["fleet-bot"],
      } as unknown as WorkerConfig,
      gh,
      () => undefined,
    );
    console.error = originalError;
    assertEquals(result.success, true, result.message);

    const report = JSON.parse(result.message);
    assertEquals(report.rows.length, 1);
    const row = report.rows[0];
    assertEquals(
      [row.repo, row.number, row.period, row.censored, row.sendBacks],
      ["org/repo", 1, "before", true, 1],
    );
    assertEquals(row.findings.length, 1);
    assertEquals(row.fleetAuthored, true);
    assertEquals(report.fleetPeriods[0].prs, 1);
    assertEquals(result.message.includes("private-ledger"), false);
    assertEquals(result.message.includes("TRUNCATED"), false);

    const ledgerNote = (note: string) =>
      note.includes("lifecycle ledger") && note.includes(ledger);
    assertEquals(result.data?.coverageNotes.some(ledgerNote), true);
    assertEquals(result.data?.truncatedRepos, ["org/repo"]);
    assertEquals(
      stderr.some((l) => l.startsWith("coverage: ") && ledgerNote(l)),
      true,
    );
    assertEquals(
      stderr.some((l) => l.startsWith("TRUNCATED: org/repo")),
      true,
    );

    const written = JSON.parse(await Deno.readTextFile(snapshot));
    assertEquals(written.reviewStudyEvidence.logs.length, 1);
    const replay = await prCompletionReportCommand.execute(
      { input: snapshot, study },
      {} as WorkerConfig,
    );
    assertEquals(replay.success, true, replay.message);
    assertEquals(replay.message, result.message);
  } finally {
    console.error = originalError;
    await Deno.remove(dir, { recursive: true });
  }
});
