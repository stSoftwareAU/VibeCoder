/**
 * Tests for unattended_workflow_scanner.ts — the audit's unattended and
 * least-privilege CI/CD judgement (Issue #6567).
 *
 * Each refusal is paired with the same fixture with only the probed value made
 * legal. In-memory fixtures only.
 */

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  type ScanUnattendedOptions,
  scanUnattendedWorkflows,
  sharedCredentialPaths,
  UNATTENDED_FINDING_PREFIX,
  unattendedFindingId,
  unattendedItemId,
} from "../lib/unattended_workflow_scanner.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

function wf(
  path: string,
  rawText: string,
  kind: WorkflowFile["kind"] = "workflow",
): WorkflowFile {
  let parsed: unknown = null;
  try {
    parsed = parseYaml(rawText);
  } catch {
    parsed = null;
  }
  return { path, rawText, parsed, kind };
}

const flow = (name: string, yaml: string) =>
  wf(`.github/workflows/${name}.yml`, yaml);
const action = (name: string, yaml: string) =>
  wf(`.github/actions/${name}/action.yml`, yaml, "composite-action");

function scan(
  files: readonly WorkflowFile[],
  opts: Partial<ScanUnattendedOptions> = {},
) {
  return scanUnattendedWorkflows(files, { wholeRepository: true, ...opts });
}

/** `capability path job,job` for every finding. */
function summary(files: readonly WorkflowFile[]): string[] {
  return scan(files).findings.map((f) =>
    `${f.findingId} ${f.items.map((i) => i.job ?? "-").join(",")}`
  );
}

/** A one-job workflow; `on` is the inline trigger value. */
function one(
  on: string,
  steps: string,
  extra = "",
  top = "permissions:\n  contents: read",
): string {
  return `on: ${on}
${top}
jobs:
  build:
    runs-on: ubuntu-latest
${extra}    steps:
${steps}
`;
}

const NPM_PUBLISH = "      - run: npm publish";

// ---------------------------------------------------------------- basics

Deno.test("unattended - no files yields an empty result", () => {
  assertEquals(scan([]), {
    findings: [],
    unchecked: [],
    undecidedTriggers: [],
    undecidedApprovals: [],
  });
});

Deno.test("unattended - unparseable or jobless files are unchecked, never findings", () => {
  const result = scan([
    flow("bad", "on: [workflow_dispatch\n"),
    flow("nojobs", "on: workflow_dispatch\n"),
    action("bad", ": : :\n- ["),
    action("node", "runs:\n  using: node20\n  main: index.js\n"),
  ]);
  assertEquals(result.findings, []);
  assertEquals(result.unchecked, [
    ".github/actions/bad/action.yml",
    ".github/workflows/bad.yml",
    ".github/workflows/nojobs.yml",
  ]);
});

Deno.test("unattended - odd shapes never throw", () => {
  const result = scan([
    flow(
      "odd",
      "on: workflow_dispatch\nenv: 3\npermissions: []\njobs:\n  a: 1\n  b:\n    steps: [1, null, {uses: 4, run: [x]}]\n",
    ),
    action("odd", "runs:\n  steps: nope\n"),
  ]);
  assertEquals(result.findings, []);
});

Deno.test("unattended - ids", () => {
  const path = ".github/workflows/quality.yml";
  assertEquals(UNATTENDED_FINDING_PREFIX, "BP-UNATTENDED-");
  assertEquals(
    unattendedFindingId("RIGHTS", path),
    "BP-UNATTENDED-RIGHTS-workflows-quality-yml",
  );
  assertEquals(
    unattendedItemId(path, "RIGHTS", { job: "Unit Tests" }),
    "BP-UNATTENDED-RIGHTS-workflows-quality-yml-unit-tests",
  );
  assertEquals(
    unattendedItemId(path, "TRIGGER", {}),
    "BP-UNATTENDED-TRIGGER-workflows-quality-yml-workflow",
  );
});

Deno.test("unattended - clean scheduled, push, pull_request and release workflows", () => {
  for (
    const on of [
      "{schedule: [{cron: '1 1 * * *'}]}",
      "{push: {branches: [main]}}",
      "pull_request",
      "{release: {types: [published]}}",
    ]
  ) {
    assertEquals(summary([flow("ci", one(on, NPM_PUBLISH))]), [], on);
  }
});

