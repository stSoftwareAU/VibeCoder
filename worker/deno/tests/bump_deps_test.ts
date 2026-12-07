/**
 * Tests for `lib/bump_deps.ts` (Issue #1613).
 *
 * Covers the three scenarios called out in the issue:
 *   1. Script absent → no-op.
 *   2. Script present, clean bump → committed.
 *   3. Script present, bump rejected by audits → reverted.
 *
 * Plus boundary cases: noop (script ran but modified nothing),
 * commit failure path, environment-variable propagation, and the
 * rejection-comment formatter.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  APPLIED_BUMP_NOTE_PREFIX,
  buildBumpAppliedNote,
  buildBumpCommitMessage,
  buildBumpRejectionComment,
  buildBumpSkipNote,
  BUMP_OUTPUT_TAIL_LINES,
  type BumpDepsDeps,
  type BumpInfo,
  DEFAULT_BUMP_QUARANTINE_HOURS,
  effectiveQuarantineHours,
  formatBumpOutputTail,
  MILESTONE_CHILD_BUMP_NOTE,
  runBumpDeps,
} from "../lib/bump_deps.ts";
import {
  auditBumpDiff,
  type BumpAgeAuditResult,
  type BumpAgeVerdict,
} from "../lib/bump_age_audit.ts";
import { readConfiguredMinimumDependencyAge } from "../lib/deno_minimum_dependency_age.ts";
import type { Result } from "../types.ts";

/** An audit result with nothing to block. */
function passingAudit(): BumpAgeAuditResult {
  return {
    verdicts: [],
    blocked: [],
    indeterminate: [],
    unverifiable: [],
    ok: true,
    reason: "",
  };
}

// =============================================================================
// Helpers
// =============================================================================

interface RecordedRun {
  cwd: string;
  scriptPath: string;
  env: Record<string, string>;
}

interface RecordedCommit {
  cwd: string;
  files: string[];
  message: string;
}

interface RecordedRevert {
  cwd: string;
  files: string[];
}

function makeDeps(overrides: Partial<BumpDepsDeps> = {}): BumpDepsDeps {
  return {
    fileExists: () => Promise.resolve(true),
    runScript: () => Promise.resolve({ exitCode: 0, output: "" }),
    getModifiedFiles: () => Promise.resolve([]),
    revertWorkingTree: () => Promise.resolve(),
    savePreRefreshGraph: (): Promise<Result<string>> =>
      Promise.resolve({ ok: true, value: "deadbeef" }),
    commitFiles: (): Promise<Result<string>> =>
      Promise.resolve({ ok: true, value: "cafebabe" }),
    auditBumpedVersions: () => Promise.resolve(passingAudit()),
    readConfiguredAge: () => Promise.resolve({ kind: "absent" }),
    describeGraph: () => Promise.resolve('{"inventories":{}}'),
    ...overrides,
  };
}

// =============================================================================
// Status: absent
// =============================================================================

Deno.test("runBumpDeps - absent when bump-deps.sh is missing", async () => {
  let runScriptCalled = false;
  const result = await runBumpDeps(
    { repoPath: "/tmp/repo" },
    makeDeps({
      fileExists: () => Promise.resolve(false),
      runScript: () => {
        runScriptCalled = true;
        return Promise.resolve({ exitCode: 0, output: "" });
      },
    }),
  );
  assertEquals(result.status, "absent");
  assertEquals(result.files, []);
  assertEquals(result.output, "");
  assertEquals(
    runScriptCalled,
    false,
    "script must not be run when absent",
  );
});

// =============================================================================
// Status: noop (script ran, no files modified)
// =============================================================================

Deno.test(
  "runBumpDeps - noop when script exits 0 but modifies nothing",
  async () => {
    const commits: RecordedCommit[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () =>
          Promise.resolve({ exitCode: 0, output: "Already on latest" }),
        getModifiedFiles: () => Promise.resolve([]),
        commitFiles: (cwd, files, message) => {
          commits.push({ cwd, files, message });
          return Promise.resolve({ ok: true, value: "should-not-happen" });
        },
      }),
    );
    assertEquals(result.status, "noop");
    assertEquals(result.files, []);
    assertEquals(result.output, "Already on latest");
    assertEquals(
      commits.length,
      0,
      "must not commit when nothing changed",
    );
  },
);

