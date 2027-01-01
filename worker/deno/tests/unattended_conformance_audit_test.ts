/**
 * Tests for lib/unattended_conformance_audit.ts — the weekly unattended and
 * least-privilege CI/CD judgement of a default branch (Issue #6567).
 *
 * A stateful fake `gh` serves real YAML through the contents API and holds the
 * issues, so the real readers, scanner, reconciler and settings comparison run
 * end to end.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  runUnattendedConformance,
  type UnattendedConformanceOptions,
} from "../lib/unattended_conformance_audit.ts";
import {
  _resetSuppressionAuthorAllowlist,
  setSuppressionAuthorAllowlist,
} from "../lib/suppression_comments.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

const REPO = "owner/repo";
const FLEET = "vibe-bot";
const BASE = `repos/${REPO}`;
const WORKFLOWS = `${BASE}/contents/.github/workflows`;

const CI = ".github/workflows/ci.yml";
const RELEASE = ".github/workflows/release.yml";
const RIGHTS_CI = "BP-UNATTENDED-RIGHTS-workflows-ci-yml";
const CREDS_RELEASE = "BP-UNATTENDED-CREDENTIALS-workflows-release-yml";
const TRIGGER_LINT = "BP-UNATTENDED-TRIGGER-workflows-lint-yml";

const checkout = [
  "      - uses: actions/checkout@v4",
  "        with:",
  "          persist-credentials: false",
];

const ciYml = (scope: string) =>
  [
    "on:",
    "  push:",
    "  pull_request:",
    "  schedule:",
    "    - cron: '0 1 * * 1'",
    "  workflow_dispatch:",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    `      contents: ${scope}`,
    "    steps:",
    ...checkout,
    "      - run: deno test",
    "",
  ].join("\n");

const releaseYml = (env: boolean) =>
  [
    "on:",
    "  release:",
    "    types: [published]",
    "permissions:",
    "  contents: read",
    ...(env ? ["env:", "  TOKEN: ${{ secrets.NPM_TOKEN }}"] : []),
    "jobs:",
    "  publish:",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      contents: write",
    "    steps:",
    "      - run: gh release upload v1 out.tgz",
    "        env:",
    "          GH_TOKEN: ${{ github.token }}",
    "",
  ].join("\n");

const lintYml = [
  "on: workflow_dispatch",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  lint:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: cargo test",
  "",
].join("\n");

const dirty = () => ({
  "ci.yml": ciYml("write"),
  "release.yml": releaseYml(true),
});

interface FakeIssue {
  number: number;
  body: string;
  author: string;
  state: "open" | "closed";
  comments: { author: string; body: string }[];
}

interface FakePr {
  number: number;
  author: string;
  files: string[];
}

interface World {
  files: Record<string, string>;
  issues: FakeIssue[];
  prs: FakePr[];
  /** Exact `api` endpoint answers; an Error rejects. */
  api: Record<string, string | Error>;
  failIssueList?: boolean;
  failPrList?: boolean;
}

const marked = (number: number, id: string, author = FLEET): FakeIssue => ({
  number,
  author,
  body: `<!-- finding-id: ${id} -->\n\nDetails.`,
  state: "open",
  comments: [],
});

function makeWorld(over: Partial<World> = {}): World {
  return { files: dirty(), issues: [], prs: [], api: {}, ...over };
}

