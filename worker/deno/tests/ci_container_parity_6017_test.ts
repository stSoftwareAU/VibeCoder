/**
 * Drift tests for the CI pins shared between `.github/workflows/*.yml`,
 * `container/tools.json` and the Action catalogue in
 * `worker/deno/lib/pinned_actions.ts` (Issue #6017).
 *
 * The drift rules are small pure helpers defined in this file, so nothing
 * exists in production only for a test to read. Every fixture test feeds them
 * literal YAML and a literal manifest, and asserts the exact finding text, so
 * the tests fail on altered sources rather than on comments. The final block
 * runs the same rules over the committed repository.
 */

import { assert, assertEquals } from "@std/assert";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { PINNED_ACTIONS } from "../lib/pinned_actions.ts";

const REPO_ROOT = new URL("../../../", import.meta.url);

/** The manifest fields the tool rules read. `parseContainerManifest` satisfies it. */
interface ToolManifest {
  toolchains: readonly {
    id: string;
    version: string;
    sha256: Readonly<Record<string, string>>;
  }[];
}

/** Action coordinate (`owner/repo`) to its pinned SHA and label. */
type ActionCatalogue = Readonly<
  Record<string, { sha: string; version: string }>
>;

/** Workflow path (or bare file name) to its YAML text. */
type Workflows = Readonly<Record<string, string>>;

// ---------------------------------------------------------------------------
// Tool rules: shellcheck and actionlint env pins, markdownlint-cli2 npm pin
// ---------------------------------------------------------------------------

type ToolRule =
  | { tool: string; workflow: string; kind: "env"; envPrefix: string }
  | { tool: string; workflow: string; kind: "npm" };

const TOOL_RULES: readonly ToolRule[] = [
  {
    tool: "shellcheck",
    workflow: "validate-scripts.yml",
    kind: "env",
    envPrefix: "SHELLCHECK",
  },
  {
    tool: "actionlint",
    workflow: "validate-scripts.yml",
    kind: "env",
    envPrefix: "ACTIONLINT",
  },
  {
    tool: "markdownlint-cli2",
    workflow: "markdown-lint.yml",
    kind: "npm",
  },
];

/** One pin read from a workflow. `key` is the env name, or `markdownlint-cli2@`. */
interface ToolPin {
  tool: string;
  file: string;
  key: string;
  value: string;
}