// ---------------------------------------------------------------- TRIGGER

const DEPLOY = flow("ship", one("workflow_dispatch", NPM_PUBLISH));

Deno.test("trigger - a routine manual-only deploy is a finding", () => {
  const [finding, ...rest] = scan([DEPLOY]).findings;
  assertEquals(rest, []);
  assertEquals(finding?.findingId, "BP-UNATTENDED-TRIGGER-workflows-ship-yml");
  assertEquals(finding?.severity, "medium");
  assertEquals(finding?.lines, 1);
  assertEquals(finding?.items, [{
    capability: "TRIGGER",
    line: 1,
    detail: "the workflow starts only by hand (`workflow_dispatch`) yet does " +
      "routine work: deploy signature: npm publish",
  }]);
  assert(finding?.suggestedFix.includes("keep `workflow_dispatch`"));
});

Deno.test("trigger - not judged from a partial file set", () => {
  assertEquals(scan([DEPLOY], { wholeRepository: false }).findings, []);
});

Deno.test("trigger - an unknown purpose is not a finding", () => {
  assertEquals(
    summary([flow("x", one("workflow_dispatch", "      - run: echo hi"))]),
    [],
  );
});

Deno.test("trigger - adding a schedule clears it", () => {
  const yaml = one(
    "{workflow_dispatch: , schedule: [{cron: '1 1 * * *'}]}",
    NPM_PUBLISH,
  );
  assertEquals(summary([flow("ship", yaml)]), []);
});

Deno.test("trigger - optional manual recovery is left alone", () => {
  const rescue = `name: PWA Rescue
on:
  workflow_dispatch:
jobs:
  redeploy:
    runs-on: ubuntu-latest
    steps:
      - run: wrangler deploy
`;
  assertEquals(summary([flow("pwa", rescue)]), []);
  assertEquals(
    summary([flow("pwa", rescue.replace("PWA Rescue", "PWA Deploy"))]),
    ["BP-UNATTENDED-TRIGGER-workflows-pwa-yml -"],
  );
});

Deno.test("trigger - an extra manual route beside automation is optional", () => {
  assertEquals(
    summary([DEPLOY, flow("auto", one("push", NPM_PUBLISH))]),
    [],
  );
  assertEquals(
    summary([DEPLOY, flow("auto", one("push", "      - run: cargo publish"))]),
    ["BP-UNATTENDED-TRIGGER-workflows-ship-yml -"],
  );
});

Deno.test("trigger - a pull request proposal is routine work", () => {
  for (
    const step of [
      "      - uses: peter-evans/create-pull-request@v1",
      "      - run: gh pr create --fill",
    ]
  ) {
    const [finding] =
      scan([flow("u", one("workflow_dispatch", step))]).findings;
    assert(finding?.items[0]?.detail.endsWith("pull request proposal"), step);
  }
});

Deno.test("trigger - a deploy outside the classifier still counts", () => {
  const [finding] = scan([
    flow("d", one("workflow_dispatch", "      - run: kubectl apply -f k8s")),
  ]).findings;
  assert(finding?.items[0]?.detail.endsWith("routine work: deploy job"));
});

Deno.test("trigger - follows local reusable workflows and composite actions", () => {
  const caller = flow(
    "go",
    "on: workflow_dispatch\njobs:\n  call:\n    uses: ./.github/workflows/lib.yml\n",
  );
  const called = (step: string) => [
    flow("lib", one("workflow_call", "      - uses: ./.github/actions/do")),
    action(
      "do",
      `runs:\n  using: composite\n  steps:\n    - uses: ./.github/actions/do\n    - shell: bash\n      run: ${step}\n`,
    ),
  ];
  assertEquals(summary([caller, ...called("npm publish")]), [
    "BP-UNATTENDED-TRIGGER-workflows-go-yml -",
  ]);
  assertEquals(summary([caller, ...called("echo hi")]), []);
});

Deno.test("trigger - follows `uses: ./` into the root composite action", () => {
  const caller = flow("go", one("workflow_dispatch", "      - uses: ./"));
  for (const path of ["action.yml", "action.yaml"]) {
    const root = wf(
      path,
      "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: npm publish\n",
      "composite-action",
    );
    assertEquals(summary([caller, root]), [
      "BP-UNATTENDED-TRIGGER-workflows-go-yml -",
    ], path);
  }
});

