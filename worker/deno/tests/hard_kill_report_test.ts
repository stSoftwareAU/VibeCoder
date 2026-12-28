/**
 * Tests for reporting hard-killed runs on the next worker start (Issue #4254,
 * piece A). Every filing test asserts against a recorded fake-gh call log and
 * an in-memory filesystem, so no test touches GitHub or the host's log
 * directory.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import { GUEST_EXITED_REASON } from "../lib/guest_silence_watch.ts";
import type { HardKillEvidence } from "../lib/hard_kill_evidence.ts";
import { agentProviderById, agentProviderIds } from "../lib/agent_provider.ts";
import { HARD_KILL_EVIDENCE_VERSION } from "../lib/hard_kill_evidence.ts";
import {
  defaultHardKillSeams,
  fileHardKillIssue,
  formatHardKillBody,
  formatHardKillTitle,
  HARD_KILL_ARCHIVE_DIR,
  HARD_KILL_FAILURE_CLASS,
  hardKillLastStep,
  type HardKillSeams,
  hardKillSignature,
  hardKillSource,
  hardKillTerminalRun,
  parseHardKillEvidence,
  reportPendingHardKills,
} from "../lib/hard_kill_report.ts";
import {
  formatRunFailureMarker,
  parseRunFailureMarker,
  RUN_FAILURE_FAMILY_ID,
  RUN_FAILURE_FOLLOWUP_WINDOW_SECONDS,
  RUN_FAILURE_TARGET_REPO,
} from "../lib/run_failure_issue.ts";
import {
  buildIssueRunCallbackContext,
  type CallbackContextSeams,
  type CallbackIdentity,
  callbackOutcomeFromRun,
} from "../lib/run_callback_context.ts";
import {
  buildCallbackContextDocument,
  CALLBACK_SCHEMA_VERSION,
  type TerminalIssueRun,
} from "../lib/run_callbacks.ts";
import {
  getFleetTelemetry,
  recordOutcome,
  resetFleetTelemetry,
  startFleetTelemetry,
} from "../lib/fleet_telemetry.ts";
import type { SelfDiagnosticFiling } from "../lib/self_diagnostic_attestation.ts";

/** The fleet account the fixtures file as; every call states the fleet. */
const FLEET_LOGIN = "vibe-coder-bot";
const FLEET: readonly string[] = [FLEET_LOGIN];
const DIR = "/var/log/vibe";
/** 2026-10-25T01:30:00Z, the evidence's capture time, in epoch seconds. */
const NOW = Date.parse("2026-10-25T01:30:00.000Z") / 1000;
/** A secret-shaped GitHub token (`ghp_` + 36 base62); must never be filed. */
const TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const LAST_LOG_LINE =
  "[2026-10-25 01:27:18Z] INFO: [s1 stSoftwareAU/VibeCoder#4254] [phase] execute (stSoftwareAU/VibeCoder#4254): still running · 1m0s elapsed host=s1";

/** A valid evidence file; `over` and `ev` override fields for one test. */
function makeEvidence(
  over: Partial<Omit<HardKillEvidence, "evidence">> = {},
  ev: Partial<HardKillEvidence["evidence"]> = {},
): HardKillEvidence {
  const base: HardKillEvidence = {
    version: HARD_KILL_EVIDENCE_VERSION,
    capturedAt: "2026-10-25T01:30:00.000Z",
    host: "s1",
    container: "vibe-coder-s1-4254",
    runId: "vibe-mh5abc-abcdef",
    trigger: "watchdog",
    reason: "the launcher's 8100s watchdog deadline expired",
    lastLogLine: LAST_LOG_LINE,
    lastLogTimestamp: "2026-10-25 01:27:18Z",
    lastToolCall: "Bash: deno task test:unit",
    evidence: {
      workerLogTail:
        `[2026-10-25 01:26:18Z] INFO: [s1 stSoftwareAU/VibeCoder#4254] [phase] setup (stSoftwareAU/VibeCoder#4254): ok\n${LAST_LOG_LINE}`,
      agentTranscriptTail: `tool call Bash, token ${TOKEN}`,
      bootLogs: "boot ok",
      guest: {
        ps: "PID CMD\n1 init",
        meminfo: "MemTotal: 1024 kB",
        pressureCpu: "some avg10=0.00",
        pressureMemory: "some avg10=99.00",
        pressureIo: "some avg10=0.00",
      },
      hostState: {
        disk: "available=3435973837 total=493921239040",
        memory: "level=high available=858993459 total=17179869184",
      },
    },
  };
  return {
    ...base,
    ...(over.trigger === "pre_launch"
      ? { reason: "pre-launch scan found no live launcher process for it" }
      : {}),
    ...over,
    evidence: { ...base.evidence, ...ev },
  };
}

function json(evidence: unknown): string {
  return JSON.stringify(evidence);
}

function evidenceName(container: string, epoch: number): string {
  return `hard-kill-${container}-${epoch}.json`;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function argAfter(args: string[], flag: string): string {
  return args[args.indexOf(flag) + 1]!;
}

interface SeedIssue {
  number: number;
  body: string;
  author?: string;
}

interface SeedComment {
  id: number;
  body: string;
  author?: string;
}

/**
 * A fake gh: open issues and their comments live in memory, answering the
 * calls the production code makes the way the real gh does. `failVerb` makes
 * one verb reject with `failMessage`.
 */
function fakeGh(
  opts: {
    issues?: SeedIssue[];
    comments?: SeedComment[];
    failVerb?: "list" | "create";
    failMessage?: string;
    /** The search index lags: a list never returns an issue this fake created. */
    searchLags?: boolean;
  } = {},
) {
  const calls: string[][] = [];
  const issues = (opts.issues ?? []).map((i) => ({
    ...i,
    author: i.author ?? FLEET_LOGIN,
  }));
  const comments = (opts.comments ?? []).map((c) => ({
    ...c,
    author: c.author ?? FLEET_LOGIN,
  }));
  const creates: string[][] = [];
  const commentCalls: string[][] = [];
  const patches: string[][] = [];
  const ghFn = (args: string[]): Promise<string> => {
    calls.push(args);
    const isList = args[0] === "issue" && args[1] === "list";
    const isCreate = args[0] === "issue" && args[1] === "create";
    const isComment = args[0] === "issue" && args[1] === "comment";
    const isPatch = args[0] === "api" && args.includes("PATCH");
    if (isList && opts.failVerb === "list") {
      return Promise.reject(new Error(opts.failMessage ?? "gh: HTTP 500"));
    }
    if (isCreate && opts.failVerb === "create") {
      return Promise.reject(new Error(opts.failMessage ?? "gh: HTTP 500"));
    }
    if (isList) {
      return Promise.resolve(
        JSON.stringify(
          issues.filter((i) => !(opts.searchLags && i.number > 9000)).map((
            i,
          ) => ({
            number: i.number,
            body: i.body,
            author: { login: i.author },
          })),
        ),
      );
    }
    if (isCreate) {
      creates.push(args);
      const n = 9000 + creates.length;
      issues.push({
        number: n,
        body: argAfter(args, "--body"),
        author: FLEET_LOGIN,
      });
      return Promise.resolve(
        `https://github.com/${RUN_FAILURE_TARGET_REPO}/issues/${n}\n`,
      );
    }
    if (isComment) {
      commentCalls.push(args);
      comments.push({
        id: 500 + commentCalls.length,
        body: argAfter(args, "--body"),
        author: FLEET_LOGIN,
      });
      return Promise.resolve("");
    }
    if (isPatch) {
      patches.push(args);
      const id = parseInt(args[3]!.split("/").pop()!, 10);
      const target = comments.find((c) => c.id === id);
      if (target) target.body = args[5]!.slice("body=".length);
      return Promise.resolve("");
    }
    // The follow-up lookup: the comment list the production --jq renders.
    return Promise.resolve(
      JSON.stringify(
        comments.map((c) => ({ id: c.id, body: c.body, author: c.author })),
      ),
    );
  };
  return { ghFn, calls, creates, commentCalls, patches };
}

type FakeGh = ReturnType<typeof fakeGh>;

/** An in-memory evidence directory; `archiveFails` names files that refuse archiving. */
function fakeFs(
  files: Record<string, string>,
  opts: { archiveFails?: string[]; listError?: unknown } = {},
) {
  const store = new Map<string, string>(Object.entries(files));
  const archived: string[] = [];
  const seams: HardKillSeams = {
    listEvidenceFiles: () =>
      opts.listError !== undefined
        ? Promise.reject(opts.listError)
        : Promise.resolve([...store.keys()]),
    readTextFile: (path) => {
      const text = store.get(baseName(path));
      return text === undefined
        ? Promise.reject(new Deno.errors.NotFound(path))
        : Promise.resolve(text);
    },
    pruneArchive: () => Promise.resolve(),
    archiveFile: (path) => {
      const name = baseName(path);
      if (opts.archiveFails?.includes(name)) {
        return Promise.reject(new Error("EBUSY: resource busy"));
      }
      store.delete(name);
      archived.push(name);
      return Promise.resolve();
    },
  };
  return { seams, store, archived };
}

type FakeFs = ReturnType<typeof fakeFs>;

/** Run one pass of the reporter against the fakes, recording every effect. */
async function report(
  fs: FakeFs,
  gh: FakeGh,
  extra: Partial<Parameters<typeof reportPendingHardKills>[0]> = {},
) {
  const runs: TerminalIssueRun[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const recordings: SelfDiagnosticFiling[] = [];
  const counter = { failures: 0 };
  const summary = await reportPendingHardKills({
    evidenceDir: DIR,
    ghFn: gh.ghFn,
    seams: fs.seams,
    factsSeams: {
      listArchivedFiles: () => Promise.resolve([]),
      readTextFile: fs.seams.readTextFile,
      markFactsPosted: () =>
        Promise.reject(new Error("unexpected archive write")),
    },
    runFailureCallback: (run) => {
      runs.push(run);
      return Promise.resolve();
    },
    countFailure: () => {
      counter.failures++;
    },
    nowSeconds: NOW,
    log: (m) => logs.push(m),
    logError: (m) => errors.push(m),
    logWarn: (m) => warnings.push(m),
    fleetAuthors: FLEET,
    recordFiling: (f) => {
      recordings.push(f);
      return Promise.resolve(true);
    },
    ...extra,
  });
  return { summary, runs, logs, errors, warnings, recordings, counter };
}

// ---------------------------------------------------------------------------
// Acceptance criteria: filing, dedup, callback, count, retry, payload.
// ---------------------------------------------------------------------------

Deno.test("AC1: one evidence file files exactly one bug issue with the facts and no secret", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
  });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(r.summary, { found: 1, reported: 1, kept: 0 });
  assertEquals(gh.creates.length, 1);
  const args = gh.creates[0]!;
  assertEquals(args.filter((a) => a === "--label").length, 1);
  assertEquals(argAfter(args, "--label"), "bug");
  const body = argAfter(args, "--body");
  assertEquals(parseRunFailureMarker(body), "hard-kill-watchdog-execute");
  for (
    const needle of [
      "**Host:** `s1`",
      "**Container:** `vibe-coder-s1-4254`",
      "**Run id:** `vibe-mh5abc-abcdef`",
      "**Handler:** `watchdog`",
      "**Phase:** `execute`",
      "**Last log time:** 2026-10-25 01:27:18Z",
    ]
  ) {
    assertStringIncludes(body, needle);
  }
  assertFalse(body.includes("ghp_"), "the token prefix must be redacted");
  assertFalse(body.includes("a1B2c3D4e5F6"), "the token body must be redacted");

  assertEquals(r.runs.length, 1);
  assertEquals(r.runs[0]!.runId, "vibe-mh5abc-abcdef");
  assertEquals(
    callbackOutcomeFromRun(r.runs[0]!)?.failureClass,
    HARD_KILL_FAILURE_CLASS,
  );
  assertEquals(r.counter.failures, 1);
  assertEquals(fs.store.size, 0, "the reported file leaves the pending set");
  assertEquals(
    fs.archived.length,
    1,
    "and is archived on the host, not deleted",
  );
  assertEquals(r.recordings.length, 1);
  assertEquals(r.recordings[0]!.familyId, RUN_FAILURE_FAMILY_ID);
});