// =============================================================================
// Status: applied (clean bump, committed)
// =============================================================================

Deno.test(
  "runBumpDeps - applied: commits modified files and returns sha",
  async () => {
    const commits: RecordedCommit[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo", issueNumber: 1613 },
      makeDeps({
        runScript: () =>
          Promise.resolve({ exitCode: 0, output: "bumped 2 deps" }),
        getModifiedFiles: () =>
          Promise.resolve(["package.json", "package-lock.json"]),
        savePreRefreshGraph: () =>
          Promise.resolve({ ok: true, value: "111aaa" }),
        commitFiles: (cwd, files, message) => {
          commits.push({ cwd, files, message });
          return Promise.resolve({ ok: true, value: "222bbb" });
        },
      }),
    );
    assertEquals(result.status, "applied");
    assertEquals(result.files, ["package.json", "package-lock.json"]);
    assertEquals(result.sha, "222bbb");
    assertEquals(result.beforeBumpSha, "111aaa");
    assertEquals(commits.length, 1);
    assertEquals(commits[0]!.cwd, "/tmp/repo");
    assertEquals(commits[0]!.files, ["package.json", "package-lock.json"]);
    assertStringIncludes(commits[0]!.message, "Issue #1613");
    assertStringIncludes(commits[0]!.message, "bump-deps.sh");
  },
);

// =============================================================================
// Status: rejected_by_script (script exited non-zero)
// =============================================================================

Deno.test(
  "runBumpDeps - rejected_by_script: reverts and reports reason",
  async () => {
    const reverts: RecordedRevert[] = [];
    const commits: RecordedCommit[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () =>
          Promise.resolve({ exitCode: 7, output: "audit: dep XYZ flagged" }),
        getModifiedFiles: () => Promise.resolve(["package.json"]),
        revertWorkingTree: (cwd, files) => {
          reverts.push({ cwd, files });
          return Promise.resolve();
        },
        commitFiles: (cwd, files, message) => {
          commits.push({ cwd, files, message });
          return Promise.resolve({ ok: true, value: "nope" });
        },
      }),
    );
    assertEquals(result.status, "rejected_by_script");
    assertEquals(result.files, ["package.json"]);
    assertStringIncludes(result.output, "audit: dep XYZ flagged");
    assertStringIncludes(result.rejectionReason ?? "", "exited with status 7");
    assertEquals(reverts.length, 1);
    assertEquals(reverts[0]!.files, ["package.json"]);
    assertEquals(
      commits.length,
      0,
      "must not commit a rejected bump",
    );
  },
);

Deno.test(
  "runBumpDeps - rejected_by_script: skips revert when no files modified",
  async () => {
    const reverts: RecordedRevert[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () =>
          Promise.resolve({ exitCode: 1, output: "early failure" }),
        getModifiedFiles: () => Promise.resolve([]),
        revertWorkingTree: (cwd, files) => {
          reverts.push({ cwd, files });
          return Promise.resolve();
        },
      }),
    );
    assertEquals(result.status, "rejected_by_script");
    assertEquals(result.files, []);
    assertEquals(reverts.length, 0, "no files to revert");
  },
);

// =============================================================================
// Commit failure path
// =============================================================================

Deno.test(
  "runBumpDeps - reverts when commit fails after successful script run",
  async () => {
    const reverts: RecordedRevert[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () => Promise.resolve({ exitCode: 0, output: "bumped" }),
        getModifiedFiles: () => Promise.resolve(["go.mod", "go.sum"]),
        commitFiles: () =>
          Promise.resolve({
            ok: false,
            error: new Error("nothing staged"),
          }),
        revertWorkingTree: (cwd, files) => {
          reverts.push({ cwd, files });
          return Promise.resolve();
        },
      }),
    );
    assertEquals(result.status, "rejected_by_script");
    assertEquals(result.files, ["go.mod", "go.sum"]);
    assertStringIncludes(
      result.rejectionReason ?? "",
      "Could not commit bump",
    );
    assertEquals(reverts.length, 1);
    assertEquals(reverts[0]!.files, ["go.mod", "go.sum"]);
  },
);

