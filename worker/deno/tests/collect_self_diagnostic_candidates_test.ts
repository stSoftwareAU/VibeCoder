/**
 * Tests for `collectSelfDiagnosticCandidates` (Issue #505).
 *
 * These are the issue's acceptance criteria, one test each: an auto-filed
 * worker diagnostic becomes claimable with no human label; a product-repo
 * issue, a human-filed issue and an unmarked issue do not; the in-flight cap
 * refuses the surplus and says so; the decision reaches the audit chain and
 * the issue; disabling the switch restores the previous behaviour exactly.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  collectSelfDiagnosticCandidates,
  SELF_DIAGNOSTIC_LABEL_INDEX,
  type SelfDiagnosticDeps,
} from "../lib/collect_self_diagnostic_candidates.ts";
import {
  formatSelfScheduleMarker,
  SELF_DIAGNOSTIC_REPO,
  SELF_SCHEDULE_AUDIT_VERB,
} from "../lib/self_diagnostic_provenance.ts";
import type { AttestationVerdict } from "../lib/self_diagnostic_attestation.ts";
import { formatIdleInversionBody } from "../lib/idle_inversion_streak.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createIssueFetcher } from "../lib/issue_finder_common.ts";
import type { FindIssuesOptions } from "../lib/issue_finder_common.ts";
import type { FilterableIssue } from "../lib/issue_filter.ts";
import type { ClosedPR, OpenPR } from "../lib/issue_query.ts";
import type { WorkerConfig } from "../types.ts";
import {
  formatOccurrenceLine,
  formatRunFailureBody,
  formatRunFailureFollowUpMarker,
  type RunFailureReport,
} from "../lib/run_failure_issue.ts";
import type { RunFailureClassification } from "../lib/run_outcome_classifier.ts";

const WORKER_LOGIN = "vibe-bot";
const PRODUCT_REPO = "stSoftwareAU/NEAT-AI-Rebase";

/** A recorded `gh` invocation, so tests can assert on side effects. */
interface GhCall {
  args: string[];
}

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    ...buildDefaultWorkerConfig(),
    repos: [SELF_DIAGNOSTIC_REPO],
    issueLabels: ["top-priority"],
    allowedAuthors: ["alice"],
    workOnLabel: "work-on",
    lowPriorityLabel: "low-priority",
    failedLabel: "failed",
    failedOnceLabel: "failed-once",
    refineIssueLabel: "refine-issue",
    planningLabel: "planning",
    questionLabel: "question",
    needsRevisionLabel: "needs-revision",
    needsHumanLabel: "needs-human",
    ...overrides,
  };
}

function diagnosticBody(subject = "stSoftwareAU/NEAT-AI-Rebase"): string {
  return formatIdleInversionBody({
    repo: subject,
    consecutiveCycles: 3,
    claimable: 26,
    detail: "census detail",
  });
}

function makeIssue(overrides: Partial<FilterableIssue> = {}): FilterableIssue {
  return {
    number: 39,
    title: "fix: idle-inversion on stSoftwareAU/NEAT-AI-Rebase",
    url: `https://github.com/${SELF_DIAGNOSTIC_REPO}/issues/39`,
    author: WORKER_LOGIN,
    assignees: [],
    labels: [],
    createdAt: "2026-08-26T00:00:00Z",
    milestone: "",
    body: diagnosticBody(),
    ...overrides,
  };
}

/** A `gh` runner that records calls and returns empty comment pages. */
function makeGh(calls: GhCall[], overrides: {
  comments?: string;
  failComment?: boolean;
} = {}): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    calls.push({ args });
    const joined = args.join(" ");
    if (joined.includes("issue comment")) {
      if (overrides.failComment) {
        return Promise.reject(new Error("HTTP 403: comment refused"));
      }
      return Promise.resolve("");
    }
    if (joined.includes("comments")) {
      return Promise.resolve(overrides.comments ?? "[]");
    }
    return Promise.resolve("[]");
  };
}