Deno.test("AC2: a repeat signature comments on the open issue and never files a second", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255" }),
    ),
  });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(gh.creates.length, 1, "exactly one issue create");
  assertEquals(gh.commentCalls.length, 1, "the first repeat comments");
  assertEquals(gh.commentCalls[0]![2], "9001", "on the filed issue");
  assertEquals(r.summary, { found: 2, reported: 2, kept: 0 });
  assertEquals(r.runs.length, 2);
  assertEquals(r.counter.failures, 2);
});

Deno.test("AC1: no evidence text, log line, tool call or source repo reaches the public issue (Issue #4315 review)", async () => {
  // The issue lands in a public repository, and a killed run may have been
  // working a private one: none of its text may be posted (SECURITY.md).
  const PRIVATE = "stSoftwareAU/Private-Repo#77";
  const evidence = makeEvidence(
    {
      lastLogLine: `[phase] execute (${PRIVATE}) MARK-LASTLINE`,
      lastToolCall: "Read: src/MARK-TOOLCALL.ts",
    },
    {
      workerLogTail: `${PRIVATE} MARK-WORKERLOG`,
      agentTranscriptTail: "MARK-TRANSCRIPT private file contents",
      bootLogs: "MARK-BOOT",
      guest: {
        ps: "1 deno run MARK-PS --repo private",
        meminfo: "MARK-MEMINFO",
        pressureCpu: "MARK-CPU",
        pressureMemory: "MARK-MEMORY",
        pressureIo: "MARK-IO",
      },
    },
  );
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(evidence),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      { ...evidence, container: "vibe-coder-s1-4255" },
    ),
  });
  const gh = fakeGh();
  await report(fs, gh);

  const posted = [
    ...gh.creates.map((a) => argAfter(a, "--body")),
    ...gh.commentCalls.map((a) => argAfter(a, "--body")),
  ].join("\n");
  assertEquals(gh.creates.length, 1);
  assertEquals(gh.commentCalls.length, 1);
  for (const leak of ["MARK-", "Private-Repo", "private file contents"]) {
    assertFalse(posted.includes(leak), `"${leak}" must not be posted`);
  }
  assertStringIncludes(posted, "**Phase:** `execute`");
});

Deno.test("AC2: an issue filed earlier in the same pass takes the repeat even when search lags (Issue #4315 review)", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255" }),
    ),
  });
  const gh = fakeGh({ searchLags: true });
  const r = await report(fs, gh);

  assertEquals(gh.creates.length, 1, "exactly one issue create");
  assertEquals(gh.commentCalls.length, 1, "the repeat comments instead");
  assertEquals(gh.commentCalls[0]![2], "9001", "on the issue just filed");
  assertEquals(r.summary, { found: 2, reported: 2, kept: 0 });
});

Deno.test("AC2: a further repeat in the window updates the follow-up in place", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255" }),
    ),
    [evidenceName("vibe-coder-s1-4256", 1761356000)]: json(
      makeEvidence({ container: "vibe-coder-s1-4256" }),
    ),
  });
  const gh = fakeGh();
  await report(fs, gh);

  assertEquals(gh.creates.length, 1);
  assertEquals(gh.commentCalls.length, 1);
  assertEquals(gh.patches.length, 1, "the third kill updates the follow-up");
});

Deno.test("AC2: the follow-up window is measured on the injected clock", async () => {
  const gh = fakeGh();
  const single = (container: string, epoch: number) =>
    fakeFs({
      [evidenceName(container, epoch)]: json(makeEvidence({ container })),
    });

  await report(single("vibe-coder-s1-4254", 1761355800), gh);
  assertEquals(gh.creates.length, 1, "the first kill files");

  await report(single("vibe-coder-s1-4255", 1761355900), gh, {
    nowSeconds: NOW + 60,
  });
  assertEquals(gh.commentCalls.length, 1, "a repeat comments");

  await report(single("vibe-coder-s1-4256", 1761356000), gh, {
    nowSeconds: NOW + 120,
  });
  assertEquals(gh.patches.length, 1, "inside the window it updates in place");

  await report(single("vibe-coder-s1-4257", 1761356100), gh, {
    nowSeconds: NOW + 60 + RUN_FAILURE_FOLLOWUP_WINDOW_SECONDS,
  });
  assertEquals(gh.patches.length, 1, "a full window later it does not update");
  assertEquals(gh.commentCalls.length, 2, "and starts a new follow-up");
  assertEquals(gh.creates.length, 1, "still no second issue");
});

Deno.test("AC2: a stranger's marker does not absorb the kill (fleet-author filter)", async () => {
  const gh = fakeGh({
    issues: [{
      number: 42,
      body: formatRunFailureMarker("hard-kill-watchdog-execute") + "\n",
      author: "stranger",
    }],
  });
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
  });
  const r = await report(fs, gh);

  assertEquals(gh.creates.length, 1, "the kill is filed, not absorbed");
  assertEquals(gh.commentCalls.length, 0);
  assertEquals(r.summary.reported, 1);
});

