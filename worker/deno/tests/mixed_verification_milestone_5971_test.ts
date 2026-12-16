/**
 * Tests for milestone handling in the mixed-verification intake (Issue #5971).
 *
 * A milestone must not contain post-release verification that waits on its own
 * rollup. At intake, an issue that is pure post-release evidence and sits in a
 * milestone is removed from it, so the milestone can roll up after its coding
 * issues pass. GitHub is faked as a stateful issue store, and every test
 * asserts what that store holds afterwards, never which calls were made.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { listOpenMilestoneIssueNumbers } from "../lib/milestone_deadlock_recovery.ts";
import {
  buildProductionIntakeDeps,
  workOnIssueClarityPhase,
} from "../lib/phases/clarity_assessment_phase.ts";
import {
  type FakeGh,
  type FakeGhHooks,
  type FakeIssue,
  fakeStore,
  routingFakeGh,
  storeGitHubClient,
} from "./support/routing_fake_gh.ts";

const REPO = "stSoftwareAU/VibeCoder";
const ISSUE = 5800;
const MILESTONE = "Margin release";

const EVIDENCE_BODY = [
  "## Acceptance Criteria",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
  "- [ ] Verify a real ChatGPT client can log in after the metadata is deployed",
].join("\n");

const CODE_ONLY_BODY = [
  "## Acceptance Criteria",
  "- Unit tests cover the order-size calculation",
  "- PWA shows the new margin column",
].join("\n");

const GATED_EVIDENCE_BODY = [
  "## Acceptance Criteria",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
  "- [ ] Live trading requires owner sign-off on the real broker account",
].join("\n");

interface Run {
  result: Awaited<ReturnType<typeof workOnIssueClarityPhase>>;
  issue: FakeIssue;
  gh: FakeGh;
  others: FakeIssue[];
}

/** Run the phase on a claimed issue; `milestone` is both stored and in the context. */
async function runPhase(
  body: string,
  milestone: string | undefined,
  hooks: FakeGhHooks = {},
): Promise<Run> {
  const store = fakeStore([
    {
      repo: REPO,
      number: 5799,
      title: "Code the margin column",
      body: CODE_ONLY_BODY,
      author: "owner",
      closedAt: "2026-10-14T00:00:00Z",
      milestone: MILESTONE,
    },
    {
      repo: REPO,
      number: ISSUE,
      title: "Verify the margin column",
      body,
      author: "owner",
      labels: ["work-on"],
      assignees: ["stservice"],
      milestone: milestone || null,
    },
  ]);
  const gh = routingFakeGh(store, hooks);
  const deps = createMockDeps({
    github: { createClient: () => storeGitHubClient(store) },
  });
  const ctx: IssueContext = {
    repo: REPO,
    issueNumber: ISSUE,
    issueTitle: "Verify the margin column",
    issueBody: body,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "stservice",
    config: buildDefaultWorkerConfig(),
    milestoneTitle: milestone,
  };
  const state: PhaseState = {
    branchName: "issue-5800-verify-the-margin-column",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/unused-repo",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
  const result = await workOnIssueClarityPhase(
    ctx,
    state,
    deps,
    buildProductionIntakeDeps(ctx, deps, gh.ghCommandFn),
  );
  return {
    result,
    issue: store.issues.find((i) => i.number === ISSUE)!,
    gh,
    others: store.issues.filter((i) => i.number !== ISSUE && i.number !== 5799),
  };
}

Deno.test("milestone intake - a pure-evidence issue is removed from its milestone so the milestone can roll up", async () => {
  const run = await runPhase(EVIDENCE_BODY, MILESTONE);
  assertEquals(run.result.status, "early_exit");
  if (run.result.status !== "early_exit") return;
  assertEquals(
    run.result.reason,
    "mixed_verification_detached: removed from milestone 'Margin release'",
  );
  assertEquals(run.issue.milestone, null);
  assertEquals(run.issue.body, EVIDENCE_BODY);
  assertEquals(run.issue.labels, ["work-on"]);
  assertEquals(run.issue.assignees, []);
  assertEquals(run.issue.comments.length, 1);
  assertStringIncludes(run.issue.comments[0]!, "Issue #5971");
  assertStringIncludes(run.issue.comments[0]!, MILESTONE);
  assertEquals(run.others, []);
  assertEquals(
    await listOpenMilestoneIssueNumbers(REPO, MILESTONE, run.gh.ghCommandFn),
    [],
  );
});

Deno.test("milestone intake - a pure-evidence issue with no milestone continues untouched", async () => {
  const run = await runPhase(EVIDENCE_BODY, undefined);
  assertEquals(run.result, { status: "continue" });
  assertEquals(run.issue.milestone, null);
  assertEquals(run.issue.assignees, ["stservice"]);
  assertEquals(run.issue.comments, []);
  assertEquals(run.issue.body, EVIDENCE_BODY);
});

Deno.test("milestone intake - a code-only issue stays in its milestone and keeps the claim", async () => {
  const run = await runPhase(CODE_ONLY_BODY, MILESTONE);
  assertEquals(run.result, { status: "continue" });
  assertEquals(run.issue.milestone, MILESTONE);
  assertEquals(run.issue.assignees, ["stservice"]);
  assertEquals(run.issue.comments, []);
  assertEquals(
    await listOpenMilestoneIssueNumbers(REPO, MILESTONE, run.gh.ghCommandFn),
    [ISSUE],
  );
});

Deno.test("milestone intake - evidence beside a sign-off gate is split, not detached, and the gate stays in the milestone", async () => {
  const run = await runPhase(GATED_EVIDENCE_BODY, MILESTONE);
  assertEquals(run.result.status, "early_exit");
  if (run.result.status !== "early_exit") return;
  assertEquals(
    run.result.reason,
    "mixed_verification_split: verification moved to #5801",
  );
  assertEquals(run.issue.milestone, MILESTONE);
  assertStringIncludes(
    run.issue.body,
    "- [ ] Live trading requires owner sign-off on the real broker account",
  );
  assertEquals(run.issue.comments, []);
  assertEquals(
    await listOpenMilestoneIssueNumbers(REPO, MILESTONE, run.gh.ghCommandFn),
    [ISSUE],
  );
});

Deno.test("milestone intake - a failed milestone removal fails the run, keeps the milestone and releases the claim", async () => {
  const run = await runPhase(EVIDENCE_BODY, MILESTONE, {
    failWhen: (args) =>
      args[0] === "issue" && args[1] === "edit"
        ? new Error("gh: HTTP 502")
        : undefined,
  });
  assertEquals(run.result.status, "failure");
  if (run.result.status !== "failure") return;
  assert(
    run.result.reason.startsWith("mixed_verification_rejected"),
    `reason was: ${run.result.reason}`,
  );
  assertStringIncludes(run.result.reason, "HTTP 502");
  assertEquals(run.issue.milestone, MILESTONE);
  assertEquals(run.issue.assignees, []);
  assertEquals(run.issue.comments, []);
});

Deno.test("milestone intake - a comment failure after the removal fails the run loudly; the issue is already out of the milestone", async () => {
  const run = await runPhase(EVIDENCE_BODY, MILESTONE, {
    failWhen: (args) =>
      args[0] === "issue" && args[1] === "comment"
        ? new Error("gh: HTTP 502")
        : undefined,
  });
  assertEquals(run.result.status, "failure");
  if (run.result.status !== "failure") return;
  assert(
    run.result.reason.startsWith("mixed_verification_rejected"),
    `reason was: ${run.result.reason}`,
  );
  assertStringIncludes(run.result.reason, "HTTP 502");
  assertEquals(run.issue.milestone, null);
  assertEquals(run.issue.assignees, []);
  assertEquals(run.issue.comments, []);
  assertEquals(
    await listOpenMilestoneIssueNumbers(REPO, MILESTONE, run.gh.ghCommandFn),
    [],
  );
});

Deno.test("milestone intake - an empty-string milestone title is treated as no milestone", async () => {
  const run = await runPhase(EVIDENCE_BODY, "");
  assertEquals(run.result, { status: "continue" });
  assertEquals(run.issue.milestone, null);
  assertEquals(run.issue.assignees, ["stservice"]);
  assertEquals(run.issue.comments, []);
});