const SHIP = ".github/workflows/ship.yml";
const SHIP_TRIGGER = ["BP-UNATTENDED-TRIGGER-workflows-ship-yml -"];
const SCHEDULE = "{schedule: [{cron: '0 0 * * *'}]}";

/** A scheduled workflow running `command`, beside a manual-only `ship.yml`. */
const chained = (command: string, on = SCHEDULE) => [
  flow("nightly", one(on, `      - run: |\n          ${command}`)),
  flow("ship", `name: Ship it\n${one("workflow_dispatch", NPM_PUBLISH)}`),
];

Deno.test("trigger - a workflow that automation dispatches is not manual-only (Issue #6567)", () => {
  for (
    const command of [
      "gh workflow run ship.yml",
      "gh workflow run --ref main -f tag=v1 ship.yml",
      'gh workflow run "Ship it" --repo "$GITHUB_REPOSITORY"',
      "gh -R ${{ github.repository }} workflow run .github/workflows/ship.yml",
      'url="$(gh workflow run ship.yml)"',
      "x=$(gh workflow run ship.yml)",
      'bash -c "gh workflow run ship.yml"',
      "gh api repos/${{ github.repository }}/actions/workflows/ship.yml/dispatches -f ref=main",
      'curl -X POST "$API/repos/o/r/actions/workflows/ship.yml/dispatches"',
    ]
  ) {
    assertEquals(summary(chained(command)), [], command);
    assertEquals(scan(chained(command)).undecidedTriggers, [], command);
  }
});

Deno.test("trigger - a dispatch that does not run leaves the manual route (Issue #6567)", () => {
  for (
    const command of [
      "# gh workflow run ship.yml",
      "echo gh workflow run ship.yml",
      'echo "gh workflow run ship.yml"',
      "gh workflow run other.yml",
      "gh workflow view ship.yml",
    ]
  ) {
    assertEquals(summary(chained(command)), SHIP_TRIGGER, command);
  }
  // Only automation counts: a second manual workflow dispatching it does not.
  assertEquals(
    summary(chained("gh workflow run ship.yml", "workflow_dispatch")),
    SHIP_TRIGGER,
  );
});

Deno.test("trigger - dispatch chains and local files are followed (Issue #6567)", () => {
  const through = [
    flow("nightly", one("push", "      - uses: ./.github/actions/go")),
    action(
      "go",
      "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: gh workflow run middle.yml\n",
    ),
    flow(
      "middle",
      one("workflow_dispatch", "      - run: gh workflow run ship.yml"),
    ),
    flow("ship", one("workflow_dispatch", NPM_PUBLISH)),
  ];
  assertEquals(summary(through), []);
  // The dispatched work also makes a second manual route to it optional.
  assertEquals(
    summary([
      ...through,
      flow("again", one("workflow_dispatch", NPM_PUBLISH)),
    ]),
    [],
  );
});

Deno.test("trigger - an unnamed dispatch target is undecided (Issue #6567)", () => {
  const steps = [
    'run: gh workflow run "$TARGET"',
    "run: gh workflow run ${{ inputs.workflow }}",
    "run: gh workflow run 12345",
    "run: gh api repos/o/r/actions/workflows/$ID/dispatches",
    "uses: benc-uk/workflow-dispatch@v1",
    "uses: actions/github-script@v7\n        with:\n          script: await github.rest.actions.createWorkflowDispatch(args)",
  ];
  for (const step of steps) {
    const result = scan([
      flow("nightly", one(SCHEDULE, `      - ${step}`)),
      flow("ship", one("workflow_dispatch", NPM_PUBLISH)),
    ]);
    assertEquals(result.findings, [], step);
    assertEquals(result.undecidedTriggers, [SHIP], step);
  }
});

Deno.test("trigger - workflow_call plus workflow_dispatch is left to callers", () => {
  assertEquals(
    summary([
      flow("lib", one("[workflow_call, workflow_dispatch]", NPM_PUBLISH)),
    ]),
    [],
  );
});

// ---------------------------------------------------------------- APPROVAL