function buildOptions(
  ghCommandFn: (args: string[]) => Promise<string>,
): FindIssuesOptions {
  return { githubUser: WORKER_LOGIN, ghCommandFn };
}

/**
 * Deps capturing audit decisions instead of writing a real journal.
 *
 * Issue #1277: every issue is treated as attested here, standing in for the
 * filing attestation the worker's own filer records. The attestation gate
 * itself is exercised against the real journal in
 * `self_diagnostic_attestation_test.ts` and in the end-to-end test below.
 */
function captureDeps(
  audited: string[],
  logs: string[],
  recordOk = true,
): SelfDiagnosticDeps {
  return {
    recordDecision: (entry) => {
      audited.push(
        `${SELF_SCHEDULE_AUDIT_VERB} ${entry.repo}#${entry.issueNumber} ` +
          `${entry.family.id}`,
      );
      return Promise.resolve(recordOk);
    },
    verifyFilings: (_repo, issues) =>
      Promise.resolve(
        new Map(
          issues.map((
            issue,
          ) => [issue.number, {
            attested: true,
            familyId: "idle-inversion",
          } as AttestationVerdict]),
        ),
      ),
    log: (message) => logs.push(message),
    dedupAuthors: FLEET_DEDUP,
  };
}

/** The fleet login the stubs write their own announcement comments as. */
const FLEET_LOGIN = "vibe-coder-bot";
/** Fleet identity the marker-author check is given instead of a config. */
const FLEET_DEDUP = { fleetAuthors: [FLEET_LOGIN] };

async function collect(opts: {
  repo?: string;
  config?: WorkerConfig;
  issues: FilterableIssue[];
  prs?: OpenPR[];
  closedPRs?: ClosedPR[];
  gh?: (args: string[]) => Promise<string>;
  deps?: SelfDiagnosticDeps;
}) {
  const calls: GhCall[] = [];
  const gh = opts.gh ?? makeGh(calls);
  return {
    calls,
    result: await collectSelfDiagnosticCandidates(
      opts.repo ?? SELF_DIAGNOSTIC_REPO,
      opts.config ?? makeConfig(),
      buildOptions(gh),
      opts.prs ?? [],
      opts.issues,
      createIssueFetcher(gh),
      opts.closedPRs ?? [],
      opts.deps ?? {},
    ),
  };
}

Deno.test("self-schedule - an auto-filed diagnostic is claimable with no label", async () => {
  const audited: string[] = [];
  const logs: string[] = [];
  const { result, calls } = await collect({
    issues: [makeIssue()],
    deps: captureDeps(audited, logs),
  });

  assertEquals(result.candidates.length, 1);
  const candidate = result.candidates[0]!;
  assertEquals(candidate.number, 39);
  assertEquals(candidate.source, "self-diagnostic");
  assertEquals(candidate.labelIndex, SELF_DIAGNOSTIC_LABEL_INDEX);
  assertEquals(result.refusals, []);

  // No label mutation of any kind was attempted.
  const labelCalls = calls.filter((c) =>
    c.args.join(" ").includes("--add-label")
  );
  assertEquals(labelCalls.length, 0);
});

Deno.test("self-schedule - the decision is audited and announced on the issue", async () => {
  const audited: string[] = [];
  const logs: string[] = [];
  const { result, calls } = await collect({
    issues: [makeIssue()],
    deps: captureDeps(audited, logs),
  });

  assertEquals(result.candidates.length, 1);
  assertEquals(audited, [
    `${SELF_SCHEDULE_AUDIT_VERB} ${SELF_DIAGNOSTIC_REPO}#39 idle-inversion`,
  ]);

  const comment = calls.find((c) => c.args.join(" ").includes("issue comment"));
  assert(comment !== undefined, "expected an announcement comment");
  const body = comment.args[comment.args.indexOf("--body") + 1]!;
  assertStringIncludes(body, formatSelfScheduleMarker("idle-inversion"));
  assertStringIncludes(body, "Self-scheduled");
});

