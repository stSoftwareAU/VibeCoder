/**
 * Tests for workflow_applied_settings.ts (Issue #6567). The gh stub answers by
 * endpoint and throws on an unexpected one. Response shapes are trimmed from
 * read-only `gh api` calls against stSoftwareAU/VibeCoder:
 *   - `actions/workflows?per_page=100`, `environments/production`,
 *     `rules/branches/main`, and the repository's `allow_auto_merge`.
 * The `required_reviewers` rule and the `disabled_*` states could not be
 * observed there; they follow GitHub's REST documentation.
 */

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { compareAppliedSettings } from "../lib/workflow_applied_settings.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

const REPO = "owner/repo";
const ENV = `repos/${REPO}/environments/production`;
const LIST = `repos/${REPO}/actions/workflows?per_page=100`;
const RULES = `repos/${REPO}/rules/branches/main?per_page=100`;
const REPOSITORY = `repos/${REPO}`;

function wf(name: string, yaml: string): WorkflowFile {
  return {
    path: `.github/workflows/${name}`,
    rawText: yaml,
    parsed: parseYaml(yaml),
    kind: "workflow",
  };
}

const job = (on: string, body: string) =>
  `on: ${on}\njobs:\n  ship:\n    runs-on: ubuntu-latest\n${body}` +
  "    steps:\n      - run: echo hi\n";

const deploy = (environment: string, on = "push") =>
  wf("deploy.yml", job(on, `    environment: ${environment}\n`));

const applied = (state: string, path = ".github/workflows/deploy.yml") =>
  JSON.stringify({
    total_count: 1,
    workflows: [{ id: 1, name: "Deploy", path, state }],
  });

const environment = (rules: unknown[]) =>
  JSON.stringify({
    id: 31550250566,
    name: "production",
    can_admins_bypass: true,
    protection_rules: rules,
    deployment_branch_policy: null,
  });

const BRANCH_RULE = { id: 1, node_id: "GA_x", type: "branch_policy" };
const WAIT_RULE = {
  id: 2,
  node_id: "GA_y",
  type: "wait_timer",
  wait_timer: 30,
};
const reviewers = (list: unknown[]) => ({
  id: 3,
  node_id: "GA_z",
  type: "required_reviewers",
  prevent_self_review: false,
  reviewers: list,
});
const REVIEWER = { type: "User", reviewer: { login: "octocat", id: 1 } };

const rules = (...contexts: string[]) =>
  JSON.stringify([
    { type: "deletion", ruleset_source_type: "Repository", ruleset_id: 1 },
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: contexts.map((context) => ({ context })),
      },
      ruleset_source_type: "Repository",
      ruleset_id: 1,
    },
  ]);