/** The workflow text with YAML comment lines removed, so commented pins are never read. */
function activeText(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

/** Finds a workflow by bare name or by any path ending in `/<name>`. */
function findWorkflow(
  workflows: Workflows,
  name: string,
): { file: string; text: string } | undefined {
  for (const [file, text] of Object.entries(workflows)) {
    if (file === name || file.endsWith(`/${name}`)) return { file, text };
  }
  return undefined;
}

const MARKDOWNLINT_PIN = /markdownlint-cli2@([^\s'"`]+)/g;

/**
 * Literal `KEY: "value"` (or single-quoted) patterns at the start of a line,
 * one per env key the tool rules read. Looked up by key, never built from it.
 */
const ENV_PIN_PATTERNS: Readonly<Record<string, RegExp>> = {
  SHELLCHECK_VERSION: /^[ \t]*SHELLCHECK_VERSION:[ \t]*(["'])([^"'\n]*)\1/gm,
  SHELLCHECK_SHA256: /^[ \t]*SHELLCHECK_SHA256:[ \t]*(["'])([^"'\n]*)\1/gm,
  ACTIONLINT_VERSION: /^[ \t]*ACTIONLINT_VERSION:[ \t]*(["'])([^"'\n]*)\1/gm,
  ACTIONLINT_SHA256: /^[ \t]*ACTIONLINT_SHA256:[ \t]*(["'])([^"'\n]*)\1/gm,
};

/** The literal pattern for `key`. A key with no literal pattern fails loudly. */
function envPinPattern(key: string): RegExp {
  const pattern = Object.hasOwn(ENV_PIN_PATTERNS, key)
    ? ENV_PIN_PATTERNS[key]
    : undefined;
  if (pattern === undefined) {
    throw new Error(`no literal env pin pattern for tool rule key ${key}`);
  }
  return pattern;
}

function toolPinsIn(rule: ToolRule, file: string, text: string): ToolPin[] {
  const active = activeText(text);
  if (rule.kind === "npm") {
    return [...active.matchAll(MARKDOWNLINT_PIN)].map((m) => ({
      tool: rule.tool,
      file,
      key: `${rule.tool}@`,
      value: m[1] ?? "",
    }));
  }
  const prefix = rule.envPrefix;
  return ["VERSION", "SHA256"].flatMap((field) => {
    const key = `${prefix}_${field}`;
    return [...active.matchAll(envPinPattern(key))].map((m) => ({
      tool: rule.tool,
      file,
      key,
      value: m[2] ?? "",
    }));
  });
}

/** Every tool pin parsed from the workflows, for positive controls. */
function collectToolPins(workflows: Workflows): ToolPin[] {
  const pins: ToolPin[] = [];
  for (const rule of TOOL_RULES) {
    const found = findWorkflow(workflows, rule.workflow);
    if (found !== undefined) {
      pins.push(...toolPinsIn(rule, found.file, found.text));
    }
  }
  return pins;
}

/**
 * Tool-pin drift findings. Fails closed: a missing workflow file, a missing
 * toolchain, or a pin that is not found at all is itself a finding.
 */
function toolPinDrift(manifest: ToolManifest, workflows: Workflows): string[] {
  const findings: string[] = [];
  for (const rule of TOOL_RULES) {
    const found = findWorkflow(workflows, rule.workflow);
    if (found === undefined) {
      findings.push(
        `${rule.workflow}: workflow file missing, ${rule.tool} pins cannot be checked`,
      );
      continue;
    }
    const file = found.file;
    const toolchain = manifest.toolchains.find((t) => t.id === rule.tool);
    if (toolchain === undefined) {
      findings.push(
        `container/tools.json: no ${rule.tool} toolchain to check ${file} against`,
      );
      continue;
    }
    const pins = toolPinsIn(rule, file, found.text);
    if (rule.kind === "npm") {
      if (pins.length === 0) {
        findings.push(`${file}: no ${rule.tool}@ install pin found`);
      }
      for (const pin of pins) {
        if (pin.value !== toolchain.version) {
          findings.push(
            `${file}: ${rule.tool} install pin "${pin.value}" disagrees with container/tools.json version "${toolchain.version}"`,
          );
        }
      }
      continue;
    }
    const checks: {
      key: string;
      label: string;
      expected: string | undefined;
    }[] = [
      {
        key: `${rule.envPrefix}_VERSION`,
        label: "version",
        expected: toolchain.version,
      },
      {
        key: `${rule.envPrefix}_SHA256`,
        label: "sha256.amd64",
        expected: toolchain.sha256["amd64"],
      },
    ];
    for (const check of checks) {
      const found = pins.filter((p) => p.key === check.key);
      if (found.length === 0) {
        findings.push(`${file}: no ${check.key} pin found`);
      }
      if (check.expected === undefined) {
        findings.push(
          `container/tools.json: ${rule.tool} has no ${check.label}`,
        );
        continue;
      }
      for (const pin of found) {
        if (pin.value !== check.expected) {
          findings.push(
            `${file}: ${rule.tool} ${check.key} "${pin.value}" disagrees with container/tools.json ${check.label} "${check.expected}"`,
          );
        }
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Action rules: every `uses:` line against the PINNED_ACTIONS catalogue
// ---------------------------------------------------------------------------

/** `uses:` key, optionally a list item; group 1 is the rest of the line. */
const USES_KEY = /^(?:- +)?uses:(.*)$/;

/**
 * An optionally quoted scalar `owner/repo[/path]@ref`, then an optional
 * trailing `# label` comment. Group 2 is the reference, group 3 the label.
 */
const USES_VALUE = /^(["']?)([^\s"'#]+)\1[ \t]*(?:#(.*))?$/;

const SHA_RE = /^[0-9a-f]{40}$/i;

interface UsesEntry {
  file: string;
  line: number;
  coord: string;
  ref: string;
  label: string | undefined;
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

/** Shortens a value for a finding message so hostile input cannot flood it. */
function short(value: string): string {
  return value.slice(0, 60);
}

/**
 * Parses every `uses:` line in one workflow. Handles the `- uses:` list form,
 * a bare `uses:` key, a value on the line after a bare key, and single- or
 * double-quoted values. Local `./` actions and `docker://` refs are skipped.
 */
function parseUses(
  file: string,
  text: string,
  findings: string[],
): UsesEntry[] {
  const lines = text.split(/\r?\n/);
  const entries: UsesEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (isBlankOrComment(trimmed)) continue;
    const key = USES_KEY.exec(trimmed);
    if (key === null) continue;
    const [, keyRest = ""] = key;
    let rest = keyRest.trim();
    let lineNo = i + 1;
    if (rest === "") {
      let j = i + 1;
      while (j < lines.length && isBlankOrComment(lines[j] ?? "")) j++;
      if (j === lines.length) {
        findings.push(`${file}:${lineNo}: uses has no value`);
        continue;
      }
      rest = (lines[j] ?? "").trim();
      lineNo = j + 1;
    }
    const value = USES_VALUE.exec(rest);
    if (value === null) {
      findings.push(
        `${file}:${lineNo}: uses value "${
          short(rest)
        }" is not a plain or quoted scalar`,
      );
      continue;
    }
    const ref = value[2] ?? "";
    if (ref.startsWith("./") || ref.startsWith("docker://")) continue;
    const at = ref.indexOf("@");
    if (at < 0) {
      findings.push(
        `${file}:${lineNo}: uses value "${short(ref)}" has no @ref`,
      );
      continue;
    }
    entries.push({
      file,
      line: lineNo,
      coord: ref.slice(0, at).split("/").slice(0, 2).join("/"),
      ref: ref.slice(at + 1),
      label: value[3] === undefined ? undefined : value[3].trim(),
    });
  }
  return entries;
}

/**
 * Action-pin drift findings. `compared` counts the distinct catalogue
 * coordinates that were actually found in the workflows, so a pass cannot be
 * vacuous.
 */
function actionPinDrift(
  catalogue: ActionCatalogue,
  workflows: Workflows,
): { findings: string[]; compared: number } {
  const findings: string[] = [];
  const entries: UsesEntry[] = [];
  const sorted = Object.entries(workflows).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  for (const [file, text] of sorted) {
    entries.push(...parseUses(file, text, findings));
  }

  const compared = new Set<string>();
  const shasByCoord = new Map<string, Set<string>>();
  for (const e of entries) {
    if (SHA_RE.test(e.ref)) {
      const shas = shasByCoord.get(e.coord) ?? new Set<string>();
      shas.add(e.ref);
      shasByCoord.set(e.coord, shas);
    }
    const cat = Object.hasOwn(catalogue, e.coord)
      ? catalogue[e.coord]
      : undefined;
    if (cat === undefined) continue;
    compared.add(e.coord);
    const where = `${e.file}:${e.line}`;
    if (!SHA_RE.test(e.ref)) {
      findings.push(
        `${where}: ${e.coord} ref "${e.ref}" is not a 40-character SHA`,
      );
    } else if (e.ref !== cat.sha) {
      findings.push(
        `${where}: ${e.coord} pinned to "${e.ref}" but the catalogue SHA is "${cat.sha}"`,
      );
    }
    if (e.label !== cat.version) {
      const shown = e.label === undefined ? "missing" : `"${e.label}"`;
      findings.push(
        `${where}: ${e.coord} label ${shown} but the catalogue version is "${cat.version}"`,
      );
    }
  }

  for (const [coord, shas] of shasByCoord) {
    if (shas.size > 1) {
      findings.push(
        `${coord} is used with ${shas.size} different SHAs across workflows: ${
          [...shas].sort().join(", ")
        }`,
      );
    }
  }
  return { findings, compared: compared.size };
}

// ---------------------------------------------------------------------------
// Literal fixtures (not read from the repository)
// ---------------------------------------------------------------------------

const SHELLCHECK_SHA = "1".repeat(64);
const SHELLCHECK_SHA_OTHER = "2".repeat(64);
const ACTIONLINT_SHA = "3".repeat(64);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function fixtureManifest(): ToolManifest {
  return {
    toolchains: [
      {
        id: "shellcheck",
        version: "0.11.0",
        sha256: { amd64: SHELLCHECK_SHA, arm64: "4".repeat(64) },
      },
      {
        id: "actionlint",
        version: "1.7.12",
        sha256: { amd64: ACTIONLINT_SHA, arm64: "5".repeat(64) },
      },
      {
        id: "markdownlint-cli2",
        version: "0.24.1",
        sha256: { noarch: "6".repeat(64) },
      },
    ],
  };
}

function shellcheckStep(version: string, sha: string): string {
  return [
    "      - name: Install shellcheck",
    "        env:",
    `          SHELLCHECK_VERSION: "${version}"`,
    `          SHELLCHECK_SHA256: "${sha}"`,
    "        run: |",
    "          shellcheck --version",
  ].join("\n");
}

function actionlintStep(version: string, sha: string): string {
  return [
    "      - name: Install actionlint",
    "        env:",
    `          ACTIONLINT_VERSION: "${version}"`,
    `          ACTIONLINT_SHA256: "${sha}"`,
    "        run: |",
    "          actionlint -version",
  ].join("\n");
}

function validateScripts(
  shellcheckVersion = "0.11.0",
  shellcheckSha = SHELLCHECK_SHA,
): string {
  return [
    shellcheckStep(shellcheckVersion, shellcheckSha),
    actionlintStep("1.7.12", ACTIONLINT_SHA),
  ].join("\n");
}

function markdownLint(version: string): string {
  return [
    "jobs:",
    "  markdownlint:",
    "    steps:",
    "      - name: Install markdownlint-cli2",
    `        run: npm install -g --ignore-scripts markdownlint-cli2@${version}`,
  ].join("\n");
}

/** The same install, with the npm command on the line after `run: |`. */
function markdownLintWrapped(version: string): string {
  return [
    "jobs:",
    "  markdownlint:",
    "    steps:",
    "      - name: Install markdownlint-cli2",
    "        run: |",
    `          npm install -g --ignore-scripts markdownlint-cli2@${version}`,
  ].join("\n");
}

const CATALOGUE: ActionCatalogue = {
  "actions/checkout": { sha: SHA_A, version: "v7.0.1" },
};

// ---------------------------------------------------------------------------
// Fixture tests: tool rules
// ---------------------------------------------------------------------------

Deno.test("ci parity - matching tool pins in every workflow yield no findings (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [],
  );
});

Deno.test("ci parity - an altered shellcheck version is reported with both values (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts("0.10.0"),
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [
      'validate-scripts.yml: shellcheck SHELLCHECK_VERSION "0.10.0" disagrees with container/tools.json version "0.11.0"',
    ],
  );
});

Deno.test("ci parity - an altered shellcheck sha256 is reported with both values (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts("0.11.0", SHELLCHECK_SHA_OTHER),
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [
      `validate-scripts.yml: shellcheck SHELLCHECK_SHA256 "${SHELLCHECK_SHA_OTHER}" disagrees with container/tools.json sha256.amd64 "${SHELLCHECK_SHA}"`,
    ],
  );
});

Deno.test("ci parity - an altered second actionlint version is reported when the first matches (Issue #6017)", () => {
  const validate = [
    shellcheckStep("0.11.0", SHELLCHECK_SHA),
    actionlintStep("1.7.12", ACTIONLINT_SHA),
    actionlintStep("1.7.11", ACTIONLINT_SHA),
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [
      'validate-scripts.yml: actionlint ACTIONLINT_VERSION "1.7.11" disagrees with container/tools.json version "1.7.12"',
    ],
  );
});

Deno.test("ci parity - an altered markdownlint-cli2 install version is reported (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
      "markdown-lint.yml": markdownLint("0.24.0"),
    }),
    [
      'markdown-lint.yml: markdownlint-cli2 install pin "0.24.0" disagrees with container/tools.json version "0.24.1"',
    ],
  );
});

Deno.test("ci parity - a missing pin fails closed (Issue #6017)", () => {
  const validate = [
    "      - name: Install shellcheck",
    "        env:",
    `          SHELLCHECK_SHA256: "${SHELLCHECK_SHA}"`,
    actionlintStep("1.7.12", ACTIONLINT_SHA),
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    ["validate-scripts.yml: no SHELLCHECK_VERSION pin found"],
  );
});

Deno.test("ci parity - a missing workflow file fails closed (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
    }),
    [
      "markdown-lint.yml: workflow file missing, markdownlint-cli2 pins cannot be checked",
    ],
  );
});

Deno.test("ci parity - a re-wrapped npm install inside a run block is still parsed (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
      "markdown-lint.yml": markdownLintWrapped("0.24.1"),
    }),
    [],
  );
});

