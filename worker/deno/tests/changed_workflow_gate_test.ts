/**
 * Unit tests for the pre-PR changed-workflow file-check gate (Issue #1859).
 *
 * The gate runs `WORKFLOW_FILE_CHECKS` over the `.github/workflows/` files a
 * run added or changed, so these tests drive `evaluateChangedWorkflowGate`
 * with an injected diff/file reader and assert on the verdict it returns —
 * never on how the checks are called.
 *
 * `CLEAN` is a workflow that passes every check; each seeded fixture
 * mutates exactly one thing so the finding it produces is attributable to one
 * check family.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildChangedWorkflowGateMessage,
  type ChangedWorkflowGateDeps,
  evaluateChangedWorkflowGate,
} from "../lib/changed_workflow_gate.ts";
import { WORKFLOW_FILE_CHECKS } from "../lib/workflow_file_checks.ts";
import { detectFailureCategory } from "../lib/failure_diagnosis.ts";
import {
  _resetSuppressionAuthorAllowlist,
  _resetSuppressionCommitAuthors,
  setSuppressionAuthorAllowlist,
  setSuppressionCommitAuthors,
} from "../lib/suppression_comments.ts";

const CI_PATH = ".github/workflows/ci.yml";
const GITLEAKS_PATH = ".github/workflows/gitleaks.yml";
const SEMGREP_PATH = ".github/workflows/semgrep.yml";

/** A workflow that passes every check in the table. */
const CLEAN = `name: Unit Tests

on:
  pull_request:
    branches: [main, milestone/*]

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - name: Run tests
        run: |
          set -euo pipefail
          deno test --allow-none
          echo done
`;

/** Replace `find` in `CLEAN`, asserting the seed actually applied. */
function seed(find: string, replace: string): string {
  assert(CLEAN.includes(find), `fixture drift: CLEAN has no ${find.trim()}`);
  return CLEAN.replace(find, replace);
}

/** The clean workflow with its checkout pinned to a hijackable tag. */
const TAG_PINNED = seed(
  "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
  "actions/checkout@v4",
);

/** A gitleaks workflow that has drifted from the canonical hardened shape. */
const GITLEAKS_DRIFTED = `name: Gitleaks

on:
  pull_request:
    branches: [main, milestone/*]

permissions:
  contents: read

jobs:
  scan:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
          fetch-depth: 0
      - name: Gitleaks
        uses: gitleaks/gitleaks-action@v2
`;

/** A semgrep workflow whose step passes the token beside `--config`. */
const SEMGREP_TOKEN_CONFIG = seed(
  "          deno test --allow-none\n          echo done\n",
  "          semgrep ci --config p/default\n        env:\n" +
    "          SEMGREP_APP_TOKEN: ${{ secrets.SEMGREP_APP_TOKEN }}\n",
);

/** A workflow whose setup-node step selects the floating `lts/*` alias. */
const NODE_RUNTIME_FLOATING = seed(
  "      - name: Run tests\n",
  "      - uses: actions/setup-node@3d3c42e5aac5ba805825da76410c181273ba90b1 # v6.0.0\n" +
    '        with:\n          node-version: "lts/*"\n' +
    "      - name: Run tests\n",
);

/**
 * Run the gate over an in-memory file set.
 *
 * `opts.base` is the base commit's version of each path; a path missing from
 * it is a file the branch **added**, so none of its findings are pre-existing.
 * With no `base` at all every in-scope path is treated as added, which is the
 * shape every pre-baseline test was written against.
 */
function runGate(
  files: Record<string, string>,
  opts: {
    changed?: string[];
    base?: Record<string, string>;
    deps?: Partial<ChangedWorkflowGateDeps>;
  } = {},
) {
  const reads: string[] = [];
  const baseReads: string[] = [];
  const result = evaluateChangedWorkflowGate({
    defaultBranch: "main",
    deps: {
      listChangedFiles: () =>
        Promise.resolve(opts.changed ?? Object.keys(files)),
      readFile: (path: string) => {
        reads.push(path);
        const text = files[path];
        if (text === undefined) {
          return Promise.reject(new Error(`ENOENT: ${path}`));
        }
        return Promise.resolve(text);
      },
      readBaseFile: (path: string) => {
        baseReads.push(path);
        return Promise.resolve(opts.base?.[path] ?? null);
      },
      ...opts.deps,
    },
  });
  return { result, reads, baseReads };
}