Deno.test("self-schedule - the announcement is posted once, not once per scan", async () => {
  const calls: GhCall[] = [];
  const audited: string[] = [];
  const gh = makeGh(calls, {
    comments: JSON.stringify([
      {
        id: 1,
        body: formatSelfScheduleMarker("idle-inversion"),
        user: { login: FLEET_LOGIN },
      },
    ]),
  });
  const { result } = await collect({
    issues: [makeIssue()],
    gh,
    deps: captureDeps(audited, []),
  });

  assertEquals(result.candidates.length, 1);
  assertEquals(audited, [], "a re-scan must not re-audit the same decision");
  assertEquals(
    calls.filter((c) => c.args.join(" ").includes("issue comment")).length,
    0,
  );
});

Deno.test("self-schedule - an announcement marker planted by an outsider does not suppress the announcement (Issue #1216)", async () => {
  // The announcement is what makes a self-scheduled diagnostic traceable
  // before it is actionable. Matching the marker on the body alone let any
  // account erase that record by posting the marker itself.
  const calls: GhCall[] = [];
  const audited: string[] = [];
  const gh = makeGh(calls, {
    comments: JSON.stringify([
      {
        id: 1,
        body: formatSelfScheduleMarker("idle-inversion"),
        user: { login: "drive-by-attacker" },
      },
    ]),
  });
  const { result } = await collect({
    issues: [makeIssue()],
    gh,
    deps: captureDeps(audited, []),
  });

  assertEquals(result.candidates.length, 1);
  assertEquals(
    calls.filter((c) => c.args.join(" ").includes("issue comment")).length,
    1,
    "the worker posts its own announcement instead of trusting the planted one",
  );
});

Deno.test("self-schedule - a diagnostic also routed to backtesting is not scheduled (Issue #5946)", async () => {
  const routed = await collect({
    issues: [makeIssue({ labels: ["backtesting"] })],
    deps: captureDeps([], []),
  });
  assertEquals(routed.result.candidates, []);

  // Control: the same issue without the routing label is claimable.
  const plain = await collect({
    issues: [makeIssue()],
    deps: captureDeps([], []),
  });
  assertEquals(plain.result.candidates.map((c) => c.number), [39]);
});

Deno.test("self-schedule - a worker-filed issue in a product repo is not scheduled", async () => {
  const { result } = await collect({
    repo: PRODUCT_REPO,
    issues: [makeIssue()],
  });
  assertEquals(result.candidates, []);
});

Deno.test("self-schedule - an issue without a recognised marker is not scheduled", async () => {
  const { result } = await collect({
    issues: [makeIssue({ body: "Please fix the idle inversion." })],
  });
  assertEquals(result.candidates, []);
});

Deno.test("self-schedule - a human-filed issue carrying the marker is not scheduled", async () => {
  const { result } = await collect({
    issues: [makeIssue({ author: "alice" })],
  });
  assertEquals(result.candidates, []);
});

Deno.test("self-schedule - disabling the switch restores the previous behaviour", async () => {
  const calls: GhCall[] = [];
  const audited: string[] = [];
  const { result } = await collect({
    config: makeConfig({ selfScheduleDiagnosticsEnabled: false }),
    issues: [makeIssue()],
    gh: makeGh(calls),
    deps: captureDeps(audited, []),
  });
  assertEquals(result.candidates, []);
  assertEquals(result.refusals, []);
  assertEquals(audited, []);
  assertEquals(calls.length, 0);
});