function fakeGh(world: World) {
  const calls: string[][] = [];
  const writes: string[][] = [];
  const answer = (args: string[]): string => {
    const [group, verb] = args;
    if (group === "api") {
      const endpoint = args[1]!;
      const canned = world.api[endpoint];
      if (canned instanceof Error) throw canned;
      if (canned !== undefined) return canned;
      if (endpoint === WORKFLOWS) {
        return JSON.stringify(
          Object.keys(world.files).map((name) => ({ type: "file", name })),
        );
      }
      if (endpoint.startsWith(`${WORKFLOWS}/`)) {
        return world.files[endpoint.slice(WORKFLOWS.length + 1)]!;
      }
      if (endpoint === `${BASE}/contents/.github/actions`) {
        throw new Error("HTTP 404: Not Found");
      }
      if (endpoint === `${BASE}/actions/workflows?per_page=100`) {
        return JSON.stringify({ total_count: 0, workflows: [] });
      }
      if (endpoint === `${BASE}/rules/branches/main?per_page=100`) return "[]";
    }
    if (group === "issue" && verb === "list") {
      if (world.failIssueList) throw new Error("HTTP 502 on issue list");
      return JSON.stringify(
        world.issues.filter((i) => i.state === "open").map((i) => ({
          number: i.number,
          body: i.body,
          author: { login: i.author },
        })),
      );
    }
    if (group === "issue" && verb === "view") {
      const issue = world.issues.find((i) => i.number === Number(args[2]))!;
      return JSON.stringify({
        comments: issue.comments.map((c) => ({
          author: { login: c.author },
          body: c.body,
        })),
      });
    }
    if (group === "issue" && verb === "close") {
      writes.push(args);
      const issue = world.issues.find((i) => i.number === Number(args[2]))!;
      issue.state = "closed";
      return "";
    }
    if (group === "pr" && verb === "list") {
      if (world.failPrList) throw new Error("HTTP 502 on pr list");
      return JSON.stringify(world.prs.map((pr) => ({
        number: pr.number,
        body: "",
        author: { login: pr.author },
        isCrossRepository: false,
        files: pr.files.map((path) => ({ path })),
      })));
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    try {
      return Promise.resolve(answer(args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { gh, calls, writes };
}

/** One audit run over the world; filing adds an issue to it. */
async function audit(
  world: World,
  over: Partial<UnattendedConformanceOptions> = {},
) {
  const fake = fakeGh(world);
  const creates: string[] = [];
  const logs: string[] = [];
  const result = await runUnattendedConformance({
    repo: REPO,
    ghCommandFn: fake.gh,
    localFiles: [],
    seenIds: new Set<string>(),
    getDefaultBranch: () => Promise.resolve({ ok: true, value: "main" }),
    dedupAuthors: { fleetAuthors: [FLEET] },
    log: (m) => logs.push(m),
    fileFinding: (finding) => {
      const number = 100 + world.issues.length;
      world.issues.push(marked(number, finding.findingId));
      creates.push(finding.findingId);
      return Promise.resolve({ number, findingId: finding.findingId });
    },
    ...over,
  });
  return { result, creates, logs, closes: fake.writes, calls: fake.calls };
}

const checks = (r: { skipped: { check: string }[] }) =>
  r.skipped.map((s) => s.check);

Deno.test("conformance - files once, stays quiet, then closes the fixed finding", async () => {
  const world = makeWorld();

  const first = await audit(world);
  assertEquals(first.creates, [CREDS_RELEASE, RIGHTS_CI]);
  assertEquals(first.result.filed.map((f) => f.findingId), first.creates);
  assertEquals(first.result.skipped, []);

  const second = await audit(world);
  assertEquals([second.creates, second.closes], [[], []]);
  assertEquals(second.result.skipped, []);

  world.files = { "ci.yml": ciYml("read"), "release.yml": releaseYml(true) };
  const third = await audit(world);
  assertEquals(third.creates, []);
  assertEquals(third.result.closed, [101]);
  assertEquals(third.closes.length, 1);

  const fourth = await audit(world);
  assertEquals([fourth.creates, fourth.closes], [[], []]);
});

Deno.test("conformance - an already seen id is not filed", async () => {
  const run = await audit(makeWorld(), { seenIds: new Set([RIGHTS_CI]) });
  assertEquals(run.creates, [CREDS_RELEASE]);
});

Deno.test("conformance - a compliant repository is left alone", async () => {
  const run = await audit(makeWorld({
    files: { "ci.yml": ciYml("read"), "release.yml": releaseYml(false) },
  }));
  assertEquals([run.creates, run.closes, run.result.skipped], [[], [], []]);
});

Deno.test("conformance - a manual recovery workflow is not a finding", async () => {
  const run = await audit(makeWorld({
    files: {
      "ci.yml": ciYml("read"),
      "rollback.yml": lintYml.replace("cargo test", "kubectl apply -f ."),
    },
  }));
  assertEquals([run.creates, run.result.skipped], [[], []]);
});

Deno.test("conformance - a repository with no workflows is data only", async () => {
  const world = makeWorld({
    issues: [marked(1, RIGHTS_CI)],
    api: { [WORKFLOWS]: new Error("HTTP 404: Not Found") },
  });
  const run = await audit(world);

  assertEquals(run.result, {
    filed: [],
    closed: [],
    deferred: [],
    differences: [],
    sharedCredentialPaths: [],
    skipped: [],
  });
  assertEquals([run.creates, run.closes], [[], []]);
  assert(run.logs.some((l) => l.includes("data-only")), run.logs.join());
  assert(!run.calls.some((c) => c[0] === "issue"));
});

const ACTIONS = `${BASE}/contents/.github/actions`;
const oneAction: Record<string, string> = {
  [ACTIONS]: JSON.stringify([{ type: "dir", name: "setup" }]),
  [`${ACTIONS}/setup`]: JSON.stringify([{ type: "file", name: "action.yml" }]),
  [`${ACTIONS}/setup/action.yml`]: "runs:\n  using: composite\n  steps: []\n",
};

Deno.test("conformance - a missing workflow listing closes no workflow finding", async () => {
  const world = makeWorld({
    issues: [
      marked(1, RIGHTS_CI),
      marked(2, "BP-UNATTENDED-CREDENTIALS-actions-gone-action-yml"),
    ],
    api: { ...oneAction, [WORKFLOWS]: new Error("HTTP 404: Not Found") },
  });
  const run = await audit(world);

  // The actions were read, so the vanished action's finding is resolved.
  assertEquals(run.result.closed, [2]);
});

Deno.test("conformance - no action read closes no action finding", async () => {
  const run = await audit(makeWorld({
    files: { "ci.yml": ciYml("read") },
    issues: [
      marked(1, "BP-UNATTENDED-CREDENTIALS-actions-setup-action-yml"),
      marked(2, "BP-UNATTENDED-CREDENTIALS-tools-lint-action-yml"),
    ],
  }));

  // An unreferenced action outside .github is closed.
  assertEquals(run.result.closed, [2]);
});

Deno.test("conformance - a partial read closes no finding of an action outside .github", async () => {
  const id = "BP-UNATTENDED-CREDENTIALS-tools-lint-action-yml";
  const caller = lintYml.replace("workflow_dispatch", "push").replace(
    "run: cargo test",
    "uses: ./tools/lint",
  );
  const run = async (callerYml: string) =>
    (await audit(makeWorld({
      files: { "ci.yml": ciYml("read"), "lint.yml": callerYml },
      issues: [marked(2, id)],
    }))).result.closed;

  assertEquals(await run(`${caller}on: [`), []);
  // Everything parses and nothing uses it: resolved.
  assertEquals(
    await run(caller.replace("uses: ./tools/lint", "run: cargo test")),
    [2],
  );
});

Deno.test("conformance - an empty listing beside a checkout with workflows is a skip", async () => {
  const api = { [WORKFLOWS]: new Error("HTTP 404: Not Found") };
  const differs = await audit(makeWorld({ api }), {
    localFiles: [local(ciYml("read"))],
  });
  assertEquals(differs.result.skipped, [{
    check: "unattended CI/CD conformance",
    reason: "GitHub listed no workflows or actions on the default branch, " +
      "but the checkout has some",
  }]);
  assert(!differs.logs.some((l) => l.includes("data-only")));

  const dataOnly = await audit(makeWorld({ api }));
  assertEquals(dataOnly.result.skipped, []);
  assert(dataOnly.logs.some((l) => l.includes("data-only")));
});

const ship = { "ci.yml": ciYml("read"), "ship.yml": lintYml };
const automatedLint = lintYml.replace("workflow_dispatch", "push");

Deno.test("conformance - a workflow with an unreadable name defers triggers and is named", async () => {
  const run = await audit(makeWorld({
    files: { ...ship, "Release build.yml": automatedLint },
    issues: [marked(1, TRIGGER_LINT)],
  }));

  assertEquals([run.creates, run.closes], [[], []]);
  assertEquals(checks(run.result), [
    "unattended conformance of `.github/workflows/Release build.yml`",
  ]);
  assertStringIncludes(run.result.skipped[0]!.reason, "read safely");

  // With a legal name the same automation is seen and excuses `ship.yml`.
  const legal = await audit(makeWorld({
    files: { ...ship, "release-build.yml": automatedLint },
  }));
  assertEquals([legal.creates, legal.result.skipped], [[], []]);
});

Deno.test("conformance - only unreadable names is not a data-only repository", async () => {
  const run = await audit(makeWorld({
    files: { "Release build.yml": automatedLint },
    issues: [marked(1, RIGHTS_CI)],
  }));

  assertEquals([run.creates, run.closes], [[], []]);
  assertEquals(checks(run.result), [
    "unattended conformance of `.github/workflows/Release build.yml`",
  ]);
  assert(!run.logs.some((l) => l.includes("data-only")), run.logs.join());
});

Deno.test("conformance - a manual-only workflow is filed as a trigger finding", async () => {
  const run = await audit(makeWorld({
    files: { "ci.yml": ciYml("read"), "lint.yml": lintYml },
  }));
  assertEquals(run.creates, [TRIGGER_LINT]);
});

Deno.test("conformance - an unnamed dispatch keeps a trigger ticket, a named one closes it", async () => {
  const run = async (target: string) => {
    const nightly = automatedLint.replace(
      "cargo test",
      `gh workflow run ${target}`,
    );
    return await audit(makeWorld({
      files: { "nightly.yml": nightly, "lint.yml": lintYml },
      issues: [marked(1, TRIGGER_LINT)],
    }));
  };

  const unnamed = await run('"$TARGET"');
  assertEquals([unnamed.creates, unnamed.closes], [[], []]);
  assertEquals(checks(unnamed.result), [
    "unattended conformance of `.github/workflows/lint.yml`",
  ]);
  assertStringIncludes(unnamed.result.skipped[0]!.reason, "does not name");

  const named = await run("lint.yml");
  assertEquals(named.result.closed, [1]);
  assertEquals([named.creates, named.result.skipped], [[], []]);
});

const APPROVAL_SHIP = "BP-UNATTENDED-APPROVAL-workflows-lint-yml";

/** `lint.yml` waits for a person; `nightly.yml` runs `command`. */
const gatedDispatch = (command: string, extra: Record<string, string> = {}) =>
  makeWorld({
    files: {
      "nightly.yml": automatedLint.replace("cargo test", command),
      "lint.yml": lintYml.replace(
        "run: cargo test",
        "uses: trstringer/manual-approval@v1",
      ),
      ...extra,
    },
    issues: [marked(1, APPROVAL_SHIP)],
  });

Deno.test("conformance - an unseen dispatch keeps an approval ticket", async () => {
  const unnamed = await audit(gatedDispatch('gh workflow run "$TARGET"'));
  assertEquals([unnamed.creates, unnamed.closes], [[], []]);
  assertStringIncludes(
    unnamed.result.skipped.map((s) => s.reason).join(),
    "manual-approval finding is neither filed nor closed",
  );

  // The dispatcher may be in the file that could not be read.
  const partial = await audit(
    gatedDispatch("echo hi", { "x.yml": "on: [" }),
  );
  assertEquals(partial.closes, []);

  // Everything read and nothing dispatches it: resolved.
  const alone = await audit(gatedDispatch("echo hi"));
  assertEquals(alone.result.closed, [1]);
});

Deno.test("conformance - a partial read judges no manual-only required check", async () => {
  const rules = JSON.stringify([{
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "lint" }] },
  }]);
  const run = async (extra: Record<string, string>) =>
    (await audit(makeWorld({
      files: { "ci.yml": ciYml("read"), "lint.yml": lintYml, ...extra },
      api: { [`${BASE}/rules/branches/main?per_page=100`]: rules },
    }))).result;

  const partial = await run({ "x.yml": "on: [" });
  assertEquals(partial.differences, []);
  assert(checks(partial).includes("rules/branches/main"));

  const whole = await run({});
  assertEquals(whole.differences.map((d) => d.setting), [
    "required-check:lint",
  ]);
});

Deno.test("conformance - an unreadable sibling makes triggers undecidable", async () => {
  const world = makeWorld({
    files: { "ci.yml": ciYml("write"), "lint.yml": lintYml, "x.yml": "on: [" },
    issues: [
      marked(1, TRIGGER_LINT),
      marked(2, "BP-UNATTENDED-RIGHTS-workflows-x-yml"),
    ],
  });
  const run = await audit(world);

  assertEquals(run.creates, [RIGHTS_CI]);
  assertEquals(run.closes, []);
  assertEquals(checks(run.result), [
    "unattended conformance of `.github/workflows/x.yml`",
  ]);
  assertStringIncludes(run.result.skipped[0]!.reason, "could not be read");
});

Deno.test("conformance - a failed remote read writes nothing and says why", async () => {
  const world = makeWorld({
    issues: [marked(1, RIGHTS_CI)],
    api: { [WORKFLOWS]: new Error("HTTP 502: Bad Gateway") },
  });
  const run = await audit(world);

  assertEquals(checks(run.result), ["unattended CI/CD conformance"]);
  assertStringIncludes(run.result.skipped[0]!.reason, "HTTP 502");
  assertEquals([run.creates, run.closes], [[], []]);
});

Deno.test("conformance - an unreadable issue list files nothing", async () => {
  const run = await audit(makeWorld({
    failIssueList: true,
    files: { ...dirty(), ...gated() },
    api: { [ENVIRONMENT]: reviewed },
  }));

  assertEquals([run.creates, run.closes], [[], []]);
  assertEquals(checks(run.result), ["finding reconciliation"]);
  assertStringIncludes(run.result.skipped[0]!.reason, "HTTP 502");
  // The later stages still run.
  assertEquals(run.result.differences.map((d) => d.setting), [
    "environment:production",
  ]);
});

Deno.test("conformance - an unreadable PR list files nothing", async () => {
  const run = await audit(makeWorld({ failPrList: true }));

  assertEquals(run.creates, []);
  assertEquals(checks(run.result), ["open pull requests"]);
  assertStringIncludes(run.result.skipped[0]!.reason, "HTTP 502");
});

Deno.test("conformance - an open fleet PR defers the finding, an outsider's does not", async () => {
  const run = await audit(makeWorld({
    prs: [
      { number: 7, author: FLEET, files: [CI] },
      { number: 8, author: "mallory", files: [RELEASE] },
    ],
  }));

  assertEquals(run.creates, [CREDS_RELEASE]);
  assertEquals(run.result.deferred, [{ findingId: RIGHTS_CI, pr: 7 }]);
});

Deno.test("conformance - a finding that cannot be filed is reported", async () => {
  for (
    const fileFinding of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error("boom")),
    ]
  ) {
    const run = await audit(makeWorld(), { fileFinding });
    assertEquals(run.result.filed, []);
    assertEquals(checks(run.result), [
      `finding ${CREDS_RELEASE}`,
      `finding ${RIGHTS_CI}`,
    ]);
    assertStringIncludes(run.result.skipped[0]!.reason, "could not be filed");
  }
});