Deno.test("changed-workflow gate - a clean changed workflow passes", async () => {
  const { result, reads } = runGate({ [CI_PATH]: CLEAN });
  const verdict = await result;

  assertEquals(verdict.ok, true);
  assertEquals(verdict.findings, []);
  assertEquals(verdict.errors, []);
  assertEquals(verdict.scannedFiles, [CI_PATH]);
  assertEquals(reads, [CI_PATH], "the changed file is read exactly once");
});

Deno.test("changed-workflow gate - a run changing no workflow file passes", async () => {
  const { result, reads } = runGate(
    { "worker/deno/lib/foo.ts": "export const a = 1;\n" },
  );
  const verdict = await result;

  assertEquals(verdict.ok, true);
  assertEquals(verdict.scannedFiles, []);
  assertEquals(reads, [], "a non-workflow path is never read");
});

Deno.test("changed-workflow gate - a README under .github/workflows is not a workflow", async () => {
  const { result, reads } = runGate(
    { ".github/workflows/README.md": "# Workflows\n" },
  );
  const verdict = await result;

  assertEquals(verdict.ok, true);
  assertEquals(reads, []);
});

/**
 * One seeded violation per check family. Each entry names the family and the
 * finding-id prefix the family's scanner emits, so a fixture that stops
 * tripping its own check fails here rather than silently passing.
 */
const SEEDED: readonly {
  family: string;
  path: string;
  text: string;
  idPrefix: string;
}[] = [
  {
    family: "action-pins",
    path: CI_PATH,
    text: seed(
      "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
      "actions/checkout@v4",
    ),
    idPrefix: "BP-SHA-PIN-",
  },
  {
    family: "workflow-permissions",
    path: CI_PATH,
    // Both the job-level and workflow-level blocks: either one alone
    // satisfies the check.
    text: seed("    permissions:\n      contents: read\n", "").replace(
      "permissions:\n  contents: read\n\n",
      "",
    ),
    idPrefix: "BP-PERMISSIONS-",
  },
  {
    family: "workflow-triggers",
    path: CI_PATH,
    text: seed(
      "  pull_request:\n    branches: [main, milestone/*]",
      "  push:\n    branches: [main]",
    ),
    idPrefix: "BP-TRIGGER-",
  },
  {
    family: "checkout-persist-credentials",
    path: CI_PATH,
    text: seed("        with:\n          persist-credentials: false\n", ""),
    idPrefix: "BP-PERSIST-CREDS-",
  },
  {
    family: "milestone-branch-filters",
    path: CI_PATH,
    text: seed("branches: [main, milestone/*]", "branches: [main]"),
    idPrefix: "BP-MILESTONE-FILTER-",
  },
  {
    family: "ci-install-pins",
    path: CI_PATH,
    text: seed(
      "          deno test --allow-none",
      "          npm install -g typescript\n          deno test --allow-none",
    ),
    idPrefix: "BP-CI-INSTALL-PIN-",
  },
  {
    family: "dependency-age-selection",
    path: CI_PATH,
    text: seed(
      "          deno test --allow-none",
      "          deno update --minimum-dependency-age=0",
    ),
    idPrefix: "BP-DEPENDENCY-AGE-",
  },
  {
    family: "run-injection",
    path: CI_PATH,
    text: seed(
      "          echo done",
      '          echo "${{ github.event.pull_request.title }}"',
    ),
    idPrefix: "BP-INJECTION-",
  },
  {
    family: "artifact-uploads",
    path: CI_PATH,
    text: seed(
      "      - name: Run tests",
      "      - name: Upload\n" +
        "        uses: actions/upload-artifact@50769540e7f4bd5e21e526ee35c689e35e0d6874 # v4.4.3\n" +
        "        with:\n          path: .\n" +
        "      - name: Run tests",
    ),
    idPrefix: "BP-ARTIFACT-UPLOAD-",
  },
  {
    family: "gitleaks-drift",
    path: GITLEAKS_PATH,
    text: GITLEAKS_DRIFTED,
    idPrefix: "BP-GITLEAKS-",
  },
  {
    family: "semgrep-token-config",
    path: SEMGREP_PATH,
    text: SEMGREP_TOKEN_CONFIG,
    idPrefix: "BP-SEMGREP-TOKEN-CONFIG-",
  },
  {
    family: "node-runtime-pins",
    path: CI_PATH,
    text: NODE_RUNTIME_FLOATING,
    idPrefix: "BP-NODE-RUNTIME-",
  },
  {
    family: "unattended-conformance",
    path: CI_PATH,
    text: seed(
      "      - name: Run tests",
      "      - name: Approve\n" +
        "        uses: trstringer/manual-approval@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2\n" +
        "      - name: Run tests",
    ),
    idPrefix: "BP-UNATTENDED-",
  },
  {
    family: "strict-mode",
    path: CI_PATH,
    text: seed("          set -euo pipefail\n", ""),
    idPrefix: "missing-strict-mode",
  },
  {
    family: "version-comment-drift",
    path: CI_PATH,
    text: seed(
      "      - name: Run tests",
      "      - name: Checkout again\n" +
        "        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.1.0\n" +
        "        with:\n          persist-credentials: false\n" +
        "      - name: Run tests",
    ),
    idPrefix: "version-comment-drift",
  },
];