Deno.test("self-schedule - the in-flight cap refuses the surplus and logs it", async () => {
  const audited: string[] = [];
  const logs: string[] = [];
  const { result } = await collect({
    issues: [
      makeIssue({ number: 39, assignees: [WORKER_LOGIN] }),
      makeIssue({
        number: 40,
        body: diagnosticBody("stSoftwareAU/other"),
        url: `https://github.com/${SELF_DIAGNOSTIC_REPO}/issues/40`,
      }),
    ],
    deps: captureDeps(audited, logs),
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals.length, 1);
  assertEquals(result.refusals[0]!.issueNumber, 40);
  assertEquals(result.refusals[0]!.cause, "cap-reached");
  assert(
    logs.some((l) => l.includes("#40") && l.includes("refused")),
    `expected a refusal log line, got ${JSON.stringify(logs)}`,
  );
  assertEquals(audited, []);
});

Deno.test("self-schedule - a raised cap admits more than one diagnostic", async () => {
  const { result } = await collect({
    config: makeConfig({ selfScheduleDiagnosticsMaxInFlight: 2 }),
    issues: [
      makeIssue({ number: 39 }),
      makeIssue({
        number: 40,
        body: diagnosticBody("stSoftwareAU/other"),
        url: `https://github.com/${SELF_DIAGNOSTIC_REPO}/issues/40`,
      }),
    ],
    deps: captureDeps([], []),
  });
  assertEquals(result.candidates.map((c) => c.number), [39, 40]);
});

Deno.test("self-schedule - a cap of zero refuses everything", async () => {
  const logs: string[] = [];
  const { result } = await collect({
    config: makeConfig({ selfScheduleDiagnosticsMaxInFlight: 0 }),
    issues: [makeIssue()],
    deps: captureDeps([], logs),
  });
  assertEquals(result.candidates, []);
  assertEquals(result.refusals.length, 1);
  assert(logs.some((l) => l.includes("refused")));
});

Deno.test("self-schedule - an unrecordable decision is refused, not taken silently", async () => {
  const calls: GhCall[] = [];
  const logs: string[] = [];
  const { result } = await collect({
    issues: [makeIssue()],
    gh: makeGh(calls),
    deps: { ...captureDeps([], logs, false) },
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals[0]!.cause, "audit-failed");
  assert(logs.some((l) => l.includes("audit chain")));
  assertEquals(
    calls.filter((c) => c.args.join(" ").includes("issue comment")).length,
    0,
    "nothing may be announced once the decision could not be recorded",
  );
});

Deno.test("self-schedule - a failed announcement refuses the schedule", async () => {
  const calls: GhCall[] = [];
  const logs: string[] = [];
  const { result } = await collect({
    issues: [makeIssue()],
    gh: makeGh(calls, { failComment: true }),
    deps: captureDeps([], logs),
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals[0]!.cause, "announce-failed");
  assert(logs.some((l) => l.includes("announcement")));
});

Deno.test("self-schedule - a diagnostic a human already scheduled is left to its own tier", async () => {
  const { result } = await collect({
    issues: [makeIssue({ labels: ["work-on"] })],
    deps: captureDeps([], []),
  });
  assertEquals(result.candidates, []);
});

Deno.test("self-schedule - a needs-human diagnostic is not re-scheduled", async () => {
  const { result } = await collect({
    issues: [makeIssue({ labels: ["needs-human"] })],
    deps: captureDeps([], []),
  });
  assertEquals(result.candidates, []);
});

// Issue #2663: a self-scheduled diagnostic is tier-2b work on the same
// default-branch stream as `work-on`, so it follows the same per-slot cap —
// one fleet PR per slot — rather than deferring behind any single fleet PR.
const OPEN_FLEET_PR = {
  number: 7,
  title: "fix: something",
  baseRefName: "main",
  headRefName: "issue-1",
  author: WORKER_LOGIN,
} as OpenPR;

Deno.test("self-schedule - fleet PRs at the slot cap defer the diagnostic (Issue #2663)", async () => {
  const { result } = await collect({
    issues: [makeIssue()],
    prs: [OPEN_FLEET_PR],
    config: makeConfig({ fleetPrAuthors: [WORKER_LOGIN], fleetPrSlots: 1 }),
    deps: captureDeps([], []),
  });
  assertEquals(result.candidates, []);
});

Deno.test("self-schedule - fleet PRs below the slot cap do not defer the diagnostic (Issue #2663)", async () => {
  const { result } = await collect({
    issues: [makeIssue()],
    prs: [OPEN_FLEET_PR],
    config: makeConfig({ fleetPrAuthors: [WORKER_LOGIN], fleetPrSlots: 2 }),
    deps: captureDeps([], []),
  });
  assertEquals(result.candidates.length, 1);
});

Deno.test("self-schedule - a diagnostic a merged PR names is closed as resolved, never handed to a human (Issue #4298)", async () => {
  const calls: GhCall[] = [];
  const gh = makeGh(calls);
  const { result } = await collect({
    issues: [makeIssue()],
    closedPRs: [
      {
        number: 12,
        title: "fix: idle-inversion (#39)",
        closedAt: "2026-08-27T00:00:00Z",
        merged: true,
        body: "Closes #39",
      } as ClosedPR,
    ],
    gh,
    deps: captureDeps([], []),
  });

  assertEquals(result.candidates, []);
  const joined = calls.map((c) => c.args.join(" "));
  assert(
    joined.some((c) =>
      c.startsWith("issue close 39") && c.includes("--reason completed") &&
      c.includes("#12")
    ),
    `expected the diagnostic closed as resolved, got ${JSON.stringify(joined)}`,
  );
  assert(
    !joined.some((c) => c.includes("needs-human")),
    "a resolved diagnostic is never handed to a human",
  );
});

// Issue #4462: a run-failure issue whose body withholds its source (a private
// source repo) is scheduled only when a fleet-authored follow-up occurrence
// names a source. Otherwise the worker would guess the cause.

const RUN_FAILURE_REPORT: RunFailureReport = {
  sourceRepo: "stSoftwareAU/private-repo-6",
  sourceIssueNumber: 147,
  machineId: "vibe-coder-50110",
  outcome: {
    kind: "no_pr",
    category: "killed",
    phase: "execute",
    elapsedSeconds: 539,
    message: "Claude was killed (exit 137, SIGKILL) without creating changes",
  },
};
const RUN_FAILURE_CLASSIFICATION: RunFailureClassification = {
  fixability: "code_fixable",
  failureClass: "oom",
  rationale: "the run was killed by SIGKILL, the signature of an OOM kill",
};
const OCCURRENCE_EPOCH = 1_800_000_000;

/** A gh stub answering only the source visibility lookup. */
function visibilityGh(visibility: string): (args: string[]) => Promise<string> {
  return (args: string[]) =>
    Promise.resolve(args.includes(".visibility") ? visibility : "");
}

/** A run-failure body as the filer writes it for a public or private source. */
function runFailureBody(visibility: string): Promise<string> {
  return formatRunFailureBody(
    RUN_FAILURE_REPORT,
    RUN_FAILURE_CLASSIFICATION,
    visibilityGh(visibility),
  );
}

/** One occurrence line as the filer writes it for a public or private source. */
function occurrenceLine(visibility: string): Promise<string> {
  return formatOccurrenceLine(
    RUN_FAILURE_REPORT,
    OCCURRENCE_EPOCH,
    visibilityGh(visibility),
  );
}

/** A follow-up comment carrying one occurrence line, by `login`. */
function followUpComment(line: string, login = FLEET_LOGIN) {
  return {
    id: 1,
    body: [
      formatRunFailureFollowUpMarker("oom", OCCURRENCE_EPOCH),
      "",
      line,
    ].join("\n"),
    user: { login },
  };
}

Deno.test("self-schedule - a run-failure issue whose every occurrence withheld its source is not scheduled (Issue #4462)", async () => {
  const calls: GhCall[] = [];
  const logs: string[] = [];
  const gh = makeGh(calls, {
    comments: JSON.stringify([
      followUpComment(await occurrenceLine("private")),
    ]),
  });
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("private") })],
    gh,
    deps: captureDeps([], logs),
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals.map((r) => r.cause), ["no-readable-source"]);
  assertEquals(result.refusals.map((r) => r.issueNumber), [39]);
  assert(
    logs.some((l) => l.includes("refused") && l.includes("#39")),
    `expected a refusal log line, got ${JSON.stringify(logs)}`,
  );
  assertEquals(
    calls.filter((c) => c.args.join(" ").includes("issue comment")).length,
    0,
    "nothing is announced for an issue that names no readable source",
  );
});

