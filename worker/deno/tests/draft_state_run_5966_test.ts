/**
 * A ready PR's head keeps a `gate` failure from the run made while it was a
 * draft (Issue #5966). Each failing check is judged by its own workflow run,
 * in the CI-fix scan and in the fleet PR babysitter.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { isSkippedRunFailure } from "../lib/draft_ci_by_design.ts";
import { findFailedCiChecks } from "../lib/pr_maintenance.ts";
import { repoCheckoutPath } from "../lib/repo_checkout_path.ts";
import { reason } from "../commands/fleet_pr_babysitter.ts";
import { readJobNeedsFromClone } from "../lib/pr_maintenance.ts";
import type { Logger } from "../types.ts";

const REPO = "org/repo";
const DRAFT_RUN = 49485461989;
const GATE_JOB = 152361985064;
const SKIPPED_NAMES = [
  "semgrep",
  "gitleaks",
  "advisory-qualification",
  "container-build",
  "validate-scripts",
  "markdown-lint",
  "checkov",
  "aws-emulator",
];

const draftRunJobs = [
  { name: "gate", conclusion: "failure" },
  ...SKIPPED_NAMES.map((name) => ({ name, conclusion: "skipped" })),
];

Deno.test("isSkippedRunFailure - the draft run's gate failure is a skipped-run failure", () => {
  assert(isSkippedRunFailure("gate", draftRunJobs, null));
  assert(isSkippedRunFailure("gate", draftRunJobs, ["semgrep", "gitleaks"]));
  assert(isSkippedRunFailure(
    "gate",
    draftRunJobs.map((j) => ({ ...j, conclusion: j.conclusion.toUpperCase() })),
    null,
  ));
});

Deno.test("isSkippedRunFailure - a ready run with a sibling that ran is real", () => {
  const jobs = [
    { name: "gate", conclusion: "failure" },
    { name: "semgrep", conclusion: "success" },
    { name: "gitleaks", conclusion: "skipped" },
  ];
  assertEquals(isSkippedRunFailure("gate", jobs, null), false);
  assertEquals(isSkippedRunFailure("gate", jobs, ["semgrep"]), false);
});

Deno.test("isSkippedRunFailure - absent need, non-gate without needs, lone gate are real", () => {
  assertEquals(isSkippedRunFailure("gate", draftRunJobs, ["nope"]), false);
  assertEquals(isSkippedRunFailure("other", draftRunJobs, null), false);
  assertEquals(
    isSkippedRunFailure(
      "gate",
      [{ name: "gate", conclusion: "failure" }],
      null,
    ),
    false,
  );
});

const CI_YML = `name: Quality
on:
  pull_request:
jobs:
${
  SKIPPED_NAMES.map((n) =>
    `  ${n}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${n}\n`
  ).join("")
}  gate:
    if: always()
    needs: [semgrep, gitleaks, markdown-lint]
    runs-on: ubuntu-latest
    steps:
      - run: echo gate
`;

function recordingLogger(skips: string[]): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: (code: string, details: string) =>
      void skips.push(`${code}: ${details}`),
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

type RunJobs = { name: string; conclusion: string | null }[] | "reject";

function ghStub(
  runJobs: RunJobs,
  failing = "gate",
): (args: string[]) => Promise<string> {
  return (args) => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([{
        number: 42,
        headRefName: "issue-1-fix",
        headRefOid: "oid-42",
        baseRefName: "main",
        isDraft: false,
      }]));
    }
    if (key.includes("annotations")) return Promise.resolve("[]");
    if (key.includes(`actions/jobs/${GATE_JOB}`)) {
      return Promise.resolve(
        JSON.stringify({ run_id: DRAFT_RUN, name: failing, steps: [{}] }),
      );
    }
    if (key.includes(`actions/runs/${DRAFT_RUN}/jobs`)) {
      if (runJobs === "reject") return Promise.reject(new Error("read failed"));
      const page = Number(/[?&]page=(\d+)/.exec(key)?.[1] ?? "1");
      return Promise.resolve(JSON.stringify({
        total_count: runJobs.length,
        jobs: runJobs.slice((page - 1) * 100, page * 100),
      }));
    }
    if (key.includes("check-runs")) {
      return Promise.resolve(JSON.stringify([{
        id: GATE_JOB,
        name: failing,
        status: "completed",
        conclusion: "failure",
      }]));
    }
    return Promise.resolve("[]");
  };
}

async function scan(
  runJobs: RunJobs,
  skips: string[],
  withClone = true,
  ciYml = CI_YML,
  failing = "gate",
) {
  const workDir = await Deno.makeTempDir({ prefix: "ci-5966-" });
  try {
    if (withClone) {
      const checkout = repoCheckoutPath(workDir, REPO);
      await Deno.mkdir(`${checkout}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(`${checkout}/.github/workflows/q.yml`, ciYml);
    }
    const result = await findFailedCiChecks({
      githubUser: "testbot",
      repos: [REPO],
      logger: recordingLogger(skips),
      isRepoAllowed: () => true,
      isAuthorisedCommenter: () => true,
      ghCommandFn: ghStub(runJobs, failing),
      workDir,
      stateDir: `${workDir}/.ci_state`,
    });
    assertEquals(result.ok, true);
    return result.ok ? result.value : null;
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

Deno.test("findFailedCiChecks - a ready PR's gate failure from a draft-state run is dropped (Issue #5966)", async () => {
  for (const withClone of [true, false]) {
    const skips: string[] = [];
    assertEquals(await scan(draftRunJobs, skips, withClone), null);
    assert(skips.some((s) => s.startsWith("draft-state-run-ci: ")));
    assert(!skips.some((s) => s.startsWith("draft-by-design-ci: ")));
  }
});

Deno.test("findFailedCiChecks - a gate failure in a run whose jobs ran is returned (Issue #5966)", async () => {
  for (const sibling of ["success", "failure"]) {
    const skips: string[] = [];
    const found = await scan(
      draftRunJobs.map((j) =>
        j.name === "semgrep" ? { ...j, conclusion: sibling } : j
      ),
      skips,
    );
    assert(found !== null);
    assertEquals(found.checkName, "gate");
    assert(!skips.some((s) => s.startsWith("draft-state-run-ci: ")));
  }
});

Deno.test("findFailedCiChecks - gate is returned when the run's jobs cannot be read (Issue #5966)", async () => {
  const found = await scan("reject", []);
  assert(found !== null);
  assertEquals(found.checkName, "gate");
});

const url = (run: number, job: number) =>
  `https://github.com/org/repo/actions/runs/${run}/job/${job}`;
const babysitPr = {
  state: "OPEN",
  number: 1,
  title: "fix",
  author: { login: "fleet" },
  headRefName: "feature",
  headRefOid: "abc",
  baseRefName: "main",
  isCrossRepository: false,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
};
const draftRollup = [
  {
    name: "gate",
    status: "COMPLETED",
    conclusion: "FAILURE",
    detailsUrl: url(DRAFT_RUN, GATE_JOB),
  },
  ...SKIPPED_NAMES.map((name, i) => ({
    name,
    status: "COMPLETED",
    conclusion: "SKIPPED",
    detailsUrl: url(DRAFT_RUN, 1000 + i),
  })),
];
const readyJob = (name: string, conclusion: string, status = "COMPLETED") => ({
  name: `${name} / ${name}`,
  status,
  conclusion,
  detailsUrl: url(49488704772, 2000 + name.length),
});

Deno.test("reason - draft-state gate failure is not failed CI while the ready run is in progress or green (Issue #5966)", () => {
  const running = [
    ...draftRollup,
    readyJob("semgrep", "", "IN_PROGRESS"),
    readyJob("gate", "", "IN_PROGRESS"),
  ];
  assertEquals(reason({ ...babysitPr, statusCheckRollup: running }), null);
  const green = [
    ...draftRollup,
    readyJob("semgrep", "SUCCESS"),
    { ...readyJob("gate", "SUCCESS"), name: "gate" },
  ];
  assertEquals(reason({ ...babysitPr, statusCheckRollup: green }), null);
});

Deno.test("reason - a real failure is still failed CI (Issue #5966)", () => {
  assertEquals(
    reason({
      ...babysitPr,
      statusCheckRollup: [...draftRollup, readyJob("semgrep", "FAILURE")],
    }),
    "failed CI",
  );
  assertEquals(
    reason({
      ...babysitPr,
      statusCheckRollup: [...draftRollup, { state: "FAILURE" }],
    }),
    "failed CI",
  );
});

// The babysitter judges the same run with the same `needs:` evidence the CI-fix
// scan reads from the clone, so both lanes agree (Issue #5966).
const rollupOf = (jobs: { name: string; conclusion: string | null }[]) =>
  jobs.map((j, i) => ({
    name: j.name,
    status: "COMPLETED",
    conclusion: (j.conclusion ?? "").toUpperCase(),
    detailsUrl: url(DRAFT_RUN, i === 0 ? GATE_JOB : 3000 + i),
  }));

async function babysitterReason(
  jobs: { name: string; conclusion: string | null }[],
  ciYml: string,
  withClone: boolean,
) {
  const workDir = await Deno.makeTempDir({ prefix: "babysit-5966-" });
  try {
    if (withClone) {
      const checkout = repoCheckoutPath(workDir, REPO);
      await Deno.mkdir(`${checkout}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(`${checkout}/.github/workflows/q.yml`, ciYml);
    }
    const jobNeeds = await readJobNeedsFromClone(
      workDir,
      REPO,
      recordingLogger([]),
    );
    return reason(
      { ...babysitPr, statusCheckRollup: rollupOf(jobs) },
      jobNeeds,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

const AGGREGATOR_YML = `name: Quality
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  ci-required:
    if: always()
    needs: [build]
    runs-on: ubuntu-latest
    steps:
      - run: echo agg
`;

Deno.test("CI-fix and babysitter agree: a non-gate aggregator whose needs were skipped is not failed CI (Issue #5966)", async () => {
  const jobs = [
    { name: "ci-required", conclusion: "failure" },
    { name: "build", conclusion: "skipped" },
  ];
  const skips: string[] = [];
  assertEquals(
    await scan(jobs, skips, true, AGGREGATOR_YML, "ci-required"),
    null,
  );
  assert(skips.some((s) => s.startsWith("draft-state-run-ci: ")));
  assertEquals(await babysitterReason(jobs, AGGREGATOR_YML, true), null);

  // No clone: neither lane knows the aggregator's needs, so both keep it.
  const found = await scan(jobs, [], false, AGGREGATOR_YML, "ci-required");
  assertEquals(found?.checkName, "ci-required");
  assertEquals(
    await babysitterReason(jobs, AGGREGATOR_YML, false),
    "failed CI",
  );

  // Positive control: the need ran, so both lanes see a real failure.
  const ran = [
    { name: "ci-required", conclusion: "failure" },
    { name: "build", conclusion: "success" },
  ];
  assertEquals(
    (await scan(ran, [], true, AGGREGATOR_YML, "ci-required"))?.checkName,
    "ci-required",
  );
  assertEquals(await babysitterReason(ran, AGGREGATOR_YML, true), "failed CI");
});

Deno.test("CI-fix and babysitter agree: a gate whose needs were skipped beside an unrelated success (Issue #5966)", async () => {
  // gate needs semgrep, gitleaks and markdown-lint; checkov is not one of them.
  const jobs = draftRunJobs.map((j) =>
    j.name === "checkov" ? { ...j, conclusion: "success" } : j
  );
  assertEquals(await scan(jobs, [], true), null);
  assertEquals(await babysitterReason(jobs, CI_YML, true), null);

  // No clone: the unrelated success keeps the gate failure in both lanes.
  assertEquals((await scan(jobs, [], false))?.checkName, "gate");
  assertEquals(await babysitterReason(jobs, CI_YML, false), "failed CI");
});

Deno.test("findFailedCiChecks - a gate failure past the first jobs page is returned without a clone (Issue #5966)", async () => {
  const skipped = Array.from({ length: 100 }, (_, i) => ({
    name: `job-${i}`,
    conclusion: "skipped",
  }));
  const later = [
    { name: "checkov", conclusion: "success" },
    { name: "gate", conclusion: "failure" },
  ];
  const found = await scan([...skipped, ...later], [], false);
  assertEquals(found?.checkName, "gate");

  // Positive control: every job on both pages was skipped, so it is dropped.
  const skips: string[] = [];
  const allSkipped = [
    ...skipped,
    { name: "checkov", conclusion: "skipped" },
    { name: "gate", conclusion: "failure" },
  ];
  assertEquals(await scan(allSkipped, skips, false), null);
  assert(skips.some((s) => s.startsWith("draft-state-run-ci: ")));
});