Deno.test("changed-workflow gate - the seeded set covers every check family", () => {
  const covered = new Set(SEEDED.map((s) => s.family));
  const uncovered = WORKFLOW_FILE_CHECKS.map((c) => c.id).filter((id) =>
    !covered.has(id)
  );
  assertEquals(
    uncovered,
    [],
    "a check family with no seeded fixture is a family this gate is untested on",
  );
});

for (const entry of SEEDED) {
  Deno.test(
    `changed-workflow gate - a changed file seeded with a ${entry.family} finding blocks`,
    async () => {
      const { result } = runGate({ [entry.path]: entry.text });
      const verdict = await result;

      assertEquals(verdict.ok, false, "the gate must block");
      assertEquals(verdict.errors, [], "a seeded finding is not a read fault");
      assert(
        verdict.findings.some((f) => f.id.startsWith(entry.idPrefix)),
        `expected a ${entry.family} finding, got: ${
          verdict.findings.map((f) => f.id).join(", ") || "none"
        }`,
      );
      for (const finding of verdict.findings) {
        assertEquals(finding.file, entry.path);
        assert(finding.line >= 1, "every finding anchors to a line");
        assert(finding.detail.length > 0, "every finding carries a detail");
      }

      const message = buildChangedWorkflowGateMessage(verdict);
      const first = verdict.findings[0]!;
      assertStringIncludes(message, `[${first.id}]`);
      assertStringIncludes(message, `${first.file}:${first.line}`);
      assertStringIncludes(message, first.detail);
    },
  );
}

Deno.test("changed-workflow gate - a nested file under .github/workflows is out of scope", async () => {
  // GitHub runs nothing nested there and the audit's reader is non-recursive,
  // so a template fixture must not block a PR.
  const path = ".github/workflows/templates/ci.yml";
  const { result, reads } = runGate({ [path]: TAG_PINNED });
  const verdict = await result;

  assertEquals(verdict.ok, true);
  assertEquals(reads, [], "a nested path is never read");
});

Deno.test("changed-workflow gate - a traversing path is refused, not read", async () => {
  const path = ".github/workflows/../../etc/passwd.yml";
  const { result, reads } = runGate({ [path]: "irrelevant" });
  const verdict = await result;

  assertEquals(verdict.ok, true);
  assertEquals(reads, [], "a `..` segment never reaches the filesystem");
});

Deno.test("changed-workflow gate - a long finding list is truncated, and says so", async () => {
  // 25 tag-pinned steps — more than the message names in full.
  const steps = Array.from(
    { length: 25 },
    (_, i) =>
      `      - name: Step ${i}\n        uses: actions/checkout@v${i + 1}\n`,
  )
    .join("");
  const many = seed(
    "      - name: Checkout\n",
    steps + "      - name: Checkout\n",
  );

  const { result } = runGate({ [CI_PATH]: many });
  const verdict = await result;

  assertEquals(verdict.ok, false);
  assert(verdict.findings.length > 20, "the fixture must overflow the cap");
  const message = buildChangedWorkflowGateMessage(verdict);
  assertStringIncludes(message, `…and ${verdict.findings.length - 20} more`);
});