// =============================================================================
// Environment-variable propagation
// =============================================================================

Deno.test(
  "runBumpDeps - propagates GH_TOKEN_HAS_WORKFLOW_SCOPE and VIBE_BUMP_QUARANTINE_HOURS",
  async () => {
    const recorded: RecordedRun[] = [];
    await runBumpDeps(
      {
        repoPath: "/tmp/repo",
        hasWorkflowScope: true,
        quarantineHours: 72,
      },
      makeDeps({
        runScript: (cwd, scriptPath, env) => {
          recorded.push({ cwd, scriptPath, env });
          return Promise.resolve({ exitCode: 0, output: "" });
        },
      }),
    );
    assertEquals(recorded.length, 1);
    assertEquals(recorded[0]!.cwd, "/tmp/repo");
    assertEquals(recorded[0]!.scriptPath, "/tmp/repo/bump-deps.sh");
    assertEquals(recorded[0]!.env["GH_TOKEN_HAS_WORKFLOW_SCOPE"], "true");
    assertEquals(recorded[0]!.env["VIBE_BUMP_QUARANTINE_HOURS"], "72");
  },
);

Deno.test(
  "runBumpDeps - defaults workflow scope to false and quarantine to 24h",
  async () => {
    const recorded: RecordedRun[] = [];
    await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: (cwd, scriptPath, env) => {
          recorded.push({ cwd, scriptPath, env });
          return Promise.resolve({ exitCode: 0, output: "" });
        },
      }),
    );
    assertEquals(recorded[0]!.env["GH_TOKEN_HAS_WORKFLOW_SCOPE"], "false");
    assertEquals(recorded[0]!.env["VIBE_BUMP_QUARANTINE_HOURS"], "24");
  },
);

// =============================================================================
// Quarantine verification (Issue #3659)
//
// The window used to be advisory: it was exported to a repo-supplied
// `bump-deps.sh` and never verified. These cover the verification of the
// versions the bump actually produced.
// =============================================================================

/** An audit result that blocks, with `reason`. */
function blockingAudit(reason: string): BumpAgeAuditResult {
  const verdict: BumpAgeVerdict = {
    specifier: { registry: "npm", name: "chalk", version: "5.6.2" },
    eligible: false,
    indeterminate: false,
    ageHours: 1,
    publishedAt: "2026-08-02T11:00:00Z",
    reason,
  };
  return {
    verdicts: [verdict],
    blocked: [verdict],
    indeterminate: [],
    unverifiable: [],
    ok: false,
    reason,
  };
}

Deno.test(
  "runBumpDeps - rejects and reverts a bump that ignored the quarantine window",
  async () => {
    const reverts: RecordedRevert[] = [];
    const commits: RecordedCommit[] = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo", quarantineHours: 24 },
      makeDeps({
        getModifiedFiles: () => Promise.resolve(["deno.json", "deno.lock"]),
        auditBumpedVersions: () =>
          Promise.resolve(blockingAudit("chalk@5.6.2 is only 1.0h old")),
        revertWorkingTree: (cwd, files) => {
          reverts.push({ cwd, files });
          return Promise.resolve();
        },
        commitFiles: (cwd, files, message) => {
          commits.push({ cwd, files, message });
          return Promise.resolve({ ok: true, value: "cafebabe" });
        },
      }),
    );
    assertEquals(result.status, "rejected_by_quarantine");
    assertEquals(result.files, ["deno.json", "deno.lock"]);
    assertStringIncludes(result.rejectionReason ?? "", "chalk@5.6.2");
    // The bump must never be committed once it fails the window.
    assertEquals(commits.length, 0);
    assertEquals(reverts.length, 1);
    assertEquals(reverts[0]!.files, ["deno.json", "deno.lock"]);
  },
);

