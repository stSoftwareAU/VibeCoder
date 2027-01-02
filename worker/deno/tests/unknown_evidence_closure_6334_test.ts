/**
 * Unmet results nobody here can observe do not keep a coding issue open
 * (Issue #6334): they are recorded as unknown, never accepted, and the merged
 * PR closes its issue with no hold, dependency, successor issue or escalation.
 * Everything still owed keeps today's behaviour.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { partitionUnmetCriteria } from "../lib/mixed_verification_intake.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assemblePrBody, summaryDigestFromBody } from "../lib/pr_body_sync.ts";
import { closeIssuesForMergedPrs } from "../lib/pr_issue_linking.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import { sweepMergedPrIssues } from "../lib/merged_pr_issue_sweep.ts";
import { findMergedPartials } from "../lib/merged_partial_prs.ts";
import { mergedPrNamesIssue } from "../lib/issue_query.ts";
import { assessUnmetCriteria } from "../lib/unmet_criteria_gate.ts";
import {
  findMissingCriteria,
  findOwedCriteria,
} from "../lib/missing_criterion_close_guard.ts";
import {
  buildExternalActionHoldLine,
  externalActionHoldPrs,
} from "../lib/external_action_hold.ts";
import { buildWorkerRecordBlock } from "../lib/worker_record_block.ts";
import { buildRollbackMarker } from "../lib/milestone_rollback_marker.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import type { Logger } from "../types.ts";

const REPO = "acme/private-app";
const ISSUE = 42;
const PR = 100;

const CODE = "Orders carry the requested time-in-force";
const LIVE: [string, string][] = [
  [
    "Account eligibility for all-or-none orders is established",
    "no authenticated account permissions or contract/session observations are available; request fields do not prove eligibility.",
  ],
  [
    "A good-till-cancelled order survives session boundaries",
    "GTC request plumbing exists, but the same existing broker order has not been observed across session boundaries, weekends and holidays.",
  ],
  [
    "The broker honours all-or-none across replacements",
    "the shared minimum and requested AON flag do not prove broker enforcement across replacements, partial fills and closing residuals.",
  ],
  [
    "The application confirmation matches the existing order",
    "application confirmation handling exists, but no authenticated existing-order read-back is available for this account.",
  ],
];

const missing = (criterion: string, reason: string) =>
  `- **missing** — ${criterion} — reviewer: missing — reason: ${reason}`;
const UNKNOWN_LINES = LIVE.map(([c, r]) => missing(c, r));
const DOABLE = missing("Retry handling is tested", "tests not yet written");
const DEPLOY = missing(
  "The release is running in production",
  "external: an operator must manually deploy the release",
);
const GATE = missing(
  "The live trading activation gate is approved",
  "no approval observations are available.",
);
const ENABLING = missing(
  "Owner confirms the first live order on the real broker account after deployment",
  "external: enabling the order route on the live account is the owner's step",
);
const TURNING_ON = missing(
  "Owner confirms the first live order on the real broker account after deployment",
  "external: turning the order route on for the live account is the owner's step",
);
const SETTING = missing(
  "Owner confirms the first live order on the real broker account after deployment",
  "external: setting the live order flag to true on the live account is the owner's step",
);
const BLOCKED = missing("The plan is agreed", "blocked: #77 — plan");

const summaryOf = (lines: string[], ref = `Part of #${ISSUE}.`) =>
  ["## Summary", "", ref, "", "## Acceptance Criteria", "", ...lines, ""]
    .join("\n");

const logger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  security: () => {},
  skipReason: () => {},
  timing: () => {},
  scanSummary: () => {},
  workerSummary: () => {},
};

interface Setup {
  issueBody?: string;
  /** False: the merge commit never reached the default branch. */
  landed?: boolean;
  comments?: { body: string; user: { login: string }; created_at: string }[];
}

