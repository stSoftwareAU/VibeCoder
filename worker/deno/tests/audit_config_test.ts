/**
 * Tests for the fail-closed posture of the scheduled dependency audit
 * (Issue #3955).
 *
 * `deno audit --ignore-registry-errors` is documented as "Return exit code 0
 * if remote service(s) responds with an error". On the weekly scheduled run
 * — the only thing that re-audits an unchanged `deno.lock`, because
 * Renovate's deno manager is deliberately disabled (Issue #2536) — an
 * advisory-service outage therefore produced a green job having checked
 * nothing, and the `Notify on scheduled audit failure` step (gated on
 * `failure()`) never fired.
 *
 * Two layers are covered here:
 *
 *  1. **Behavioural** — the pure helpers in `lib/audit_fail_closed.ts` are
 *     called with literal command strings and literal audit output, and the
 *     returned verdicts are asserted.
 *  2. **Repository invariant** — the same helpers are applied to the real
 *     `worker/deno/deno.json` and `.github/workflows/dependency-audit.yml`,
 *     so the opt-out reappearing on the scheduled path fails the quality
 *     gate at PR time rather than during the next outage.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  auditOptOutFlags,
  classifyAuditFailure,
  isAuditFailClosed,
  REGISTRY_ERROR_OPT_OUT_FLAGS,
} from "../lib/audit_fail_closed.ts";
import {
  checkDenoAuditNotPrGate,
  checkQualificationJob,
  checkQualificationPrOnly,
  checkQualificationTriggers,
  checkQualityWiring,
  checkTrackingConcurrency,
  checkTrackingJob,
  findPullRequestTarget,
} from "../lib/dependency_audit_workflow.ts";

const DENO_JSON_PATH = new URL("../deno.json", import.meta.url).pathname;
const WORKFLOW_PATH =
  new URL("../../../.github/workflows/dependency-audit.yml", import.meta.url)
    .pathname;

// deno-lint-ignore no-explicit-any
function loadWorkflow(): any {
  return parseYaml(Deno.readTextFileSync(WORKFLOW_PATH));
}

const QUALIFICATION_PATH = new URL(
  "../../../.github/workflows/advisory-qualification.yml",
  import.meta.url,
).pathname;
const QUALITY_PATH =
  new URL("../../../.github/workflows/quality.yml", import.meta.url).pathname;

// deno-lint-ignore no-explicit-any
function loadQualification(): any {
  return parseYaml(Deno.readTextFileSync(QUALIFICATION_PATH));
}

// deno-lint-ignore no-explicit-any
function loadQuality(): any {
  return parseYaml(Deno.readTextFileSync(QUALITY_PATH));
}

/** The `run:` text of the step that invokes the Deno audit. */
function denoAuditRunBlock(): string {
  const job = loadWorkflow().jobs["deno-audit"];
  assert(job, "dependency-audit.yml is missing the deno-audit job");
  // deno-lint-ignore no-explicit-any
  const steps: any[] = job.steps;
  const step = steps.find((s) =>
    typeof s.run === "string" && s.run.includes("deno task audit")
  );
  assert(step, "no step invoking the canonical `deno task audit` task found");
  return step.run as string;
}

// ---------------------------------------------------------------------------
// auditOptOutFlags / isAuditFailClosed — behaviour
// ---------------------------------------------------------------------------

Deno.test("auditOptOutFlags - a bare `deno audit` has no opt-out", () => {
  assertEquals(auditOptOutFlags("deno audit"), []);
  assertEquals(isAuditFailClosed("deno audit"), true);
});

Deno.test("auditOptOutFlags - detects the registry-error opt-out", () => {
  assertEquals(
    auditOptOutFlags("deno audit --ignore-registry-errors"),
    ["--ignore-registry-errors"],
  );
  assertEquals(isAuditFailClosed("deno audit --ignore-registry-errors"), false);
});

Deno.test("auditOptOutFlags - detects the opt-out in an explicit-value form", () => {
  assertEquals(
    auditOptOutFlags("deno audit --ignore-registry-errors=true --level=high"),
    ["--ignore-registry-errors"],
  );
});

Deno.test("auditOptOutFlags - detects the opt-out anywhere in a composed command", () => {
  const command =
    "cd worker/deno && deno audit --ignore-registry-errors && echo done";
  assertEquals(auditOptOutFlags(command), ["--ignore-registry-errors"]);
  assertEquals(isAuditFailClosed(command), false);
});