Deno.test(
  "runBumpDeps - commits a bump whose versions clear the window",
  async () => {
    const audited: Array<{ files: string[]; hours: number }> = [];
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo", quarantineHours: 72 },
      makeDeps({
        getModifiedFiles: () => Promise.resolve(["deno.json"]),
        auditBumpedVersions: (_cwd, files, hours) => {
          audited.push({ files, hours });
          return Promise.resolve(passingAudit());
        },
      }),
    );
    assertEquals(result.status, "applied");
    // The audit sees the same window that was exported to the script.
    assertEquals(audited, [{ files: ["deno.json"], hours: 72 }]);
  },
);

Deno.test(
  "runBumpDeps - a no-op bump is not audited",
  async () => {
    let audits = 0;
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        getModifiedFiles: () => Promise.resolve([]),
        auditBumpedVersions: () => {
          audits++;
          return Promise.resolve(passingAudit());
        },
      }),
    );
    assertEquals(result.status, "noop");
    assertEquals(audits, 0);
  },
);

Deno.test(
  "runBumpDeps - audits against the default window when none is supplied",
  async () => {
    const hours: number[] = [];
    await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        getModifiedFiles: () => Promise.resolve(["package.json"]),
        auditBumpedVersions: (_cwd, _files, h) => {
          hours.push(h);
          return Promise.resolve(passingAudit());
        },
      }),
    );
    assertEquals(hours, [DEFAULT_BUMP_QUARANTINE_HOURS]);
  },
);

Deno.test(
  "buildBumpRejectionComment - distinguishes quarantine rejection",
  () => {
    const info: BumpInfo = {
      status: "rejected_by_quarantine",
      files: ["deno.json"],
      output: "",
      rejectionReason: "chalk@5.6.2 is only 1.0h old (< 24h quarantine).",
    };
    const comment = buildBumpRejectionComment(info);
    assertStringIncludes(comment, "quarantine");
    assertStringIncludes(comment, "deno.json");
    assertStringIncludes(comment, "chalk@5.6.2");
  },
);

// =============================================================================
// Rejection-comment formatter
// =============================================================================

Deno.test(
  "buildBumpRejectionComment - empty for non-rejected statuses",
  () => {
    const cases: BumpInfo["status"][] = ["absent", "noop", "applied"];
    for (const status of cases) {
      const info: BumpInfo = { status, files: [], output: "" };
      assertEquals(
        buildBumpRejectionComment(info),
        "",
        `expected empty comment for status ${status}`,
      );
    }
  },
);

Deno.test(
  "buildBumpRejectionComment - mentions files and reason on script rejection",
  () => {
    const info: BumpInfo = {
      status: "rejected_by_script",
      files: ["package.json"],
      output: "audit: dep XYZ flagged",
      rejectionReason: "`bump-deps.sh` exited with status 7 — bump reverted.",
    };
    const comment = buildBumpRejectionComment(info);
    assertStringIncludes(comment, "rejected by `bump-deps.sh`");
    assertStringIncludes(comment, "package.json");
    assertStringIncludes(comment, "exited with status 7");
    assertStringIncludes(comment, "audit: dep XYZ flagged");
  },
);

Deno.test(
  "buildBumpRejectionComment - distinguishes audit rejection",
  () => {
    const info: BumpInfo = {
      status: "rejected_by_audit",
      files: ["go.mod"],
      output: "",
      rejectionReason: "Quality gate passed only without the bump.",
    };
    const comment = buildBumpRejectionComment(info);
    assertStringIncludes(comment, "rejected by quality audit");
    assertStringIncludes(comment, "go.mod");
    assertStringIncludes(comment, "Quality gate passed only without the bump.");
  },
);

// =============================================================================
// Output tail surfaced on rejection (Issue #207)
// =============================================================================