Deno.test("approval - a manual-approval step in an automated workflow", () => {
  const yaml = (uses: string, on = "push") =>
    flow("ship", one(on, `      - uses: ${uses}`));
  const uses = "TrStringer/Manual-Approval@v1";
  const [finding] = scan([yaml(uses)]).findings;
  assertEquals(finding?.findingId, "BP-UNATTENDED-APPROVAL-workflows-ship-yml");
  assertEquals(finding?.items[0]?.job, "build");
  assertEquals(
    finding?.items[0]?.detail,
    "job `build` waits for a manual approval (`trstringer/manual-approval`)",
  );
  assertEquals(finding?.items[0]?.line, 5);
  assertEquals(summary([yaml("actions/cache@v4")]), []);
  assertEquals(summary([yaml(uses, "workflow_call")]).length, 1);
  assertEquals(summary([yaml(uses, "workflow_dispatch")]), []);
  assertEquals(
    summary([flow("rollback", one("push", `      - uses: ${uses}`))]),
    [],
  );
});

/** `nightly.yml` running `command`, beside a `ship.yml` that needs approval. */
const gatedChain = (command: string, on = "workflow_dispatch") => [
  flow("nightly", one(SCHEDULE, `      - run: ${command}`)),
  flow(
    "ship",
    one(on, `      - uses: trstringer/manual-approval@v1\n${NPM_PUBLISH}`),
  ),
];

const SHIP_APPROVAL = "BP-UNATTENDED-APPROVAL-workflows-ship-yml build";

Deno.test("approval - a dispatched workflow is automated (Issue #6567)", () => {
  assertEquals(summary(gatedChain("gh workflow run ship.yml")), [
    SHIP_APPROVAL,
  ]);
  // With no dispatcher it is a manual route: only the trigger rule speaks.
  assertEquals(summary(gatedChain("echo gh workflow run ship.yml")), [
    ...SHIP_TRIGGER,
  ]);
  // Only the whole repository can show the dispatcher.
  const alone = scan(gatedChain("gh workflow run ship.yml"), {
    wholeRepository: false,
  });
  assertEquals(alone.findings, []);
});

Deno.test("approval - an unnamed dispatch leaves the verdict undecided (Issue #6567)", () => {
  const unnamed = scan(gatedChain('gh workflow run "$TARGET"'));
  assertEquals(unnamed.findings, []);
  assertEquals(unnamed.undecidedApprovals, [SHIP]);
  assertEquals(unnamed.undecidedTriggers, [SHIP]);
  // A named target, or no approval step, leaves nothing undecided.
  assertEquals(
    scan(gatedChain("gh workflow run ship.yml")).undecidedApprovals,
    [],
  );
  assertEquals(
    scan(chained('gh workflow run "$TARGET"')).undecidedApprovals,
    [],
  );
});

// ---------------------------------------------------------------- RIGHTS

const CHECKOUT = `      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - run: make`;

/** A job declaring `contents: write` over the given steps. */
const rights = (steps = CHECKOUT, extra = "") =>
  flow(
    "q",
    one("push", steps, `    permissions:\n      contents: write\n${extra}`),
  );

Deno.test("rights - an unusable write scope is a finding", () => {
  const [finding] = scan([rights()]).findings;
  assertEquals(finding?.findingId, "BP-UNATTENDED-RIGHTS-workflows-q-yml");
  assertEquals(
    finding?.items[0]?.detail,
    "job `build` holds write scopes no step can use: `contents` (declared " +
      "on the job)",
  );
});

Deno.test("rights - narrow permissions are clean", () => {
  const yaml = one(
    "push",
    CHECKOUT,
    "    permissions:\n      contents: read\n",
  );
  assertEquals(summary([flow("q", yaml)]), []);
});

Deno.test("rights - every allowed action keeps the scope unusable", () => {
  const steps = [
    "actions/cache@v4",
    "actions/cache/restore@v4",
    "actions/cache/save@v4",
    "actions/setup-node@v4",
    "actions/upload-artifact@v4",
    "actions/download-artifact@v4",
    "denoland/setup-deno@v2",
    "dtolnay/rust-toolchain@stable",
    "Swatinem/rust-cache@v2",
  ].map((u) => `      - uses: ${u}`).join("\n");
  assertEquals(summary([rights(steps)]).length, 1);
});

