/**
 * Tests for the mixed-verification classifier and intake (Issues #5971, #6334).
 *
 * Each test runs the real functions over literal fixtures and asserts literal
 * expected values. GitHub is faked as a stateful issue store
 * (`routing_fake_gh.ts`), and the intake tests drive `workOnIssueClarityPhase`
 * with the production intake effects over that store.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { externalActionHoldPrs } from "../lib/external_action_hold.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import {
  assessMixedVerification,
  classifyCriterion,
  isPureEvidence,
  runMixedVerificationIntake,
} from "../lib/mixed_verification_intake.ts";
import {
  buildProductionIntakeDeps,
  workOnIssueClarityPhase,
} from "../lib/phases/clarity_assessment_phase.ts";
import { parseTimeDeferralUntil } from "../lib/time_deferral.ts";
import {
  type FakeGhHooks,
  fakeStore,
  FLEET_LOGIN,
  isWriteCall,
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

const DIAGNOSTIC_CRITERION =
  "Add a read-only diagnostic that verifies the margin on the live account";

Deno.test("classifyCriterion - a version-controlled deliverable naming a live context is executable", () => {
  for (
    const text of [
      DIAGNOSTIC_CRITERION,
      "Implement a script that confirms the deployed revision in production",
      "Automated evidence collection reads the live account",
      "An evidence-collection script reads the live account after deployment",
      "**The worker adds** a check that verifies the live account after deployment",
    ]
  ) {
    assertEquals(classifyCriterion(text), "executable", text);
  }
  assertEquals(
    isPureEvidence(
      "## Acceptance Criteria\n- An evidence-collection script reads the live account after deployment",
    ),
    false,
  );
  assertEquals(
    classifyCriterion(
      "Verify the session survives on the real broker account after release",
    ),
    "post_release_evidence",
  );
  // Reading an existing artefact is an observation, not a deliverable.
  assertEquals(
    classifyCriterion(
      "Owner confirms the figure on the live dashboard after deployment",
    ),
    "post_release_evidence",
  );
});

Deno.test("classifyCriterion - hostile runs in the deliverable pattern finish and stay evidence", () => {
  const tail = " verify after deployment";
  for (
    const head of [
      `${"*".repeat(50_000)}x`,
      `the${" ".repeat(50_000)}x`,
      `the worker${"\t".repeat(50_000)}x`,
      `report${" ".repeat(50_000)}x`,
      `script${" ".repeat(50_000)}x`,
      `script that${"\t".repeat(50_000)}x`,
    ]
  ) {
    assertEquals(classifyCriterion(head + tail), "post_release_evidence");
  }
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

const ACTIVATION_PRECONDITION =
  "Verify the real broker account authorises live trading before activating order submission";

const LIVE_ORDER_OBSERVATION =
  "Owner confirms the first live order on the real broker account after deployment";

const SIGN_OFF_GATE =
  "Live trading requires owner sign-off on the real broker account";

const SIGN_OFF_BODY = [
  "## Acceptance Criteria",
  "- [ ] Activate live order submission in the order router",
  `- [ ] ${SIGN_OFF_GATE}`,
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

// ---------------------------------------------------------------------------
// The intake, through workOnIssueClarityPhase
// ---------------------------------------------------------------------------

const CODE_ONLY_BODY = [
  "## Acceptance Criteria",
  "- Unit tests cover the order-size calculation",
  "- PWA shows the new margin column",
].join("\n");

const VERIFICATION_ONLY_BODY = [
  "Requires deployment of #5799",
  "",
  "## Acceptance Criteria",
  `- [ ] ${IBKR_EVIDENCE}`,
].join("\n");

/** A claimed issue in a store, and a runner that re-runs the phase on it. */
function phaseFixture(issueBody: string, hooks: FakeGhHooks = {}) {
  const store = fakeStore([{
    repo: PHASE_REPO,
    number: PHASE_ISSUE,
    title: "Show the margin column",
    body: issueBody,
    author: "owner",
    labels: ["work-on"],
    assignees: ["stservice"],
  }]);
  const gh = routingFakeGh(store, hooks);
  const deps = createMockDeps({
    github: { createClient: () => storeGitHubClient(store) },
  });
  const ctx: IssueContext = {
    repo: PHASE_REPO,
    issueNumber: PHASE_ISSUE,
    issueTitle: "Show the margin column",
    issueBody,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "stservice",
    config: buildDefaultWorkerConfig(),
  };
  const state: PhaseState = {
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
  return {
    store,
    gh,
    issue: store.issues[0]!,
    run: () =>
      workOnIssueClarityPhase(
        ctx,
        state,
        deps,
        buildProductionIntakeDeps(
          ctx,
          // The shared fake searches titles only: no issue here has dependants.
          (args) =>
            args[1] === "list" || args[0] === "search"
              ? Promise.resolve("[]")
              : gh.ghCommandFn(args),
        ),
      ),
  };
}

Deno.test("intake 6334 - a mixed issue is admitted with no gh write and keeps its claim, however often it runs", async () => {
  const f = phaseFixture(RUST_PWA_BODY);
  assertEquals(await f.run(), { status: "continue" });
  assertEquals(await f.run(), { status: "continue" });
  assertEquals(f.gh.calls.filter(isWriteCall), []);
  assertEquals(f.store.issues.length, 1);
  assertEquals(f.issue.body, RUST_PWA_BODY);
  assertEquals(f.issue.assignees, ["stservice"]);
  assertEquals(f.issue.comments, []);
});

Deno.test("intake 6334 - a code-only issue and evidence with no deployment line are admitted untouched", async () => {
  for (
    const body of [CODE_ONLY_BODY, `## Acceptance Criteria\n- ${IBKR_EVIDENCE}`]
  ) {
    const f = phaseFixture(body);
    assertEquals(await f.run(), { status: "continue" });
    assertEquals(f.gh.calls.filter(isWriteCall), []);
    assertEquals(f.issue.assignees, ["stservice"]);
  }
});

Deno.test("intake 6334 - a verification-only issue is closed once with results unknown, and no issue is filed", async () => {
  const f = phaseFixture(VERIFICATION_ONLY_BODY);
  const result = await f.run();
  assertEquals(result.status, "early_exit");
  if (result.status !== "early_exit") return;
  assertEquals(
    result.reason,
    "verification_only_closed: delivered code tracked by #5799",
  );
  assertEquals(f.issue.stateReason, "not planned");
  assert(f.issue.closedAt !== null);
  assertEquals(f.issue.assignees, []);
  assertEquals(f.issue.body, VERIFICATION_ONLY_BODY);
  assertEquals(f.store.issues.length, 1);
  assertEquals(f.issue.comments.length, 1);
  assertStringIncludes(f.issue.comments[0]!, "tracked by #5799");
  assertStringIncludes(f.issue.comments[0]!, "results remain unknown");
  await f.run();
  assertEquals(f.issue.comments.length, 1);
});

Deno.test("intake 6334 - a diagnostic deliverable with a deployment line is admitted, not closed", async () => {
  const f = phaseFixture(
    `Requires deployment of #5799\n\n## Acceptance Criteria\n- [ ] ${DIAGNOSTIC_CRITERION}`,
  );
  assertEquals(await f.run(), { status: "continue" });
  assertEquals(f.gh.calls.filter(isWriteCall), []);
  assertEquals(f.issue.closedAt, null);
});

Deno.test("intake 6334 - an approval or activation gate beside the evidence is not closed", async () => {
  for (const gate of [SIGN_OFF_GATE, ACTIVATION_PRECONDITION]) {
    const f = phaseFixture(`${VERIFICATION_ONLY_BODY}\n- [ ] ${gate}`);
    assertEquals(await f.run(), { status: "continue" });
    assertEquals(f.gh.calls.filter(isWriteCall), []);
    assertEquals(f.issue.closedAt, null);
  }
});

Deno.test("intake 6334 - a failed close fails the run with the cause and releases the claim", async () => {
  const f = phaseFixture(VERIFICATION_ONLY_BODY, {
    failWhen: (args) =>
      args[1] === "close" ? new Error("gh: HTTP 502") : undefined,
  });
  const result = await f.run();
  assertEquals(result.status, "failure");
  if (result.status !== "failure") return;
  assert(result.reason.startsWith("mixed_verification_rejected"));
  assertStringIncludes(result.reason, "HTTP 502");
  assertEquals(result.category, "internal_error");
  assert(result.classification !== undefined);
  assertEquals(f.issue.closedAt, null);
  assertEquals(f.issue.assignees, []);
});

/** The intake over fake deps, recording which effect ran. */
async function intakeWith(
  findOpenDependants: () => Promise<string[]>,
  issueBody = VERIFICATION_ONLY_BODY,
) {
  const effects: string[] = [];
  const outcome = await runMixedVerificationIntake(
    { issueNumber: 1, issueTitle: "t", issueBody },
    {
      findOpenDependants,
      closeVerificationOnly: async () => void effects.push("close"),
      holdForDependants: async (d) => void effects.push(`hold ${d}`),
      detachFromMilestone: async () => void effects.push("detach"),
    },
  );
  return { outcome, effects };
}

Deno.test("intake 6334 - an open dependant holds, none closes, a failed lookup rejects", async () => {
  assertEquals(await intakeWith(() => Promise.resolve(["#7"])), {
    outcome: { kind: "held", dependants: ["#7"] },
    effects: ["hold #7"],
  });
  assertEquals((await intakeWith(() => Promise.resolve([]))).effects, [
    "close",
  ]);
  assertEquals(await intakeWith(() => Promise.reject(new Error("boom"))), {
    outcome: { kind: "rejected", cause: "boom" },
    effects: [],
  });
});

const SCRIPT_CRITERION =
  "A read-only script verifies the margin on the live account after deployment";

Deno.test("classifyCriterion - an artefact that does the verifying is executable", () => {
  for (
    const text of [
      SCRIPT_CRITERION,
      "Workflows that confirm the deployed revision in production",
      "The probe to check the live account after deployment",
    ]
  ) {
    assertEquals(classifyCriterion(text), "executable", text);
  }
});

Deno.test("intake 6334 - a body that states repository work is admitted, not closed", async () => {
  const requires = "Requires deployment of #5799";
  const criteria = `## Acceptance Criteria\n- [ ] ${IBKR_EVIDENCE}`;
  const bodies = [
    `${requires}\n\n## Acceptance Criteria\n- [ ] ${SCRIPT_CRITERION}`,
    `${requires}\n\n## Deliverable\nA margin probe in the repository.\n\n${criteria}`,
    `${requires}\n\n## Proposed fix\nRound the margin.\n\n${criteria}`,
    `${requires}\n\nFix the margin rounding in the panel.\n\n${criteria}`,
    `${requires}\n\n- [ ] **Wire** the margin column\n\n${criteria}`,
    `${requires}\n\nMake the health endpoint return the running build SHA.\n\n${criteria}`,
  ];
  for (const body of bodies) {
    assertEquals(
      await intakeWith(() => Promise.resolve([]), body),
      { outcome: { kind: "admitted" }, effects: [] },
      body,
    );
  }
  // Control: the same body without them is closed.
  assertEquals(
    (await intakeWith(
      () => Promise.resolve([]),
      `${requires}\n\n${criteria}`,
    )).effects,
    ["close"],
  );
});

Deno.test("isPureEvidence - hostile lines outside the criteria finish and stay pure", () => {
  const n = 50_000;
  const criteria = `## Acceptance Criteria\n- ${IBKR_EVIDENCE}`;
  for (
    const line of [
      `##${" ".repeat(n)}x`,
      `## proposed${" ".repeat(n)}x`,
      `${" ".repeat(n)}x`,
      `-${" ".repeat(n)}x`,
      `${"*".repeat(n)}x`,
      `- [ ]${"\t".repeat(n)}x`,
    ]
  ) {
    assertEquals(isPureEvidence(`${line}\n\n${criteria}`), true);
  }
});

const NOW_MS = Date.parse("2026-10-15T00:00:00.500Z");
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The intake with production deps; `rows` answer the two dependant listings. */
function productionIntake(
  rows: { local?: unknown[]; remote?: unknown[] },
  nowMs: () => number = () => NOW_MS,
) {
  const f = phaseFixture(VERIFICATION_ONLY_BODY);
  // The shared fake models neither a body listing nor the comments API.
  const gh = (args: string[]) =>
    args[1] === "list"
      ? Promise.resolve(JSON.stringify(rows.local ?? []))
      : args[0] === "search"
      ? Promise.resolve(JSON.stringify(rows.remote ?? []))
      : args[0] === "api"
      ? Promise.resolve(JSON.stringify(
        f.issue.comments.map((body) => ({
          body,
          user: { login: FLEET_LOGIN },
        })),
      ))
      : f.gh.ghCommandFn(args);
  const ctx = { repo: PHASE_REPO, issueNumber: PHASE_ISSUE } as IssueContext;
  const run = () =>
    runMixedVerificationIntake(
      {
        issueNumber: PHASE_ISSUE,
        issueTitle: "t",
        issueBody: f.issue.body,
      },
      buildProductionIntakeDeps(ctx, gh, nowMs, {
        fleetAuthors: [FLEET_LOGIN],
      }),
    );
  return { f, run };
}

Deno.test("intake 6334 - production deps hold for a real dependant and close over a mere mention", async () => {
  for (
    const [other, held] of [
      [`Depends on #${PHASE_ISSUE}`, true],
      [`See #${PHASE_ISSUE} for background`, false],
    ] as const
  ) {
    const { f, run } = productionIntake({
      local: [{ number: 5801, body: other }],
    });
    const outcome = await run();
    assertEquals(outcome.kind, held ? "held" : "closed");
    assertEquals(f.issue.closedAt === null, held);
    assertEquals(
      parseTimeDeferralUntil(f.issue.body),
      held ? Date.parse("2026-10-22T00:00:00Z") : undefined,
    );
    assertEquals(externalActionHoldPrs(f.issue.body), []);
    assertStringIncludes(f.issue.body, VERIFICATION_ONLY_BODY);
    assertEquals(f.issue.comments.length, 1);
  }
});

Deno.test("intake 6334 - a held issue is deferred again without a second comment, then closed", async () => {
  let now = NOW_MS;
  const local = [{ number: 5801, body: `Depends on #${PHASE_ISSUE}` }];
  const { f, run } = productionIntake({ local }, () => now);
  assertEquals((await run()).kind, "held");
  now += WEEK_MS;
  assertEquals((await run()).kind, "held");
  assertEquals(
    parseTimeDeferralUntil(f.issue.body),
    Date.parse("2026-10-29T00:00:00Z"),
  );
  assertEquals(f.issue.body.match(/Deferred until /g)?.length, 1);
  assertEquals(f.issue.comments.length, 1);
  local.length = 0;
  assertEquals((await run()).kind, "closed");
  assert(f.issue.closedAt !== null);
});

Deno.test("intake 6334 - a full listing with no dependant rejects, and one short of full closes", async () => {
  const mention = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      number: i + 1,
      body: "unrelated",
      repository: { nameWithOwner: "acme/other" },
    }));
  for (
    const rows of [{ local: mention(1000) }, { remote: mention(100) }]
  ) {
    const { f, run } = productionIntake(rows);
    const outcome = await run();
    assertEquals(outcome.kind, "rejected");
    assertEquals(f.issue.closedAt, null);
    assertEquals(f.issue.body, VERIFICATION_ONLY_BODY);
  }
  const dependant = { number: 9000, body: `Depends on #${PHASE_ISSUE}` };
  const full = productionIntake({ local: [...mention(999), dependant] });
  assertEquals((await full.run()).kind, "held");
  const short = productionIntake({ local: mention(999), remote: mention(99) });
  assertEquals((await short.run()).kind, "closed");
});

