/**
 * Tests for the mixed-verification intake (Issue #5971).
 *
 * Each test runs the real functions over literal fixtures and asserts literal
 * expected values; no expectation is computed by the code under test. GitHub
 * is faked as a stateful issue store (`routing_fake_gh.ts`), and every test
 * asserts what that store holds afterwards (the parent's body and assignees,
 * the successor's body, labels and milestone), never which calls were made.
 * The phase-level tests drive `workOnIssueClarityPhase` with the production
 * intake effects over that store.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import type { AlertDedupAuthorOptions } from "../lib/alert_dedup_authors.ts";
import { extractAcceptanceCriteria } from "../lib/acceptance_criteria_gate.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import { extractDependencyReferences } from "../lib/issue_dependencies.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import {
  fileRoutedIssue,
  type RoutedIssueAction,
} from "../lib/issue_routing_filing.ts";
import {
  assessMixedVerification,
  buildEvidenceSuccessorDraft,
  classifyCriterion,
  type MixedVerificationIntakeDeps,
  type MixedVerificationIntakeInput,
  renderSplitDecisionQuestion,
  restoreSplitBody,
  runMixedVerificationIntake,
  splitCriteriaFromBody,
} from "../lib/mixed_verification_intake.ts";
import {
  buildProductionIntakeDeps,
  workOnIssueClarityPhase,
} from "../lib/phases/clarity_assessment_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import {
  buildWorkerRecordBlock,
  stripWorkerRecordBlocks,
  upsertWorkerRecordLine,
} from "../lib/worker_record_block.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";
import {
  addIssue,
  type FakeGhHooks,
  type FakeIssue,
  type FakeStore,
  fakeStore,
  FLEET_LOGIN,
  routingFakeGh,
  storeGitHubClient,
} from "./support/routing_fake_gh.ts";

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

const PHASE_REPO = "stSoftwareAU/VibeCoder";
const PHASE_ISSUE = 5800;

/** What the scripted routing chokepoint answers for a filing. */
type Filing = { action: RoutedIssueAction; number: number | null } | Error;

/** One intake run's GitHub state: the parent issue and any successors. */
interface IntakeFake {
  deps: MixedVerificationIntakeDeps;
  input: MixedVerificationIntakeInput;
  /** The parent's body as the store now holds it. */
  parentBody(): string;
  /** Every other issue the store holds, filed or seeded. */
  successors(): FakeIssue[];
  /** The questions the intake posted on the parent, in order. */
  asked(): string[];
}

/**
 * The intake's effects over one stateful issue store holding the parent as
 * #5800. The routing chokepoint's answer is scripted by `filing`: `created`
 * stores the draft as issue `number`, `reused` and `suppressed` store nothing
 * (a reused successor is seeded with `successor`), and an error rejects. The
 * successor read comes from the store unless `readFailure` is set, and the
 * parent edit writes the stored body through the store's client unless
 * `editFailure` is set.
 */
function intakeFake(
  issueBody: string,
  filing: Filing,
  opts: {
    successor?: { number: number; body: string };
    readFailure?: Error;
    editFailure?: Error;
  } = {},
): IntakeFake {
  const store = fakeStore([{
    repo: PHASE_REPO,
    number: PHASE_ISSUE,
    title: "Show the margin column",
    body: issueBody,
    author: "owner",
  }]);
  if (opts.successor) {
    addIssue(store, PHASE_REPO, "seeded successor", opts.successor.body)
      .number = opts.successor.number;
  }
  const client = storeGitHubClient(store, {
    failWhen: (method) => method === "editIssue" ? opts.editFailure : undefined,
  });
  const deps: MixedVerificationIntakeDeps = {
    fileSuccessor: (draft) => {
      if (filing instanceof Error) return Promise.reject(filing);
      if (filing.action === "created" && filing.number !== null) {
        addIssue(store, PHASE_REPO, draft.title, draft.body).number =
          filing.number;
      }
      return Promise.resolve(filing);
    },
    readIssueBody: async (number) => {
      if (opts.readFailure) throw opts.readFailure;
      return (await client.getIssue(PHASE_REPO, number)).body;
    },
    editIssueBody: (body) =>
      client.editIssue(PHASE_REPO, PHASE_ISSUE, { body }),
    detachFromMilestone: () => Promise.reject(new Error("must not detach")),
    askDecision: (question) => {
      storedParent(store).comments.push(question);
      return Promise.resolve();
    },
  };
  return {
    deps,
    input: {
      issueNumber: PHASE_ISSUE,
      issueTitle: "Show the margin column",
      issueBody,
    },
    parentBody: () => storedParent(store).body,
    successors: () => store.issues.filter((i) => i.number !== PHASE_ISSUE),
    asked: () => [...storedParent(store).comments],
  };
}

/** Run the intake over `fake`'s store. */
function runIntake(fake: IntakeFake) {
  return runMixedVerificationIntake(fake.input, fake.deps);
}

/** The parent issue as the store holds it. */
function storedParent(store: FakeStore): FakeIssue {
  return store.issues.find((i) =>
    i.repo === PHASE_REPO && i.number === PHASE_ISSUE
  )!;
}

const SUCCESSOR_TITLE = "Verify #5800 after deployment: Show the margin column";

const CODE_CRITERIA = [
  "Unit tests cover the order-size calculation",
  "PWA shows the new margin column",
];

/** The successor body a reused #77 holds when it carries the IBKR criterion. */
const GENUINE_SUCCESSOR = {
  number: 77,
  body: buildEvidenceSuccessorDraft(5800, "Show the margin column", [
    IBKR_EVIDENCE,
  ]).body,
};

/** A filing that must not happen: the intake reports it as rejected. */
const MUST_NOT_FILE = new Error("must not file");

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

Deno.test("classifyCriterion - hostile run before the activation gate's `to` is not a gate and stays evidence", () => {
  const hostile = `verify after deployment prior${" ".repeat(50_000)}x`;
  assertEquals(classifyCriterion(hostile), "post_release_evidence");
});

Deno.test("classifyCriterion - hostile run inside the consequential gate's two-word forms is not a gate and stays evidence", () => {
  const hostile = `verify after deployment sign${"\t".repeat(50_000)}x`;
  assertEquals(classifyCriterion(hostile), "post_release_evidence");
});