Deno.test("ci parity - an altered re-wrapped npm install version is reported (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
      "markdown-lint.yml": markdownLintWrapped("0.24.0"),
    }),
    [
      'markdown-lint.yml: markdownlint-cli2 install pin "0.24.0" disagrees with container/tools.json version "0.24.1"',
    ],
  );
});

Deno.test("ci parity - commented-out tool pins are ignored (Issue #6017)", () => {
  const validate = [
    `      # SHELLCHECK_VERSION: "0.10.0"`,
    validateScripts(),
  ].join("\n");
  const markdown = [
    "# npm install -g --ignore-scripts markdownlint-cli2@0.1.0",
    markdownLint("0.24.1"),
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdown,
    }),
    [],
  );
});

Deno.test("ci parity - a huge unterminated SHELLCHECK_VERSION value is a bounded missing-pin finding (Issue #6017)", () => {
  const hostile = 'SHELLCHECK_VERSION: "' + " ".repeat(50000);
  const validate = [
    hostile,
    `          SHELLCHECK_SHA256: "${SHELLCHECK_SHA}"`,
    actionlintStep("1.7.12", ACTIONLINT_SHA),
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    ["validate-scripts.yml: no SHELLCHECK_VERSION pin found"],
  );
});

Deno.test("ci parity - a huge markdownlint-cli2@ run with no version is a bounded missing-pin finding (Issue #6017)", () => {
  const hostile = "run: npm install -g markdownlint-cli2@" + " ".repeat(50000);
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts(),
      "markdown-lint.yml": hostile,
    }),
    ["markdown-lint.yml: no markdownlint-cli2@ install pin found"],
  );
});