Deno.test(
  "formatBumpOutputTail - keeps the last lines and redacts secrets",
  () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    lines.push("cloning https://x-access-token:ghp_" + "a".repeat(36) + "@x/y");
    const tail = formatBumpOutputTail(lines.join("\n") + "\n");

    assertEquals(tail.split("\n").length, BUMP_OUTPUT_TAIL_LINES);
    assertStringIncludes(tail, "line 50");
    assertStringIncludes(tail, "***REDACTED***");
    assertEquals(
      tail.includes("ghp_"),
      false,
      "a tokenised URL must never reach the log",
    );
    assertEquals(tail.includes("line 30"), false, "older lines are dropped");
  },
);

Deno.test("formatBumpOutputTail - empty output yields an empty tail", () => {
  assertEquals(formatBumpOutputTail(""), "");
  assertEquals(formatBumpOutputTail("\n\n  \n"), "");
});

Deno.test("formatBumpOutputTail - bounds a single runaway line by bytes", () => {
  const tail = formatBumpOutputTail("x".repeat(10_000), { maxBytes: 512 });
  assertEquals(new TextEncoder().encode(tail).length <= 512, true);
  assertStringIncludes(tail, "truncated");
});

Deno.test(
  "runBumpDeps - rejected_by_script: reason and outputTail carry the script's output",
  async () => {
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () =>
          Promise.resolve({
            exitCode: 1,
            output: "deno outdated: failed\nERROR: deno is required\n",
          }),
        getModifiedFiles: () => Promise.resolve(["deno.lock"]),
      }),
    );

    assertEquals(result.status, "rejected_by_script");
    assertStringIncludes(result.outputTail ?? "", "ERROR: deno is required");
    // The captured output is no longer dropped: the reason states why.
    assertStringIncludes(result.rejectionReason ?? "", "exited with status 1");
    assertStringIncludes(
      result.rejectionReason ?? "",
      "ERROR: deno is required",
    );
  },
);

Deno.test(
  "runBumpDeps - rejected_by_script: says so when the script printed nothing",
  async () => {
    const result = await runBumpDeps(
      { repoPath: "/tmp/repo" },
      makeDeps({
        runScript: () => Promise.resolve({ exitCode: 2, output: "" }),
        getModifiedFiles: () => Promise.resolve([]),
      }),
    );
    assertEquals(result.outputTail, "");
    assertStringIncludes(
      result.rejectionReason ?? "",
      "The script produced no output.",
    );
  },
);

// =============================================================================
// Commit-message helper
// =============================================================================

Deno.test("buildBumpCommitMessage - includes issue number when supplied", () => {
  assertEquals(
    buildBumpCommitMessage(1613),
    "chore: bump dependencies via bump-deps.sh (Issue #1613)",
  );
});

Deno.test("buildBumpCommitMessage - omits issue when undefined", () => {
  assertEquals(
    buildBumpCommitMessage(),
    "chore: bump dependencies via bump-deps.sh",
  );
});

// =============================================================================
// Milestone-child skip note (Issue #1775)
// =============================================================================

Deno.test("buildBumpSkipNote - states why a milestone child skipped the bump", () => {
  const info: BumpInfo = {
    status: "skipped_milestone_child",
    files: [],
    output: "",
  };
  assertStringIncludes(buildBumpSkipNote(info), MILESTONE_CHILD_BUMP_NOTE);
  assertStringIncludes(
    buildBumpSkipNote(info),
    "the default branch's own PRs bump and the sync carries them down",
  );
});

Deno.test("buildBumpSkipNote - empty for every other outcome", () => {
  const statuses: BumpInfo["status"][] = [
    "absent",
    "noop",
    "applied",
    "rejected_by_script",
    "rejected_by_quarantine",
    "rejected_by_audit",
  ];
  for (const status of statuses) {
    assertEquals(
      buildBumpSkipNote({ status, files: [], output: "" }),
      "",
      `${status} must not carry the milestone-skip note`,
    );
  }
  assertEquals(buildBumpSkipNote(undefined), "");
});

Deno.test("buildBumpRejectionComment - a milestone skip is not a rejection", () => {
  assertEquals(
    buildBumpRejectionComment({
      status: "skipped_milestone_child",
      files: [],
      output: "",
    }),
    "",
  );
});

// =============================================================================
// Applied-bump note (Issue #4570)
// =============================================================================