async function compare(
  files: WorkflowFile[],
  answers: Record<string, string | Error>,
  partialRead = false,
) {
  const calls: string[] = [];
  const failures: Array<[string, string]> = [];
  const gh = (args: string[]): Promise<string> => {
    // Only a plain `api <endpoint>` GET is ever allowed.
    assertEquals(args.length, 2);
    assertEquals(args[0], "api");
    const endpoint = args[1]!;
    assert(!endpoint.includes("secrets"), endpoint);
    calls.push(endpoint);
    const answer = answers[endpoint];
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected call ${endpoint}`));
    }
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  };
  const differences = await compareAppliedSettings(REPO, files, gh, {
    defaultBranch: "main",
    partialRead,
    onLookupFailure: (what, reason) => failures.push([what, reason]),
  });
  return { differences, failures, calls };
}

function assertFailure(
  result: Awaited<ReturnType<typeof compare>>,
  what: string,
  reason: string,
) {
  assertEquals(result.differences, []);
  assertEquals(result.failures.map((f) => f[0]), [what]);
  assert(result.failures[0]![1].includes(reason), result.failures[0]![1]);
}

Deno.test("compareAppliedSettings - no workflows makes no calls", async () => {
  const action: WorkflowFile = {
    path: ".github/actions/m/action.yml",
    rawText: "",
    parsed: { runs: { steps: [{ run: "gh pr merge 1 --auto" }] } },
    kind: "composite-action",
  };
  for (const files of [[], [action]]) {
    const result = await compare(files, {});
    assertEquals(result.calls, []);
    assertEquals(result.differences, []);
    assertEquals(result.failures, []);
  }
});

// --- Environment --------------------------------------------------------

const active = { [LIST]: applied("active") };

Deno.test("compareAppliedSettings - required reviewers stop an automated job", async () => {
  const result = await compare([deploy("production")], {
    ...active,
    [ENV]: environment([BRANCH_RULE, reviewers([REVIEWER])]),
  });
  assertEquals(result.differences, [{
    setting: "environment:production",
    detail: "the `production` Environment has required reviewers, so the " +
      "automated job `ship` in `.github/workflows/deploy.yml` waits for a person",
  }]);
  assertEquals(result.failures, []);
});

Deno.test("compareAppliedSettings - branch policy, wait timer and empty reviewers are not differences", async () => {
  const result = await compare([deploy("production")], {
    ...active,
    [ENV]: environment([BRANCH_RULE, WAIT_RULE, reviewers([])]),
  });
  assertEquals(result.differences, []);
  assertEquals(result.failures, []);
});

Deno.test("compareAppliedSettings - each Environment is read once, ignoring case", async () => {
  const files = [
    deploy("production"),
    wf(
      "other.yml",
      job("workflow_call", "    environment:\n      name: Production\n"),
    ),
  ];
  const result = await compare(files, {
    ...active,
    [ENV]: environment([reviewers([REVIEWER])]),
  });
  assertEquals(result.differences.length, 2);
});

Deno.test("compareAppliedSettings - expression, manual-only and recovery jobs need no read", async () => {
  const expression = await compare(
    [deploy("${{ inputs.target }}")],
    active,
  );
  assertEquals(expression.calls, [LIST]);
  const manual = await compare(
    [deploy("production", "workflow_dispatch")],
    { [RULES]: rules() },
  );
  assertEquals(manual.calls, [RULES]);
  const recovery = wf(
    "rollback.yml",
    "name: Rollback\n" +
      job("workflow_call", "    environment: production\n"),
  );
  const result = await compare([recovery], {});
  assertEquals(result.calls, []);
  assertEquals(result.differences, []);
});

Deno.test("compareAppliedSettings - a missing Environment is not a difference", async () => {
  const result = await compare([deploy("production")], {
    ...active,
    [ENV]: new Error("gh: Not Found (HTTP 404)"),
  });
  assertEquals(result.differences, []);
  assertEquals(result.failures, []);
});

Deno.test("compareAppliedSettings - an unreadable or malformed Environment is unknown", async () => {
  const cases: Array<[string | Error, string]> = [
    [new Error("gh: HTTP 403: Forbidden"), "HTTP 403"],
    ['"nonsense"', "malformed"],
    ['{"protection_rules":{}}', "protection_rules"],
    ['{"protection_rules":[{"type":"required_reviewers"}]}', "reviewers"],
  ];
  for (const [answer, reason] of cases) {
    const result = await compare([deploy("production")], {
      ...active,
      [ENV]: answer,
    });
    assertFailure(result, "environments/production", reason);
  }
});

// --- Automation ---------------------------------------------------------

const plain = wf("deploy.yml", job("push", ""));

Deno.test("compareAppliedSettings - a disabled automated workflow is a difference", async () => {
  for (
    const state of [
      "disabled_manually",
      "disabled_inactivity",
      "disabled_fork",
    ]
  ) {
    const result = await compare([plain], { [LIST]: applied(state) });
    assertEquals(result.differences.length, 1);
    assert(result.differences[0]!.detail.includes(state));
    assert(
      result.differences[0]!.detail.includes(".github/workflows/deploy.yml"),
    );
  }
  const clean = await compare([plain], { [LIST]: applied("active") });
  assertEquals(clean.differences, []);
  assertEquals(clean.failures, []);
});

Deno.test("compareAppliedSettings - an unreadable, malformed or truncated workflow list is unknown", async () => {
  const record = { path: plain.path, state: "disabled_manually" };
  const cases: Array<[string | Error, string]> = [
    [new Error("gh: HTTP 403: Forbidden"), "HTTP 403"],
    ["[]", "malformed"],
    [JSON.stringify({ workflows: [record] }), "total_count"],
    ['{"total_count":1}', "workflows"],
    [
      JSON.stringify({ total_count: 1, workflows: [{ path: plain.path }] }),
      "state",
    ],
    [JSON.stringify({ total_count: 101, workflows: [record] }), "101"],
  ];
  for (const [answer, reason] of cases) {
    const result = await compare([plain], { [LIST]: answer });
    assertFailure(result, "actions/workflows", reason);
  }
});

// --- Branch rules -------------------------------------------------------

const manual = wf("manual.yml", job("workflow_dispatch", ""));
const named = (name: string, on: string) =>
  wf("named.yml", job(on, `    name: ${name}\n`));

Deno.test("compareAppliedSettings - a required check only a manual workflow reports", async () => {
  const result = await compare([manual], { [RULES]: rules("ship", "other") });
  assertEquals(result.differences.length, 1);
  assertEquals(result.differences[0]!.setting, "required-check:ship");
  assert(result.differences[0]!.detail.includes(manual.path));
  const clean = await compare([manual], { [RULES]: rules("other") });
  assertEquals(clean.differences, []);
  assertEquals(clean.failures, []);
});

Deno.test("compareAppliedSettings - the job name is the check name, and an automated job covers it", async () => {
  const byName = await compare([named("Gate", "workflow_dispatch")], {
    [RULES]: rules("Gate"),
  });
  assertEquals(byName.differences.map((d) => d.setting), [
    "required-check:Gate",
  ]);
  const covered = await compare(
    [manual, wf("ci.yml", job("pull_request", ""))],
    {
      [RULES]: rules("ship"),
      [LIST]: applied("active"),
    },
  );
  assertEquals(covered.differences, []);
});

Deno.test("compareAppliedSettings - unreadable or malformed branch rules are unknown", async () => {
  const cases: Array<[string | Error, string]> = [
    [new Error("gh: HTTP 403: Forbidden"), "HTTP 403"],
    ['{"message":"x"}', "not a list"],
    ['[{"type":"required_status_checks"}]', "required_status_checks"],
  ];
  for (const [answer, reason] of cases) {
    const result = await compare([manual], { [RULES]: answer });
    assertFailure(result, "rules/branches/main", reason);
  }
});

Deno.test("compareAppliedSettings - a full page of branch rules is unknown", async () => {
  const page = (size: number) =>
    JSON.stringify([
      ...JSON.parse(rules("ship")),
      ...Array.from({ length: size - 2 }, () => ({ type: "deletion" })),
    ]);
  const full = await compare([manual], { [RULES]: page(100) });
  assertFailure(full, "rules/branches/main", "only the first 100 were read");
  // One short of a page is the whole list.
  const short = await compare([manual], { [RULES]: page(99) });
  assertEquals(short.failures, []);
  assertEquals(short.differences.map((d) => d.setting), [
    "required-check:ship",
  ]);
});

// --- Dispatch chains ----------------------------------------------------

const SHIP = ".github/workflows/ship.yml";

/** A manual-only `ship.yml` deploying to `production`, and a dispatcher. */
const dispatchChain = (command: string) => [
  wf(
    "nightly.yml",
    "on: push\njobs:\n  start:\n    runs-on: ubuntu-latest\n    steps:\n" +
      `      - run: ${command}\n`,
  ),
  wf(
    "ship.yml",
    job("workflow_dispatch", "    environment: production\n"),
  ),
];

const chainAnswers = {
  [ENV]: environment([reviewers([REVIEWER])]),
  [LIST]: applied("disabled_manually", SHIP),
  [RULES]: rules("ship"),
};

Deno.test("compareAppliedSettings - a dispatched workflow counts as automated (Issue #6567)", async () => {
  const dispatched = await compare(
    dispatchChain("gh workflow run ship.yml"),
    chainAnswers,
  );
  assertEquals(dispatched.differences.map((d) => d.setting), [
    "environment:production",
    `workflow:${SHIP}`,
  ]);
  assert(dispatched.differences[1]!.detail.includes("dispatched by"));
  assertEquals(dispatched.failures, []);
  // A dispatched job's check is not manual-only, so no rule is read.
  assert(!dispatched.calls.includes(RULES));

  const alone = await compare(
    dispatchChain("echo gh workflow run ship.yml"),
    { ...chainAnswers, [LIST]: applied("active") },
  );
  assertEquals(alone.differences.map((d) => d.setting), [
    "required-check:ship",
  ]);
});

Deno.test("compareAppliedSettings - an unseen dispatch is not judged (Issue #6567)", async () => {
  const cases: Array<[string, boolean]> = [
    ['gh workflow run "$TARGET"', false],
    ["echo nothing", true],
  ];
  for (const [command, partialRead] of cases) {
    const result = await compare(
      dispatchChain(command),
      chainAnswers,
      partialRead,
    );
    assertEquals(result.differences, [], command);
    assertEquals(result.failures.map((f) => f[0]), [
      "environments/production",
      "actions/workflows",
      "rules/branches/main",
    ], command);
    for (const [, reason] of result.failures) {
      assert(reason.includes("not judged"), reason);
    }
  }
});

// --- Auto-merge ---------------------------------------------------------

const merger = (script: string, on = "workflow_call") =>
  wf(
    "merge.yml",
    `on: ${on}\njobs:\n  m:\n    steps:\n      - run: |\n` +
      script.split("\n").map((l) => `          ${l}\n`).join(""),
  );
const repository = (allow?: unknown) =>
  JSON.stringify({ full_name: REPO, allow_auto_merge: allow });

Deno.test("compareAppliedSettings - auto-merge used but not allowed", async () => {
  for (
    const script of [
      'gh pr merge "$PR" --auto --squash',
      "gh  pr merge 1 \\\n  --squash \\\n  --auto",
    ]
  ) {
    const result = await compare([merger(script)], {
      [REPOSITORY]: repository(false),
    });
    assertEquals(result.differences.map((d) => d.setting), [
      "allow_auto_merge",
    ]);
    const clean = await compare([merger(script)], {
      [REPOSITORY]: repository(true),
    });
    assertEquals(clean.differences, []);
    assertEquals(clean.failures, []);
  }
});

Deno.test("compareAppliedSettings - no auto-merge command needs no repository read", async () => {
  for (
    const script of [
      "gh pr merge 1 --squash\necho --auto",
      "gh pr merge 1 --disable-auto",
      "# gh pr merge 1 --auto",
    ]
  ) {
    const result = await compare([merger(script)], {});
    assertEquals(result.calls, []);
  }
});

Deno.test("compareAppliedSettings - an unknown auto-merge setting is reported", async () => {
  const cases: Array<[string | Error, string]> = [
    [repository(undefined), "allow_auto_merge"],
    [repository("false"), "allow_auto_merge"],
    [new Error("gh: HTTP 403: Forbidden"), "HTTP 403"],
  ];
  for (const [answer, reason] of cases) {
    const result = await compare([merger("gh pr merge 1 --auto")], {
      [REPOSITORY]: answer,
    });
    assertFailure(result, "repos (allow_auto_merge)", reason);
  }
});

Deno.test("compareAppliedSettings - one failed read never stops the others; output is sorted", async () => {
  const files = [
    deploy("production"),
    merger("gh pr merge 1 --auto", "push"),
    manual,
  ];
  const result = await compare(files, {
    [ENV]: environment([reviewers([REVIEWER])]),
    [LIST]: new Error("boom"),
    [RULES]: rules("ship"),
    [REPOSITORY]: repository(false),
  });
  assertEquals(result.failures, [["actions/workflows", "boom"]]);
  assertEquals(result.differences.map((d) => d.setting), [
    "allow_auto_merge",
    "environment:production",
  ]);
});