Deno.test("rights - anything that could redeem the token is undecidable", () => {
  const probes: [string, string?][] = [
    ["      - uses: third-party/thing@v1"],
    ["      - uses: ./.github/actions/x"],
    ["      - uses: actions/checkout@v4"],
    [`${CHECKOUT}\n      - run: echo \${{ github.token }}`],
    [`${CHECKOUT}\n      - run: echo \${{ github['token'] }}`],
    [`${CHECKOUT}\n      - run: echo \${{ Secrets.github_token }}`],
    [`${CHECKOUT}\n      - run: echo \${{ secrets['GITHUB_TOKEN'] }}`],
    [`${CHECKOUT}\n      - run: echo \${{ secrets[matrix.name] }}`],
    [`${CHECKOUT}\n      - run: echo \${{ toJSON( secrets ) }}`],
    [`${CHECKOUT}\n      - run: echo \${{ toJSON(github) }}`],
    [CHECKOUT, "    env:\n      GH_TOKEN: ${{ github.token }}\n"],
  ];
  for (const [steps, extra] of probes) {
    assertEquals(
      summary([rights(steps, extra)]),
      [],
      `${steps} ${extra ?? ""}`,
    );
  }
  assertEquals(
    summary([rights(CHECKOUT.replace("false", '"false"'))]).length,
    1,
  );
  const env = "permissions:\n  contents: write\nenv:\n  T: ${{ github.token }}";
  assertEquals(summary([flow("q", one("push", CHECKOUT, "", env))]), []);
});

Deno.test("rights - id-token, write-all, missing block and reusable calls are skipped", () => {
  const perms = (top: string) =>
    summary([flow("q", one("push", CHECKOUT, "", top))]);
  assertEquals(perms("permissions:\n  id-token: write"), []);
  assertEquals(perms("permissions: write-all"), []);
  assertEquals(perms("name: q"), []);
  assertEquals(perms("permissions:\n  contents: write").length, 1);
  assertEquals(
    summary([
      flow(
        "q",
        "on: push\npermissions:\n  contents: write\njobs:\n  c:\n    uses: o/r/.github/workflows/x.yml@v1\n",
      ),
    ]),
    [],
  );
});

const TWO_JOBS = flow(
  "q",
  `on: push
permissions:
  contents: write
  packages: write
jobs:
  b:
    runs-on: x
    steps:
      - run: make
  a:
    runs-on: x
    permissions:
      issues: write
    steps:
      - run: make
`,
);

Deno.test("rights - two jobs make one finding with two items", () => {
  const { findings } = scan([TWO_JOBS]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]?.items.map((i) => [i.job, i.line, i.detail]), [
    [
      "b",
      6,
      "job `b` holds write scopes no step can use: `contents`, `packages` " +
      "(inherited from the workflow)",
    ],
    [
      "a",
      10,
      "job `a` holds write scopes no step can use: `issues` (declared on " +
      "the job)",
    ],
  ]);
});

// ---------------------------------------------------------------- SEPARATION

const MIXED = (run: string, extra: string) =>
  flow(
    "rel",
    one("push", `      - run: ${run}\n      - run: npm publish`, extra),
  );
const WRITE = "    permissions:\n      id-token: write\n";

Deno.test("separation - tests and publishing in one job with authority", () => {
  const [finding] = scan([MIXED("npm test", WRITE)]).findings;
  assertEquals(
    finding?.findingId,
    "BP-UNATTENDED-SEPARATION-workflows-rel-yml",
  );
  assertEquals(
    finding?.items[0]?.detail,
    "job `build` runs repository tests (npm test) and publishes or deploys " +
      "while holding `id-token: write`",
  );
  assertEquals(summary([MIXED("make", WRITE)]), []);
  assertEquals(summary([MIXED("npm test", "")]), []);
  assertEquals(
    summary([
      MIXED("cargo test", "    env:\n      K: ${{ secrets.NPM_TOKEN }}\n"),
    ]).length,
    1,
  );
  assertEquals(
    summary([MIXED("pytest", "    permissions: write-all\n")]).length,
    1,
  );
});

