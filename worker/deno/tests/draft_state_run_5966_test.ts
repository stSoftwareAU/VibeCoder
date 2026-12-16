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

function ghStub(runJobs: RunJobs): (args: string[]) => Promise<string> {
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
        JSON.stringify({ run_id: DRAFT_RUN, name: "gate", steps: [{}] }),
      );
    }
    if (key.includes(`actions/runs/${DRAFT_RUN}/jobs`)) {
      if (runJobs === "reject") return Promise.reject(new Error("read failed"));
      return Promise.resolve(
        JSON.stringify({ total_count: runJobs.length, jobs: runJobs }),
      );
    }
    if (key.includes("check-runs")) {
      return Promise.resolve(JSON.stringify([{
        id: GATE_JOB,
        name: "gate",
        status: "completed",
        conclusion: "failure",
      }]));
    }
    return Promise.resolve("[]");
  };
}

async function scan(runJobs: RunJobs, skips: string[], withClone = true) {
  const workDir = await Deno.makeTempDir({ prefix: "ci-5966-" });
  try {
    if (withClone) {
      const checkout = repoCheckoutPath(workDir, REPO);
      await Deno.mkdir(`${checkout}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(`${checkout}/.github/workflows/q.yml`, CI_YML);
    }
    const result = await findFailedCiChecks({
      githubUser: "testbot",
      repos: [REPO],
      logger: recordingLogger(skips),
      isRepoAllowed: () => true,
      isAuthorisedCommenter: () => true,
      ghCommandFn: ghStub(runJobs),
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