Deno.test("classifyCriterion - hostile run inside the automated-check words is not an automated check and stays evidence", () => {
  const hostile = `verify after deployment unit${" ".repeat(50_000)}x`;
  assertEquals(classifyCriterion(hostile), "post_release_evidence");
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
  assertStringIncludes(
    result,
    '<!-- vibe-evidence-split successor="#77" at="5:2" -->',
  );
  // The moved item is kept verbatim, checkbox and continuation line included,
  // after the note head.
  assertStringIncludes(
    result,
    "\n\n- [ ] Owner confirms the margin figure on the live IBKR account after deployment\n  with the broker statement attached\n",
  );
  assert(
    !result.slice(0, result.indexOf("## Post-release verification"))
      .includes("with the broker statement attached"),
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
  const fake = intakeFake(RUST_PWA_BODY, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "split", successor: 77, action: "created" });
  const successors = fake.successors();
  assertEquals(successors.map((i) => [i.number, i.title]), [
    [77, SUCCESSOR_TITLE],
  ]);
  assertEquals(extractAcceptanceCriteria(successors[0]!.body), [
    IBKR_EVIDENCE,
  ]);
  assertEquals(extractAcceptanceCriteria(fake.parentBody()), CODE_CRITERIA);
});

Deno.test("runMixedVerificationIntake - reused successor splits the parent", async () => {
  const fake = intakeFake(RUST_PWA_BODY, { action: "reused", number: 77 }, {
    successor: GENUINE_SUCCESSOR,
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "split", successor: 77, action: "reused" });
  assertEquals(fake.successors().map((i) => i.number), [77]);
  assertEquals(extractAcceptanceCriteria(fake.parentBody()), CODE_CRITERIA);
  assertStringIncludes(
    fake.parentBody(),
    "## Post-release verification (split out to #77)",
  );
});

Deno.test("runMixedVerificationIntake - suppressed successor is rejected and the parent is unchanged", async () => {
  const fake = intakeFake(RUST_PWA_BODY, {
    action: "suppressed",
    number: null,
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "suppressed");
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
  assertEquals(fake.successors(), []);
});

Deno.test("runMixedVerificationIntake - filing error is rejected with the error text", async () => {
  const fake = intakeFake(RUST_PWA_BODY, new Error("gh: HTTP 502"));
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "HTTP 502");
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
  assertEquals(fake.successors(), []);
});

const CODE_ONLY_BODY = [
  "## Acceptance Criteria",
  "- Unit tests cover the order-size calculation",
  "- PWA shows the new margin column",
].join("\n");

Deno.test("runMixedVerificationIntake - pure code issue is admitted without filing", async () => {
  const fake = intakeFake(CODE_ONLY_BODY, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.successors(), []);
  assertEquals(fake.parentBody(), CODE_ONLY_BODY);
});

Deno.test("runMixedVerificationIntake - pure evidence issue is admitted, not split", async () => {
  const body = [
    "## Acceptance Criteria",
    `- ${IBKR_EVIDENCE}`,
    "- Operator observes the first live order in production",
  ].join("\n");
  const fake = intakeFake(body, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.successors(), []);
  assertEquals(fake.parentBody(), body);
});

Deno.test("runMixedVerificationIntake - a split body is admitted on the next scan", async () => {
  const split = splitCriteriaFromBody(RUST_PWA_BODY, [IBKR_EVIDENCE], 77);
  assert(split !== null, "the split must succeed on the fixture");
  const fake = intakeFake(split, MUST_NOT_FILE, {
    successor: GENUINE_SUCCESSOR,
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.parentBody(), split);
  assertEquals(fake.successors().map((i) => i.number), [77]);
});

/** A mixed body whose prose quotes the split marker on a line of its own. */
const QUOTED_MARKER_BODY = [
  "## Summary",
  "The worker records a split with this marker:",
  "```",
  '<!-- vibe-evidence-split successor="#5" at="1:1" -->',
  "```",
  "",
  "## Acceptance Criteria",
  "- [ ] Unit tests cover the order-size calculation",
  `- [ ] ${IBKR_EVIDENCE}`,
].join("\n");

Deno.test("restoreSplitBody - a body that quotes the split marker is restored exactly, using the worker's own marker", () => {
  const split = splitCriteriaFromBody(QUOTED_MARKER_BODY, [IBKR_EVIDENCE], 77);
  assert(split !== null, "the split must succeed on the fixture");
  assertEquals(restoreSplitBody(split), QUOTED_MARKER_BODY);
});

Deno.test("runMixedVerificationIntake - a split body that quotes the split marker is admitted when its successor is genuine", async () => {
  const split = splitCriteriaFromBody(QUOTED_MARKER_BODY, [IBKR_EVIDENCE], 77);
  assert(split !== null, "the split must succeed on the fixture");
  const fake = intakeFake(split, MUST_NOT_FILE, {
    successor: GENUINE_SUCCESSOR,
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.parentBody(), split);
});

Deno.test("restoreSplitBody - hostile digit run in the marker's position list finishes and is not a split", () => {
  const hostile = [
    "## Summary",
    `<!-- vibe-evidence-split successor="#5" at="1:1,${
      "1".repeat(50_000)
    }x" -->`,
  ].join("\n");
  assertEquals(restoreSplitBody(hostile), null);
});

/** The split body for successor 88, over a store whose #88 holds `successorBody`. */
function splitIntakeFixture(successorBody: string | Error) {
  const split = splitCriteriaFromBody(RUST_PWA_BODY, [IBKR_EVIDENCE], 88);
  assert(split !== null, "the split must succeed on the fixture");
  const fake = intakeFake(
    split,
    MUST_NOT_FILE,
    successorBody instanceof Error
      ? { readFailure: successorBody }
      : { successor: { number: 88, body: successorBody } },
  );
  return { split, fake };
}

Deno.test("runMixedVerificationIntake - a split body whose successor carries the criteria is admitted", async () => {
  const { split, fake } = splitIntakeFixture(
    buildEvidenceSuccessorDraft(5800, "Show the margin column", [
      IBKR_EVIDENCE,
    ]).body,
  );
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.parentBody(), split);
});

Deno.test("runMixedVerificationIntake - a hand-applied split naming an unrelated successor asks the one choice", async () => {
  const { split, fake } = splitIntakeFixture(
    [
      "Some unrelated issue.",
      "",
      "Requires deployment of #5800",
      "",
      "## Acceptance Criteria",
      "- Something else entirely",
    ].join("\n"),
  );
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "decision_needed");
  if (outcome.kind !== "decision_needed") return;
  assertEquals(outcome.successor, 88);
  assertStringIncludes(fake.asked()[0]!, "#88");
  assertStringIncludes(fake.asked()[0]!, "lacks");
  assertStringIncludes(
    fake.asked()[0]!,
    '<!-- vibe-mixed-verification-decision parent="5800" successor="88" -->',
  );
  assertEquals(fake.asked().length, 1);
  assertEquals(fake.parentBody(), split);
});