Deno.test("separation - a dry-run publish is not publishing", () => {
  const job = (publish: string) =>
    flow(
      "rel",
      one(
        "push",
        `      - run: deno test\n      - run: ${publish}`,
        "    env:\n      K: ${{ secrets.NPM_TOKEN }}\n",
      ),
    );
  const found = (publish: string) =>
    scan([job(publish)]).findings.filter((f) => f.capability === "SEPARATION")
      .length;
  assertEquals(found("deno publish --dry-run"), 0);
  assertEquals(found("cargo publish --dry-run"), 0);
  assertEquals(found("npm publish --dry-run=client"), 0);
  assertEquals(found("deno publish"), 1);
  assertEquals(found("npm publish --dry-run=false"), 1);
  assertEquals(found("npm publish --dry-run=none"), 1);
});

Deno.test("trigger - a manual-only dry-run publish is not routine work", () => {
  const ship = (run: string) =>
    flow("ship", one("workflow_dispatch", `      - run: ${run}`));
  assertEquals(summary([ship("npm publish --dry-run")]), []);
  assertEquals(summary([ship("npm publish")]), [
    "BP-UNATTENDED-TRIGGER-workflows-ship-yml -",
  ]);
});

Deno.test("separation - a production environment alone is not publishing", () => {
  const yaml = one(
    "push",
    "      - run: deno test",
    `${WRITE}    environment: production\n`,
  );
  assertEquals(summary([flow("rel", yaml)]), []);
});

Deno.test("separation and rights stay separate findings", () => {
  const file = flow(
    "m",
    `on: push
jobs:
  idle:
    runs-on: x
    permissions:
      contents: write
    steps:
      - run: make
  ship:
    runs-on: x
    permissions:
      contents: write
    steps:
      - run: npm test
      - run: npm publish
      - uses: third-party/x@v1
`,
  );
  assertEquals(summary([file]), [
    "BP-UNATTENDED-RIGHTS-workflows-m-yml idle",
    "BP-UNATTENDED-SEPARATION-workflows-m-yml ship",
  ]);
  const ids = scan([file]).findings.map((f) => f.findingId);
  assertEquals(
    scan([file], { knownOpenFindingIds: [ids[0]!] }).findings.map((f) =>
      f.findingId
    ),
    [ids[1]],
  );
  assertEquals(
    scan([file], { suppressedIds: [`${ids[1]}-ship`] }).findings.map((f) =>
      f.findingId
    ),
    [ids[0]],
  );
});

Deno.test("unattended - deterministic and independent of file order", () => {
  const files = [
    TWO_JOBS,
    flow("ship", one("workflow_dispatch", "      - run: cargo publish")),
    MIXED("npm test", WRITE),
  ];
  const first = scan(files);
  assertEquals(scan(files), first);
  assertEquals(scan([...files].reverse()), first);
  assertEquals(first.findings.length, 3);
});

// ---------------------------------------------------------------- CREDENTIALS

const credDetails = (files: readonly WorkflowFile[]) =>
  scan(files).findings.filter((f) => f.capability === "CREDENTIALS").flatMap(
    (f) => f.items.map((i) => i.detail),
  );

const app = (withBlock: string) =>
  flow(
    "app",
    one(
      "push",
      `      - uses: actions/create-github-app-token@v2\n        with:\n${withBlock}`,
    ),
  );
const REPOS = "          repositories: x\n";
const PERM = "          permission-contents: read\n";
const OWNER = "          owner: o\n";

Deno.test("credentials - app token breadth", () => {
  assertEquals(credDetails([app(OWNER + REPOS + PERM)]), []);
  assertEquals(credDetails([app(PERM)]), []);
  assertEquals(credDetails([app(OWNER + PERM)]), [
    "job `build` mints a GitHub App token with `owner` and no `repositories` " +
    "(every repository of the installation)",
  ]);
  assertEquals(
    credDetails([app(OWNER + "          repositories: ''\n" + PERM)]).length,
    1,
  );
  assertEquals(credDetails([app(OWNER + REPOS)]), [
    "job `build` mints a GitHub App token with no `permission-*` input (it " +
    "inherits every permission the App holds)",
  ]);
});

const fallback = (expr: string) =>
  flow(
    "f",
    one(
      "push",
      `      - run: make\n        env:\n          T: \${{ ${expr} }}`,
    ),
  );