Deno.test("conformance - a failed close names the issue", async () => {
  const world = makeWorld({
    files: { "ci.yml": ciYml("read") },
    issues: [marked(9, RIGHTS_CI)],
  });
  const fake = fakeGh(world);
  const run = await audit(world, {
    ghCommandFn: (args) =>
      args[1] === "close"
        ? Promise.reject(new Error("HTTP 403 on close"))
        : fake.gh(args),
  });

  assertEquals(run.result.closed, []);
  assertEquals(checks(run.result), ["finding reconciliation #9"]);
});

const WAIVER =
  `  # best-practice-ignore: ${RIGHTS_CI} — author=nigel expires=2099-12-31 ok`;
const waived = () => ciYml("write").replace("  test:", `${WAIVER}\n  test:`);

const local = (
  rawText: string,
  lineAuthors?: Record<number, string>,
): WorkflowFile => ({
  path: CI,
  rawText,
  parsed: parseYaml(rawText),
  kind: "workflow",
  ...(lineAuthors ? { lineAuthors } : {}),
});

Deno.test("conformance - an unverifiable waiver is neither filed nor closed", async () => {
  for (const issues of [[], [marked(3, RIGHTS_CI)]]) {
    const run = await audit(makeWorld({
      files: { "ci.yml": waived() },
      issues: [...issues],
    }));

    assertEquals([run.creates, run.closes], [[], []]);
    assertEquals(checks(run.result), [`unattended conformance of \`${CI}\``]);
    assertStringIncludes(
      run.result.skipped[0]!.reason,
      "could not be verified",
    );
  }
});