Deno.test("runMixedVerificationIntake - a failed successor read on a split body is rejected with the cause", async () => {
  const { split, fake } = splitIntakeFixture(
    new Error("gh failed: not found"),
  );
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "rejected", cause: "gh failed: not found" });
  assertEquals(fake.parentBody(), split);
});

Deno.test("runMixedVerificationIntake - a plain code-only body is admitted even when no successor can be read", async () => {
  const fake = intakeFake(CODE_ONLY_BODY, MUST_NOT_FILE, {
    readFailure: new Error("must not read"),
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.parentBody(), CODE_ONLY_BODY);
});

// ---------------------------------------------------------------------------
// workOnIssueClarityPhase
// ---------------------------------------------------------------------------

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

interface PhaseRun {
  result: Awaited<ReturnType<typeof workOnIssueClarityPhase>>;
  /** The parent issue as the store holds it after the phase. */
  parent: FakeIssue;
  /** Every issue the phase filed beside the parent. */
  successors: FakeIssue[];
}

/**
 * Run the phase on a claimed parent with the production intake effects
 * (`buildProductionIntakeDeps`) over one stateful store: the successor is
 * filed through the real routing chokepoint on the fake `gh`, and the parent
 * edit and claim release go through the store's client.
 */
async function runPhase(
  issueBody: string,
  hooks: FakeGhHooks = {},
  opts: { seed?: Partial<FakeIssue>; authors?: AlertDedupAuthorOptions } = {},
): Promise<PhaseRun> {
  const store = fakeStore([{
    repo: PHASE_REPO,
    number: PHASE_ISSUE,
    title: "Show the margin column",
    body: issueBody,
    author: "owner",
    labels: ["work-on"],
    assignees: ["stservice"],
  }, ...(opts.seed ? [opts.seed] : [])]);
  const gh = routingFakeGh(store, hooks);
  const deps = createMockDeps({
    github: { createClient: () => storeGitHubClient(store) },
  });
  const ctx = makePhaseContext(issueBody);
  const result = await workOnIssueClarityPhase(
    ctx,
    makePhaseState(),
    deps,
    buildProductionIntakeDeps(ctx, deps, gh.ghCommandFn, opts.authors),
  );
  return {
    result,
    parent: storedParent(store),
    successors: store.issues.filter((i) => i.number !== PHASE_ISSUE),
  };
}

Deno.test("workOnIssueClarityPhase - mixed issue files an unlabelled, unmilestoned successor, splits the parent and releases the claim", async () => {
  const run = await runPhase(RUST_PWA_BODY);
  assertEquals(run.result.status, "early_exit");
  if (run.result.status !== "early_exit") return;
  assertEquals(
    run.result.reason,
    "mixed_verification_split: verification moved to #5801",
  );

  assertEquals(run.successors.length, 1);
  const successor = run.successors[0]!;
  assertEquals(successor.number, 5801);
  assertEquals(successor.title, SUCCESSOR_TITLE);
  assertEquals(successor.labels, []);
  assertEquals(successor.milestone, null);
  assertEquals(extractAcceptanceCriteria(successor.body), [IBKR_EVIDENCE]);
  assertEquals(extractDeploymentPrerequisites(successor.body), [5800]);

  assertEquals(extractAcceptanceCriteria(run.parent.body), CODE_CRITERIA);
  assertStringIncludes(
    run.parent.body,
    "## Post-release verification (split out to #5801)",
  );
  assertEquals(run.parent.labels, ["work-on"]);
  assertEquals(run.parent.assignees, []);
  // No false success: the run exits early rather than succeeding, and neither
  // the work issue nor the verification issue is closed or commented as done.
  assertEquals(run.parent.closedAt, null);
  assertEquals(successor.closedAt, null);
  assertEquals(run.parent.comments, []);
});

Deno.test("workOnIssueClarityPhase - pure code issue continues without filing and keeps the claim", async () => {
  const run = await runPhase(CODE_ONLY_BODY);
  assertEquals(run.result, { status: "continue" });
  assertEquals(run.successors, []);
  assertEquals(run.parent.body, CODE_ONLY_BODY);
  assertEquals(run.parent.assignees, ["stservice"]);
});

Deno.test("workOnIssueClarityPhase - rejected intake fails the run with the cause, leaves the parent unchanged and releases the claim", async () => {
  const run = await runPhase(RUST_PWA_BODY, {
    failWhen: (args) =>
      args[0] === "issue" && args[1] === "create"
        ? new Error("gh: HTTP 502")
        : undefined,
  });
  assertEquals(run.result.status, "failure");
  if (run.result.status !== "failure") return;
  assertEquals(run.result.category, "internal_error");
  assert(
    run.result.reason.startsWith("mixed_verification_rejected"),
    `reason was: ${run.result.reason}`,
  );
  assertStringIncludes(run.result.reason, "HTTP 502");
  assert(run.result.classification !== undefined);
  assertEquals(run.successors, []);
  assertEquals(run.parent.body, RUST_PWA_BODY);
  assertEquals(run.parent.assignees, []);
});

Deno.test("runMixedVerificationIntake - created successor with no number is rejected", async () => {
  const fake = intakeFake(RUST_PWA_BODY, { action: "created", number: null });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "created with number none");
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
});