Deno.test("AC2: a different signature files a new issue", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255", trigger: "pre_launch" }),
    ),
  });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(gh.creates.length, 2, "a second signature is a second issue");
  assertEquals(gh.commentCalls.length, 0);
  assertEquals(
    parseRunFailureMarker(argAfter(gh.creates[1]!, "--body")),
    "hard-kill-pre-launch-execute",
  );
  assertEquals(r.summary.reported, 2);
});

Deno.test("AC3: the callback fires once per file, with failureClass hard_kill, and the kill is counted once", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
  });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(r.runs.length, 1);
  assertEquals(
    callbackOutcomeFromRun(r.runs[0]!)?.failureClass,
    "hard_kill",
  );
  assertEquals(r.counter.failures, 1);
});

Deno.test("AC3: the real recordOutcome counts the hard kill as one failure", async () => {
  resetFleetTelemetry();
  startFleetTelemetry();
  try {
    const fs = fakeFs({
      [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    });
    const gh = fakeGh();
    await reportPendingHardKills({
      evidenceDir: DIR,
      ghFn: gh.ghFn,
      seams: fs.seams,
      factsSeams: {
        listArchivedFiles: () => Promise.resolve([]),
        readTextFile: fs.seams.readTextFile,
        markFactsPosted: () =>
          Promise.reject(new Error("unexpected archive write")),
      },
      runFailureCallback: () => Promise.resolve(),
      countFailure: () => recordOutcome("failure", HARD_KILL_FAILURE_CLASS),
      nowSeconds: NOW,
      fleetAuthors: FLEET,
      recordFiling: () => Promise.resolve(true),
    });
    assertEquals(getFleetTelemetry().failures, 1);
  } finally {
    resetFleetTelemetry();
  }
});

Deno.test("AC4: a failing search keeps the file, fires nothing, counts nothing, and warns with the gh cause", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const fs = fakeFs({ [name]: json(makeEvidence()) });
  const gh = fakeGh({
    failVerb: "list",
    failMessage: "gh: HTTP 502 Bad Gateway",
  });
  const r = await report(fs, gh);

  assertEquals(r.summary, { found: 1, reported: 0, kept: 1 });
  assert(fs.store.has(name), "the file is kept");
  assertEquals(r.runs.length, 0, "no callback");
  assertEquals(r.counter.failures, 0, "not counted");
  assert(
    r.warnings.some((e) =>
      e.includes(name) && e.includes("HTTP 502 Bad Gateway")
    ),
    `logWarn names the file and the gh cause: ${r.warnings.join(" | ")}`,
  );
  assertEquals(r.errors, [], "a failed filing is a warning, not an error");
});

Deno.test("AC4: a failing create keeps the file, fires nothing, and warns with the gh cause", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const fs = fakeFs({ [name]: json(makeEvidence()) });
  const gh = fakeGh({
    failVerb: "create",
    failMessage: "gh: HTTP 502 Bad Gateway",
  });
  const r = await report(fs, gh);

  assertEquals(r.summary, { found: 1, reported: 0, kept: 1 });
  assert(fs.store.has(name));
  assertEquals(r.runs.length, 0);
  assertEquals(r.counter.failures, 0);
  assert(r.warnings.some((e) => e.includes("HTTP 502 Bad Gateway")));
  assertEquals(r.errors, []);
});

Deno.test("AC4: the failure cause is the gh first line, not a wrapper boilerplate", async () => {
  const gh = fakeGh({
    failVerb: "create",
    failMessage: "gh: HTTP 502 Bad Gateway\nsecond line of detail",
  });
  const result = await fileHardKillIssue({
    evidence: makeEvidence(),
    ghFn: gh.ghFn,
    nowSeconds: NOW,
    fleetAuthors: FLEET,
    recordFiling: () => Promise.resolve(true),
  });
  assertEquals(result, { action: "failed", cause: "gh: HTTP 502 Bad Gateway" });
});

Deno.test("AC4: a kept file is reported once a healthy gh follows (retry once)", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const fs = fakeFs({ [name]: json(makeEvidence()) });
  const broken = await report(
    fs,
    fakeGh({ failVerb: "list", failMessage: "gh: HTTP 502 Bad Gateway" }),
  );
  assertEquals(broken.summary.kept, 1);

  const healthy = fakeGh();
  const r = await report(fs, healthy);
  assertEquals(r.summary, { found: 1, reported: 1, kept: 0 });
  assertEquals(healthy.creates.length, 1, "filed once, on the retry");
  assertEquals(r.runs.length, 1);
  assertEquals(r.counter.failures, 1);
  assertEquals(fs.store.size, 0);
});

Deno.test("AC4: a malformed file is kept and logged as an error with the failing field", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const fs = fakeFs({ [name]: "{not json" });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(r.summary, { found: 1, reported: 0, kept: 1 });
  assert(fs.store.has(name));
  assertEquals(gh.calls.length, 0, "a malformed file never reaches gh");
  assert(r.errors.some((e) => e.includes(name) && e.includes("not JSON")));
  assertEquals(r.warnings, [], "a malformed file is an error, not a warning");
});

Deno.test("AC4: a file missing a field is kept and the log names the field", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const missing = JSON.parse(json(makeEvidence())) as Record<string, unknown>;
  delete missing.container;
  const fs = fakeFs({ [name]: json(missing) });
  const gh = fakeGh();
  const r = await report(fs, gh);

  assertEquals(r.summary, { found: 1, reported: 0, kept: 1 });
  assert(fs.store.has(name));
  assert(r.errors.some((e) => e.includes('"container"')), r.errors.join(" | "));
  assertEquals(gh.calls.length, 0);
});

Deno.test("AC4: a file with a wrongly typed field is kept and the log names the field", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const wrong = JSON.parse(json(makeEvidence())) as Record<string, unknown>;
  wrong.lastToolCall = 5;
  const fs = fakeFs({ [name]: json(wrong) });
  const r = await report(fs, fakeGh());

  assertEquals(r.summary.kept, 1);
  assert(r.errors.some((e) => e.includes('"lastToolCall"')));
});

Deno.test("AC4: a removal failure is logged as a warning, the file stays, and the kill still counts", async () => {
  const name = evidenceName("vibe-coder-s1-4254", 1761355800);
  const fs = fakeFs({ [name]: json(makeEvidence()) }, { archiveFails: [name] });
  const r = await report(fs, fakeGh());

  assertEquals(r.summary, { found: 1, reported: 1, kept: 1 });
  assert(fs.store.has(name));
  assertEquals(r.counter.failures, 1);
  assert(
    r.warnings.some((e) =>
      e.includes("could not be archived") && e.includes("may be reported again")
    ),
  );
  assertEquals(r.errors, []);
});

Deno.test("AC4: a throwing callback is logged as a warning and the kill still counts", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
  });
  const r = await report(fs, fakeGh(), {
    runFailureCallback: () => Promise.reject(new Error("callback boom")),
  });
  assert(r.warnings.some((e) => e.includes("callback boom")));
  assertEquals(r.counter.failures, 1);
  assertEquals(r.summary.reported, 1);
});

Deno.test("AC4: a missing evidence directory reports nothing and logs nothing", async () => {
  const fs = fakeFs({}, { listError: new Deno.errors.NotFound(DIR) });
  const r = await report(fs, fakeGh());
  assertEquals(r.summary, { found: 0, reported: 0, kept: 0 });
  assertEquals(r.errors, []);
  assertEquals(r.warnings, []);
});

Deno.test("AC4: an unreadable evidence directory is logged as a warning, not thrown", async () => {
  const fs = fakeFs({}, { listError: new Error("EACCES: permission denied") });
  const r = await report(fs, fakeGh());
  assertEquals(r.summary, { found: 0, reported: 0, kept: 0 });
  assert(r.warnings.some((e) => e.includes("EACCES")));
  assertEquals(r.errors, []);
});

// ---------------------------------------------------------------------------
// AC5: the callback document is the ordinary one plus the hard-kill fields.
// ---------------------------------------------------------------------------

