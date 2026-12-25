/**
 * The completion-first census (Issue #5989): what is finished, and which kind
 * of wait holds each thing that is not.
 */

import { assertEquals, assertRejects } from "@std/assert";
import {
  classifyOutstandingIssue,
  collectOutstandingIssues,
  type OutstandingIssue,
} from "../lib/completion_census.ts";
import { adminRepairBlockerComment } from "../lib/admin_only_finding.ts";
import { buildTimeDeferralLine } from "../lib/time_deferral.ts";
import {
  buildPrCompletionReport,
  type PrCompletionInput,
  type PrCompletionRecord,
} from "../lib/pr_completion_report.ts";
import { upsertWorkerRecordLine } from "../lib/worker_record_block.ts";

const REPO = "acme/widgets";
const OBSERVED = "2026-12-20T00:00:00Z";
const OPTIONS = {
  approvalLabels: ["top-priority", "work-on", "low-priority"],
  needsHumanLabel: "needs-human",
  failedOnceLabel: "failed-once",
  fleetLogins: ["fleet-bot"],
  observedAt: OBSERVED,
};

const ISSUE: OutstandingIssue = {
  repo: REPO,
  number: 1,
  createdAt: "2026-12-01T00:00:00Z",
  openDependencies: [],
  unreadDependencies: [],
  unreadDeployments: [],
  deferredUntil: null,
  externalHold: false,
  adminBlocker: null,
  needsHuman: false,
  failedOnce: false,
};

function row(number: number, body = "", labels = ["work-on"]) {
  return {
    number,
    body,
    created_at: "2026-12-01T00:00:00Z",
    labels: labels.map((name) => ({ name })),
  };
}

/** A GET-only GitHub over fixed rows; an unlisted path fails the test. */
function fakeGh(replies: Record<string, unknown>) {
  return (path: string): Promise<unknown> => {
    const key = path.replace(/[?&](per_page|page)=\d+/g, "");
    return key in replies
      ? Promise.resolve(replies[key])
      : Promise.reject(new Error(`unexpected GET ${path}`));
  };
}

const ADMIN_BODY =
  "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->\nA repository setting.";

function adminComment(login: string, kind: "token-lacks-admin") {
  return {
    user: { login },
    body: adminRepairBlockerComment({
      kind,
      findingId: "BP-REPO-RULESET-NO-REVIEW",
      detail: "the token's role is write",
      fingerprint: "a".repeat(64),
    }),
  };
}

Deno.test("census: each outstanding issue is classed from what is recorded on it, not from its label alone", async () => {
  const waiting = upsertWorkerRecordLine(
    "A task.",
    buildTimeDeferralLine("2026-12-25T00:00:00Z"),
  );
  const elapsed = upsertWorkerRecordLine(
    "A task.",
    buildTimeDeferralLine("2026-12-19T00:00:00Z"),
  );
  const outstanding = await collectOutstandingIssues(
    [REPO],
    fakeGh({
      [`repos/${REPO}/issues?state=open`]: [
        row(1),
        row(2, "Depends on #90\nDepends on #91"),
        row(3, "Depends on other/lib#5"),
        row(4, waiting),
        row(5, elapsed),
        row(6, ADMIN_BODY),
        row(7, "", ["work-on", "needs-human"]),
        row(8, "", ["work-on", "failed-once"]),
        row(9, "Depends on #92"),
        row(12, "Requires deployment of #90"),
        row(13, "Requires deployment of #91"),
        row(10, "", ["question"]),
        { ...row(11), pull_request: {} },
      ],
      [`repos/${REPO}/issues/90`]: { state: "open" },
      [`repos/${REPO}/issues/91`]: { state: "closed" },
      ["repos/other/lib/issues/5"]: { state: "open" },
      [`repos/${REPO}/issues/6/comments`]: [
        adminComment("fleet-bot", "token-lacks-admin"),
      ],
    }),
    OPTIONS,
  );

  assertEquals(
    outstanding.map(classifyOutstandingIssue).map((i) => [
      i.number,
      i.class,
      i.reasons,
    ]),
    [
      [1, "in-progress", []],
      [2, "dependency-external", [`depends-on:${REPO}#90`]],
      [3, "dependency-external", ["depends-on:other/lib#5"]],
      [4, "dependency-external", ["deferred-until:2026-12-25T00:00:00.000Z"]],
      [5, "in-progress", []],
      [6, "human-authority", ["admin-repair:token-lacks-admin"]],
      [7, "unknown", ["needs-human-label"]],
      [8, "fleet-recoverable", ["failed-once"]],
      [9, "unknown", [`dependency-unread:${REPO}#92`]],
      [12, "dependency-external", [`depends-on:${REPO}#90`]],
      // Closed is not deployed, and the census does not read deployments.
      [13, "unknown", [`deployment-unread:${REPO}#91`]],
    ],
  );
});