Deno.test("buildBumpAppliedNote - names the sha and files of an applied bump", () => {
  const note = buildBumpAppliedNote({
    status: "applied",
    files: ["deno.lock", "package.json"],
    output: "",
    sha: "deadbeefcafe",
    beforeBumpSha: "cafebabe",
  });
  assertStringIncludes(note, APPLIED_BUMP_NOTE_PREFIX);
  assertStringIncludes(note, "(deadbee; `deno.lock`, `package.json`)");
  assertEquals(note.startsWith("\n"), true);
  assertEquals(note.endsWith("\n"), true);
});

Deno.test("buildBumpAppliedNote - omits the sha when none is recorded", () => {
  const note = buildBumpAppliedNote({
    status: "applied",
    files: ["deno.lock"],
    output: "",
  });
  assertStringIncludes(note, APPLIED_BUMP_NOTE_PREFIX);
  assertStringIncludes(note, "(`deno.lock`)");
  assertEquals(note.includes(";"), false);
});

Deno.test("buildBumpAppliedNote - truncates more than eight files", () => {
  const files = Array.from({ length: 11 }, (_, i) => `pkg-${i}.lock`);
  const note = buildBumpAppliedNote({
    status: "applied",
    files,
    output: "",
    sha: "deadbeef",
  });
  assertStringIncludes(note, "`pkg-7.lock`");
  assertEquals(note.includes("`pkg-8.lock`"), false);
  assertStringIncludes(note, "and 3 more");
});

Deno.test("buildBumpAppliedNote - keeps a hostile path on one line", () => {
  const note = buildBumpAppliedNote({
    status: "applied",
    files: ["evil\n`name`\u0007.lock"],
    output: "",
    sha: "deadbeef",
  });
  assertEquals(note.split("\n").length, 3);
  assertStringIncludes(note, "(deadbee; `evilname.lock`)");
});

Deno.test("buildBumpAppliedNote - empty for every other outcome", () => {
  const statuses: BumpInfo["status"][] = [
    "absent",
    "noop",
    "rejected_by_script",
    "rejected_by_quarantine",
    "rejected_by_audit",
    "skipped_milestone_child",
  ];
  for (const status of statuses) {
    assertEquals(
      buildBumpAppliedNote({ status, files: ["deno.lock"], output: "" }),
      "",
      `${status} must not carry the applied-bump note`,
    );
  }
  assertEquals(buildBumpAppliedNote(undefined), "");
});

Deno.test("buildBumpSkipNote - stays empty for an applied bump", () => {
  assertEquals(
    buildBumpSkipNote({
      status: "applied",
      files: ["deno.lock"],
      output: "",
      sha: "deadbeef",
    }),
    "",
  );
});

// =============================================================================
// Configured minimumDependencyAge (Issue #5751)
// =============================================================================

/** Fake a bump script and working tree; the real audit decides whether to keep it. */
async function bumpWithAge(
  config: string,
  publishedAt: string,
  auditNow = new Date("2026-12-01T00:00:00Z"),
) {
  const readNow = new Date("2026-12-01T00:00:00Z");
  const configured = readConfiguredMinimumDependencyAge(
    config,
    "deno.json",
    readNow,
  );
  const before = '{"imports":{"chalk":"npm:chalk@5.0.0"}}';
  const after = '{"imports":{"chalk":"npm:chalk@5.6.2"}}';
  let working = before;
  let committed = before;
  const diff = `--- a/deno.json
+++ b/deno.json
+    "chalk": "npm:chalk@5.6.2"
`;
  const result = await runBumpDeps(
    { repoPath: "/tmp/repo" },
    makeDeps({
      readConfiguredAge: () => Promise.resolve(configured),
      runScript: () => {
        working = after;
        return Promise.resolve({ exitCode: 0, output: "" });
      },
      getModifiedFiles: () =>
        Promise.resolve(working === before ? [] : ["deno.json"]),
      auditBumpedVersions: (_cwd, _files, hours, cutoffMs) =>
        auditBumpDiff(diff, hours, {
          now: () => auditNow,
          fetchPublishTime: () => Promise.resolve(publishedAt),
        }, cutoffMs),
      revertWorkingTree: () => {
        working = committed;
        return Promise.resolve();
      },
      commitFiles: () => {
        committed = working;
        return Promise.resolve({ ok: true, value: "cafebabe" });
      },
    }),
  );
  return { result, working, committed, before, after };
}