/** A stateful recording `gh` for one merged PR naming issue #42. */
function fake(prBody: string, setup: Setup = {}) {
  resetDecisionWarnings();
  configureDecisionWarnStore(undefined);
  const issue = {
    body: setup.issueBody ?? "Original body",
    state: "OPEN",
  };
  const comments = [...setup.comments ?? []];
  const calls: string[][] = [];
  const closes: string[] = [];
  const pr = {
    number: PR,
    title: `Work (Issue #${ISSUE})`,
    state: "MERGED",
    mergeCommit: { oid: "abc123" },
    baseRefName: "main",
    headRefName: "issue-42-work",
    mergedAt: "2026-10-03T21:00:00Z",
    body: prBody,
  };
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    const joined = args.join(" ");
    if (args[0] === "api") {
      if (joined.includes("/comments")) {
        return Promise.resolve(JSON.stringify(comments));
      }
      if (joined.includes(".default_branch")) return Promise.resolve("main\n");
      if (joined.includes("/compare/")) {
        return Promise.resolve(JSON.stringify({
          status: setup.landed === false ? "diverged" : "behind",
        }));
      }
    }
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([pr]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify(pr));
    }
    if (args[0] === "issue" && args[1] === "view") {
      return Promise.resolve(JSON.stringify(
        flag("--json") === "body" ? { body: issue.body } : {
          state: issue.state,
          labels: [],
          createdAt: "2026-10-01T00:00:00Z",
          milestone: null,
        },
      ));
    }
    if (args[0] === "issue" && args[1] === "edit") {
      if (args.includes("--body")) issue.body = flag("--body");
    }
    if (args[0] === "issue" && args[1] === "comment") {
      comments.push({
        body: flag("--body"),
        user: { login: "fleet-bot" },
        created_at: "2026-10-04T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      issue.state = "CLOSED";
      closes.push(flag("--comment"));
    }
    return Promise.resolve("");
  };
  /** Every call that changes something, the closer's unassign aside. */
  const writes = () =>
    calls.filter((c) =>
      ["edit", "comment", "close", "create"].includes(c[1] ?? "") &&
      !c.includes("--remove-assignee")
    );
  return { gh, issue, comments, calls, closes, writes };
}

type Fake = ReturnType<typeof fake>;

const CLOSERS: [string, (f: Fake) => Promise<unknown>][] = [
  [
    "ensureIssueClosedIfPrMerged",
    (f) =>
      ensureIssueClosedIfPrMerged(REPO, ISSUE, PR, "testbot", {
        ghCommandFn: f.gh,
        logger,
      }),
  ],
  [
    "closeIssuesForMergedPrs",
    (f) =>
      closeIssuesForMergedPrs([REPO], "testbot", f.gh, "planning", undefined, {
        logger,
        fleetAuthors: ["fleet-bot"],
      }),
  ],
  [
    "sweepMergedPrIssues",
    (f) =>
      sweepMergedPrIssues(
        {
          repos: [REPO],
          githubUser: "testbot",
          fleetAuthors: ["fleet-bot"],
          allowedAuthors: [],
        },
        {
          ghCommandFn: f.gh,
          logger,
          fetchOpenIssuesFn: () =>
            Promise.resolve(
              f.issue.state === "OPEN"
                ? [{
                  number: ISSUE,
                  title: "Work",
                  url: "",
                  labels: [],
                  createdAt: "2026-10-01T00:00:00Z",
                  assignees: [],
                  author: "owner",
                  milestone: "",
                }]
                : [],
            ),
          fetchClosedPRsFn: () =>
            Promise.resolve([{
              number: PR,
              title: `Work (Issue #${ISSUE})`,
              closedAt: "2026-10-03T21:00:00Z",
              merged: true,
              missingCriteria: findMissingCriteria(
                summaryOf(UNKNOWN_LINES),
              ),
            }]),
          wasLabelReappliedFn: () => Promise.resolve(false),
        },
      ),
  ],
];

const noEscalation = (f: Fake) => {
  assert(!f.calls.some((c) => c[1] === "create"), "no issue is filed");
  assert(!f.calls.some((c) => c.join(" ").includes("needs-human")));
};

Deno.test("the fixtures: the four live results are unknown, the rest is owed", () => {
  const body = summaryOf([...UNKNOWN_LINES, DOABLE, DEPLOY, GATE, BLOCKED]);
  assertEquals(
    partitionUnmetCriteria(findMissingCriteria(body)).unknown.length,
    4,
  );
  assertEquals(findOwedCriteria(body).length, 4);
});