Deno.test("conformance - a verified local waiver suppresses", async () => {
  setSuppressionAuthorAllowlist(["nigel"]);
  try {
    const text = waived();
    const line = text.split("\n").indexOf(WAIVER) + 1;
    const run = await audit(makeWorld({ files: { "ci.yml": text } }), {
      // Only trailing newlines differ from the default branch.
      localFiles: [local(`${text}\n\n`, { [line]: "nigel" })],
    });
    assertEquals([run.creates, run.result.skipped], [[], []]);

    // A checkout that differs proves nothing about the default branch.
    const stale = await audit(makeWorld({ files: { "ci.yml": text } }), {
      localFiles: [local(`${text}# other\n`, { [line]: "nigel" })],
    });
    assertEquals(stale.creates, []);
    assertEquals(stale.result.skipped.length, 1);
  } finally {
    _resetSuppressionAuthorAllowlist();
  }
});

const gated = () => ({
  "deploy.yml": [
    "on: push",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  ship:",
    "    runs-on: ubuntu-latest",
    "    environment: production",
    "    steps:",
    "      - run: echo hi",
    "",
  ].join("\n"),
});
const ENVIRONMENT = `${BASE}/environments/production`;
const reviewed = JSON.stringify({
  protection_rules: [{
    type: "required_reviewers",
    reviewers: [{ type: "User" }],
  }],
  deployment_branch_policy: null,
});