// ---------------------------------------------------------------------------
// Fixture tests: Action rules
// ---------------------------------------------------------------------------

Deno.test("ci parity - matching Action SHAs and labels in every syntax form yield no findings (Issue #6017)", () => {
  const ci = [
    "jobs:",
    "  build:",
    "    steps:",
    `      - uses: "actions/checkout@${SHA_A}" # v7.0.1`,
    "      - name: again",
    `        uses: 'actions/checkout@${SHA_A}' # v7.0.1`,
    "      - uses:",
    `          actions/checkout@${SHA_A} # v7.0.1`,
  ].join("\n");
  assertEquals(actionPinDrift(CATALOGUE, { "ci.yml": ci }), {
    findings: [],
    compared: 1,
  });
});

Deno.test("ci parity - a catalogue SHA that differs is reported (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, {
      "ci.yml": `- uses: actions/checkout@${SHA_B} # v7.0.1`,
    }),
    {
      findings: [
        `ci.yml:1: actions/checkout pinned to "${SHA_B}" but the catalogue SHA is "${SHA_A}"`,
      ],
      compared: 1,
    },
  );
});

Deno.test("ci parity - a label that differs with the same SHA is reported (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, {
      "ci.yml": `- uses: actions/checkout@${SHA_A} # v7.0.0`,
    }),
    {
      findings: [
        'ci.yml:1: actions/checkout label "v7.0.0" but the catalogue version is "v7.0.1"',
      ],
      compared: 1,
    },
  );
});