Deno.test("census: an outsider's copy of the blocker comment does not turn an issue into a genuine owner wait", async () => {
  const [issue] = await collectOutstandingIssues(
    [REPO],
    fakeGh({
      [`repos/${REPO}/issues?state=open`]: [row(6, ADMIN_BODY)],
      [`repos/${REPO}/issues/6/comments`]: [
        adminComment("stranger", "token-lacks-admin"),
      ],
    }),
    OPTIONS,
  );
  assertEquals(classifyOutstandingIssue(issue!).class, "in-progress");
});

Deno.test("census: a listing that cannot be read fails rather than reporting fewer outstanding issues", async () => {
  await assertRejects(
    () => collectOutstandingIssues([REPO], fakeGh({}), OPTIONS),
    Error,
    "unexpected GET",
  );
  await assertRejects(
    () =>
      collectOutstandingIssues(
        [REPO],
        () => Promise.resolve(Array.from({ length: 100 }, () => row(1))),
        OPTIONS,
      ),
    Error,
    "pagination bound",
  );
});

function pr(
  number: number,
  extra: Partial<PrCompletionRecord> = {},
): PrCompletionRecord {
  return {
    repo: REPO,
    number,
    createdAt: "2026-12-10T00:00:00Z",
    baseRef: "main",
    defaultBranch: "main",
    headRef: `issue-${number}`,
    headSha: "a".repeat(40),
    state: "open",
    mergedAt: null,
    actionsComplete: true,
    ...extra,
  };
}

function report(extra: Partial<PrCompletionInput>) {
  return buildPrCompletionReport({
    cohort: {
      start: "2026-12-06T00:00:00Z",
      end: "2026-12-20T00:00:00Z",
      observedAt: OBSERVED,
    },
    prs: [],
    actions: [],
    blockers: [],
    ciRuns: [],
    regressions: [],
    deployments: [],
    expectedDeployment: {
      components: ["worker"],
      revision: "a".repeat(40),
      policyFingerprint: "b".repeat(64),
      maxHeartbeatAgeHours: 24,
    },
    ...extra,
  });
}

Deno.test("census: completed work comes first and each open PR keeps its open blockers, not its past ones", () => {
  const at = "2026-12-11T00:00:00Z";
  const open = (prNumber: number, blocker: string) => ({
    repo: REPO,
    prNumber,
    blocker,
    startedAt: at,
    endedAt: null,
  });
  const { census } = report({
    prs: [
      pr(1, { state: "merged", mergedAt: "2026-12-12T00:00:00Z" }),
      pr(2),
      pr(3),
      pr(4),
      pr(5, { ownerGated: true, ownerGateVerified: true }),
      pr(6, { ownerGated: true, ownerGateVerified: false }),
      pr(7, { state: "closed", closedAt: "2026-12-12T00:00:00Z" }),
    ],
    blockers: [
      { ...open(2, "ci-failure"), endedAt: "2026-12-12T00:00:00Z" },
      open(3, "ci-failure"),
      open(3, "changes-requested"),
      open(4, "needs-human"),
      open(5, "changes-requested"),
      open(6, "changes-requested"),
    ],
    outstandingIssues: [ISSUE],
  });

  assertEquals(census.completedIssues, null);
  assertEquals(census.mergedPrs, 1);
  assertEquals(
    census.items.map((i) => [i.kind, i.number, i.class, i.reasons]),
    [
      ["pr", 3, "fleet-recoverable", ["changes-requested", "ci-failure"]],
      ["pr", 6, "fleet-recoverable", ["changes-requested"]],
      ["pr", 5, "human-authority", ["owner-hold:verified"]],
      ["issue", 1, "in-progress", []],
      ["pr", 2, "in-progress", []],
      ["pr", 4, "unknown", ["needs-human-label"]],
    ],
  );
  assertEquals(census.outstandingPrs, {
    "fleet-recoverable": 2,
    "dependency-external": 0,
    "human-authority": 1,
    "in-progress": 1,
    "unknown": 1,
  });
});

Deno.test("census: issues that were not collected are reported as not collected, never as none outstanding", () => {
  const { census } = report({});
  assertEquals(census.outstandingIssues, null);
  assertEquals(census.completedIssues, null);
});