Deno.test("runMixedVerificationIntake - failed parent edit is rejected with the error text", async () => {
  const fake = intakeFake(RUST_PWA_BODY, { action: "created", number: 77 }, {
    editFailure: new Error("gh: HTTP 403 edit"),
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "HTTP 403");
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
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
  const fake = intakeFake(body, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "could not move");
  assertEquals(fake.parentBody(), body);
});

Deno.test("runMixedVerificationIntake - split body declares no dependency on the successor", async () => {
  const fake = intakeFake(RUST_PWA_BODY, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "split");
  assert(!extractDependencyReferences(fake.parentBody()).includes(77));
  const successor = fake.successors()[0]!;
  assertEquals(extractDependencyReferences(successor.body), []);
  assertEquals(extractDeploymentPrerequisites(successor.body), [5800]);
});

// ---------------------------------------------------------------------------
// Activation preconditions stay with the code (PR #5974 review)
// ---------------------------------------------------------------------------

const ACTIVATION_PRECONDITION =
  "Verify the real broker account authorises live trading before activating order submission";

const LIVE_ORDER_OBSERVATION =
  "Owner confirms the first live order on the real broker account after deployment";

const LIVE_ORDER_BODY = [
  "## Acceptance Criteria",
  "- [ ] Activate live order submission in the order router",
  `- [ ] ${ACTIVATION_PRECONDITION}`,
  `- [ ] ${LIVE_ORDER_OBSERVATION}`,
].join("\n");

Deno.test("classifyCriterion - a real-account precondition phrased before activating stays executable", () => {
  assertEquals(classifyCriterion(ACTIVATION_PRECONDITION), "executable");
  assertEquals(
    classifyCriterion(
      "Owner confirms the live account is approved for trading prior to switching on order submission",
    ),
    "executable",
  );
  assertEquals(
    classifyCriterion(
      "Verify on the real brokerage account that the API key is revoked unless the kill switch is armed",
    ),
    "executable",
  );
});

Deno.test("classifyCriterion - a plain post-release observation on a real account is still evidence", () => {
  assertEquals(
    classifyCriterion(LIVE_ORDER_OBSERVATION),
    "post_release_evidence",
  );
});

Deno.test("runMixedVerificationIntake - a before-activating precondition never leaves the coding acceptance list", async () => {
  const fake = intakeFake(LIVE_ORDER_BODY, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "split", successor: 77, action: "created" });
  assertEquals(extractAcceptanceCriteria(fake.parentBody()), [
    "Activate live order submission in the order router",
    ACTIVATION_PRECONDITION,
  ]);
  assertEquals(extractAcceptanceCriteria(fake.successors()[0]!.body), [
    LIVE_ORDER_OBSERVATION,
  ]);
});

Deno.test("runMixedVerificationIntake - a code issue whose only real-account criterion is a precondition is admitted unchanged", async () => {
  const body = [
    "## Acceptance Criteria",
    "- Activate live order submission in the order router",
    `- ${ACTIVATION_PRECONDITION}`,
  ].join("\n");
  const fake = intakeFake(body, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.successors(), []);
  assertEquals(fake.parentBody(), body);
});

// ---------------------------------------------------------------------------
// A reused successor must carry what moves (PR #5974 review)
// ---------------------------------------------------------------------------

Deno.test("runMixedVerificationIntake - reused successor missing a moved criterion asks the one choice and the parent is unchanged", async () => {
  const staleSuccessor = buildEvidenceSuccessorDraft(
    5800,
    "Show the margin column",
    ["Operator observes the first live order in production"],
  ).body;
  const fake = intakeFake(RUST_PWA_BODY, { action: "reused", number: 77 }, {
    successor: { number: 77, body: staleSuccessor },
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "decision_needed");
  if (outcome.kind !== "decision_needed") return;
  assertEquals(outcome.successor, 77);
  assertStringIncludes(fake.asked()[0]!, "#77");
  assertStringIncludes(fake.asked()[0]!, IBKR_EVIDENCE);
  assertStringIncludes(
    fake.asked()[0]!,
    '<!-- vibe-mixed-verification-decision parent="5800" successor="77" -->',
  );
  assertEquals(fake.asked().length, 1);
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
});

Deno.test("runMixedVerificationIntake - reused successor without the parent's deployment prerequisite asks the one choice", async () => {
  const wrongPrerequisite = buildEvidenceSuccessorDraft(
    5799,
    "Show the margin column",
    [IBKR_EVIDENCE],
  ).body;
  const fake = intakeFake(RUST_PWA_BODY, { action: "reused", number: 77 }, {
    successor: { number: 77, body: wrongPrerequisite },
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome.kind, "decision_needed");
  if (outcome.kind !== "decision_needed") return;
  assertEquals(outcome.successor, 77);
  assertStringIncludes(fake.asked()[0]!, "Requires deployment of #5800");
  assertStringIncludes(
    fake.asked()[0]!,
    '<!-- vibe-mixed-verification-decision parent="5800" successor="77" -->',
  );
  assertEquals(fake.asked().length, 1);
  assertEquals(fake.parentBody(), RUST_PWA_BODY);
});

Deno.test("runMixedVerificationIntake - a created successor splits the parent even when the successor cannot be read back", async () => {
  const fake = intakeFake(RUST_PWA_BODY, { action: "created", number: 77 }, {
    readFailure: new Error("a created successor must not be re-read"),
  });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "split", successor: 77, action: "created" });
  assertEquals(extractAcceptanceCriteria(fake.parentBody()), CODE_CRITERIA);
});

/**
 * Production intake effects over one persistent fake-gh store. The successor
 * is filed through `fileRoutedIssue` exactly as production does, with the
 * store's fleet login stated rather than read from a config file; the body
 * read is the production one; the parent edit is the production client call
 * on the store's client, failing while `editFails` is set.
 */
function persistentIntake(
  gh: ReturnType<typeof routingFakeGh>,
  editState: { editFails: boolean },
): MixedVerificationIntakeDeps {
  const client = storeGitHubClient(gh.store, {
    failWhen: (method) =>
      method === "editIssue" && editState.editFails
        ? new Error("gh: HTTP 502 edit")
        : undefined,
  });
  const production = buildProductionIntakeDeps(
    makePhaseContext(""),
    createMockDeps({ github: { createClient: () => client } }),
    gh.ghCommandFn,
    { fleetAuthors: [FLEET_LOGIN] },
  );
  return {
    ...production,
    fileSuccessor: async (draft) => {
      const filed = await fileRoutedIssue(draft, {
        targetRepo: PHASE_REPO,
        context: {
          vibeCoderRepo: PHASE_REPO,
          productRepos: [PHASE_REPO],
        },
        decision: {
          owner_repository: PHASE_REPO,
          subject_repository: PHASE_REPO,
          issue_kind: "diagnostic",
          reason: "test",
        },
        authors: { fleetAuthors: [FLEET_LOGIN] },
        ghCommandFn: gh.ghCommandFn,
      });
      return { action: filed.action, number: filed.number };
    },
  };
}

function persistentStore() {
  return fakeStore([{
    repo: PHASE_REPO,
    number: PHASE_ISSUE,
    title: "Show the margin column",
    body: RUST_PWA_BODY,
    author: "owner",
  }]);
}

function successorsOf(store: FakeStore) {
  return store.issues.filter((i) => i.title === SUCCESSOR_TITLE);
}

async function intakeFromStore(
  gh: ReturnType<typeof routingFakeGh>,
  deps: MixedVerificationIntakeDeps,
) {
  const parent = storedParent(gh.store);
  return await runMixedVerificationIntake(
    {
      issueNumber: PHASE_ISSUE,
      issueTitle: parent.title,
      issueBody: parent.body,
    },
    deps,
  );
}