Deno.test("changed-workflow gate - the message names the PR the block lands on (Issue #2044)", async () => {
  const { result } = runGate({ [CI_PATH]: TAG_PINNED });
  const verdict = await result;
  assertEquals(verdict.ok, false);

  const withPr = buildChangedWorkflowGateMessage(verdict, {
    number: 2100,
    url: "https://github.com/o/r/pull/2100",
  });
  assertStringIncludes(withPr, "PR #2100");
  assertStringIncludes(withPr, "https://github.com/o/r/pull/2100");
  assertStringIncludes(withPr, "cannot merge until the finding below is fixed");
  assert(
    !withPr.includes("no PR was raised"),
    "a live PR on the run's head must not be reported as no PR",
  );
  // Both openings carry the phrase the category detector keys off, so the
  // block is never diagnosed `unknown`.
  assertEquals(detectFailureCategory(withPr), "workflow_gate");

  const withoutPr = buildChangedWorkflowGateMessage(verdict);
  assertStringIncludes(withoutPr, "no PR was raised");
  assertEquals(detectFailureCategory(withoutPr), "workflow_gate");

  // The remediation is identical either way.
  for (const message of [withPr, withoutPr]) {
    assertStringIncludes(message, `[${verdict.findings[0]!.id}]`);
    assertStringIncludes(message, "needs a human");
    assert(
      !message.includes("best-practice-ignore"),
      "the gate honours no suppression marker, so it must not offer one (Issue #3683)",
    );
  }
});

// Issue #3683: the message must not tell the run to clear a finding with an
// in-source marker, because the gate never honours one. This pins the premise
// the message relies on: a marker is rejected while no verified commit identity
// is configured, and the same marker is honoured once one is.
Deno.test("changed-workflow gate - a best-practice-ignore marker does not clear a finding the run introduced (Issue #3683)", async () => {
  _resetSuppressionCommitAuthors();
  _resetSuppressionAuthorAllowlist();
  try {
    setSuppressionAuthorAllowlist(["nigel"]);

    const { result } = runGate({ [CI_PATH]: TAG_PINNED });
    const verdict = await result;
    assertEquals(verdict.ok, false);
    const finding = verdict.findings.find((f) => f.id.startsWith("BP-SHA-PIN"));
    assert(
      finding,
      "fixture drift: TAG_PINNED no longer raises an action-pin finding",
    );
    const findingId = finding.id;

    const marked = TAG_PINNED.replace(
      "        uses: actions/checkout@v4\n",
      `        # best-practice-ignore: ${findingId} — author=nigel expires=2099-12-31 pinned by trusted mirror\n` +
        "        uses: actions/checkout@v4\n",
    );
    assert(marked !== TAG_PINNED, "fixture drift: the uses line was not found");

    // No verified commit identity is configured, so the marker is rejected.
    const rejected = await runGate({ [CI_PATH]: marked }).result;
    assertEquals(rejected.ok, false);
    assert(
      rejected.findings.some((f) => f.id === findingId),
      "the marker must not clear the finding while no commit identity is configured",
    );

    // Positive control: with the identity configured the same marker clears it.
    setSuppressionCommitAuthors(["nigel"]);
    const cleared = await runGate({ [CI_PATH]: marked }).result;
    assertEquals(cleared.ok, true);
    assert(
      !cleared.findings.some((f) => f.id === findingId),
      "the marker must clear the finding once the commit identity is configured",
    );
  } finally {
    _resetSuppressionCommitAuthors();
    _resetSuppressionAuthorAllowlist();
  }
});

// Issue #2221 reshaped the persist-credentials and artefact-upload
// findings to one issue per workflow file. The gate still diffs per step,
// so a second offender the run adds is reported rather than masked by the
// first.
Deno.test("changed-workflow gate - a second offending checkout the run added is reported", async () => {
  const oneOffender = seed(
    "        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2\n        with:\n          persist-credentials: false\n",
    "        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2\n",
  );
  const twoOffenders = oneOffender.replace(
    "  test:\n",
    `  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
      - name: Lint
        run: |
          set -euo pipefail
          deno lint
  test:
`,
  );
  assert(
    twoOffenders !== oneOffender,
    "fixture drift: the second job was not inserted",
  );

  const { result } = runGate(
    { [CI_PATH]: twoOffenders },
    { base: { [CI_PATH]: oneOffender } },
  );
  const verdict = await result;

  assertEquals(verdict.ok, false, "the added offender must block");
  assertEquals(verdict.findings.length, 1, "only the added one is reported");
  assertEquals(verdict.findings[0]!.id, "BP-PERSIST-CREDS-ci-lint-0");
});