Deno.test("auditOptOutFlags - unrelated flags are not opt-outs", () => {
  assertEquals(auditOptOutFlags("deno audit --level=high --ignore GHSA-1"), []);
  // A flag that merely shares a prefix must not match.
  assertEquals(auditOptOutFlags("deno audit --ignore-registry-errors-not"), []);
});

Deno.test("auditOptOutFlags - empty input is fail-closed by definition", () => {
  assertEquals(auditOptOutFlags(""), []);
  assertEquals(isAuditFailClosed("   "), true);
});

Deno.test("auditOptOutFlags - the opt-out list is non-empty and well formed", () => {
  assert(REGISTRY_ERROR_OPT_OUT_FLAGS.length > 0);
  for (const flag of REGISTRY_ERROR_OPT_OUT_FLAGS) {
    assert(flag.startsWith("--"), `${flag} should be a long flag`);
  }
});

// ---------------------------------------------------------------------------
// classifyAuditFailure — behaviour
// ---------------------------------------------------------------------------

Deno.test("classifyAuditFailure - a connect failure is an unreachable registry", () => {
  // Captured verbatim from `deno audit` with egress blocked.
  const output =
    "error: error sending request for url (https://registry.npmjs.org/-/npm/v1/security/advisories/bulk): " +
    "client error (Connect): tcp connect error: Connection refused (os error 61)";
  assertEquals(classifyAuditFailure(output), "registry-unreachable");
});

Deno.test("classifyAuditFailure - the masked registry message is unreachable", () => {
  // What `--ignore-registry-errors` printed while exiting 0 — the exact
  // condition this issue makes fail loud.
  const output =
    "Failed to get data from the registry: error sending request for url (https://registry.npmjs.org/)";
  assertEquals(classifyAuditFailure(output), "registry-unreachable");
});

Deno.test("classifyAuditFailure - a 5xx from the advisory service is unreachable", () => {
  assertEquals(
    classifyAuditFailure("error: Bad response: 503 Service Unavailable"),
    "registry-unreachable",
  );
});

Deno.test("classifyAuditFailure - a timeout is unreachable", () => {
  assertEquals(
    classifyAuditFailure("error: request timed out after 30s"),
    "registry-unreachable",
  );
});

Deno.test("classifyAuditFailure - an advisory listing is an advisory", () => {
  const output = [
    "1 vulnerability found",
    "GHSA-xxxx-yyyy-zzzz  high  Prototype pollution in example@1.2.3",
    "  fixed in 1.2.4",
  ].join("\n");
  assertEquals(classifyAuditFailure(output), "advisory");
});

Deno.test("classifyAuditFailure - unrecognised output defaults to advisory", () => {
  // No positive evidence of an outage, so the more urgent reading wins;
  // either way the job is already red.
  assertEquals(classifyAuditFailure(""), "advisory");
  assertEquals(classifyAuditFailure("error: something unexpected"), "advisory");
});

// ---------------------------------------------------------------------------
// Repository invariants
// ---------------------------------------------------------------------------

Deno.test("scheduled audit task must not pass --ignore-registry-errors", () => {
  const denoJson = JSON.parse(Deno.readTextFileSync(DENO_JSON_PATH)) as {
    tasks?: Record<string, string>;
  };
  const task = denoJson.tasks?.audit;
  assert(typeof task === "string", "worker/deno/deno.json has no `audit` task");
  assertEquals(
    auditOptOutFlags(task),
    [],
    `the audit task must be fail-closed, got: ${task}`,
  );
});

Deno.test("dependency-audit workflow runs the canonical audit task fail-closed", () => {
  const run = denoAuditRunBlock();
  assertEquals(
    auditOptOutFlags(run),
    [],
    "the workflow audit step must not re-add a registry-error opt-out",
  );
});

Deno.test("dependency-audit workflow captures the audit output for classification", () => {
  const run = denoAuditRunBlock();
  assert(
    run.includes("deno-audit.log"),
    "the audit step must tee its output so the notifier can tell an " +
      "outage from an advisory",
  );
});