Deno.test("intake 6334 - a dependant in another repository holds the issue", async () => {
  const f = phaseFixture(VERIFICATION_ONLY_BODY);
  const row = {
    number: 12,
    body: `Depends on ${PHASE_REPO}#${PHASE_ISSUE}`,
    repository: { nameWithOwner: "acme/other" },
  };
  const gh = (args: string[]) =>
    args[1] === "list"
      ? Promise.resolve("[]")
      : args[0] === "search"
      ? Promise.resolve(JSON.stringify([row]))
      : args[0] === "api"
      ? Promise.resolve("[]")
      : f.gh.ghCommandFn(args);
  const ctx = { repo: PHASE_REPO, issueNumber: PHASE_ISSUE } as IssueContext;
  const outcome = await runMixedVerificationIntake(
    {
      issueNumber: PHASE_ISSUE,
      issueTitle: "t",
      issueBody: VERIFICATION_ONLY_BODY,
    },
    buildProductionIntakeDeps(ctx, gh),
  );
  assertEquals(outcome, { kind: "held", dependants: ["acme/other#12"] });
  assertEquals(f.issue.closedAt, null);
  const posted = f.issue.comments.join("\n");
  assertStringIncludes(posted, "an issue in another repository");
  assertEquals(posted.includes("acme/other"), false);
});