Deno.test("changed-workflow gate - an offending file the run did not touch is ignored", async () => {
  const { result, reads } = runGate(
    {
      [CI_PATH]: CLEAN,
      [GITLEAKS_PATH]: GITLEAKS_DRIFTED,
    },
    { changed: [CI_PATH] },
  );
  const verdict = await result;

  assertEquals(verdict.ok, true, "a pre-existing offender must not block");
  assertEquals(verdict.findings, []);
  assertEquals(verdict.scannedFiles, [CI_PATH]);
  assertEquals(reads, [CI_PATH], "an untouched file is never read");
});

Deno.test("changed-workflow gate - a failed diff collection fails loud", async () => {
  const { result } = runGate({}, {
    deps: {
      listChangedFiles: () =>
        Promise.reject(new Error("fatal: bad revision 'main...HEAD'")),
    },
  });
  const verdict = await result;

  assertEquals(verdict.ok, false, "an unknown diff is never a pass");
  assertEquals(verdict.findings, []);
  assertEquals(verdict.errors.length, 1);
  assertStringIncludes(verdict.errors[0]!, "could not collect the branch diff");
  assertStringIncludes(verdict.errors[0]!, "bad revision");

  const message = buildChangedWorkflowGateMessage(verdict);
  assertStringIncludes(message, "could not decide");
  assertStringIncludes(message, "bad revision");
});

Deno.test("changed-workflow gate - an unreadable changed file fails loud", async () => {
  const { result } = runGate({}, { changed: [CI_PATH] });
  const verdict = await result;

  assertEquals(
    verdict.ok,
    false,
    "zero findings from zero reads is not a pass",
  );
  assertEquals(verdict.findings, []);
  assertEquals(verdict.errors.length, 1);
  assertStringIncludes(verdict.errors[0]!, `could not read ${CI_PATH}`);
});

Deno.test("changed-workflow gate - an unparseable changed file fails loud", async () => {
  const { result } = runGate({ [CI_PATH]: "on: [push\n  bad: : yaml\n" });
  const verdict = await result;

  assertEquals(verdict.ok, false);
  assert(
    verdict.errors.some((e) => e.includes(`could not parse ${CI_PATH}`)),
    `expected a parse error, got: ${verdict.errors.join(", ") || "none"}`,
  );
});

Deno.test("changed-workflow gate - one bad file does not hide the others", async () => {
  const { result } = runGate({
    [CI_PATH]: CLEAN,
    [GITLEAKS_PATH]: GITLEAKS_DRIFTED,
    ".github/workflows/missing.yml": undefined as unknown as string,
  }, {
    changed: [CI_PATH, GITLEAKS_PATH, ".github/workflows/missing.yml"],
  });
  const verdict = await result;

  assertEquals(verdict.ok, false);
  assert(verdict.findings.length > 0, "the readable files were still checked");
  assertEquals(verdict.errors.length, 1, "the unreadable one is reported too");
  assertEquals(verdict.scannedFiles, [CI_PATH, GITLEAKS_PATH]);
});

// ---------------------------------------------------------------------------
// Baseline diffing (Issue #2043) — a finding already present at base is not
// this run's, even when the run touched the file carrying it.
// ---------------------------------------------------------------------------

/** `CLEAN` with a `push:` trigger on the default branch, as at base. */
const PUSH_TRIGGERED = seed(
  "  pull_request:\n    branches: [main, milestone/*]",
  "  push:\n    branches: [main]\n  pull_request:\n    branches: [main, milestone/*]",
);

/** The same workflow with one unrelated step appended, as on the branch. */
const PUSH_TRIGGERED_PLUS_STEP = PUSH_TRIGGERED.replace(
  "          echo done\n",
  "          echo done\n" +
    "      - name: Reclaim runner disk\n" +
    "        run: |\n" +
    "          set -euo pipefail\n" +
    "          df -h\n",
);

Deno.test("changed-workflow gate - a finding already at base does not block an unrelated change", async () => {
  // The real shape from the report: `push: [main]` was already there, and the
  // run only appended a step.
  const { result, baseReads } = runGate(
    { [CI_PATH]: PUSH_TRIGGERED_PLUS_STEP },
    { base: { [CI_PATH]: PUSH_TRIGGERED } },
  );
  const verdict = await result;

  assertEquals(
    verdict.findings.map((f) => f.id),
    [],
    "a pre-existing finding is the audit's business, not this PR's",
  );
  assertEquals(verdict.errors, []);
  assertEquals(verdict.ok, true);
  assertEquals(verdict.scannedFiles, [CI_PATH]);
  assertEquals(baseReads, [CI_PATH], "the base version is read once");
});