Deno.test("ci parity - a tag ref for a catalogue action is reported (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, {
      "ci.yml": "- uses: actions/checkout@v4 # v7.0.1",
    }),
    {
      findings: [
        'ci.yml:1: actions/checkout ref "v4" is not a 40-character SHA',
      ],
      compared: 1,
    },
  );
});

Deno.test("ci parity - a non-catalogue action used with two SHAs across workflows is reported (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, {
      "ci.yml": `- uses: actions/cache@${SHA_A} # v4.2.0`,
      "release.yml": `- uses: actions/cache@${SHA_B} # v4.2.0`,
    }),
    {
      findings: [
        `actions/cache is used with 2 different SHAs across workflows: ${SHA_A}, ${SHA_B}`,
      ],
      compared: 0,
    },
  );
});

Deno.test("ci parity - commented-out uses lines are ignored (Issue #6017)", () => {
  const ci = [
    "      # uses: actions/checkout@deadbeef # v9",
    `      - uses: actions/checkout@${SHA_A} # v7.0.1`,
  ].join("\n");
  assertEquals(actionPinDrift(CATALOGUE, { "ci.yml": ci }), {
    findings: [],
    compared: 1,
  });
});

Deno.test("ci parity - a non-catalogue action used consistently, plus local and docker refs, yields no findings (Issue #6017)", () => {
  const ci = [
    `- uses: owner/tool@${SHA_C} # v1.2.3`,
    "- uses: ./.github/actions/local",
    "- uses: docker://alpine:3.20",
  ].join("\n");
  const release = `- uses: owner/tool/sub@${SHA_C} # v1.2.3`;
  assertEquals(
    actionPinDrift(CATALOGUE, { "ci.yml": ci, "release.yml": release }),
    { findings: [], compared: 0 },
  );
});