Deno.test("AC5: a hard-kill callback document keeps every ordinary key with an identical value", () => {
  const ev = makeEvidence();
  const hard = hardKillTerminalRun(ev, hardKillSignature(ev));
  const ordinary: TerminalIssueRun = {
    repo: hard.repo,
    issueNumber: hard.issueNumber,
    result: "failure",
    startedAtEpochMs: hard.startedAtEpochMs,
    finishedAtEpochMs: hard.finishedAtEpochMs,
    outcome: {
      kind: "no_pr",
      category: "unknown",
      phase: "execute",
      elapsedSeconds: 0,
      message: "the agent stopped",
      classification: {
        fixability: "not_code_fixable",
        failureClass: "agent-refused",
        rationale: "the agent refused the task",
      },
    },
    phase: "execute",
  };
  const identity: CallbackIdentity = {
    runId: ev.runId,
    host: ev.host,
    sessionId: "sess-1",
  };
  const seams: CallbackContextSeams = {
    exists: () => false,
    transcriptEnabled: () => false,
    buildFacts: () => ({ version: "1.0.0", commit: "abc123" }),
  };
  const hardDoc = buildCallbackContextDocument(
    buildIssueRunCallbackContext(hard, identity, seams),
    "always",
  );
  const ordDoc = buildCallbackContextDocument(
    buildIssueRunCallbackContext(ordinary, identity, seams),
    "always",
  );

  // Only these outcome keys may differ from the ordinary document.
  const mayDiffer = new Set(["failureClass", "phase", "category"]);
  for (const [key, value] of Object.entries(ordDoc)) {
    if (key === "outcome") {
      const ord = value as Record<string, unknown>;
      const hd = hardDoc.outcome as Record<string, unknown>;
      for (const [k, v] of Object.entries(ord)) {
        if (mayDiffer.has(k)) continue;
        assertEquals(hd[k], v, `outcome.${k}`);
      }
      continue;
    }
    assertEquals(hardDoc[key], value, key);
  }
  assertEquals(hardDoc.schemaVersion, CALLBACK_SCHEMA_VERSION);
  assertEquals(hardDoc.runId, ev.runId);
  assertEquals(
    (hardDoc.outcome as { failureClass?: string }).failureClass,
    "hard_kill",
  );
});

// ---------------------------------------------------------------------------
// Parsing, signature, source, body and run-record unit tests.
// ---------------------------------------------------------------------------

Deno.test("parseHardKillEvidence round-trips a valid file", () => {
  const ev = makeEvidence();
  assertEquals(parseHardKillEvidence(json(ev)), ev);
});

Deno.test("parseHardKillEvidence reads a file written before host facts were captured (Issue #5250)", () => {
  const ev = makeEvidence();
  const old = JSON.parse(json(ev)) as {
    evidence: Record<string, unknown>;
  };
  delete old.evidence["hostState"];
  const parsed = parseHardKillEvidence(JSON.stringify(old));
  const cause =
    "unavailable: not recorded (evidence written before host facts were captured)";
  assertEquals(parsed.evidence.hostState, { disk: cause, memory: cause });
  const body = formatHardKillBody(parsed, hardKillSignature(parsed));
  assertStringIncludes(body, "**Host disk:** not available");
  assertStringIncludes(body, "**Host memory:** not available");
});

Deno.test("parseHardKillEvidence reads a file written before the log modified time was recorded (Issue #5674)", () => {
  const old = JSON.parse(json(makeEvidence())) as Record<string, unknown>;
  delete old.lastLogModifiedAt;
  const parsed = parseHardKillEvidence(JSON.stringify(old));
  assertFalse("lastLogModifiedAt" in parsed);
});

Deno.test("parseHardKillEvidence returns a valid log modified time and refuses a malformed one (Issue #5674)", () => {
  const ev = makeEvidence({ lastLogModifiedAt: "2026-10-25T01:27:18.250Z" });
  assertEquals(
    parseHardKillEvidence(json(ev)).lastLogModifiedAt,
    "2026-10-25T01:27:18.250Z",
  );
  assertEquals(
    parseHardKillEvidence(json(makeEvidence({ lastLogModifiedAt: "unknown" })))
      .lastLogModifiedAt,
    "unknown",
  );
  for (const bad of ["yesterday", "2026-13-45T99:99:99.000Z"]) {
    assertThrowsWith(
      () =>
        parseHardKillEvidence(json(makeEvidence({ lastLogModifiedAt: bad }))),
      'field "lastLogModifiedAt" has an invalid shape',
    );
  }
});

Deno.test("the filed body shows the two-clock Silent line from a parsed evidence file (Issue #5674)", () => {
  const parsed = parseHardKillEvidence(
    json(makeEvidence({
      lastLogTimestamp: "2026-10-25 00:50:00Z",
      lastLogModifiedAt: "2026-10-25T01:29:30.000Z",
    })),
  );
  const body = formatHardKillBody(parsed, hardKillSignature(parsed));
  assertStringIncludes(
    body,
    "**Silent before capture:** 30s by the log file's modified time (host clock); the last line's own timestamp gives 40m 0s, so the guest's clock disagreed with the host's",
  );
});

Deno.test("parseHardKillEvidence refuses a hostState that is not an object (Issue #5250)", () => {
  const bad = JSON.parse(json(makeEvidence())) as {
    evidence: Record<string, unknown>;
  };
  const original = bad.evidence["hostState"];
  bad.evidence["hostState"] = "available=1 total=2";
  assertThrowsWith(
    () => parseHardKillEvidence(JSON.stringify(bad)),
    'field "hostState" is not an object',
  );
  bad.evidence["hostState"] = original;
  assertEquals(parseHardKillEvidence(JSON.stringify(bad)), makeEvidence());
});

for (const field of ["disk", "memory"] as const) {
  Deno.test(`parseHardKillEvidence refuses a missing or non-string host ${field}`, () => {
    const valid = makeEvidence();
    const host: Record<string, unknown> = { ...valid.evidence.hostState };
    const record = {
      ...valid,
      evidence: { ...valid.evidence, hostState: host },
    };
    for (const value of [undefined, 3]) {
      host[field] = value;
      assertThrowsWith(
        () => parseHardKillEvidence(JSON.stringify(record)),
        `field "${field}" is missing or not a string`,
      );
      host[field] = valid.evidence.hostState[field];
      assertEquals(parseHardKillEvidence(JSON.stringify(record)), valid);
    }
  });
}

Deno.test("parseHardKillEvidence rejects a wrong version, naming it", () => {
  const wrong = JSON.parse(json(makeEvidence())) as Record<string, unknown>;
  wrong.version = 2;
  assertThrowsWith(() => parseHardKillEvidence(json(wrong)), "version 2");
});

Deno.test("parseHardKillEvidence rejects non-JSON and non-object input", () => {
  assertThrowsWith(() => parseHardKillEvidence("{nope"), "not JSON");
  assertThrowsWith(() => parseHardKillEvidence("[1,2]"), "not a JSON object");
  assertThrowsWith(() => parseHardKillEvidence("null"), "not a JSON object");
});

Deno.test("parseHardKillEvidence names a missing nested field and a bad timestamp", () => {
  const noGuest = JSON.parse(json(makeEvidence())) as {
    evidence: Record<string, unknown>;
  };
  delete noGuest.evidence.guest;
  assertThrowsWith(() => parseHardKillEvidence(json(noGuest)), '"guest"');

  const badTime = JSON.parse(json(makeEvidence())) as Record<string, unknown>;
  badTime.capturedAt = "not a time";
  assertThrowsWith(() => parseHardKillEvidence(json(badTime)), "capturedAt");
});

Deno.test("phase comes from [phase], phase=, and [agent-progress] in turn", () => {
  const cases: [string, string][] = [
    [
      "INFO: [s1 x/y#1] [phase] execute (x/y#1): still running",
      "execute",
    ],
    [
      "INFO: [s1 x/y#1] still running phase=merge_conflict host=s1",
      "merge-conflict",
    ],
    ["[agent-progress] merge_conflict: 5m2s elapsed", "merge-conflict"],
  ];
  for (const [line, phase] of cases) {
    const sig = hardKillSignature(
      makeEvidence({ lastLogLine: line }, { workerLogTail: "" }),
    );
    assertEquals(sig.phase, phase, line);
  }
});

Deno.test("phase is taken from the log tail, last line first, and the last match wins", () => {
  const ev = makeEvidence({ lastLogLine: "no phase here" }, {
    workerLogTail: "[phase] setup (a)\n[phase] completion (b)\nno phase",
  });
  assertEquals(hardKillSignature(ev).phase, "completion");

  const lastLineWins = makeEvidence({ lastLogLine: "[phase] execute (x)" }, {
    workerLogTail: "[phase] merge_conflict (y)",
  });
  assertEquals(hardKillSignature(lastLineWins).phase, "execute");
});

Deno.test("phase is unknown when no log line names one", () => {
  const ev = makeEvidence({ lastLogLine: "nothing" }, {
    workerLogTail: "also nothing",
  });
  const sig = hardKillSignature(ev);
  assertEquals(sig.phase, "unknown");
  assertEquals(sig.failureClass, "hard-kill-watchdog-unknown");
});

// Each PHASE_PATTERNS regex gets a long run that the pattern starts on and then
// fails to finish, so it must backtrack the whole run. The rejecting "!" is what
// forces that; a run the pattern could complete would name a phase instead.

Deno.test("PHASE_PATTERNS [phase] form returns unknown promptly on a long space run then a rejected character", () => {
  const ev = makeEvidence({ lastLogLine: `[phase]${" ".repeat(100_000)}!` }, {
    workerLogTail: "",
  });
  assertEquals(hardKillSignature(ev).phase, "unknown");
});