Deno.test("credentials - privileged fallback", () => {
  assertEquals(
    credDetails([fallback("secrets.ACTIONS_PUSH || secrets.GITHUB_TOKEN")]),
    [],
  );
  assertEquals(
    credDetails([fallback("secrets.GITHUB_TOKEN || secrets.ACTIONS_PUSH")]),
    [
      "job `build` falls back to the stored secret `ACTIONS_PUSH` when an " +
      "earlier credential is empty",
    ],
  );
  assertEquals(
    credDetails([fallback("github.token || secrets.MY_PAT")]).length,
    1,
  );
  assertEquals(
    credDetails([
      fallback("steps.app.outputs.token || inputs.x || secrets.PUSH_KEY"),
    ]).length,
    1,
  );
  for (
    const legal of [
      "inputs.token || secrets.MY_PAT",
      "github.token || secrets.REGION",
      "github.token || vars.MY_PAT",
      "x && github.token || secrets.MY_PAT",
      "format('a || {0}', github.token) == 'secrets.MY_PAT'",
    ]
  ) {
    assertEquals(credDetails([fallback(legal)]), [], legal);
  }
});

Deno.test("credentials - hostile long expression is judged the same", () => {
  const many = "inputs.a || ".repeat(20000);
  assertEquals(
    credDetails([fallback(`github.token || ${many}secrets.MY_PAT`)]).length,
    1,
  );
  assertEquals(credDetails([fallback(`${many}secrets.MY_PAT`)]), []);
  const gh = `      - run: "gh${" ".repeat(20000)}pr${" ".repeat(20000)}x"`;
  assertEquals(summary([flow("g", one("workflow_dispatch", gh))]), []);
});

Deno.test("credentials - composite action steps", () => {
  const composite = (expr: string) =>
    action(
      "push",
      `runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo \${{ ${expr} }}\n`,
    );
  const [finding] =
    scan([composite("github.token || secrets.MY_PAT")]).findings;
  assertEquals(
    finding?.findingId,
    "BP-UNATTENDED-CREDENTIALS-actions-push-action-yml",
  );
  assertEquals(finding?.items[0]?.job, undefined);
  assertEquals(
    finding?.items[0]?.detail,
    "the composite action falls back to the stored secret `MY_PAT` when an " +
      "earlier credential is empty",
  );
  assertEquals(scan([composite("github.token")]).findings, []);
});

Deno.test("credentials - secrets: inherit", () => {
  const call = (secrets: string) =>
    flow(
      "c",
      `on: push\njobs:\n  c:\n    uses: o/r/.github/workflows/x.yml@v1\n${secrets}`,
    );
  // Prompt check #24 files this; a native finding would be a second ticket.
  assertEquals(credDetails([call("    secrets: inherit\n")]), []);
  assertEquals(
    credDetails([call("    secrets:\n      a: ${{ secrets.A }}\n")]),
    [],
  );
});

Deno.test("credentials - stored secret in workflow-level env", () => {
  const env = (value: string) =>
    flow("e", one("push", "      - run: make", "", `env:\n  T: ${value}`));
  const [finding] = scan([env("${{ secrets.NPM_TOKEN }}")]).findings;
  assertEquals(finding?.items, [{
    capability: "CREDENTIALS",
    line: 2,
    detail: "the workflow-level `env` hands `NPM_TOKEN` to every job",
  }]);
  assertEquals(credDetails([env("${{ secrets.GITHUB_TOKEN }}")]), []);
  assertEquals(credDetails([env("plain")]), []);
});

Deno.test("sharedCredentialPaths - only an expression reading ACTIONS_PUSH", () => {
  const using = (name: string, value: string) =>
    flow(name, one("push", "      - run: make", "", `env:\n  T: ${value}`));
  assertEquals(
    sharedCredentialPaths([
      using("z", "${{ steps.app.outputs.token || secrets.ACTIONS_PUSH }}"),
      using("a", "${{secrets.ACTIONS_PUSH}}"),
      using("app", "${{ secrets.ACTIONS_PUSH_APP_ID }}"),
      using("key", "${{ secrets.ACTIONS_PUSH_APP_PRIVATE_KEY }}"),
      using("prose", "secrets.ACTIONS_PUSH"),
      using("other", "${{ vars.ACTIONS_PUSH }}"),
      flow("comment", "# ${{ secrets.ACTIONS_PUSH }}\non: push\njobs: {}\n"),
      flow("broken", "on: [\n${{ secrets.ACTIONS_PUSH }}"),
    ]),
    [".github/workflows/a.yml", ".github/workflows/z.yml"],
  );
});

// ------------------------------------------- text that only names a command

