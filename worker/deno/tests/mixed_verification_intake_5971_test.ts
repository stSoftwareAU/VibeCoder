/**
 * Tests for the mixed-verification intake (Issue #5971).
 *
 * Each test runs the real functions over literal fixtures and asserts literal
 * expected values; no expectation is computed by the code under test. The
 * phase-level tests drive `workOnIssueClarityPhase` with an injected intake
 * and the repository's own `createMockDeps`.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { extractAcceptanceCriteria } from "../lib/acceptance_criteria_gate.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import { extractDependencyReferences } from "../lib/issue_dependencies.ts";
import type { RoutedIssueAction } from "../lib/issue_routing_filing.ts";
import {
  assessMixedVerification,
  buildEvidenceSuccessorDraft,
  classifyCriterion,
  type MixedVerificationIntakeDeps,
  type MixedVerificationIntakeInput,
  runMixedVerificationIntake,
  splitCriteriaFromBody,
} from "../lib/mixed_verification_intake.ts";
import {
  buildProductionIntakeDeps,
  workOnIssueClarityPhase,
} from "../lib/phases/clarity_assessment_phase.ts";
import {
  createMockDeps,
  mockGitHubClient,
} from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { fakeStore, routingFakeGh } from "./support/routing_fake_gh.ts";

const RUST_PWA_BODY = [
  "## Acceptance Criteria",
  "- [ ] Unit tests cover the order-size calculation",
  "- [ ] PWA shows the new margin column",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
].join("\n");

const IBKR_EVIDENCE =
  "Owner confirms the margin figure on the live IBKR account after deployment";

const CHATGPT_EVIDENCE =
  "Verify a real ChatGPT client can log in after the metadata is deployed";

/** A fake intake dependency that records every call. */
function fakeIntakeDeps(
  fileResult: { action: RoutedIssueAction; number: number | null } | Error,
): {
  deps: MixedVerificationIntakeDeps;
  drafts: Array<{ title: string; body: string }>;
  editedBodies: string[];
} {
  const drafts: Array<{ title: string; body: string }> = [];
  const editedBodies: string[] = [];
  const deps: MixedVerificationIntakeDeps = {
    fileSuccessor: (draft) => {
      drafts.push(draft);
      if (fileResult instanceof Error) return Promise.reject(fileResult);
      return Promise.resolve(fileResult);
    },
    editIssueBody: (body) => {
      editedBodies.push(body);
      return Promise.resolve();
    },
  };
  return { deps, drafts, editedBodies };
}

function intakeInput(issueBody: string): MixedVerificationIntakeInput {
  return {
    issueNumber: 5800,
    issueTitle: "Show the margin column",
    issueBody,
  };
}

// ---------------------------------------------------------------------------
// classifyCriterion
// ---------------------------------------------------------------------------

Deno.test("classifyCriterion - owner confirmation on the live account after deployment is evidence", () => {
  assertEquals(classifyCriterion(IBKR_EVIDENCE), "post_release_evidence");
});

Deno.test("classifyCriterion - code and UI criteria are executable", () => {
  assertEquals(
    classifyCriterion("Unit tests cover the order-size calculation"),
    "executable",
  );
  assertEquals(
    classifyCriterion("PWA shows the new margin column"),
    "executable",
  );
});

Deno.test("classifyCriterion - a verification with a real-world context is evidence in the ChatGPT fixture", () => {
  // Real ChatGPT connector fixture: the verification criterion must classify
  // as evidence for the fixture to be mixed.
  assertEquals(classifyCriterion(CHATGPT_EVIDENCE), "post_release_evidence");
});

Deno.test("classifyCriterion - activation gate stays executable even with post-release wording", () => {
  assertEquals(
    classifyCriterion(
      "Live order placement stays disabled by default until the owner approves enablement",
    ),
    "executable",
  );
  assertEquals(
    classifyCriterion(
      "Owner verifies live order placement after deployment before enablement",
    ),
    "executable",
  );
});

Deno.test("classifyCriterion - automated test wording stays executable", () => {
  assertEquals(
    classifyCriterion(
      "Regression test verifies the deployed-config parser with fixtures",
    ),
    "executable",
  );
  assertEquals(
    classifyCriterion("Unit test confirms the release notes after merge"),
    "executable",
  );
});