Deno.test("PHASE_PATTERNS phase= form returns unknown promptly on a long equals run then a rejected character", () => {
  const ev = makeEvidence({ lastLogLine: `phase=${"=".repeat(100_000)}!` }, {
    workerLogTail: "",
  });
  assertEquals(hardKillSignature(ev).phase, "unknown");
});

Deno.test("PHASE_PATTERNS [agent-progress] form returns unknown promptly on a long name run then a rejected character", () => {
  const ev = makeEvidence(
    { lastLogLine: `[agent-progress] ${"a".repeat(100_000)}!` },
    { workerLogTail: "" },
  );
  assertEquals(hardKillSignature(ev).phase, "unknown");
});

Deno.test("signature keeps every real phase name the worker logs (Issue #4315 review)", () => {
  for (
    const [line, phase] of [
      ["[phase] cross_repo_pr_handoff (x)", "cross-repo-pr-handoff"],
      ["[phase] suspicious_image_handoff (x)", "suspicious-image-handoff"],
      ["[phase] follow_up_label_strip (x)", "follow-up-label-strip"],
      ["[agent-progress] security_scan: 3m elapsed", "security-scan"],
      ["[agent-progress] dead_code: 1m elapsed", "dead-code"],
      ["[agent-progress] agent: 2m elapsed", "agent"],
    ]
  ) {
    assertEquals(
      hardKillSignature(makeEvidence({ lastLogLine: line })).phase,
      phase,
      line,
    );
  }
});

Deno.test("signature keeps only identifier-shaped phase names and collapses the rest to unknown", () => {
  const sig = hardKillSignature(
    makeEvidence({
      trigger: "pre_launch",
      lastLogLine: "[phase] Set_Up-Stage (x)",
    }),
  );
  assertEquals(sig.handler, "pre-launch");
  assertEquals(sig.phase, "unknown");
  assertEquals(sig.failureClass, "hard-kill-pre-launch-unknown");

  const long = hardKillSignature(makeEvidence({
    lastLogLine: `[phase] ${"q".repeat(60)} (x)`,
  }));
  assertEquals(long.phase, "unknown");

  const blank = hardKillSignature(makeEvidence({ trigger: "" }));
  assertEquals(blank.handler, "unknown");
});

Deno.test("the failure class is a valid run-failure marker class", () => {
  const sig = hardKillSignature(makeEvidence());
  assert(/^[a-z0-9-]+$/.test(sig.failureClass));
  assertEquals(
    parseRunFailureMarker(formatRunFailureMarker(sig.failureClass)),
    sig.failureClass,
  );
  assertEquals(
    formatHardKillTitle(sig),
    "Hard kill: container wedged in execute (watchdog)",
  );
});

Deno.test("source is the last owner/repo#N in the last line, then the tail, else unknown", () => {
  assertEquals(
    hardKillSource(makeEvidence()),
    { repo: "stSoftwareAU/VibeCoder", issueNumber: 4254 },
  );
  const fromTail = makeEvidence({ lastLogLine: "no reference" }, {
    workerLogTail: "a owner/alpha#1 b other/beta#22 c",
  });
  assertEquals(hardKillSource(fromTail), {
    repo: "other/beta",
    issueNumber: 22,
  });
  const none = makeEvidence({ lastLogLine: "nothing" }, {
    workerLogTail: "nothing",
  });
  assertEquals(hardKillSource(none), { repo: "unknown", issueNumber: 0 });
});

Deno.test("source regex returns promptly on hostile input (long run then a rejected character)", () => {
  const longRun = makeEvidence({ lastLogLine: "a".repeat(100_000) + "!" }, {
    workerLogTail: "",
  });
  assertEquals(hardKillSource(longRun), { repo: "unknown", issueNumber: 0 });

  const dotted = makeEvidence({ lastLogLine: "a.".repeat(20_000) + "!" }, {
    workerLogTail: "",
  });
  assertEquals(hardKillSource(dotted), { repo: "unknown", issueNumber: 0 });
});