Deno.test("changed-workflow gate - a finding the run introduces still blocks", async () => {
  const { result } = runGate(
    { [CI_PATH]: PUSH_TRIGGERED },
    { base: { [CI_PATH]: CLEAN } },
  );
  const verdict = await result;

  assertEquals(verdict.ok, false, "the run added the trigger, so it blocks");
  assert(
    verdict.findings.some((f) => f.id.startsWith("BP-TRIGGER-")),
    `expected a trigger finding, got: ${
      verdict.findings.map((f) => f.id).join(", ") || "none"
    }`,
  );
});

Deno.test("changed-workflow gate - a new offender beside a pre-existing one is reported", async () => {
  const baseText = seed(
    "      - name: Run tests",
    "      - name: Setup\n        uses: denoland/setup-deno@v2\n" +
      "      - name: Run tests",
  );
  const headText = baseText.replace(
    "      - name: Run tests",
    "      - name: Cache\n        uses: actions/cache@v4\n" +
      "      - name: Run tests",
  );

  const { result } = runGate({ [CI_PATH]: headText }, {
    base: { [CI_PATH]: baseText },
  });
  const verdict = await result;

  assertEquals(verdict.ok, false);
  const ids = verdict.findings.map((f) => f.id);
  assert(
    ids.some((id) => id.includes("cache")),
    `the pin the run added must be reported, got: ${ids.join(", ") || "none"}`,
  );
  assert(
    !ids.some((id) => id.includes("setup-deno")),
    `the pre-existing pin must be dropped, got: ${ids.join(", ")}`,
  );
});

Deno.test("changed-workflow gate - a file added by the run is checked whole", async () => {
  // Nothing at base, so every finding in it is this run's.
  const { result } = runGate({ [CI_PATH]: TAG_PINNED }, { base: {} });
  const verdict = await result;

  assertEquals(verdict.ok, false);
  assert(verdict.findings.some((f) => f.id.startsWith("BP-SHA-PIN-")));
});

Deno.test("changed-workflow gate - an unreadable base version fails loud", async () => {
  const { result } = runGate({ [CI_PATH]: CLEAN }, {
    deps: {
      readBaseFile: () =>
        Promise.reject(new Error("fatal: bad object main:ci.yml")),
    },
  });
  const verdict = await result;

  assertEquals(verdict.ok, false, "an unknown baseline is never a pass");
  assertEquals(verdict.errors.length, 1);
  assertStringIncludes(verdict.errors[0]!, "could not read the base version");
  assertStringIncludes(verdict.errors[0]!, CI_PATH);
  assertStringIncludes(verdict.errors[0]!, "bad object");
});

Deno.test("changed-workflow gate - an unparseable base version is not a fault", async () => {
  // Fixing a broken workflow must not be blocked by the broken version it
  // replaces: only the raw-text checks can baseline against it, and the head
  // file is the one that has to parse.
  const { result } = runGate({ [CI_PATH]: CLEAN }, {
    base: { [CI_PATH]: "on: [push\n  bad: : yaml\n" },
  });
  const verdict = await result;

  assertEquals(verdict.errors, [], "a broken base version is not this gate's");
  assertEquals(verdict.ok, true);
});

// ---------------------------------------------------------------------------
// Giving `semgrep ci` its checkout token back is not a finding (Issue #6292)
// ---------------------------------------------------------------------------

function tokenGivenBack(subcommand: string) {
  const base = seed(
    "          deno test --allow-none\n",
    `          semgrep ${subcommand} --config p/default --no-suppress-errors\n`,
  );
  const head = base.replace(
    "        with:\n          persist-credentials: false\n",
    "",
  );
  assert(head !== base, "fixture drift: persist-credentials was not removed");
  return runGate(
    { [SEMGREP_PATH]: head },
    { base: { [SEMGREP_PATH]: base } },
  ).result;
}

Deno.test("changed-workflow gate - semgrep ci may take its checkout token back (Issue #6292)", async () => {
  const verdict = await tokenGivenBack("ci");
  assertEquals(verdict.findings, []);
  assertEquals(verdict.ok, true);
});

Deno.test("changed-workflow gate - semgrep scan may not take the checkout token back (Issue #6292)", async () => {
  const verdict = await tokenGivenBack("scan");
  assertEquals(verdict.ok, false);
  assert(verdict.findings.some((f) => f.id.startsWith("BP-PERSIST-CREDS-")));
});