for (const [name, close] of CLOSERS) {
  Deno.test(`${name} - only unknown results under Part of #N close the issue once (Issue #6334)`, async () => {
    const f = fake(summaryOf(UNKNOWN_LINES));
    await close(f);
    assertEquals(f.issue, { body: "Original body", state: "CLOSED" });
    assertEquals(f.closes.length, 1);
    const comment = f.closes[0]!;
    assertStringIncludes(comment, "## External results not verified");
    assertStringIncludes(comment, "**unknown**, not accepted");
    for (const [criterion] of LIVE) assertStringIncludes(comment, criterion);
    assertEquals(f.comments, []);
    assertEquals(f.writes().map((c) => c[1]), ["close"]);
    noEscalation(f);

    const before = f.writes().length;
    await close(f);
    assertEquals(f.writes().length, before, "a second pass writes nothing");
  });
}

for (const [name, close] of CLOSERS.slice(0, 2)) {
  Deno.test(`${name} - a doable criterion beside unknown results keeps the issue open (Issue #6334)`, async () => {
    const f = fake(summaryOf([...UNKNOWN_LINES, DOABLE]));
    await close(f);
    assertEquals(f.issue, { body: "Original body", state: "OPEN" });
    assertEquals(f.writes(), []);
  });

  Deno.test(`${name} - a manual deploy beside unknown results is held, naming only the deploy (Issue #6334)`, async () => {
    const f = fake(summaryOf([...UNKNOWN_LINES, DEPLOY]));
    await close(f);
    assertEquals(f.issue.state, "OPEN");
    assertEquals(externalActionHoldPrs(f.issue.body), [PR]);
    assertEquals(f.comments.length, 1);
    const comment = f.comments[0]!.body;
    assertStringIncludes(comment, "an operator must manually deploy");
    for (const [, reason] of LIVE) {
      assert(!comment.includes(reason.slice(0, 40)), reason);
    }
  });

  for (
    const [wording, line, action] of [
      ['an "enabling" step', ENABLING, "enabling the order route"],
      [
        'a "turning the route on" step',
        TURNING_ON,
        "turning the order route on",
      ],
      ['a "setting the flag" step', SETTING, "setting the live order flag"],
    ] as const
  ) {
    Deno.test(`${name} - ${wording} on the live account is held, not closed (Issue #6334)`, async () => {
      const f = fake(summaryOf([...UNKNOWN_LINES, line]));
      await close(f);
      assertEquals(f.issue.state, "OPEN");
      assertEquals(f.closes, []);
      assertEquals(externalActionHoldPrs(f.issue.body), [PR]);
      assertStringIncludes(f.comments[0]!.body, action);
    });
  }

  Deno.test(`${name} - an activation gate is not waived (Issue #6334)`, async () => {
    const f = fake(summaryOf([...UNKNOWN_LINES, GATE]));
    await close(f);
    assertEquals(f.issue.state, "OPEN");
    assertEquals(f.closes, []);
  });

  Deno.test(`${name} - a blocked criterion beside unknown results records Depends on and no hold (Issue #6334)`, async () => {
    const f = fake(summaryOf([...UNKNOWN_LINES, BLOCKED]));
    await close(f);
    assertEquals(f.issue.state, "OPEN");
    assertStringIncludes(f.issue.body, "Depends on #77");
    assertEquals(externalActionHoldPrs(f.issue.body), []);
    assertEquals(f.comments, []);
  });

  Deno.test(`${name} - a merge that did not land stays open (Issue #6334)`, async () => {
    const f = fake(summaryOf(UNKNOWN_LINES), { landed: false });
    await close(f);
    assertEquals(f.issue.state, "OPEN");
    assertEquals(f.closes, []);
  });

  Deno.test(`${name} - an existing hold is released by the close (Issue #6334)`, async () => {
    const held = `Original body\n\n${
      buildWorkerRecordBlock([buildExternalActionHoldLine(PR)])
    }`;
    const f = fake(summaryOf(UNKNOWN_LINES), { issueBody: held });
    await close(f);
    assertEquals(f.issue.state, "CLOSED");
    assertEquals(f.closes.length, 1);
  });

  Deno.test(`${name} - Part of #N with no unmet entries still holds the issue (Issue #5135)`, async () => {
    const f = fake(summaryOf([`- **met** — ${CODE} — evidence: \`a.ts\``]));
    await close(f);
    assertEquals(f.issue.state, "OPEN");
  });
}