Deno.test("runBumpDeps enforces configured duration, fleet floor and rounded boundary", async () => {
  const cases = [
    ["P7D", "2026-11-29T00:00:00Z", false],
    ["P7D", "2026-11-24T00:00:00Z", true],
    ["PT1H", "2026-11-30T01:00:00Z", false],
    ["PT1H", "2026-11-30T00:00:00Z", true],
    ["PT36H30M", "2026-11-29T11:15:00Z", false],
    ["PT36H30M", "2026-11-29T11:00:00Z", true],
  ] as const;
  for (const [age, publishedAt, eligible] of cases) {
    const b = await bumpWithAge(
      JSON.stringify({ minimumDependencyAge: age }),
      publishedAt,
    );
    assertEquals(
      b.result.status,
      eligible ? "applied" : "rejected_by_quarantine",
    );
    assertEquals(b.working, eligible ? b.after : b.before);
    assertEquals(b.committed, eligible ? b.after : b.before);
  }
});

Deno.test("runBumpDeps never admits a release after an absolute cutoff as the clock advances", async () => {
  const config = '{"minimumDependencyAge":"2026-11-28T00:00:00Z"}';
  const auditNow = new Date("2026-12-01T00:10:00Z");
  const rejected = await bumpWithAge(
    config,
    "2026-11-28T00:05:00Z",
    auditNow,
  );
  assertEquals(rejected.result.status, "rejected_by_quarantine");
  assertStringIncludes(
    rejected.result.rejectionReason ?? "",
    "after the configured absolute cutoff",
  );
  assertEquals(rejected.working, rejected.before);
  assertEquals(rejected.committed, rejected.before);
  const accepted = await bumpWithAge(
    config,
    "2026-11-28T00:00:00Z",
    auditNow,
  );
  assertEquals(accepted.result.status, "applied");
  assertEquals(accepted.committed, accepted.after);
});

Deno.test("runBumpDeps refuses unreadable configured age without changing files", async () => {
  const b = await bumpWithAge("{ not json", "2026-11-01T00:00:00Z");
  assertEquals(b.result.status, "rejected_by_quarantine");
  assertEquals(b.result.files, []);
  assertStringIncludes(b.result.rejectionReason ?? "", "deno.json");
  assertStringIncludes(b.result.rejectionReason ?? "", "cannot be parsed");
  assertEquals(b.working, b.before);
  assertEquals(b.committed, b.before);
});

Deno.test("runBumpDeps applies the fleet floor when the configured age is absent", async () => {
  const rejected = await bumpWithAge("{}", "2026-11-30T01:00:00Z");
  assertEquals(rejected.result.status, "rejected_by_quarantine");
  assertEquals(rejected.working, rejected.before);
  const accepted = await bumpWithAge("{}", "2026-11-30T00:00:00Z");
  assertEquals(accepted.result.status, "applied");
  assertEquals(accepted.committed, accepted.after);
});

Deno.test("effectiveQuarantineHours - takes the longer of fleet and configured, whole hours", () => {
  assertEquals(effectiveQuarantineHours(24, { kind: "absent" }), 24);
  assertEquals(
    effectiveQuarantineHours(24, { kind: "hours", hours: 0, source: "x" }),
    24,
  );
  assertEquals(
    effectiveQuarantineHours(24, { kind: "hours", hours: 48.2, source: "x" }),
    49,
  );
});

Deno.test("runBumpDeps refuses overflowing or excessive configured ages before modifying files", async () => {
  for (
    const age of ["9".repeat(400), `P${"9".repeat(400)}D`, "P400000000D"]
  ) {
    const b = await bumpWithAge(
      JSON.stringify({ minimumDependencyAge: age }),
      "2026-11-30T23:55:00Z",
    );
    assertEquals(b.result.status, "rejected_by_quarantine");
    assertStringIncludes(b.result.rejectionReason ?? "", "must be finite");
    assertEquals(b.working, b.before);
    assertEquals(b.committed, b.before);
  }
});