Deno.test("dependency-audit notify step fires on a failed scheduled run", () => {
  const job = loadWorkflow().jobs["deno-audit"];
  // deno-lint-ignore no-explicit-any
  const steps: any[] = job.steps;
  const notify = steps.find((s) =>
    typeof s.run === "string" && s.run.includes("notify-audit-failure")
  );
  assert(notify, "no notify-audit-failure step found in the deno-audit job");
  const condition = String(notify.if ?? "");
  assert(
    condition.includes("failure()"),
    "the notify step must be gated on failure()",
  );
  assert(
    condition.includes("schedule"),
    "the notify step must be scoped to scheduled runs",
  );
  assert(
    notify.run.includes("--audit-log"),
    "the notify step must pass the audit log so the tracking issue can " +
      "distinguish 'did not audit' from 'audited, vulnerable'",
  );
  assert(
    notify.run.includes("--outage-only"),
    "the notify step must file only for outages; advisories are tracked " +
      "per advisory by advisory-track (Issue #5717)",
  );
});

// ---------------------------------------------------------------------------
// container/deno-seed coverage (Issue #14)
// ---------------------------------------------------------------------------

Deno.test("dependency-audit workflow also audits container/deno-seed", () => {
  const run = denoAuditRunBlock();
  assert(
    run.includes("container/deno-seed"),
    "the audit step must also scan the container seed's lockfile (Issue #14)",
  );
  // The seed audit must be fail-closed too — no registry-error opt-out on
  // either invocation in the step.
  assertEquals(
    auditOptOutFlags(run),
    [],
    "neither audit invocation may re-add a registry-error opt-out",
  );
});

Deno.test("dependency-audit workflow triggers on container/deno-seed changes", () => {
  const on = loadWorkflow().on as Record<string, { paths?: string[] }>;
  for (const trigger of ["pull_request", "push"]) {
    const paths = on[trigger]?.paths;
    assert(Array.isArray(paths), `${trigger} must carry a paths: filter`);
    for (
      const file of [
        "container/deno-seed/deno.json",
        "container/deno-seed/deno.lock",
      ]
    ) {
      assert(
        paths.includes(file),
        `the ${trigger} paths: filter must include ${file} so an edit there ` +
          "triggers the audit (Issue #14)",
      );
    }
  }
});

Deno.test("advisory-qualification workflow qualifies the container/deno-seed inventory", () => {
  const job = loadQualification().jobs["advisory-qualification"];
  assert(job, "advisory-qualification job is missing");
  assert(
    job.strategy.matrix.inventory.includes("container/deno-seed"),
    "the qualification matrix must include container/deno-seed (Issue #14)",
  );
});

// ---------------------------------------------------------------------------
// Fix-aware qualification layout (Issue #5717)
// ---------------------------------------------------------------------------

/** A minimal valid advisory-qualification.yml the negative tests mutate. */
// deno-lint-ignore no-explicit-any
function validQualification(): any {
  return {
    on: { workflow_call: null },
    jobs: {
      "advisory-qualification": {
        if:
          "${{ github.event_name == 'pull_request' && !github.event.pull_request.draft }}",
        permissions: { contents: "read" },
        strategy: {
          matrix: { inventory: ["worker/deno", "container/deno-seed"] },
        },
        steps: [{
          run:
            'deno run mod.ts advisory-qualify --base-lock "base/$INVENTORY/deno.lock" --config "base/$INVENTORY/deno.json"',
        }],
      },
    },
  };
}

/** A minimal valid quality.yml the negative tests mutate. */
// deno-lint-ignore no-explicit-any
function validQuality(): any {
  return {
    on: { pull_request: { branches: ["main"] } },
    jobs: {
      "advisory-qualification": {
        uses: "./.github/workflows/advisory-qualification.yml",
      },
      gate: { needs: ["semgrep", "advisory-qualification"] },
    },
  };
}

/** A minimal valid dependency-audit.yml the negative tests mutate. */
// deno-lint-ignore no-explicit-any
function validWorkflow(): any {
  return {
    on: {
      pull_request: { branches: ["main"], paths: ["worker/deno/deno.lock"] },
      push: { branches: ["main"] },
      schedule: [{ cron: "17 4 * * 1" }],
      workflow_dispatch: null,
    },
    jobs: {
      "deno-audit": {
        if: "${{ github.event_name == 'schedule' }}",
        permissions: { contents: "read", issues: "write" },
        strategy: {
          "fail-fast": false,
          matrix: { inventory: ["worker/deno", "container/deno-seed"] },
        },
        steps: [{
          name: "Run deno audit",
          run: "deno task audit",
          "working-directory": "${{ matrix.inventory }}",
          env: { INVENTORY: "${{ matrix.inventory }}" },
        }],
      },
      "advisory-tracking": {
        if:
          "${{ github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)) }}",
        permissions: { contents: "read", issues: "write" },
        steps: [{
          run:
            "deno run mod.ts advisory-track --repo x/y --trusted-author app/github-actions,github-actions[bot],VibeCoderST",
        }],
      },
    },
  };
}