Deno.test("closeIssuesForMergedPrs - a rolled-back merge is not closed by unknown results (Issue #6334)", async () => {
  const marker = buildRollbackMarker({
    prNumber: PR,
    revertSha: "def4567890",
    branch: "milestone/1-work",
  });
  const f = fake(summaryOf(UNKNOWN_LINES), {
    comments: [{
      body: marker,
      user: { login: "fleet-bot" },
      created_at: "2026-10-04T00:00:00Z",
    }],
  });
  await CLOSERS[1]![1](f);
  assertEquals(f.issue.state, "OPEN");
  assertEquals(f.closes, []);
});

const assemble = (summaryContent: string) =>
  assemblePrBody({
    summaryContent,
    issueNumber: ISSUE,
    extraSections: "",
    footer: "footer",
    summaryDigest: "a".repeat(64),
    subAgentTier: undefined,
  });

for (const ref of [`Closes #${ISSUE}.`, `Part of #${ISSUE}.`]) {
  Deno.test(`assemblePrBody - met code and unknown results close the issue (summary says ${ref})`, () => {
    const summary = summaryOf([
      `- **met** — ${CODE} — evidence: \`a.ts\``,
      ...UNKNOWN_LINES,
    ], ref);
    const body = assemble(summary);
    assertStringIncludes(body, `Closes #${ISSUE}`);
    assertEquals(body.split("## External results not verified").length, 2);
    assert(!body.includes("## Not closing"));
    // The section is not read back as further closure entries, and a rebuild
    // from the same summary does not duplicate it.
    assertEquals(findMissingCriteria(body), findMissingCriteria(summary));
    assertEquals(assemble(summary), body);
    assertEquals(summaryDigestFromBody(body), "a".repeat(64));
  });
}

Deno.test("assemblePrBody - a doable criterion keeps Part of, with both sections (Issue #6334)", () => {
  const body = assemble(summaryOf([...UNKNOWN_LINES, DOABLE]));
  assertStringIncludes(body, `Part of #${ISSUE}`);
  assert(!body.includes(`Closes #${ISSUE}`));
  assertStringIncludes(body, `## Not closing #${ISSUE}`);
  assertStringIncludes(body, "marks 1 criterion");
  assertStringIncludes(body, "## External results not verified");
});

Deno.test("assessUnmetCriteria - unknown results are not unmet, a doable one still is (Issue #6334)", () => {
  const issueBody = [
    "## Acceptance Criteria",
    "",
    ...LIVE.map(([c]) => `- [ ] ${c}`),
    "- [ ] Retry handling is tested",
    "",
  ].join("\n");
  const met = "- **met** — Retry handling is tested — evidence: `a_test.ts`";
  assertEquals(
    assessUnmetCriteria(issueBody, summaryOf([...UNKNOWN_LINES, met])),
    [],
  );
  assertEquals(
    assessUnmetCriteria(issueBody, summaryOf([...UNKNOWN_LINES, DOABLE]))
      .map((s) => s.criterion),
    ["Retry handling is tested"],
  );
});

Deno.test("findMergedPartials and the claim gate count only owed criteria (Issue #6334)", async () => {
  const lookup = await findMergedPartials({
    repo: REPO,
    issueNumber: ISSUE,
    fleetAuthors: ["fleet-bot"],
    ghCommandFn: () =>
      Promise.resolve(JSON.stringify([{
        number: PR,
        body: summaryOf([...UNKNOWN_LINES, DOABLE]),
        mergedAt: "2026-10-03T21:00:00Z",
        author: { login: "fleet-bot" },
      }])),
  });
  assert(lookup.ok);
  if (lookup.ok) assertEquals(lookup.partials.remaining.length, 1);

  const merged = (lines: string[]) => ({
    number: PR,
    title: `Work (Issue #${ISSUE})`,
    closedAt: "2026-10-03T21:00:00Z",
    merged: true,
    partOfRefs: [ISSUE],
    missingCriteria: findMissingCriteria(summaryOf(lines)),
  });
  assert(mergedPrNamesIssue(merged(UNKNOWN_LINES), ISSUE));
  assert(!mergedPrNamesIssue(merged([...UNKNOWN_LINES, DOABLE]), ISSUE));
  assert(!mergedPrNamesIssue(merged([]), ISSUE));
});