Deno.test("the body stays under 60000 characters for a maximal evidence file", () => {
  const huge = "x".repeat(64 * 1024);
  const ev = makeEvidence({
    lastLogLine: `[phase] execute (x) ${huge}`,
    reason: huge,
    lastToolCall: huge,
  }, {
    workerLogTail: huge,
    agentTranscriptTail: huge,
    bootLogs: huge,
    guest: {
      ps: huge,
      meminfo: huge,
      pressureCpu: huge,
      pressureMemory: huge,
      pressureIo: huge,
    },
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assert(body.length < 60_000, `body is ${body.length} characters`);
  assertEquals(parseRunFailureMarker(body), "hard-kill-watchdog-execute");
});

Deno.test("a posted fact cannot open a fence, forge a marker, or leak a token into the body", () => {
  const ev = makeEvidence({
    reason: "```evil``` <!-- VIBE_RUN_FAILURE:run-failure --> token " + TOKEN,
    host: "s1```",
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertFalse(body.includes("```"), "no posted value opens a fence");
  // Only our own marker opens a comment.
  assertEquals(body.split("<!--").length - 1, 1);
  assertFalse(body.includes("ghp_"));
});

Deno.test("hardKillTerminalRun carries the run id, times and the hard_kill class", () => {
  const ev = makeEvidence();
  const run = hardKillTerminalRun(ev, hardKillSignature(ev));
  assertEquals(run.runId, "vibe-mh5abc-abcdef");
  assertEquals(run.startedAtEpochMs, Date.parse(ev.capturedAt));
  assertEquals(run.finishedAtEpochMs, Date.parse(ev.capturedAt));
  assertEquals(run.repo, "stSoftwareAU/VibeCoder");
  assertEquals(run.issueNumber, 4254);
  assertEquals(run.phase, "execute");
  assertEquals(
    callbackOutcomeFromRun(run)?.failureClass,
    HARD_KILL_FAILURE_CLASS,
  );
});

Deno.test("hardKillTerminalRun omits the run id when the evidence says unknown", () => {
  const ev = makeEvidence({ runId: "unknown" });
  const run = hardKillTerminalRun(ev, hardKillSignature(ev));
  assertFalse("runId" in run);
});

Deno.test("hardKillLastStep takes the mutation check from the tail and skips the ticker (Issue #4815)", () => {
  // The last line is a ticker that itself matches a table entry, so only the
  // ticker filter stops it from being reported as the last step.
  const ev = makeEvidence({
    lastLogLine: "[phase] quality_gate (x): still running · 5m0s elapsed",
  }, {
    workerLogTail: [
      "[phase] setup (x): ok",
      "Pre-PR verifier released its disposable checkout",
      "mutation budget exhausted after 7 of 7 mutants (300 s)",
      "[phase] completion (x): still running · 5m0s elapsed",
    ].join("\n"),
  });
  assertEquals(hardKillLastStep(ev), "mutation check");
  assertStringIncludes(
    formatHardKillBody(ev, hardKillSignature(ev)),
    "**Last step logged:** `mutation check`",
  );
});

Deno.test("hardKillLastStep names the step for historical mutation notes (Issue #4815 review)", () => {
  // The notes the mutation gate logged for each result kind. The gate itself
  // was retired by Issue #5095, so the notes are written out here.
  const mutation: Record<string, string> = {
    clean: "7 of 7 mutants killed",
    capped:
      "mutation cap reached: 5 of 9 candidate mutants tried — 4 untested (past the mutant cap or on lines over 400 characters), not passed",
    budget:
      "mutation budget exhausted after 5 of 9 mutants (300 s) — remaining mutants untested, not passed",
    notApplicable: "mutation check not applicable: no Deno project",
  };
  const cases: [string, string, string][] = [
    ...Object.entries(mutation).map(([k, note]): [string, string, string] => [
      `mutation ${k}`,
      note,
      "mutation check",
    ]),
  ];
  for (const [name, note, label] of cases) {
    assert(note !== "", `${name}: the gate logs a note`);
    // The verifier line precedes it, as in a real run, so a miss falls back
    // to "pre-PR verifier" and the test goes red.
    const ev = makeEvidence({ lastLogLine: note }, {
      workerLogTail: [
        "Pre-PR verifier released its disposable checkout",
        note,
        "[phase] completion (x): still running · 5m0s elapsed",
      ].join("\n"),
    });
    assertEquals(hardKillLastStep(ev), label, `${name}: ${note}`);
  }
});

Deno.test("hardKillLastStep: an old coverage carry-over note no longer has its own label (Issue #5247)", () => {
  const note = "coverage carry-over: 3 of 3 carried-over lines still covered";
  const ev = makeEvidence({ lastLogLine: note }, {
    workerLogTail: [
      "Pre-PR verifier reported findings",
      note,
      "[phase] completion (x): still running · 5m0s elapsed",
    ].join("\n"),
  });
  assertEquals(hardKillLastStep(ev), "pre-PR verifier");
});

Deno.test("hardKillLastStep: each table operand names its step from the log shapes the worker writes (PR #4819 review)", () => {
  // Shapes copied from the worker log (`logger.info` prefix, then message).
  const logged = (message: string) =>
    `[2026-11-03 05:15:07Z] INFO: [s1 stSoftwareAU/VibeCoder#4737] ${message} host=vibe-coder-11556:74`;
  const cases: [string, string, string][] = [
    [
      "quality gate: 'Quality gate' operand",
      "quality gate",
      logged("Quality gate passed attempt=1"),
    ],
    [
      "quality gate: '[phase] quality_gate' operand",
      "quality gate",
      logged("[phase] quality_gate (stSoftwareAU/VibeCoder#4737): started"),
    ],
    [
      "agent turn: 'Running Claude Code' operand",
      "agent turn",
      logged(
        "Running Claude Code with 3600s timeout (60s grace period) claude_timeout=3600 claude_max_turns=100...",
      ),
    ],
    [
      // The reason names no other table entry, so only 'gate' matches.
      "mutation check: 'gate' operand",
      "mutation check",
      logged(
        "Mutation gate reported findings reason=1 mutant of changed lines survived (no test went red)",
      ),
    ],
  ];
  for (const [name, label, line] of cases) {
    // The verifier line precedes it, as in a real run, so a miss falls back
    // to "pre-PR verifier" and the test goes red.
    const ev = makeEvidence({ lastLogLine: line }, {
      workerLogTail: [
        logged("Pre-PR verifier released its disposable checkout"),
        line,
      ].join("\n"),
    });
    assertEquals(hardKillLastStep(ev), label, name);
  }
});

Deno.test("hardKillLastStep recognises each provider's session and distinguishes the health announcement", () => {
  for (const id of agentProviderIds()) {
    const provider = agentProviderById(id);
    assert(provider);
    const earlier = "Quality gate passed attempt=1";
    const session =
      `Running ${provider.displayName} with 3600s timeout (60s grace period)...`;
    assertEquals(
      hardKillLastStep(makeEvidence({ lastLogLine: session }, {
        workerLogTail: earlier,
      })),
      "agent turn",
      id,
    );
    const announcement =
      `Running ${provider.displayName} health check (30s timeout)...`;
    assertEquals(
      hardKillLastStep(makeEvidence({ lastLogLine: announcement }, {
        workerLogTail: earlier,
      })),
      "quality gate",
      id,
    );
    // A health probe invokes the same runner and its session line is identical
    // in shape to a regular turn; the log alone cannot distinguish them.
    const probeSession =
      `Running ${provider.displayName} with 30s timeout (5s grace period)...`;
    assertEquals(
      hardKillLastStep(makeEvidence({ lastLogLine: probeSession }, {
        workerLogTail: earlier,
      })),
      "agent turn",
      id,
    );
  }
});

Deno.test("hardKillLastStep: an agent-progress line is the agent turn whatever its tool detail names (Issue #4815 review)", () => {
  // Details include other step patterns and log-like text; progress takes
  // precedence over both step matching and the phase ticker filter.
  const progress = (detail: string) =>
    `[agent-progress] completion: 12m4s elapsed \u00b7 47 tool calls (last: Bash ${detail}, 8s ago)`;
  for (
    const detail of [
      'grep -rn "mutation check" docs',
      'grep -rn "Pre-PR verifier" docs',
      'grep -rn "Quality gate" docs',
      // These details resemble other worker log lines.
      'grep -rn "Status: " docs',
      'grep -rn "[liveness]" docs',
      // A phase ticker quoted in the detail must not skip the line either.
      'grep -rn "[phase] x: still running" docs',
    ]
  ) {
    const line = progress(detail);
    const ev = makeEvidence({ lastLogLine: line }, {
      workerLogTail: ["Pre-PR verifier reported findings", line].join("\n"),
    });
    assertEquals(hardKillLastStep(ev), "agent turn", detail);
  }
  // Control: the same text outside an agent-progress line still matches its
  // own step, so the test above is not passing on a dead table entry.
  const plain = makeEvidence({ lastLogLine: "mutation check ran" }, {
    workerLogTail: "",
  });
  assertEquals(hardKillLastStep(plain), "mutation check");
  // A ticker whose detail names a step is still skipped as noise first.
  const ticker = makeEvidence({
    lastLogLine: "[phase] quality_gate (x): still running \u00b7 5m0s elapsed",
  }, { workerLogTail: "Pre-PR verifier released its disposable checkout" });
  assertEquals(hardKillLastStep(ticker), "pre-PR verifier");
});

Deno.test("hardKillLastStep after the verifier's checkout line is the verifier: the wedge is in or after it (Issue #4815 review)", () => {
  const ev = makeEvidence({
    lastLogLine: "[phase] completion (x): still running · 5m0s elapsed",
  }, {
    workerLogTail: [
      "Pre-PR verifier released its disposable checkout",
      "[phase] completion (x): still running · 5m0s elapsed",
    ].join("\n"),
  });
  assertEquals(hardKillLastStep(ev), "pre-PR verifier");
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertStringIncludes(
    body,
    "**Last step logged:** `pre-PR verifier` (the wedge is in or after this step)",
  );
});

Deno.test("hardKillLastStep: the later tail line wins over an earlier one (Issue #4815)", () => {
  const ev = makeEvidence({ lastLogLine: "no step here" }, {
    workerLogTail:
      "mutation budget exhausted after 7 of 7 mutants (300 s)\nPre-PR verifier reported findings",
  });
  assertEquals(hardKillLastStep(ev), "pre-PR verifier");
});

Deno.test("hardKillLastStep is unknown when no table entry matches or the tail is empty (Issue #4815)", () => {
  const none = makeEvidence({ lastLogLine: "nothing" }, {
    workerLogTail: "also nothing",
  });
  assertEquals(hardKillLastStep(none), "unknown");
  assertStringIncludes(
    formatHardKillBody(none, hardKillSignature(none)),
    "**Last step logged:** `unknown`",
  );

  const empty = makeEvidence({ lastLogLine: "" }, { workerLogTail: "" });
  assertEquals(hardKillLastStep(empty), "unknown");
});

Deno.test("hardKillLastStep posts the fixed label, never the private log text (Issue #4815)", () => {
  const ev = makeEvidence({
    lastLogLine: "Pre-PR verifier for private-repo-title-XYZ",
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertFalse(
    body.includes("private-repo-title-XYZ"),
    "the matched log text is not posted",
  );
  assertStringIncludes(body, "**Last step logged:** `pre-PR verifier`");
});

Deno.test("hardKillLastStep returns promptly on 64 KiB lines (Issue #4815)", () => {
  // A bare "mutation " run matches no table entry, so it is unknown; the
  // table needs "mutation check", "budget" or "gate" after the word.
  const allA = makeEvidence({ lastLogLine: "a".repeat(64 * 1024) }, {
    workerLogTail: "",
  });
  assertEquals(hardKillLastStep(allA), "unknown");

  const bare = makeEvidence({
    lastLogLine: "mutation ".repeat(7282),
  }, { workerLogTail: "" });
  assertEquals(hardKillLastStep(bare), "unknown");

  // A match inside the 2000-character cap still counts on a 64 KiB line.
  const leading = makeEvidence({
    lastLogLine: "mutation check " + "mutation ".repeat(7282),
  }, { workerLogTail: "" });
  assertEquals(hardKillLastStep(leading), "mutation check");
});

Deno.test("a repeat kill's follow-up occurrence line names its last step (Issue #4815)", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255" }, {
        workerLogTail:
          `mutation budget exhausted after 7 of 7 mutants (300 s)\n${LAST_LOG_LINE}`,
      }),
    ),
  });
  const gh = fakeGh();
  await report(fs, gh);

  assertEquals(gh.creates.length, 1);
  assertEquals(gh.commentCalls.length, 1, "the repeat comments");
  assertStringIncludes(
    argAfter(gh.commentCalls[0]!, "--body"),
    "last step logged `mutation check`",
  );
});