Deno.test("self-schedule - a run-failure issue whose follow-up names a public source is scheduled (Issue #4462)", async () => {
  const audited: string[] = [];
  const gh = makeGh([], {
    comments: JSON.stringify([followUpComment(await occurrenceLine("public"))]),
  });
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("private") })],
    gh,
    deps: captureDeps(audited, []),
  });

  assertEquals(result.candidates.map((c) => c.number), [39]);
  assertEquals(result.refusals, []);
  assertEquals(audited, [
    `${SELF_SCHEDULE_AUDIT_VERB} ${SELF_DIAGNOSTIC_REPO}#39 run-failure`,
  ]);
});

Deno.test("self-schedule - a run-failure issue whose body names a public source reads no follow-up (Issue #4462)", async () => {
  const calls: GhCall[] = [];
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("public") })],
    gh: makeGh(calls),
    deps: captureDeps([], []),
  });

  assertEquals(result.candidates.map((c) => c.number), [39]);
  assertEquals(result.refusals, []);
  // Only the announcement check reads the comments; the source check does not.
  assertEquals(
    calls.filter((c) => c.args.join(" ").includes("/comments")).length,
    1,
  );
});

Deno.test("self-schedule - a follow-up naming a public source from an outside login does not count (Issue #4462)", async () => {
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("private") })],
    gh: makeGh([], {
      comments: JSON.stringify([
        followUpComment(await occurrenceLine("public"), "drive-by-attacker"),
      ]),
    }),
    deps: captureDeps([], []),
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals.map((r) => r.cause), ["no-readable-source"]);
});