Deno.test("runBumpDeps exports the configured window so the script selects an aged predecessor", async () => {
  const now = new Date("2026-12-01T00:00:00Z");
  const releases = [
    { version: "5.6.2", publishedAt: "2026-11-29T00:00:00Z" },
    { version: "5.6.1", publishedAt: "2026-11-24T00:00:00Z" },
  ];
  let working = "5.0.0";
  let committed = working;
  const result = await runBumpDeps(
    { repoPath: "/tmp/repo" },
    makeDeps({
      readConfiguredAge: () =>
        Promise.resolve(
          readConfiguredMinimumDependencyAge(
            '{"minimumDependencyAge":"P7D"}',
            "deno.json",
            now,
          ),
        ),
      runScript: (_cwd, _path, env) => {
        const hours = Number(env.VIBE_BUMP_QUARANTINE_HOURS);
        const selected = releases.find((release) =>
          now.getTime() - Date.parse(release.publishedAt) >= hours * 3_600_000
        );
        if (selected) working = selected.version;
        return Promise.resolve({ exitCode: 0, output: "" });
      },
      getModifiedFiles: () =>
        Promise.resolve(working === committed ? [] : ["deno.json"]),
      auditBumpedVersions: (_cwd, _files, hours, cutoffMs) =>
        auditBumpDiff(
          `--- a/deno.json
+++ b/deno.json
+    "chalk": "npm:chalk@${working}"
`,
          hours,
          {
            now: () => now,
            fetchPublishTime: (spec) =>
              Promise.resolve(
                releases.find((r) => r.version === spec.version)?.publishedAt,
              ),
          },
          cutoffMs,
        ),
      revertWorkingTree: () => {
        working = committed;
        return Promise.resolve();
      },
      commitFiles: () => {
        committed = working;
        return Promise.resolve({ ok: true, value: "cafebabe" });
      },
    }),
  );
  assertEquals(result.status, "applied");
  assertEquals(working, "5.6.1");
  assertEquals(committed, "5.6.1");
});

Deno.test("a failed pre-refresh checkpoint prevents the optional script running", async () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  let invoked = false;
  const result = await runBumpDeps(
    { repoPath: "/unused" },
    makeDeps({
      savePreRefreshGraph: () =>
        Promise.resolve({
          ok: false,
          error: new Error(`checkpoint hook refused token ${token}`),
        }),
      runScript: () => {
        invoked = true;
        throw new Error("unsafe invocation");
      },
    }),
  );
  assertEquals(result.status, "rejected_by_checkpoint");
  assertStringIncludes(result.rejectionReason ?? "", "checkpoint hook refused");
  assertEquals((result.rejectionReason ?? "").includes(token), false);
  assertEquals(invoked, false);
  const control = await runBumpDeps(
    { repoPath: "/unused" },
    makeDeps({
      runScript: () => {
        invoked = true;
        return Promise.resolve({ exitCode: 0, output: "already eligible" });
      },
    }),
  );
  assertEquals(control.status, "noop");
  assertEquals(invoked, true);
});

Deno.test("restored version reports redact before abridging and contain code fences", () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const comment = buildBumpRejectionComment({
    status: "rejected_by_script",
    files: [],
    output: "",
    rejectionReason: "native updater could not resolve",
    retainedGraph: `npm:safe@1.1.0 ${"x".repeat(11990)}${token} ${
      "y".repeat(30000)
    }\n\`\`\`\n@unexpected`,
  });
  assertStringIncludes(comment, "npm:safe@1.1.0");
  assertStringIncludes(comment, "native updater could not resolve");
  assertEquals(comment.includes(token), false);
  assertEquals(comment.includes("a1B2c3D4e5"), false);
  assertStringIncludes(comment, "\\u0060\\u0060\\u0060");
  assertStringIncludes(comment, "long reports abridged");
});