Deno.test("real workflows satisfy every fix-aware qualification invariant", () => {
  const audit = loadWorkflow();
  const qualification = loadQualification();
  assertEquals(checkQualityWiring(loadQuality()), []);
  assertEquals(checkQualificationTriggers(qualification), []);
  assertEquals(checkQualificationJob(qualification), []);
  assertEquals(checkQualificationPrOnly(qualification), []);
  assertEquals(checkTrackingJob(audit), []);
  assertEquals(checkTrackingConcurrency(audit), []);
  assertEquals(findPullRequestTarget(audit), []);
  assertEquals(findPullRequestTarget(qualification), []);
  assertEquals(findPullRequestTarget(loadQuality()), []);
  assertEquals(checkDenoAuditNotPrGate(audit), []);
});

Deno.test("synthetic valid workflows pass every invariant", () => {
  const wf = validWorkflow();
  const q = validQualification();
  assertEquals(checkQualityWiring(validQuality()), []);
  assertEquals(checkQualificationTriggers(q), []);
  assertEquals(checkQualificationJob(q), []);
  assertEquals(checkQualificationPrOnly(q), []);
  assertEquals(checkTrackingJob(wf), []);
  assertEquals(findPullRequestTarget(wf), []);
  assertEquals(findPullRequestTarget(q), []);
  assertEquals(checkDenoAuditNotPrGate(wf), []);
});

Deno.test("tracking job retains Actions and fleet legacy authors on reachable commands", () => {
  const authors = "app/github-actions,github-actions[bot],VibeCoderST";
  for (
    const run of [
      `deno run mod.ts advisory-track --trusted-author '${authors}'`,
      `deno run mod.ts advisory-track \\\n  --trusted-author \\\n  "${authors}"`,
      `# The identity below includes legacy fleet writers\n# and Actions writers.\ndeno run mod.ts advisory-track --trusted-author ${authors}`,
      `deno run mod.ts advisory-track --trusted-author mallory --trusted-author ${authors}`,
    ]
  ) {
    const wf = validWorkflow();
    wf.jobs["advisory-tracking"].steps = [{ run }];
    assertEquals(checkTrackingJob(wf), []);
  }
  for (
    const run of [
      "deno run mod.ts advisory-track",
      "deno run mod.ts advisory-track --trusted-author app/github-actions,github-actions[bot]",
      `deno run mod.ts advisory-track --trusted-author=${authors}`,
      `deno run mod.ts advisory-track --trusted-author ${authors} --trusted-author mallory`,
      `deno run mod.ts advisory-track --trusted-author '${authors},mallory'`,
      `echo 'deno run mod.ts advisory-track --trusted-author ${authors}'`,
      `if false; then deno run mod.ts advisory-track --trusted-author '${authors}'; fi`,
      `# deno run mod.ts advisory-track --trusted-author '${authors}'`,
    ]
  ) {
    const wf = validWorkflow();
    wf.jobs["advisory-tracking"].steps = [{ run }];
    assert(checkTrackingJob(wf).some((m) => m.includes("trusted-author")), run);
  }
});

Deno.test("invariant (a) - quality.yml must call the qualification, unfiltered, under gate", () => {
  const filtered = validQuality();
  filtered.on.pull_request.paths = ["worker/deno/deno.lock"];
  assertEquals(checkQualityWiring(filtered).length, 1);
  const ignored = validQuality();
  ignored.on.pull_request["paths-ignore"] = ["docs/**"];
  assertEquals(checkQualityWiring(ignored).length, 1);
  const notCalled = validQuality();
  delete notCalled.jobs["advisory-qualification"];
  assert(checkQualityWiring(notCalled).length > 0);
  const wrongUses = validQuality();
  wrongUses.jobs["advisory-qualification"].uses =
    "./.github/workflows/semgrep.yml";
  assert(checkQualityWiring(wrongUses).some((m) => m.includes("must use")));
  const notNeeded = validQuality();
  notNeeded.jobs.gate.needs = ["semgrep"];
  assert(checkQualityWiring(notNeeded).some((m) => m.includes("gate")));
  const noPr = validQuality();
  noPr.on = { push: null };
  assert(checkQualityWiring(noPr).some((m) => m.includes("pull_request")));
});