Deno.test("self-schedule - a run-failure issue whose follow-ups cannot be read is refused (Issue #4462)", async () => {
  const calls: GhCall[] = [];
  const base = makeGh(calls);
  const gh = (args: string[]): Promise<string> => {
    if (args.join(" ").includes("comments")) {
      calls.push({ args });
      return Promise.reject(new Error("HTTP 500: comments unavailable"));
    }
    return base(args);
  };
  const logs: string[] = [];
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("private") })],
    gh,
    deps: captureDeps([], logs),
  });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals.map((r) => r.cause), ["no-readable-source"]);
  assertStringIncludes(result.refusals[0]!.detail, "could not read");
  assert(logs.some((l) => l.includes("refused")));
});

Deno.test("self-schedule - a follow-up thread with non-object entries still schedules on a public follow-up (Issue #4462)", async () => {
  const { result } = await collect({
    issues: [makeIssue({ body: await runFailureBody("private") })],
    gh: makeGh([], {
      comments: JSON.stringify([
        null,
        "a string",
        7,
        followUpComment(await occurrenceLine("public")),
      ]),
    }),
    deps: captureDeps([], []),
  });

  assertEquals(result.candidates.map((c) => c.number), [39]);
  assertEquals(result.refusals, []);
});

Deno.test("self-schedule - a diagnostic whose filing attestation failed is refused with the reason and detail", async () => {
  const logs: string[] = [];
  const deps: SelfDiagnosticDeps = {
    ...captureDeps([], logs),
    verifyFilings: (_repo, issues) =>
      Promise.resolve(
        new Map(issues.map((issue) => [issue.number, {
          attested: false,
          reason: "content-mismatch",
          detail: "the body changed after filing",
        } as AttestationVerdict])),
      ),
  };
  const { result } = await collect({ issues: [makeIssue()], deps });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals, [{
    issueNumber: 39,
    cause: "unattested",
    detail: "content-mismatch: the body changed after filing",
  }]);
});

Deno.test("self-schedule - a diagnostic with no attestation verdict is refused", async () => {
  const deps: SelfDiagnosticDeps = {
    ...captureDeps([], []),
    verifyFilings: () => Promise.resolve(new Map()),
  };
  const { result } = await collect({ issues: [makeIssue()], deps });

  assertEquals(result.candidates, []);
  assertEquals(result.refusals, [{
    issueNumber: 39,
    cause: "unattested",
    detail: "no filing attestation was returned for this issue",
  }]);
});