Deno.test("the body carries the guest and host figures under the last log time (Issue #5062)", () => {
  const failed =
    "unavailable: container exec did not answer: exit 1: OCI runtime exec failed";
  const ev = makeEvidence({
    lastLogTimestamp: "2026-11-11 16:53:16Z",
    capturedAt: "2026-11-11T17:42:07.603Z",
  }, {
    guest: {
      ps: failed,
      meminfo: failed,
      pressureCpu: failed,
      pressureMemory: failed,
      pressureIo: failed,
    },
  });
  const lines = formatHardKillBody(ev, hardKillSignature(ev)).split("\n");
  const at = lines.indexOf("**Last log time:** 2026-11-11 16:53:16Z");
  assert(at >= 0, "the last log time line is present");
  assertEquals(lines.slice(at + 1, at + 9), [
    "**Silent before capture:** 48m 51s",
    "**Guest probe:** `did not answer`",
    "**Guest memory:** not available",
    "**Guest pressure:** not available",
    "**Last liveness tick:** not in the log tail",
    "**Memory guards:** none logged in the log tail",
    "**Host disk:** 3.2 GiB free of 460.0 GiB (0% free)",
    "**Host memory:** pressure high, 0.8 GiB available of 16.0 GiB",
  ]);
  assertEquals(lines[at + 9], "", "a blank line follows the eight figures");
});