Deno.test("runMixedVerificationIntake - persistent store: edit failure then an unchanged retry reuses the one successor", async () => {
  const gh = routingFakeGh(persistentStore());
  const editState = { editFails: true };
  const deps = persistentIntake(gh, editState);

  const first = await intakeFromStore(gh, deps);
  assertEquals(first.kind, "rejected");
  assertEquals(successorsOf(gh.store).length, 1);
  assertEquals(storedParent(gh.store).body, RUST_PWA_BODY);

  editState.editFails = false;
  const second = await intakeFromStore(gh, deps);
  assertEquals(second.kind, "split");
  const successors = successorsOf(gh.store);
  assertEquals(successors.length, 1);
  assertEquals(extractAcceptanceCriteria(successors[0]!.body), [
    IBKR_EVIDENCE,
  ]);
  assertEquals(extractAcceptanceCriteria(storedParent(gh.store).body), [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
});

Deno.test("runMixedVerificationIntake - persistent store: edit failure then a changed-criteria retry keeps every criterion owed", async () => {
  const gh = routingFakeGh(persistentStore());
  const editState = { editFails: true };
  const deps = persistentIntake(gh, editState);

  const first = await intakeFromStore(gh, deps);
  assertEquals(first.kind, "rejected");
  assertEquals(successorsOf(gh.store).length, 1);

  // A trusted owner adds a verification criterion before the retry.
  const added = "Operator observes the first live order in production";
  const changedBody = `${RUST_PWA_BODY}\n- [ ] ${added}`;
  storedParent(gh.store).body = changedBody;

  editState.editFails = false;
  const second = await intakeFromStore(gh, deps);
  assertEquals(second.kind, "decision_needed");
  if (second.kind !== "decision_needed") return;
  assertEquals(second.successor, 5801);
  assertStringIncludes(storedParent(gh.store).comments[0]!, added);
  assertStringIncludes(
    storedParent(gh.store).comments[0]!,
    '<!-- vibe-mixed-verification-decision parent="5800" successor="5801" -->',
  );
  assertEquals(storedParent(gh.store).comments.length, 1);

  const successors = successorsOf(gh.store);
  assertEquals(successors.length, 1);
  assertEquals(extractAcceptanceCriteria(successors[0]!.body), [
    IBKR_EVIDENCE,
  ]);
  // Nothing moved: the parent still owes every criterion, the new one too.
  assertEquals(storedParent(gh.store).body, changedBody);
  assertEquals(extractAcceptanceCriteria(storedParent(gh.store).body), [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
    IBKR_EVIDENCE,
    added,
  ]);
});

Deno.test("buildProductionIntakeDeps - readIssueBody reads the issue body through gh", async () => {
  const gh = routingFakeGh(persistentStore());
  const intake = buildProductionIntakeDeps(
    makePhaseContext(""),
    createMockDeps(),
    gh.ghCommandFn,
  );
  assertEquals(await intake.readIssueBody(PHASE_ISSUE), RUST_PWA_BODY);
});

Deno.test("buildProductionIntakeDeps - readIssueBody rejects a response with no body field and returns an empty body", async () => {
  const respond = (json: string) =>
    buildProductionIntakeDeps(
      makePhaseContext(""),
      createMockDeps(),
      () => Promise.resolve(json),
    );
  await assertRejects(
    () => respond("{}").readIssueBody(PHASE_ISSUE),
    Error,
    `gh issue view #${PHASE_ISSUE} returned no "body" field`,
  );
  await assertRejects(
    () => respond('{"body":null}').readIssueBody(PHASE_ISSUE),
    Error,
    `returned no "body" field`,
  );
  assertEquals(await respond('{"body":""}').readIssueBody(PHASE_ISSUE), "");
});

// ---------------------------------------------------------------------------
// A consequential gate stays with the code however it is worded (PR #5974 review)
// ---------------------------------------------------------------------------

const SIGN_OFF_GATE =
  "Live trading requires owner sign-off on the real broker account";

const SIGN_OFF_BODY = [
  "## Acceptance Criteria",
  "- [ ] Activate live order submission in the order router",
  `- [ ] ${SIGN_OFF_GATE}`,
].join("\n");

Deno.test("classifyCriterion - a sign-off gate worded without before/until/unless stays executable", () => {
  assertEquals(classifyCriterion(SIGN_OFF_GATE), "executable");
  assertEquals(
    classifyCriterion(
      "Verify the owner approval is recorded for the real broker account in production",
    ),
    "executable",
  );
  assertEquals(
    classifyCriterion(
      "Owner signed off the live account after deployment",
    ),
    "executable",
  );
});

Deno.test("classifyCriterion - observing a figure on the real broker account is still evidence", () => {
  assertEquals(
    classifyCriterion(
      "Observe the margin figure on the real broker account after deploy",
    ),
    "post_release_evidence",
  );
});

Deno.test("assessMixedVerification - a sign-off gate beside a code criterion is not mixed", () => {
  const assessment = assessMixedVerification(SIGN_OFF_BODY);
  assertEquals(assessment.mixed, false);
  assertEquals(assessment.executable, [
    "Activate live order submission in the order router",
    SIGN_OFF_GATE,
  ]);
  assertEquals(assessment.evidence, []);
});

Deno.test("runMixedVerificationIntake - a sign-off gate beside a code criterion is admitted and the parent is not edited", async () => {
  const fake = intakeFake(SIGN_OFF_BODY, { action: "created", number: 77 });
  const outcome = await runIntake(fake);
  assertEquals(outcome, { kind: "admitted" });
  assertEquals(fake.successors(), []);
  assertEquals(fake.parentBody(), SIGN_OFF_BODY);
});

// ---------------------------------------------------------------------------
// restoreSplitBody inverts the split exactly (PR #5974 review)
// ---------------------------------------------------------------------------

const EVIDENCE_LINE = `- [ ] ${IBKR_EVIDENCE}`;

/** Split `body` over its own assessment, failing the test when it cannot. */
function splitOf(body: string, successor = 77): string {
  const assessment = assessMixedVerification(body);
  assertEquals(assessment.mixed, true);
  const split = splitCriteriaFromBody(body, assessment.evidence, successor);
  assert(split !== null, "the split must succeed");
  return split;
}

Deno.test("restoreSplitBody - an LF body round-trips byte for byte", () => {
  const split = splitOf(RUST_PWA_BODY);
  assertEquals(restoreSplitBody(split), RUST_PWA_BODY);
});

Deno.test("restoreSplitBody - a CRLF body round-trips byte for byte", () => {
  const body = [
    "## Summary",
    "Prose.",
    "",
    "## Acceptance Criteria",
    "- [ ] Unit tests cover the order-size calculation",
    EVIDENCE_LINE,
    "- [ ] PWA shows the new margin column",
    "",
    "## Notes",
    "Trailing.",
    "",
  ].join("\r\n");
  const split = splitOf(body);
  assertStringIncludes(split, `${EVIDENCE_LINE}\r\n`);
  assertEquals(restoreSplitBody(split), body);
});

Deno.test("restoreSplitBody - a multi-line evidence item round-trips", () => {
  const split = splitOf(SPLIT_BODY);
  assertEquals(restoreSplitBody(split), SPLIT_BODY);
});

Deno.test("restoreSplitBody - an evidence item on the last line without a newline round-trips", () => {
  const body = [
    "## Acceptance Criteria",
    "- [ ] Unit tests cover the order-size calculation",
    EVIDENCE_LINE,
  ].join("\n");
  assert(!body.endsWith("\n"));
  const split = splitOf(body);
  assertEquals(restoreSplitBody(split), body);
});

Deno.test("restoreSplitBody - two separated evidence items round-trip", () => {
  const body = [
    "## Acceptance Criteria",
    EVIDENCE_LINE,
    "- [ ] Unit tests cover the order-size calculation",
    "- [ ] Operator observes the first live order in production",
    "- [ ] PWA shows the new margin column",
    "",
  ].join("\n");
  const split = splitOf(body);
  assertStringIncludes(split, 'at="1:1,3:1"');
  assertEquals(restoreSplitBody(split), body);
});

Deno.test("restoreSplitBody - a machine-owned record block stays after the note and is stripped before the inverse", () => {
  const withBlock = upsertWorkerRecordLine(RUST_PWA_BODY, "Depends on #12");
  assertEquals(
    withBlock,
    `${RUST_PWA_BODY}\n\n${buildWorkerRecordBlock(["Depends on #12"])}`,
  );
  const split = splitOf(withBlock);
  assertEquals(
    split.endsWith(`\n\n${buildWorkerRecordBlock(["Depends on #12"])}`),
    true,
  );
  assertEquals(
    stripWorkerRecordBlocks(split).includes("Depends on #12"),
    false,
  );
  assertEquals(
    restoreSplitBody(stripWorkerRecordBlocks(split)),
    stripWorkerRecordBlocks(withBlock),
  );
  assertEquals(
    restoreSplitBody(stripWorkerRecordBlocks(split)),
    RUST_PWA_BODY,
  );
});

Deno.test("splitCriteriaFromBody - a record block that is not a pure tail leaves the parent unchanged", () => {
  const block = buildWorkerRecordBlock(["Depends on #12"]);
  const body = [
    "## Acceptance Criteria",
    "- [ ] Unit tests cover the order-size calculation",
    "",
    block,
    "",
    "## Notes",
    EVIDENCE_LINE,
  ].join("\n");
  assertEquals(splitCriteriaFromBody(body, [IBKR_EVIDENCE], 77), null);
});

Deno.test("restoreSplitBody - a body with no marker is not a split", () => {
  assertEquals(restoreSplitBody(RUST_PWA_BODY), null);
});

Deno.test("restoreSplitBody - two markers are not a split", () => {
  const split = splitOf(RUST_PWA_BODY);
  const marker = split.split("\n").find((line) =>
    line.startsWith("<!-- vibe-evidence-split")
  )!;
  assertEquals(restoreSplitBody(`${split}\n${marker}\n`), null);
});

Deno.test("restoreSplitBody - a forged note that moves an executable criterion is refused", () => {
  const forged = [
    "## Acceptance Criteria",
    `- [ ] ${IBKR_EVIDENCE}`,
    "",
    "",
    "## Post-release verification (split out to #77)",
    "",
    '<!-- vibe-evidence-split successor="#77" at="1:1" -->',
    "These criteria verify the deployed code and moved to #77, which waits for this issue's deployment. They are not this issue's merge or closure criteria, and none of them is verified yet.",
    "",
    "- [ ] Unit tests cover the order-size calculation",
    "",
  ].join("\n");
  assertEquals(restoreSplitBody(forged), null);
});

// An edit to a kept or moved criterion is itself a well-formed split of an
// edited original, so the inverse returns that edited original. It is the
// approval digest, comparing it with the approved body, that reports the edit;
// `content_approval_evidence_split_5971_test.ts` pins that end to end.
Deno.test("restoreSplitBody - an edit to a kept criterion restores the edited body, never the approved one", () => {
  const split = splitOf(RUST_PWA_BODY);
  assertEquals(restoreSplitBody(split), RUST_PWA_BODY);
  const edited = split.replace(
    "PWA shows the new margin column",
    "PWA deletes the margin column",
  );
  assertEquals(
    restoreSplitBody(edited),
    RUST_PWA_BODY.replace(
      "PWA shows the new margin column",
      "PWA deletes the margin column",
    ),
  );
});

Deno.test("restoreSplitBody - an edit to a moved criterion inside the note restores the edited body, never the approved one", () => {
  const split = splitOf(RUST_PWA_BODY);
  const edited = split.replace(
    IBKR_EVIDENCE,
    "Owner confirms nothing on the live IBKR account after deployment",
  );
  assertEquals(
    restoreSplitBody(edited),
    RUST_PWA_BODY.replace(
      IBKR_EVIDENCE,
      "Owner confirms nothing on the live IBKR account after deployment",
    ),
  );
});

Deno.test("restoreSplitBody - an edit to the note prose is refused", () => {
  const split = splitOf(RUST_PWA_BODY);
  assertEquals(
    restoreSplitBody(
      split.replace("none of them is verified yet", "all of them are verified"),
    ),
    null,
  );
});

Deno.test("restoreSplitBody - an edit that turns a moved item into a non-evidence line is refused", () => {
  const split = splitOf(RUST_PWA_BODY);
  assertEquals(
    restoreSplitBody(
      split.replace(
        IBKR_EVIDENCE,
        "Unit tests cover the margin figure on the live IBKR account",
      ),
    ),
    null,
  );
});

// ---------------------------------------------------------------------------
// The one trusted choice (Issue #5971)
// ---------------------------------------------------------------------------

const MARKER_77 =
  '<!-- vibe-mixed-verification-decision parent="5800" successor="77" -->';

Deno.test("renderSplitDecisionQuestion - neutralises comment delimiters quoted in the gap", () => {
  const question = renderSplitDecisionQuestion(
    5800,
    77,
    'lacks "<!-- vibe-evil --> and --> too"',
    "same_title",
  );
  assertEquals(question.split("\n")[0], MARKER_77);
  assertEquals(question.split("<!--").length, 2);
  assertEquals(question.split("-->").length, 2);
  assertStringIncludes(question, "vibe-evil");
});

Deno.test("renderSplitDecisionQuestion - each situation offers exactly its two choices", () => {
  const reused = renderSplitDecisionQuestion(5800, 77, "lacks x", "same_title");
  const named = renderSplitDecisionQuestion(5800, 77, "lacks x", "named");
  for (const q of [reused, named]) {
    assertStringIncludes(q, "Choose one:");
    assertStringIncludes(q, "Requires deployment of #5800");
    assertEquals(q.split("\n").filter((l) => l.startsWith("- ")).length, 2);
  }
  assertStringIncludes(reused, "remove those verification criteria");
  assert(!reused.includes("close #77"));
  assert(!named.includes("remove those verification criteria"));
  assertStringIncludes(named, "undo the split");
  assert(!reused.includes("undo the split"));
});

/**
 * A stale successor body that routed filing recognises as its own (it carries
 * the routing marker), so `fileRoutedIssue` reuses it.
 */
const STALE_OWNED_BODY = `${
  buildEvidenceSuccessorDraft(5800, "Show the margin column", [
    "Operator observes the first live order in production",
  ]).body
}\n\n<!-- issue-routing -->`;

/** A store whose #5801 successor is stale, so the intake asks the one choice. */
function staleReusedStore(commentAuthors?: string[], comments?: string[]) {
  const store = persistentStore();
  addIssue(
    store,
    PHASE_REPO,
    SUCCESSOR_TITLE,
    STALE_OWNED_BODY,
  );
  const parent = storedParent(store);
  if (comments) parent.comments = comments;
  if (commentAuthors) parent.commentAuthors = commentAuthors;
  return store;
}

Deno.test("buildProductionIntakeDeps - askDecision posts the question once across two runs", async () => {
  const gh = routingFakeGh(staleReusedStore());
  const deps = persistentIntake(gh, { editFails: false });
  const first = await intakeFromStore(gh, deps);
  const second = await intakeFromStore(gh, deps);
  assertEquals(first.kind, "decision_needed");
  assertEquals(second.kind, "decision_needed");
  assertEquals(storedParent(gh.store).comments.length, 1);
  assertEquals(storedParent(gh.store).body, RUST_PWA_BODY);
});

Deno.test("buildProductionIntakeDeps - removing the verification criteria after a same-title question admits the next claim and asks nothing", async () => {
  const gh = routingFakeGh(staleReusedStore());
  const deps = persistentIntake(gh, { editFails: false });
  const first = await intakeFromStore(gh, deps);
  assertEquals(first.kind, "decision_needed");
  assertEquals(storedParent(gh.store).comments.length, 1);

  const trimmed = RUST_PWA_BODY.split("\n")
    .filter((l) => !l.includes(IBKR_EVIDENCE)).join("\n");
  storedParent(gh.store).body = trimmed;
  const second = await intakeFromStore(gh, deps);
  assertEquals(second.kind, "admitted");
  assertEquals(storedParent(gh.store).comments.length, 1);
  assertEquals(storedParent(gh.store).body, trimmed);
});

Deno.test("buildProductionIntakeDeps - askDecision ignores a forged copy of the question from a non-fleet author", async () => {
  const probe = routingFakeGh(staleReusedStore());
  const first = await intakeFromStore(
    probe,
    persistentIntake(probe, { editFails: false }),
  );
  assertEquals(first.kind, "decision_needed");
  if (first.kind !== "decision_needed") return;

  const gh = routingFakeGh(
    staleReusedStore(["mallory"], [storedParent(probe.store).comments[0]!]),
  );
  const outcome = await intakeFromStore(
    gh,
    persistentIntake(gh, { editFails: false }),
  );
  assertEquals(outcome.kind, "decision_needed");
  const comments = storedParent(gh.store).comments;
  assertEquals(comments.length, 2);
  assertEquals(comments[1], storedParent(probe.store).comments[0]);
});

Deno.test("buildProductionIntakeDeps - a failed question comment is rejected with the error text", async () => {
  const gh = routingFakeGh(staleReusedStore(), {
    failWhen: (args) =>
      args[0] === "issue" && args[1] === "comment"
        ? new Error("gh: HTTP 502 comment")
        : undefined,
  });
  const outcome = await intakeFromStore(
    gh,
    persistentIntake(gh, { editFails: false }),
  );
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "HTTP 502 comment");
  assertEquals(storedParent(gh.store).comments, []);
});

Deno.test("buildProductionIntakeDeps - a comment read with no comments key is rejected naming the field", async () => {
  const gh = routingFakeGh(staleReusedStore());
  const production = persistentIntake(gh, { editFails: false });
  const deps = buildProductionIntakeDeps(
    makePhaseContext(""),
    createMockDeps(),
    (args) =>
      args.includes("comments")
        ? Promise.resolve(JSON.stringify({ body: "x" }))
        : gh.ghCommandFn(args),
    { fleetAuthors: [FLEET_LOGIN] },
  );
  const outcome = await intakeFromStore(gh, {
    ...production,
    askDecision: deps.askDecision,
  });
  assertEquals(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assertStringIncludes(outcome.cause, "comments");
  assertEquals(storedParent(gh.store).comments, []);
});

Deno.test("workOnIssueClarityPhase - a stale reused successor asks the one choice, adds no label and releases the claim", async () => {
  const run = await runPhase(RUST_PWA_BODY, {}, {
    authors: { fleetAuthors: [FLEET_LOGIN] },
    seed: {
      repo: PHASE_REPO,
      number: 5801,
      title: SUCCESSOR_TITLE,
      body: STALE_OWNED_BODY,
    },
  });
  assertEquals(run.result.status, "early_exit");
  if (run.result.status !== "early_exit") return;
  assert(
    run.result.reason.startsWith("mixed_verification_decision_needed"),
    `reason was: ${run.result.reason}`,
  );
  assertEquals(run.parent.body, RUST_PWA_BODY);
  assertEquals(run.parent.labels, ["work-on"]);
  assertEquals(run.parent.assignees, []);
  assertEquals(run.parent.comments.length, 1);
  assertStringIncludes(
    run.parent.comments[0]!,
    '<!-- vibe-mixed-verification-decision parent="5800" successor="5801" -->',
  );
});

// ---------------------------------------------------------------------------
// The PR stage of a missed mixed acceptance (Issue #5971)
// ---------------------------------------------------------------------------

const MERGE_PR = 900;

const MERGE_OID = "abc123";

/** A merged increment whose only unmet criterion is a post-release check. */
const EXTERNAL_INCREMENT_BODY = [
  "Part of #5800",
  "",
  "## Acceptance Criteria",
  "",
  "- **met** — Unit tests cover the order-size calculation — evidence: `worker/x_test.ts` — reviewer: met",
  "- **met** — PWA shows the new margin column — evidence: `e2e/margin.spec.ts` — reviewer: met",
  "- **missing** — Owner confirms the margin figure on the live IBKR account after deployment — reviewer: missing — reason: external: the owner reads the margin figure on the live IBKR account after the release",
  "",
].join("\n");

/**
 * The merged increment with its post-release check beside a different
 * criterion blocked on #77. The external check must not count as doable, so
 * the blocked dependency is still recorded.
 */
const BLOCKED_BESIDE_EXTERNAL_BODY = [
  "Part of #5800",
  "",
  "## Acceptance Criteria",
  "",
  "- **met** — Unit tests cover the order-size calculation — evidence: `worker/x_test.ts` — reviewer: met",
  "- **missing** — Owner confirms the margin figure on the live IBKR account after deployment — reviewer: missing — reason: external: the owner reads the margin figure on the live IBKR account after the release",
  "- **missing** — PWA shows the new margin column — reviewer: missing — reason: blocked: #77 — the plan",
  "",
].join("\n");

/** A write the merge path made to the parent, in the order it made it. */
type MergeWrite = { command: "edit"; body: string } | { command: "close" };

/**
 * Run the merge path for PR #900 over the parent in `store`. The gh answers
 * the merged PR, the default branch, the compare that proves the merge landed
 * (`behind`), and the parent's state and body. `issue edit --body` writes the
 * stored body; `issue close` is recorded in `writes` and changes nothing else.
 * Any other call rejects, so the path cannot pass on an unmodelled read.
 */
async function mergeIncrement(store: FakeStore, prBody: string) {
  resetDecisionWarnings();
  configureDecisionWarnStore(undefined);
  const writes: MergeWrite[] = [];
  const ghCommandFn = (args: string[]): Promise<string> => {
    const parent = storedParent(store);
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        state: "MERGED",
        mergeCommit: { oid: MERGE_OID },
        baseRefName: "main",
        headRefName: "issue-5800-show-the-margin-column",
        body: prBody,
      }));
    }
    if (args[0] === "api" && args.includes(".default_branch")) {
      return Promise.resolve("main\n");
    }
    if (args[0] === "api" && args.some((a) => a.includes("/compare/"))) {
      return Promise.resolve(JSON.stringify({ status: "behind" }));
    }
    if (args[0] === "issue" && args[2] === String(PHASE_ISSUE)) {
      if (args[1] === "view") {
        const json = args[args.indexOf("--json") + 1];
        return Promise.resolve(JSON.stringify(
          json === "body" ? { body: parent.body } : {
            state: parent.closedAt === null ? "OPEN" : "CLOSED",
            milestone: null,
            labels: [],
          },
        ));
      }
      if (args[1] === "edit") {
        const body = args[args.indexOf("--body") + 1]!;
        parent.body = body;
        writes.push({ command: "edit", body });
        return Promise.resolve("");
      }
      if (args[1] === "close") {
        writes.push({ command: "close" });
        return Promise.resolve("");
      }
    }
    return Promise.reject(new Error(`unmodelled gh call: ${args.join(" ")}`));
  };
  const result = await ensureIssueClosedIfPrMerged(
    PHASE_REPO,
    PHASE_ISSUE,
    MERGE_PR,
    "testbot",
    { ghCommandFn, logger: makeRecordingLogger().logger },
  );
  return { result, writes };
}