Deno.test("ci parity - a huge unterminated uses value is a bounded no-ref finding (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, { "ci.yml": "- uses: " + "a".repeat(50000) }),
    {
      findings: [`ci.yml:1: uses value "${"a".repeat(60)}" has no @ref`],
      compared: 0,
    },
  );
});

// ---------------------------------------------------------------------------
// Live repository
// ---------------------------------------------------------------------------

/** Every `.github/workflows/*.yml|*.yaml` file, keyed by repo-relative path. */
async function loadLiveWorkflows(): Promise<Record<string, string>> {
  const dir = new URL(".github/workflows/", REPO_ROOT);
  const out: Record<string, string> = {};
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
    out[`.github/workflows/${entry.name}`] = await Deno.readTextFile(
      new URL(entry.name, dir),
    );
  }
  return out;
}

Deno.test("ci parity - live tool pins agree with container/tools.json (Issue #6017)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const workflows = await loadLiveWorkflows();
  // Positive control: each shared tool must be parsed, so the drift check
  // cannot pass vacuously on a renamed env key or a moved install line.
  const pins = collectToolPins(workflows);
  for (const tool of ["shellcheck", "actionlint", "markdownlint-cli2"]) {
    assert(
      pins.some((p) => p.tool === tool),
      `no ${tool} pin was parsed from the live workflows`,
    );
  }
  assertEquals(toolPinDrift(manifest, workflows), []);
});

Deno.test("ci parity - live workflow Action SHAs agree with the PINNED_ACTIONS catalogue (Issue #6017)", async () => {
  const workflows = await loadLiveWorkflows();
  const result = actionPinDrift(PINNED_ACTIONS, workflows);
  // Positive control: at least five catalogue coordinates must be compared.
  assert(
    result.compared >= 5,
    `only ${result.compared} catalogue coordinates were compared`,
  );
  assertEquals(result.findings, []);
});