Deno.test("classifyCriterion - hostile whitespace run finishes and classifies deterministically", () => {
  const run = " \t".repeat(25_000);
  const rejecting = `verify${run}after!`;
  assertEquals(classifyCriterion(rejecting), "executable");
  assertEquals(classifyCriterion(rejecting), "executable");

  const accepting = `verify${run}after deployment`;
  assertEquals(classifyCriterion(accepting), "post_release_evidence");
});

Deno.test("classifyCriterion - hostile run in the optional real-client word finishes and stays executable", () => {
  const hostile = "verify a real " + "a".repeat(50_000) + " thing";
  assertEquals(classifyCriterion(hostile), "executable");
});

Deno.test("classifyCriterion - a real client without a verification term is executable", () => {
  assertEquals(
    classifyCriterion("Document how a real client would be configured"),
    "executable",
  );
});

Deno.test("classifyCriterion - deployed endpoint verified on the live account is evidence", () => {
  assertEquals(
    classifyCriterion(
      "Confirm the endpoint is deployed to production on the live account",
    ),
    "post_release_evidence",
  );
});

// ---------------------------------------------------------------------------
// assessMixedVerification
// ---------------------------------------------------------------------------

Deno.test("assessMixedVerification - mixed Rust/PWA fixture splits the IBKR line only", () => {
  const assessment = assessMixedVerification(RUST_PWA_BODY);
  assertEquals(assessment.mixed, true);
  assertEquals(assessment.executable, [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
  assertEquals(assessment.evidence, [IBKR_EVIDENCE]);
});

Deno.test("assessMixedVerification - real ChatGPT connector fixture is mixed", () => {
  const body = [
    "## Acceptance Criteria",
    "- Serve the connector metadata at /.well-known/ai-plugin.json",
    `- ${CHATGPT_EVIDENCE}`,
  ].join("\n");
  const assessment = assessMixedVerification(body);
  assertEquals(assessment.mixed, true);
  assertEquals(assessment.executable, [
    "Serve the connector metadata at /.well-known/ai-plugin.json",
  ]);
  assertEquals(assessment.evidence, [CHATGPT_EVIDENCE]);
});

Deno.test("assessMixedVerification - pure code issue is not mixed", () => {
  const body = [
    "## Acceptance Criteria",
    "- Unit tests cover the order-size calculation",
    "- PWA shows the new margin column",
  ].join("\n");
  const assessment = assessMixedVerification(body);
  assertEquals(assessment.mixed, false);
  assertEquals(assessment.evidence, []);
});

Deno.test("assessMixedVerification - pure evidence issue is not mixed", () => {
  const body = [
    "## Acceptance Criteria",
    `- ${IBKR_EVIDENCE}`,
    "- Operator observes the first live order in production",
  ].join("\n");
  const assessment = assessMixedVerification(body);
  assertEquals(assessment.mixed, false);
  assertEquals(assessment.executable, []);
  assertEquals(assessment.evidence, [
    IBKR_EVIDENCE,
    "Operator observes the first live order in production",
  ]);
});

Deno.test("assessMixedVerification - security gate stays in the code issue", () => {
  const codeOnly = [
    "## Acceptance Criteria",
    "- Add the order placement endpoint behind a feature flag",
    "- Live order placement stays disabled by default until the owner approves enablement",
  ].join("\n");
  const gateOnly = assessMixedVerification(codeOnly);
  assertEquals(gateOnly.mixed, false);
  assertEquals(gateOnly.executable, [
    "Add the order placement endpoint behind a feature flag",
    "Live order placement stays disabled by default until the owner approves enablement",
  ]);

  const withEvidence = [
    codeOnly,
    `- ${IBKR_EVIDENCE}`,
  ].join("\n");
  const control = assessMixedVerification(withEvidence);
  assertEquals(control.mixed, true);
  assertEquals(control.evidence, [IBKR_EVIDENCE]);
});

Deno.test("assessMixedVerification - no criteria list is not mixed", () => {
  const assessment = assessMixedVerification("Just prose, no criteria.");
  assertEquals(assessment, { mixed: false, executable: [], evidence: [] });
});

Deno.test("assessMixedVerification - repeated scan of a split body is not mixed", () => {
  const split = splitCriteriaFromBody(RUST_PWA_BODY, [IBKR_EVIDENCE], 77);
  assert(split !== null, "the split must succeed on the fixture");
  const assessment = assessMixedVerification(split);
  assertEquals(assessment.mixed, false);
  assertEquals(assessment.executable, [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
  assertEquals(assessment.evidence, []);
});

// ---------------------------------------------------------------------------
// buildEvidenceSuccessorDraft
// ---------------------------------------------------------------------------

Deno.test("buildEvidenceSuccessorDraft - ChatGPT successor waits for the parent deployment", () => {
  const draft = buildEvidenceSuccessorDraft(
    5800,
    "Serve ChatGPT connector metadata",
    [CHATGPT_EVIDENCE],
  );
  assertEquals(
    draft.title,
    "Verify #5800 after deployment: Serve ChatGPT connector metadata",
  );
  assertStringIncludes(draft.body, "Requires deployment of #5800");
  assertStringIncludes(draft.body, `- ${CHATGPT_EVIDENCE}`);
  assertStringIncludes(draft.body, "## Acceptance Criteria");
  assert(!draft.body.includes("Depends on"), "must not carry Depends on");
  assertEquals(
    draft.body.split("\n").at(-1),
    '<!-- vibe-evidence-successor parent="#5800" -->',
  );
  assertEquals(extractDeploymentPrerequisites(draft.body), [5800]);
});

Deno.test("buildEvidenceSuccessorDraft - title is truncated to 200 characters", () => {
  const draft = buildEvidenceSuccessorDraft(5800, "x".repeat(300), [
    CHATGPT_EVIDENCE,
  ]);
  assertEquals(draft.title.length, 200);
  assertEquals(draft.title.startsWith("Verify #5800 after deployment: "), true);
});

// ---------------------------------------------------------------------------
// splitCriteriaFromBody
// ---------------------------------------------------------------------------

const SPLIT_BODY = [
  "## Summary",
  "Some prose.",
  "",
  "## Acceptance Criteria",
  "- [ ] Unit tests cover the order-size calculation",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
  "  with the broker statement attached",
  "- PWA shows the new margin column",
  "",
  "## Notes",
  "Trailing text.",
].join("\n");

Deno.test("splitCriteriaFromBody - moves checkbox and continuation evidence out of the criteria list", () => {
  const evidence = [
    "Owner confirms the margin figure on the live IBKR account after deployment with the broker statement attached",
  ];
  const result = splitCriteriaFromBody(SPLIT_BODY, evidence, 77);
  assert(result !== null, "the split must succeed");
  assertEquals(extractAcceptanceCriteria(result), [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
  assertStringIncludes(
    result,
    "## Post-release verification (split out to #77)",
  );
  assertStringIncludes(result, '<!-- vibe-evidence-split successor="#77" -->');
  assertStringIncludes(result, `- ${evidence[0]}`);
  assert(
    !result.includes("  with the broker statement attached"),
    "the continuation line must leave the criteria list",
  );
  assertStringIncludes(result, "Trailing text.");
});

Deno.test("splitCriteriaFromBody - returns null when the evidence criterion is absent", () => {
  const result = splitCriteriaFromBody(
    SPLIT_BODY,
    ["Owner confirms a figure that is not in the body after deployment"],
    77,
  );
  assertEquals(result, null);
});

// ---------------------------------------------------------------------------
// runMixedVerificationIntake
// ---------------------------------------------------------------------------

Deno.test("runMixedVerificationIntake - created successor splits the parent", async () => {
  const fake = fakeIntakeDeps({ action: "created", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome, { kind: "split", successor: 77, action: "created" });
  assertEquals(fake.drafts.length, 1);
  assertEquals(
    fake.drafts[0]!.title,
    "Verify #5800 after deployment: Show the margin column",
  );
  assertEquals(fake.editedBodies.length, 1);
  assertEquals(extractAcceptanceCriteria(fake.editedBodies[0]!), [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
});

Deno.test("runMixedVerificationIntake - reused successor splits the parent", async () => {
  const fake = fakeIntakeDeps({ action: "reused", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome, { kind: "split", successor: 77, action: "reused" });
  assertEquals(fake.editedBodies.length, 1);
});

Deno.test("runMixedVerificationIntake - suppressed successor is rejected and nothing is edited", async () => {
  const fake = fakeIntakeDeps({ action: "suppressed", number: null });
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "suppressed");
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - filing error is rejected with the error text", async () => {
  const fake = fakeIntakeDeps(new Error("gh: HTTP 502"));
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "HTTP 502");
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - pure code issue is admitted without filing", async () => {
  const fake = fakeIntakeDeps({ action: "created", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput([
      "## Acceptance Criteria",
      "- Unit tests cover the order-size calculation",
      "- PWA shows the new margin column",
    ].join("\n")),
    fake.deps,
  );
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.drafts.length, 0);
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - pure evidence issue is admitted, not split", async () => {
  const fake = fakeIntakeDeps({ action: "created", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput([
      "## Acceptance Criteria",
      `- ${IBKR_EVIDENCE}`,
      "- Operator observes the first live order in production",
    ].join("\n")),
    fake.deps,
  );
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.drafts.length, 0);
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - a split body is admitted on the next scan", async () => {
  const split = splitCriteriaFromBody(RUST_PWA_BODY, [IBKR_EVIDENCE], 77);
  assert(split !== null, "the split must succeed on the fixture");
  const fake = fakeIntakeDeps({ action: "reused", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput(split),
    fake.deps,
  );
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.drafts.length, 0);
});

// ---------------------------------------------------------------------------
// workOnIssueClarityPhase
// ---------------------------------------------------------------------------

const PHASE_REPO = "stSoftwareAU/VibeCoder";
const PHASE_ISSUE = 5800;

interface PhaseRun {
  result: Awaited<ReturnType<typeof workOnIssueClarityPhase>>;
  unassigns: Array<{ repo: string; issueNumber: number; users: string[] }>;
  drafts: Array<{ title: string; body: string }>;
  editedBodies: string[];
}

function makePhaseContext(issueBody: string): IssueContext {
  return {
    repo: PHASE_REPO,
    issueNumber: PHASE_ISSUE,
    issueTitle: "Show the margin column",
    issueBody,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "stservice",
    config: buildDefaultWorkerConfig(),
  };
}

function makePhaseState(): PhaseState {
  return {
    branchName: "issue-5800-show-the-margin-column",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/unused-repo",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
}

async function runPhase(
  issueBody: string,
  fileResult: { action: RoutedIssueAction; number: number | null } | Error,
): Promise<PhaseRun> {
  const unassigns: PhaseRun["unassigns"] = [];
  const client = {
    ...mockGitHubClient(),
    unassignIssue: (repo: string, issueNumber: number, users: string[]) => {
      unassigns.push({ repo, issueNumber, users });
      return Promise.resolve();
    },
  };
  const deps = createMockDeps({
    github: { createClient: () => client },
  });
  const fake = fakeIntakeDeps(fileResult);
  const result = await workOnIssueClarityPhase(
    makePhaseContext(issueBody),
    makePhaseState(),
    deps,
    fake.deps,
  );
  return {
    result,
    unassigns,
    drafts: fake.drafts,
    editedBodies: fake.editedBodies,
  };
}

Deno.test("workOnIssueClarityPhase - mixed issue exits early and releases the claim", async () => {
  const run = await runPhase(RUST_PWA_BODY, {
    action: "created",
    number: 77,
  });
  assertEquals(run.result.status, "early_exit");
  if (run.result.status !== "early_exit") return;
  assert(
    run.result.reason.startsWith("mixed_verification_split"),
    `reason was: ${run.result.reason}`,
  );
  assertStringIncludes(run.result.reason, "#77");
  assertEquals(run.unassigns.length, 1);
  assertEquals(run.unassigns[0]!.issueNumber, PHASE_ISSUE);
  assertEquals(run.unassigns[0]!.users, ["stservice"]);
  assertEquals(run.editedBodies.length, 1);
});

Deno.test("workOnIssueClarityPhase - pure code issue continues without filing", async () => {
  const run = await runPhase(
    [
      "## Acceptance Criteria",
      "- Unit tests cover the order-size calculation",
      "- PWA shows the new margin column",
    ].join("\n"),
    { action: "created", number: 77 },
  );
  assertEquals(run.result, { status: "continue" });
  assertEquals(run.drafts.length, 0);
  assertEquals(run.editedBodies.length, 0);
  assertEquals(run.unassigns.length, 0);
});

Deno.test("workOnIssueClarityPhase - rejected intake fails the run with the cause", async () => {
  const run = await runPhase(RUST_PWA_BODY, new Error("gh: HTTP 502"));
  assertEquals(run.result.status, "failure");
  if (run.result.status !== "failure") return;
  assertEquals(run.result.category, "internal_error");
  assert(
    run.result.reason.startsWith("mixed_verification_rejected"),
    `reason was: ${run.result.reason}`,
  );
  assertStringIncludes(run.result.reason, "HTTP 502");
  assert(run.result.classification !== undefined);
  assertEquals(run.unassigns.length, 1);
  assertEquals(run.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - created successor with no number is rejected", async () => {
  const fake = fakeIntakeDeps({ action: "created", number: null });
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "created with number none");
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - failed parent edit is rejected with the error text", async () => {
  const outcome = await runMixedVerificationIntake(intakeInput(RUST_PWA_BODY), {
    fileSuccessor: () => Promise.resolve({ action: "created", number: 77 }),
    editIssueBody: () => Promise.reject(new Error("gh: HTTP 403 edit")),
  });
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "HTTP 403");
});

Deno.test("runMixedVerificationIntake - evidence bullet also under an earlier Summary heading is rejected", async () => {
  const body = [
    "## Summary",
    "- Owner confirms the margin figure on the live IBKR account after deployment",
    "",
    "## Acceptance Criteria",
    "- Unit tests cover the order-size calculation",
    "- PWA shows the new margin column",
    "- Owner confirms the margin figure on the live IBKR account after deployment",
  ].join("\n");
  const fake = fakeIntakeDeps({ action: "created", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput(body),
    fake.deps,
  );
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "could not move");
  assertEquals(fake.editedBodies.length, 0);
});

Deno.test("runMixedVerificationIntake - split body declares no dependency on the successor", async () => {
  const fake = fakeIntakeDeps({ action: "created", number: 77 });
  const outcome = await runMixedVerificationIntake(
    intakeInput(RUST_PWA_BODY),
    fake.deps,
  );
  assertEquals(outcome.kind, "split");
  const split = fake.editedBodies[0]!;
  assert(!extractDependencyReferences(split).includes(77));
  const draft = fake.drafts[0]!;
  assertEquals(extractDependencyReferences(draft.body), []);
  assertEquals(extractDeploymentPrerequisites(draft.body), [5800]);
});

// ---------------------------------------------------------------------------
// buildProductionIntakeDeps
// ---------------------------------------------------------------------------

const PRODUCTION_DRAFT = {
  title: "Verify #5800 after deployment: Show the margin column",
  body: [
    "## Acceptance Criteria",
    `- ${IBKR_EVIDENCE}`,
    "",
    "Requires deployment of #5800",
  ].join("\n"),
};

/** A store on which the phase repository is writable and holds no issues. */
function productionStore() {
  return fakeStore([], { [PHASE_REPO]: "WRITE" });
}

Deno.test("buildProductionIntakeDeps - fileSuccessor files an unlabelled, unmilestoned successor", async () => {
  const gh = routingFakeGh(productionStore());
  const intake = buildProductionIntakeDeps(
    makePhaseContext(RUST_PWA_BODY),
    createMockDeps(),
    gh.ghCommandFn,
  );
  const result = await intake.fileSuccessor(PRODUCTION_DRAFT);
  assertEquals(result, { action: "created", number: 1 });

  const created = gh.store.issues.filter((i) =>
    i.title === PRODUCTION_DRAFT.title
  );
  assertEquals(created.length, 1);
  assertEquals(created[0]!.repo, PHASE_REPO);
  assertEquals(created[0]!.number, 1);
  assertStringIncludes(created[0]!.body, "Requires deployment of #5800");

  const createCalls = gh.calls.filter((args) =>
    args[0] === "issue" && args[1] === "create"
  );
  assertEquals(createCalls.length, 1);
  const argv = createCalls[0]!;
  assert(!argv.includes("--label"), "no --label flag");
  assert(!argv.includes("-l"), "no -l flag");
  assert(!argv.includes("--milestone"), "no --milestone flag");
  assert(!argv.includes("-m"), "no -m flag");
});

Deno.test("buildProductionIntakeDeps - editIssueBody edits the parent issue through the client", async () => {
  const edits: Array<{ repo: string; issueNumber: number; body: string }> = [];
  const client = {
    ...mockGitHubClient(),
    editIssue: (
      repo: string,
      issueNumber: number,
      patch: { body?: string },
    ) => {
      edits.push({ repo, issueNumber, body: patch.body ?? "" });
      return Promise.resolve();
    },
  };
  const deps = createMockDeps({
    github: { createClient: () => client },
  });
  const intake = buildProductionIntakeDeps(
    makePhaseContext(RUST_PWA_BODY),
    deps,
  );
  await intake.editIssueBody("new body");
  assertEquals(edits, [{
    repo: PHASE_REPO,
    issueNumber: PHASE_ISSUE,
    body: "new body",
  }]);
});