Deno.test("invariant (h) - the qualification workflow has no trigger but workflow_call", () => {
  const q = validQualification();
  q.on.pull_request = { branches: ["main"] };
  assert(checkQualificationTriggers(q).length > 0);
  const none = validQualification();
  none.on = { schedule: [{ cron: "17 4 * * 1" }] };
  assert(checkQualificationTriggers(none).length > 0);
});

Deno.test("invariant (g) - advisory-qualification runs only on pull_request", () => {
  assertEquals(checkQualificationPrOnly(validQualification()), []);
  for (
    const cond of [
      "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}",
      "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
      "${{ github.event_name == 'schedule' }}",
    ]
  ) {
    const wf = validQualification();
    wf.jobs["advisory-qualification"].if = cond;
    assert(checkQualificationPrOnly(wf).length > 0, cond);
  }
  const wf = validQualification();
  delete wf.jobs["advisory-qualification"].if;
  assert(checkQualificationPrOnly(wf).length > 0);
});

Deno.test("invariant (b) - a missing inventory or a write scope is reported", () => {
  const wf = validQualification();
  wf.jobs["advisory-qualification"].strategy.matrix.inventory = [
    "worker/deno",
  ];
  assert(
    checkQualificationJob(wf).some((m) => m.includes("container/deno-seed")),
  );
  const wf2 = validQualification();
  wf2.jobs["advisory-qualification"].permissions.issues = "write";
  assert(checkQualificationJob(wf2).some((m) => m.includes("non-read scope")));
});

Deno.test("invariant (c) - a base lock outside the base checkout is reported", () => {
  const wf = validQualification();
  wf.jobs["advisory-qualification"].steps = [{
    run: 'deno run mod.ts advisory-qualify --base-lock "$INVENTORY/deno.lock"',
  }];
  assert(checkQualificationJob(wf).some((m) => m.includes("base/")));
  wf.jobs["advisory-qualification"].steps = [{ run: "echo hi" }];
  assert(
    checkQualificationJob(wf).some((m) => m.includes("does not run")),
  );
});

Deno.test("invariant (d) - tracking on pull_request or a stray issues: write is reported", () => {
  const wf = validWorkflow();
  wf.jobs["advisory-tracking"].if =
    "${{ github.event_name == 'pull_request' }}";
  assert(checkTrackingJob(wf).length > 0);
  const wf2 = validWorkflow();
  wf2.jobs["stray"] = { permissions: { issues: "write" }, steps: [] };
  assert(checkTrackingJob(wf2).some((m) => m.includes("must not have")));
  const wf3 = validWorkflow();
  delete wf3.jobs["advisory-tracking"].permissions.issues;
  assert(checkTrackingJob(wf3).some((m) => m.includes("issues: write")));
});

Deno.test("invariant (i) - tracker runs are serialised and never cancelled", () => {
  const EXPR =
    "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}";
  const EVENT_GROUP =
    "${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}";
  // deno-lint-ignore no-explicit-any
  const build = (job?: unknown, top?: unknown): any => {
    const wf = validWorkflow();
    if (job !== undefined) wf.jobs["advisory-tracking"].concurrency = job;
    if (top !== undefined) wf.concurrency = top;
    return wf;
  };
  const jobOk = { group: "advisory-tracking", "cancel-in-progress": false };

  assertEquals(
    checkTrackingConcurrency(build(jobOk, {
      group: EVENT_GROUP,
      "cancel-in-progress": EXPR,
    })),
    [],
  );
  assertEquals(checkTrackingConcurrency(build("advisory-tracking")), []);
  assertEquals(
    checkTrackingConcurrency(
      build(jobOk, { group: EVENT_GROUP, "cancel-in-progress": false }),
    ),
    [],
  );

  const refused = (wf: unknown, substring: string) => {
    const out = checkTrackingConcurrency(wf);
    assertEquals(out.length, 1, out.join("; "));
    assert(out[0]?.includes(substring), out[0]);
  };
  refused(build(), "must declare a job-level concurrency group");
  refused(
    build({ group: "advisory-${{ github.ref }}" }),
    "same for every tracker run",
  );
  refused(
    build({ group: "advisory-tracking", "cancel-in-progress": true }),
    "must not cancel in progress",
  );
  refused(build({ "cancel-in-progress": false }), "non-blank string");
  refused(build({ group: "  " }), "non-blank string");
  refused(
    build(jobOk, { group: EVENT_GROUP, "cancel-in-progress": true }),
    "must be false for schedule and workflow_dispatch",
  );
  refused(
    build(jobOk, {
      group: "${{ github.workflow }}-${{ github.ref }}",
      "cancel-in-progress": EXPR,
    }),
    "github.event_name",
  );
  refused(
    build(jobOk, {
      group: EVENT_GROUP,
      "cancel-in-progress": "${{ github.event_name != 'schedule' }}",
    }),
    "must be false for schedule and workflow_dispatch",
  );
});