const block = (...lines: string[]) =>
  `      - run: |\n${lines.map((l) => `          ${l}`).join("\n")}`;
const uses = (ref: string, inputs = "") =>
  `      - uses: ${ref}${inputs && `\n        with:\n          ${inputs}`}`;
const manual = (steps: string) =>
  summary([flow("m", one("workflow_dispatch", steps))]);
const AWS = uses("aws-actions/configure-aws-credentials@v4", "aws-region: x");
const BUILD = "docker/build-push-action@v6";

Deno.test("trigger - read-only, commented and echoed commands are not work", () => {
  const pairs: [string, string][] = [
    [block("gh release list"), block("gh release create v1")],
    [uses(BUILD, "push: false"), uses(BUILD, "push: true")],
    [uses(BUILD, "tags: x"), uses(BUILD, "push: true")],
    [
      `${AWS}\n${block("aws s3 ls")}`,
      `${AWS}\n${block("aws s3 sync . s3://b")}`,
    ],
    [block("# gh pr create is done elsewhere"), block("gh pr create --fill")],
    [block('echo "run gh pr create"'), block('url="$(gh pr create --fill)"')],
    [block("printf '%s' npm publish"), block("true && npm publish")],
    [block("# npm publish"), block("npm publish # release")],
    [block("ls # npm publish"), block("ls; npm publish")],
    [block('note="then npm publish"'), block('npm publish --tag "next"')],
  ];
  for (const [quiet, work] of pairs) {
    assertEquals(manual(quiet), [], quiet);
    assertEquals(
      manual(work),
      ["BP-UNATTENDED-TRIGGER-workflows-m-yml -"],
      work,
    );
  }
});

Deno.test("trigger - a commented command in an automated sibling covers nothing", () => {
  assertEquals(
    summary([DEPLOY, flow("auto", one("push", block("# npm publish")))]),
    ["BP-UNATTENDED-TRIGGER-workflows-ship-yml -"],
  );
});

const SECRET_ENV = "    env:\n      K: ${{ secrets.NPM_TOKEN }}\n";

Deno.test("separation - a commented test command is not a test run", () => {
  const job = (line: string) =>
    flow(
      "rel",
      one("push", `${block(line)}\n      - run: npm publish`, SECRET_ENV),
    );
  assertEquals(summary([job("# cargo test")]), []);
  assertEquals(summary([job("cargo test")]).length, 1);
});

// ------------------------------------------------ presence is not the value

const PRESENCE = [
  "secrets.X != ''",
  "'' == secrets.X",
  "secrets.X == secrets.Y",
  "!secrets.X",
  "secrets.X && 'yes' || 'no'",
];
const VALUE = [
  "secrets.X",
  "secrets.X || ''",
  "inputs.on && secrets.X",
  "format('Bearer {0}', secrets.X)",
  "secrets.X != '' && secrets.X || ''",
  "secrets['X']",
  "toJSON( secrets )",
];
const HOSTILE: [string, number][] = [
  [`secrets.${"A".repeat(100000)}!`, 1],
  [`secrets.X${" ".repeat(100000)}x`, 1],
  [`!${" ".repeat(100000)}x`, 0],
  [`toJSON(${" ".repeat(100000)}x`, 0],
  [`secrets${" ".repeat(100000)}x`, 0],
];

const envDetails = (expr: string) =>
  credDetails([
    flow(
      "e",
      one("push", "      - run: make", "", `env:\n  T: "\${{ ${expr} }}"`),
    ),
  ]);

Deno.test("credentials - workflow env passes a value, not a presence test", () => {
  for (const expr of PRESENCE) assertEquals(envDetails(expr), [], expr);
  for (const expr of VALUE) assertEquals(envDetails(expr).length, 1, expr);
  for (const [expr, count] of HOSTILE) {
    assertEquals(envDetails(expr).length, count, expr.slice(0, 20));
  }
});

Deno.test("separation - a presence test holds no secret", () => {
  const job = (expr: string) =>
    flow(
      "rel",
      one(
        "push",
        "      - run: npm test\n      - run: npm publish",
        `    env:\n      HAS: "\${{ ${expr} }}"\n`,
      ),
    );
  assertEquals(summary([job("secrets.X != ''")]), []);
  assertEquals(summary([job("secrets.X")]).length, 1);
});