Deno.test("an answered guest shows its numbers in the body (Issue #5062)", () => {
  const ev = makeEvidence({}, {
    guest: {
      ps: "PID CMD\n1 init",
      meminfo: "MemTotal: 4194304 kB\nMemAvailable: 122880 kB",
      pressureCpu: "some avg10=0.00",
      pressureMemory: "some avg10=99.00",
      pressureIo: "some avg10=0.00",
    },
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  for (
    const needle of [
      "**Silent before capture:** 2m 42s",
      "**Guest probe:** `answered`",
      "**Guest memory:** MemTotal 4096 MB, MemAvailable 120 MB",
      "**Guest pressure:** cpu some avg10=0.00; memory some avg10=99.00; io some avg10=0.00",
    ]
  ) {
    assertStringIncludes(body, needle);
  }
});

Deno.test("a liveness tick in the log tail shows in the body (Issue #4815)", () => {
  const ev = makeEvidence({}, {
    workerLogTail:
      "[2026-10-25 01:26:18Z] INFO: [s1 o/r#1] [liveness] tick=3 alerted=false mem_available_mib=120 pressure_cpu=some,avg10=2.00,avg60=1.00,avg300=0.00,total=5",
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertStringIncludes(
    body,
    "**Last liveness tick:** MemAvailable 120 MiB, cpu some avg10=2.00 (logged 2026-10-25 01:26:18Z)",
  );
});

Deno.test("a floor stop in the log tail shows in the body (Issue #5638)", () => {
  const ev = makeEvidence({}, {
    workerLogTail:
      "[2026-11-26 00:34:34Z] WARNING: [s1 stSoftwareAU/GRQ-AutoTrader#5644] [GUEST_MEMORY_FLOOR] guest memory stayed below its floor (1.7 GiB available, floor 2.7 GiB) for 2 readings in a row: the agent run was stopped so the guest keeps answering (Issue #4815) host=vibe-coder-62543:205",
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertStringIncludes(
    body,
    "**Memory guards:** guest memory floor stopped the agent (logged 2026-11-26 00:34:34Z)",
  );
});

Deno.test("guest free text never reaches the body (Issue #5062)", () => {
  const ev = makeEvidence({}, {
    guest: {
      ps: `PID CMD\n1 private-repo-title-XYZ ${TOKEN}`,
      meminfo: `MemTotal: 1024 kB private-repo-title-XYZ ${TOKEN}`,
      pressureCpu: `some avg10=1.00 private-repo-title-XYZ ${TOKEN}`,
      pressureMemory: `some ${TOKEN}`,
      pressureIo: "full avg10=bad private-repo-title-XYZ",
    },
  });
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertFalse(
    body.includes("private-repo-title-XYZ"),
    "the title is not posted",
  );
  assertFalse(body.includes("ghp_"), "no token prefix is posted");
  assertFalse(body.includes("a1B2c3D4e5F6"), "no token body is posted");
  assertStringIncludes(body, "**Guest memory:** MemTotal 1 MB");
  assertStringIncludes(body, "**Guest pressure:** cpu some avg10=1.00");
});

Deno.test("a recurrence's follow-up line carries the guest and host figures (Issue #5062)", async () => {
  const fs = fakeFs({
    [evidenceName("vibe-coder-s1-4254", 1761355800)]: json(makeEvidence()),
    [evidenceName("vibe-coder-s1-4255", 1761355900)]: json(
      makeEvidence({ container: "vibe-coder-s1-4255" }, {
        guest: {
          ps:
            "unavailable: container exec did not answer: exit 1: OCI runtime exec failed",
          meminfo: "MemTotal: 1024 kB",
          pressureCpu: "some avg10=0.00",
          pressureMemory: "some avg10=99.00",
          pressureIo: "some avg10=0.00",
        },
      }),
    ),
  });
  const gh = fakeGh();
  await report(fs, gh);

  assertEquals(gh.creates.length, 1);
  assertEquals(gh.commentCalls.length, 1, "the repeat comments");
  assertStringIncludes(
    argAfter(gh.commentCalls[0]!, "--body"),
    ", silent 2m 42s, guest probe `did not answer`",
  );
  assertStringIncludes(
    argAfter(gh.commentCalls[0]!, "--body"),
    ", guest probe `did not answer`, host disk 3.2 GiB free of 460.0 GiB " +
      "(0% free), host memory pressure high, 0.8 GiB available of 16.0 GiB",
  );
});

function assertThrowsWith(fn: () => unknown, fragment: string): void {
  let message = "";
  try {
    fn();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert(message !== "", `expected a throw mentioning "${fragment}"`);
  assert(
    message.includes(fragment),
    `"${message}" does not mention "${fragment}"`,
  );
}

for (
  const over of [
    { reason: "PRIVATE_SOURCE_SENTINEL" },
    { host: "host\nPRIVATE_SOURCE_SENTINEL" },
    { trigger: "PRIVATE_SOURCE_SENTINEL" },
    { container: "other-container" },
    { runId: "PRIVATE_SOURCE_SENTINEL" },
    { capturedAt: "2026-10-25T01:30:00.000Z PRIVATE_SOURCE_SENTINEL" },
    { lastLogTimestamp: "PRIVATE_SOURCE_SENTINEL" },
  ]
) {
  Deno.test(`forged public facts: ${Object.keys(over)[0]} is kept without external writes`, async () => {
    const fs = fakeFs({ "hard-kill-forged-1.json": json(makeEvidence(over)) });
    const gh = fakeGh();
    const r = await report(fs, gh);
    assertEquals(r.summary, { found: 1, reported: 0, kept: 1 });
    assertEquals(gh.calls, []);
    assertEquals(r.recordings, []);
    assertEquals(r.runs, []);
    assertEquals(fs.archived, []);
    assertEquals(r.errors.length, 1);
  });
}

Deno.test("archive retention removes old evidence and caps fresh files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "hard-kill-retention-" });
  const archive = `${dir}/${HARD_KILL_ARCHIVE_DIR}`;
  try {
    await Deno.mkdir(archive);
    const nowMs = NOW * 1000;
    const old = `${archive}/hard-kill-old-1.json`;
    const fresh = `${archive}/hard-kill-fresh-2.json`;
    await Deno.writeTextFile(old, "private old evidence");
    await Deno.writeTextFile(fresh, "fresh evidence");
    await Deno.utime(
      old,
      new Date(nowMs - 31 * 86400_000),
      new Date(nowMs - 31 * 86400_000),
    );
    await Deno.utime(fresh, new Date(nowMs), new Date(nowMs));
    await defaultHardKillSeams.pruneArchive(dir, nowMs);
    assertEquals(
      await Array.fromAsync(Deno.readDir(archive)).then((es) =>
        es.map((e) => e.name)
      ),
      ["hard-kill-fresh-2.json"],
    );
    for (let i = 0; i < 2000; i++) {
      const path = `${archive}/hard-kill-cap-${i}.json`;
      await Deno.writeTextFile(path, "private evidence");
      await Deno.utime(
        path,
        new Date(nowMs - 1000 - i),
        new Date(nowMs - 1000 - i),
      );
    }
    const unrelated = `${archive}/keep.txt`;
    await Deno.writeTextFile(unrelated, "unrelated");
    await defaultHardKillSeams.pruneArchive(dir, nowMs);
    assertEquals((await Array.fromAsync(Deno.readDir(archive))).length, 2001);
    assertEquals(await Deno.readTextFile(fresh), "fresh evidence");
    assertEquals(await Deno.readTextFile(unrelated), "unrelated");
    assertFalse(
      await Deno.stat(`${archive}/hard-kill-cap-1999.json`).then(
        () => true,
        (e) => {
          if (e instanceof Deno.errors.NotFound) {
            return false;
          }
          throw e;
        },
      ),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("archive symlinks are refused and cleanup failures are reported", async () => {
  const root = await Deno.makeTempDir({ prefix: "hard-kill-symlink-" });
  try {
    const outside = `${root}/outside`;
    const logs = `${root}/logs`;
    await Deno.mkdir(outside);
    await Deno.mkdir(logs);
    const file = `${outside}/hard-kill-protected-1.json`;
    await Deno.writeTextFile(file, "private evidence");
    await Deno.symlink(outside, `${logs}/${HARD_KILL_ARCHIVE_DIR}`);
    const warnings: string[] = [];
    const summary = await reportPendingHardKills({
      evidenceDir: logs,
      ghFn: () => {
        throw new Error("nothing to file");
      },
      runFailureCallback: () => Promise.resolve(),
      countFailure: () => {},
      nowSeconds: NOW,
      logWarn: (m) => warnings.push(m),
    });
    assertEquals(summary.found, 0);
    assert(warnings.some((m) => m.includes("not a plain directory")));
    assertEquals(await Deno.readTextFile(file), "private evidence");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("hardKillLastStep names each setup step from its start line, past the phase ticker (Issue #5128)", () => {
  const logged = (message: string) =>
    `[2026-11-03 05:15:07Z] INFO: [s1 stSoftwareAU/VibeCoder#4737] ${message} host=vibe-coder-11556:74`;
  const ticker = logged(
    "[phase] setup (stSoftwareAU/GRQ#5515): still running · 2h 10m elapsed",
  );
  const steps = [
    "issue claim",
    "claim churn check",
    "repository setup",
    "heartbeat start",
    "bundle companion claims",
    "default branch sync",
    "milestone branch",
    "milestone pre-sync",
    "session resume",
    "feature branch",
    "pre-setup command",
  ];
  const evidenceFor = (lines: string[]) =>
    makeEvidence({ lastLogLine: lines[lines.length - 1] }, {
      workerLogTail: lines.join("\n"),
    });
  for (const step of steps) {
    const ev = evidenceFor([
      logged(`[setup-step] ${step}: started`),
      ticker,
      ticker,
      ticker,
    ]);
    assertEquals(hardKillLastStep(ev), `setup: ${step}`, step);
  }
  // A later step wins over an earlier one.
  assertEquals(
    hardKillLastStep(evidenceFor([
      logged("[setup-step] issue claim: started"),
      logged("[setup-step] repository setup: started"),
      ticker,
    ])),
    "setup: repository setup",
  );
  // A name outside the fixed list is not a label.
  assertEquals(
    hardKillLastStep(evidenceFor([
      logged("[setup-step] something else: started"),
      ticker,
    ])),
    "unknown",
  );
});

// ---------------------------------------------------------------------------
// The early guest-silence reap (Issue #5161).
// ---------------------------------------------------------------------------

const SILENCE_REASON =
  "the launcher's watchdog found the guest silent for 1200s and not answering";

Deno.test("Issue #5161: a guest-silence reason parses, publishes its own reason and keeps the watchdog class", () => {
  const ev = makeEvidence({ reason: SILENCE_REASON });
  const parsed = parseHardKillEvidence(json(ev));
  assertEquals(parsed.reason, SILENCE_REASON);
  const sig = hardKillSignature(parsed);
  assertEquals(sig.failureClass, "hard-kill-watchdog-execute");
  const body = formatHardKillBody(parsed, sig);
  assertStringIncludes(
    body,
    "**Reason:** The launcher's watchdog found the guest silent and not answering its exec probe.",
  );
  assertEquals(body.includes("deadline expired"), false);
  assertEquals(body.includes("1200s"), false);
});

Deno.test("Issue #5161: the deadline reason still publishes the deadline wording", () => {
  const ev = makeEvidence();
  const body = formatHardKillBody(ev, hardKillSignature(ev));
  assertStringIncludes(
    body,
    "**Reason:** The launcher's watchdog deadline expired.",
  );
});

Deno.test("Issue #5674: a credited deadline reason parses and publishes the credit", () => {
  const credited = makeEvidence({
    reason:
      "the launcher's 4784s watchdog deadline expired, 2392s of it credited for guest suspension",
  });
  const parsed = parseHardKillEvidence(json(credited));
  const sig = hardKillSignature(parsed);
  const control = makeEvidence();
  assertEquals(sig.failureClass, hardKillSignature(control).failureClass);
  assertStringIncludes(
    formatHardKillBody(parsed, sig),
    "**Reason:** The launcher's watchdog deadline expired after 2392s of guest suspension was credited back to it (Issue #5544).",
  );
});

Deno.test("Issue #5674: a credited deadline reason with trailing text is rejected", () => {
  const ev = makeEvidence({
    reason:
      "the launcher's 4784s watchdog deadline expired, 2392s of it credited for guest suspension; rm -rf /",
  });
  assertThrowsWith(() => parseHardKillEvidence(json(ev)), '"reason"');
});

Deno.test("Issue #5161: an invented guest-silence reason is rejected", () => {
  const ev = makeEvidence({
    reason:
      "the launcher's watchdog found the guest silent for 9s and quoting rm -rf",
  });
  assertThrowsWith(() => parseHardKillEvidence(json(ev)), '"reason"');
});

Deno.test("Issue #5161: an unfinished early-reap reason parses and publishes its own reason (PR #5266 review)", () => {
  const reason =
    "the launcher's early silent-guest reap exited 124 before it finished";
  const parsed = parseHardKillEvidence(json(makeEvidence({ reason })));
  assertEquals(parsed.reason, reason);
  const body = formatHardKillBody(parsed, hardKillSignature(parsed));
  assertStringIncludes(body, "its early reap was cut short");
  assertEquals(body.includes("deadline expired"), false);
});

Deno.test("Issue #5161: an unfinished early-reap reason with free text is rejected", () => {
  const ev = makeEvidence({
    reason:
      "the launcher's early silent-guest reap exited 124 before it finished; run rm -rf",
  });
  assertThrowsWith(() => parseHardKillEvidence(json(ev)), '"reason"');
});

Deno.test("a stuck runtime after successful guest exit names shutdown rather than the verifier (Issue #6197)", async () => {
  const reason = GUEST_EXITED_REASON;
  const evidence = makeEvidence({ reason });
  const name = evidenceName(evidence.container, NOW);
  const fs = fakeFs({ [name]: json(evidence) });
  const gh = fakeGh();
  const result = await report(fs, gh);
  assertEquals(result.summary, { found: 1, reported: 1, kept: 0 });
  assertEquals(fs.archived, [name]);
  assertEquals(result.runs[0]?.runId, evidence.runId);
  assertEquals(result.runs[0]?.phase, "runtime-shutdown");
  const recurrence = await report(
    fakeFs({
      [name]: json(makeEvidence({ reason, runId: "vibe-mh5abd-abcdef" })),
    }),
    gh,
  );
  assertEquals(recurrence.summary, { found: 1, reported: 1, kept: 0 });
  assertStringIncludes(
    argAfter(gh.commentCalls[0]!, "--body"),
    "last step logged `runtime shutdown`",
  );
  const filedBody = argAfter(gh.creates[0]!, "--body");
  assertEquals(
    parseRunFailureMarker(filedBody),
    "hard-kill-watchdog-runtime-shutdown",
  );
  assertStringIncludes(
    filedBody,
    "The guest exited successfully but its runtime client did not return.",
  );
  assertStringIncludes(filedBody, "**Last step logged:** `runtime shutdown`");
  assertFalse(filedBody.includes(TOKEN));
  assertEquals(parseHardKillEvidence(json(evidence)), evidence);
  for (
    const invalid of [
      makeEvidence({ reason: `quoted: ${reason}` }),
      makeEvidence({ reason: `${reason}; extra text` }),
      makeEvidence({ reason: "arbitrary text" }),
      makeEvidence({ reason, trigger: "pre_launch" }),
    ]
  ) {
    assertThrowsWith(() => parseHardKillEvidence(json(invalid)), '"reason"');
  }
  const sig = hardKillSignature(evidence);
  assertEquals(sig.phase, "runtime-shutdown");
  assertEquals(sig.failureClass, "hard-kill-watchdog-runtime-shutdown");
  assertEquals(hardKillLastStep(evidence), "runtime shutdown");
  const body = formatHardKillBody(evidence, sig);
  assertStringIncludes(
    body,
    "The guest exited successfully but its runtime client did not return.",
  );
  assertStringIncludes(body, "**Last step logged:** `runtime shutdown`");
  assertFalse(body.includes(TOKEN));
  // A quoted reason and a pre-launch reap cannot claim successful guest exit.
  assertEquals(
    hardKillSignature(
      makeEvidence({ reason: `quoted: ${reason}` }),
    ).phase,
    "execute",
  );
  assertEquals(
    hardKillSignature(
      makeEvidence({ reason: reason, trigger: "pre_launch" }),
    ).phase,
    "execute",
  );
});