Deno.test("invariant (e) - a pull_request_target trigger is reported", () => {
  const wf = validWorkflow();
  wf.on.pull_request_target = { branches: ["main"] };
  assertEquals(findPullRequestTarget(wf).length, 1);
  const q = validQualification();
  q.on.pull_request_target = { branches: ["main"] };
  assertEquals(findPullRequestTarget(q).length, 1);
});

Deno.test("invariant (f) - deno-audit running on pull_request is reported", () => {
  const wf = validWorkflow();
  wf.jobs["deno-audit"].if =
    "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}";
  assert(checkDenoAuditNotPrGate(wf).length > 0);
  delete wf.jobs["deno-audit"].if;
  assert(checkDenoAuditNotPrGate(wf).length > 0);
});

Deno.test("invariant (f) - a negated deno-audit condition is reported", () => {
  const wf = validWorkflow();
  wf.jobs["deno-audit"].if = "${{ github.event_name != 'schedule' }}";
  assert(checkDenoAuditNotPrGate(wf).length > 0);
});

Deno.test("invariant (d) - tracking must guard dispatch to the default branch", () => {
  const wf = validWorkflow();
  wf.jobs["advisory-tracking"].if =
    "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}";
  assert(checkTrackingJob(wf).some((m) => m.includes("default branch")));
});

Deno.test("invariant (d) - tracking must not use a negated event condition", () => {
  for (
    const cond of [
      "${{ github.event_name != 'pull_request' || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)) }}",
      "${{ github.event_name == 'schedule' || (!github.event_name && github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)) }}",
    ]
  ) {
    const wf = validWorkflow();
    wf.jobs["advisory-tracking"].if = cond;
    assert(
      checkTrackingJob(wf).some((m) => m.includes("negated")),
      cond,
    );
  }
});

Deno.test("invariant (c) - a candidate-side --config is reported", () => {
  const wf = validQualification();
  wf.jobs["advisory-qualification"].steps = [{
    run:
      'deno run mod.ts advisory-qualify --base-lock "base/$INVENTORY/deno.lock" --config "$INVENTORY/deno.json"',
  }];
  assert(checkQualificationJob(wf).some((m) => m.includes("--config")));
  wf.jobs["advisory-qualification"].steps = [{
    run:
      'deno run mod.ts advisory-qualify --base-lock "base/$INVENTORY/deno.lock"',
  }];
  assert(checkQualificationJob(wf).some((m) => m.includes("--config")));
});

Deno.test("scheduled Deno disclosure scans run both inventories independently", () => {
  const job = loadWorkflow().jobs["deno-audit"];
  assertEquals(job.strategy?.matrix?.inventory, [
    "worker/deno",
    "container/deno-seed",
  ]);
  assertEquals(job.strategy?.["fail-fast"], false);
});

Deno.test("scheduled audit validator rejects serial, cancelled and incomplete inventory execution", () => {
  assertEquals(checkDenoAuditNotPrGate(validWorkflow()), []);
  for (
    const change of [
      (job: ReturnType<typeof validWorkflow>) => {
        job.strategy["fail-fast"] = true;
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.strategy["max-parallel"] = 1;
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.strategy.matrix.inventory = ["worker/deno"];
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.strategy.matrix.exclude = [{ inventory: "worker/deno" }];
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.steps[0]["working-directory"] = "worker/deno";
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.steps[0].env.INVENTORY = "worker/deno";
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.steps[0]["continue-on-error"] = true;
      },
      (job: ReturnType<typeof validWorkflow>) => {
        job.steps[0].if = "false";
      },
    ]
  ) {
    const wf = validWorkflow();
    change(wf.jobs["deno-audit"]);
    assertEquals(checkDenoAuditNotPrGate(wf).length, 1);
  }
  const wrapped = validWorkflow();
  wrapped.jobs["deno-audit"].steps[0]["working-directory"] =
    "${{  matrix.inventory  }}";
  wrapped.jobs["deno-audit"].steps[0].env.INVENTORY =
    "${{\n matrix.inventory\n }}";
  assertEquals(checkDenoAuditNotPrGate(wrapped), []);
});