Deno.test("ensureIssueClosedIfPrMerged - PR stage (Issue #5971): a merged increment whose only unmet criterion is external is not held or edited, and the intake then splits it once", async () => {
  const store = persistentStore();
  const merge = await mergeIncrement(store, EXTERNAL_INCREMENT_BODY);
  assert(merge.result.ok);
  if (!merge.result.ok) return;
  assertEquals(merge.result.value.closed, false);
  assertStringIncludes(
    merge.result.value.reason,
    "its own summary marks 1 acceptance criteria partial or missing",
  );
  assert(!merge.result.value.reason.includes("Depends on"));
  assertEquals(merge.writes, []);
  assertEquals(storedParent(store).body, RUST_PWA_BODY);
  assertEquals(extractDependencyReferences(storedParent(store).body), []);

  const gh = routingFakeGh(store);
  const deps = persistentIntake(gh, { editFails: false });
  const split = await intakeFromStore(gh, deps);
  assertEquals(split, { kind: "split", successor: 5801, action: "created" });
  const successors = successorsOf(store);
  assertEquals(successors.length, 1);
  const successor = successors[0]!;
  assertEquals(successor.number, 5801);
  assertEquals(extractAcceptanceCriteria(successor.body), [IBKR_EVIDENCE]);
  assertEquals(extractDeploymentPrerequisites(successor.body), [5800]);
  assertEquals(extractAcceptanceCriteria(storedParent(store).body), [
    "Unit tests cover the order-size calculation",
    "PWA shows the new margin column",
  ]);
  const splitBody = storedParent(store).body;

  const again = await intakeFromStore(gh, deps);
  assertEquals(again, { kind: "admitted" });
  assertEquals(successorsOf(store).map((i) => i.number), [5801]);
  assertEquals(storedParent(store).body, splitBody);

  const remerge = await mergeIncrement(store, EXTERNAL_INCREMENT_BODY);
  assert(remerge.result.ok);
  if (!remerge.result.ok) return;
  assertEquals(remerge.result.value.closed, false);
  assertStringIncludes(
    remerge.result.value.reason,
    "its own summary marks 1 acceptance criteria partial or missing",
  );
  assertEquals(remerge.writes, []);
  assertEquals(storedParent(store).body, splitBody);
});

Deno.test("ensureIssueClosedIfPrMerged - PR stage (Issue #5971): an external post-release check beside a blocked criterion does not count as doable, so the blocked dependency is recorded", async () => {
  const store = persistentStore();
  const merge = await mergeIncrement(store, BLOCKED_BESIDE_EXTERNAL_BODY);
  assert(merge.result.ok);
  if (!merge.result.ok) return;
  assertEquals(merge.result.value.closed, false);
  assertStringIncludes(merge.result.value.reason, "Depends on #77");
  assertEquals(merge.writes.map((w) => w.command), ["edit"]);
  assert(storedParent(store).body.startsWith(RUST_PWA_BODY));
  assertEquals(extractDependencyReferences(storedParent(store).body), [77]);
  assertEquals(storedParent(store).closedAt, null);
});