Deno.test("conformance - a 403 on an Environment is skipped, not judged", async () => {
  const run = await audit(makeWorld({
    files: gated(),
    api: { [ENVIRONMENT]: new Error("HTTP 403: Forbidden") },
  }));

  assertEquals([run.creates, run.result.differences], [[], []]);
  assertEquals(checks(run.result), ["environments/production"]);
});

Deno.test("conformance - applied differences are reported, never filed", async () => {
  const run = await audit(makeWorld({
    files: gated(),
    api: { [ENVIRONMENT]: reviewed },
  }));

  assertEquals(run.result.differences.map((d) => d.setting), [
    "environment:production",
  ]);
  assertEquals([run.creates, run.result.skipped], [[], []]);
});

Deno.test("conformance - an unresolved default branch skips applied settings", async () => {
  for (
    const getDefaultBranch of [
      () => Promise.resolve({ ok: false as const, error: new Error("nope") }),
      () => Promise.reject(new Error("nope")),
    ]
  ) {
    const run = await audit(makeWorld(), { getDefaultBranch });
    assertEquals(checks(run.result), ["applied settings"]);
    assertStringIncludes(run.result.skipped[0]!.reason, "nope");
    assertEquals(run.creates.length, 2);
  }
});

Deno.test("conformance - names the files still reading ACTIONS_PUSH", async () => {
  const run = await audit(makeWorld({
    files: {
      "release.yml": releaseYml(false).replace(
        "github.token",
        "secrets.ACTIONS_PUSH",
      ),
    },
  }));
  assertEquals(run.result.sharedCredentialPaths, [RELEASE]);
});
