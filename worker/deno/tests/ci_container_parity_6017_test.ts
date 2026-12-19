/**
 * Drift tests for the CI pins shared between `.github/workflows/*.yml`,
 * `container/tools.json` and the Action catalogue in
 * `worker/deno/lib/pinned_actions.ts` (Issue #6017).
 *
 * Shared CI/container pins that an existing test already owns, so this file
 * does not re-check them:
 * - shellcheck (`SHELLCHECK_VERSION` / `SHELLCHECK_SHA256` in
 *   validate-scripts.yml vs container/tools.json):
 *   `worker/deno/tests/workflow_definitions_test.ts`,
 *   "validate-scripts.yml installs the same pinned shellcheck as container/tools.json"
 * - markdownlint-cli2 (the emitted template's pin vs container/tools.json; it
 *   does not read the committed markdown-lint.yml):
 *   `worker/deno/tests/workflow_template_audit_conformance_test.ts`,
 *   "workflow templates - the markdownlint-cli2 pin matches the fleet's pin"
 * - gitleaks (`GITLEAKS_VERSION` / `GITLEAKS_SHA256` in gitleaks.yml vs
 *   container/tools.json):
 *   `worker/deno/tests/container_manifest_test.ts`,
 *   "container/ - the gitleaks pin matches the CI workflow's gitleaks CLI (Issue #1596)"
 * - semgrep (container/tools.json version vs `SEMGREP_IMAGE_TAG`):
 *   `worker/deno/tests/container_manifest_test.ts`,
 *   "container/ - semgrep is pinned at the version CI runs (Issue #650)";
 *   `worker/deno/tests/pinned_actions_test.ts`,
 *   "pinned_actions - semgrep image is digest-pinned"
 *
 * - the Rust toolchain: no existing test checks that a committed workflow
 *   installs the container's pinned Rust (the `rust` toolchain in
 *   container/tools.json), so the Rust toolchain rule below does.
 *
 * No existing test owns the `ACTIONLINT_*` pins in validate-scripts.yml or
 * the markdownlint-cli2 pin in the committed markdown-lint.yml, so the tool
 * rules below check those two.
 *
 * The drift rules are small pure helpers defined in this file, so nothing
 * exists in production only for a test to read. Every fixture test feeds them
 * literal YAML and a literal manifest, and asserts the exact finding text, so
 * the tests fail on altered sources rather than on comments. The Rust toolchain
 * rule fails any `dtolnay/rust-toolchain` step that names a toolchain other
 * than the container's pin (or no toolchain, or a reader step that does not
 * read the pin from container/tools.json). It also fails closed on Rust
 * installs it cannot check: any non-comment line that mentions `rustup`
 * (case-insensitive, so a `name:` that merely mentions rustup is reported too,
 * as is a `rustup \`-continued line) and any `uses:` of a `rust-toolchain` or
 * `setup-rust` action other than `dtolnay/rust-toolchain@` is reported as
 * unchecked against the manifest pin. The Action rules
 * read `uses:` lines through `collectActionPins`, the collector the
 * workflow-hygiene gate uses. The final block runs the same rules over the
 * committed repository.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { PINNED_ACTIONS } from "../lib/pinned_actions.ts";
import {
  type ActionPinComment,
  collectActionPins,
} from "../lib/workflow_hygiene_check.ts";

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
// Tool rules: actionlint env pins and markdownlint-cli2 npm pin
// ---------------------------------------------------------------------------

type ToolRule =
  | { tool: string; workflow: string; kind: "env"; envPrefix: string }
  | { tool: string; workflow: string; kind: "npm" };

const TOOL_RULES: readonly ToolRule[] = [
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
// PowerShell rule: every job that runs a pwsh suite installs the container's pwsh
// ---------------------------------------------------------------------------

const PWSH_INSTALL = "bash container/toolchains/pwsh.sh";
const PWSH_MANIFEST_ENV =
  'TOOLCHAIN_MANIFEST="${GITHUB_WORKSPACE}/container/tools.json"';
const INTEGRATION_RUN = "deno task test:integration";
const SHARD_RUN = ".github/scripts/deno-test-shard.sh";
const RUN_MODE_RUN = "deno task test:run-mode";

/**
 * The jobs that run suites spawning `pwsh`, and the command that runs them.
 * `integration-tests` runs the setup.ps1 integration suites; the `tests`
 * shards run the run.ps1 launcher suites `IN_GATE_SCRIPT_SUITES` keeps in the
 * gate; `run-mode` runs `test:run-mode`, which includes those launcher suites.
 * Each must install the pinned pwsh before that command.
 */
const PWSH_JOBS: readonly { job: string; run: string }[] = [
  { job: "integration-tests", run: INTEGRATION_RUN },
  { job: "tests", run: SHARD_RUN },
  { job: "run-mode", run: RUN_MODE_RUN },
];

/** Index range `[start, end)` of job `job` in `lines`, or undefined. */
function jobRange(
  lines: readonly string[],
  job: string,
): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start === -1) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(?: {2})?[A-Za-z0-9_-]+:/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** The `integration-tests` job block of the active text, or undefined. */
function integrationJobBlock(active: string): string | undefined {
  const lines = active.split("\n");
  const range = jobRange(lines, "integration-tests");
  return range && lines.slice(range.start, range.end).join("\n");
}

/** The step-level key on a step line (`- key:` or a key at step indent + 2). */
function stepKey(line: string, indent: string, first: boolean): string {
  if (first) return line.slice(indent.length + 2);
  if (line.startsWith(`${indent}  `) && line[indent.length + 2] !== " ") {
    return line.slice(indent.length + 2);
  }
  return "";
}

/** Findings for one job's pwsh install, ahead of its `run` command. */
function jobPwshFindings(
  file: string,
  job: string,
  run: string,
  block: readonly string[],
): string[] {
  const findings: string[] = [];
  // container/toolchains/pwsh.sh installs the Linux tarball only, so a job on
  // a Windows or macOS runner would fail it — or, worse, use that runner's own
  // pwsh. A pwsh job must name a GitHub-hosted Ubuntu runner.
  const runsOn = block.find((l) => l.startsWith("    runs-on:"));
  const os = runsOn?.slice("    runs-on:".length).trim() ?? "";
  if (!/^ubuntu-[a-z0-9.-]{1,32}$/.test(os)) {
    findings.push(
      `${file}: ${job} runs-on "${os}" is not an Ubuntu runner the Linux pwsh install supports`,
    );
  }
  const install = block.findIndex((l) => l.trim() === PWSH_INSTALL);
  if (install === -1) {
    findings.push(`${file}: ${job} does not run "${PWSH_INSTALL}"`);
  } else {
    const first = block.find((l) => /^\s*- /.test(l)) ?? "";
    const indent = first.slice(0, first.length - first.trimStart().length);
    const dash = `${indent}- `;
    let from = install;
    while (from > 0 && !(block[from] ?? "").startsWith(dash)) from--;
    let to = install + 1;
    while (to < block.length && !(block[to] ?? "").startsWith(dash)) to++;
    const step = block.slice(from, to);
    if (!step.slice(0, install - from).join("\n").includes(PWSH_MANIFEST_ENV)) {
      findings.push(
        `${file}: ${job} pwsh install does not set ${PWSH_MANIFEST_ENV}`,
      );
    }
    const keys = step.map((l, i) => stepKey(l, indent, i === 0));
    if (keys.some((k) => k.startsWith("if:"))) {
      findings.push(`${file}: ${job} pwsh install step is conditional (if:)`);
    }
    if (keys.some((k) => k.startsWith("continue-on-error:"))) {
      findings.push(
        `${file}: ${job} pwsh install step may fail silently (continue-on-error:)`,
      );
    }
  }
  const at = block.findIndex((l) => l.includes(run));
  if (at === -1) {
    findings.push(`${file}: ${job} does not run "${run}"`);
  } else if (install !== -1 && install > at) {
    findings.push(`${file}: ${job} installs pwsh after "${run}"`);
  }
  return findings;
}

/**
 * PowerShell drift findings. Fails closed: each job in {@link PWSH_JOBS} must
 * install the container's pinned pwsh through the shared fragment, as an
 * unconditional step that cannot fail silently, from the repository manifest,
 * before it runs its pwsh suites. Any other job that runs one of those
 * commands is a finding, and no other job may call `pwsh`.
 */
function pwshInstallDrift(workflows: Workflows): string[] {
  const found = findWorkflow(workflows, "validate-scripts.yml");
  if (found === undefined) {
    return [
      "validate-scripts.yml: workflow file missing, the pwsh install cannot be checked",
    ];
  }
  const file = found.file;
  // Comment lines are blanked, not removed, so line numbers stay true.
  const lines = found.text.split(/\r?\n/).map((l) =>
    l.trimStart().startsWith("#") ? "" : l
  );
  const findings: string[] = [];
  const covered: { start: number; end: number }[] = [];
  for (const { job, run } of PWSH_JOBS) {
    const range = jobRange(lines, job);
    if (range === undefined) {
      findings.push(`${file}: no ${job} job found`);
      continue;
    }
    covered.push(range);
    findings.push(
      ...jobPwshFindings(file, job, run, lines.slice(range.start, range.end)),
    );
  }
  const inCovered = (i: number) =>
    covered.some((r) => i >= r.start && i < r.end);
  lines.forEach((line, i) => {
    if (inCovered(i)) return;
    if (/\bpwsh\b/.test(line.replaceAll("pwsh.sh", ""))) {
      findings.push(
        `${file}:${i + 1}: uses the runner's pwsh without the pinned install`,
      );
    }
    for (const { job, run } of PWSH_JOBS) {
      if (line.includes(run)) {
        findings.push(
          `${file}:${
            i + 1
          }: runs "${run}" outside the ${job} job's pinned pwsh install`,
        );
      }
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Action rules: every SHA-pinned `uses:` line against the PINNED_ACTIONS catalogue
// ---------------------------------------------------------------------------

/**
 * Action-pin drift findings. Reads through `collectActionPins`, which yields
 * only SHA-pinned `uses:` lines; tag refs are refused by the `action-pins`
 * check in `worker/deno/lib/workflow_file_checks.ts`, not here. `compared`
 * counts the distinct catalogue coordinates that were actually found in the
 * workflows, so a pass cannot be vacuous.
 */
function actionPinDrift(
  catalogue: ActionCatalogue,
  workflows: Workflows,
): { findings: string[]; compared: number } {
  const findings: string[] = [];
  const pins: ActionPinComment[] = [];
  for (const file of Object.keys(workflows).sort()) {
    pins.push(...collectActionPins(workflows[file] ?? "", file));
  }

  const compared = new Set<string>();
  const shasByCoord = new Map<string, Set<string>>();
  for (const pin of pins) {
    const coord = pin.action.split("/").slice(0, 2).join("/");
    const shas = shasByCoord.get(coord) ?? new Set<string>();
    shas.add(pin.sha);
    shasByCoord.set(coord, shas);

    const cat = Object.hasOwn(catalogue, coord) ? catalogue[coord] : undefined;
    if (cat === undefined) continue;
    compared.add(coord);
    const where = `${pin.file}:${pin.line}`;
    if (pin.sha !== cat.sha) {
      findings.push(
        `${where}: ${coord} pinned to "${pin.sha}" but the catalogue SHA is "${cat.sha}"`,
      );
    }
    if (pin.version !== cat.version) {
      const shown = pin.version === undefined ? "missing" : `"${pin.version}"`;
      findings.push(
        `${where}: ${coord} label ${shown} but the catalogue version is "${cat.version}"`,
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
// Rust toolchain rule: workflows install the container's pinned Rust
// ---------------------------------------------------------------------------

const RUST_ACTION_PREFIX = "dtolnay/rust-toolchain@";
const RUST_READER_LINE =
  `version="$(jq -er '.toolchains[] | select(.id == "rust") | .version' container/tools.json)"`;
const RUST_OUTPUT_REFERENCE =
  /^\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.version\s*\}\}$/;
const RUST_WRITE_LINE = 'echo "version=${version}" >> "$GITHUB_OUTPUT"';

/** One `dtolnay/rust-toolchain` step. `toolchain` is undefined when none is named. */
interface RustStep {
  file: string;
  toolchain: string | undefined;
  /** Index of the step's first line in `lines`. */
  start: number;
  /** The workflow's lines, comment lines blanked so line numbers stay true. */
  lines: readonly string[];
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** The line's YAML key text, without indentation or a leading `- `. */
function keyOf(line: string): string {
  const t = line.trimStart();
  return t.startsWith("- ") ? t.slice(2).trimStart() : t;
}

/** Index range `[start, end)` of the step that contains line `idx`. */
function stepBlock(
  lines: readonly string[],
  idx: number,
): { start: number; end: number } {
  const line = lines[idx] ?? "";
  let start = idx;
  let dashIndent = indentOf(line);
  if (!line.trimStart().startsWith("- ")) {
    dashIndent -= 2;
    for (let i = idx - 1; i >= 0; i--) {
      const l = lines[i] ?? "";
      if (l.trim() === "") continue;
      if (indentOf(l) === dashIndent && l.trimStart().startsWith("- ")) {
        start = i;
        break;
      }
      if (indentOf(l) < dashIndent) break;
    }
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (l.trim() !== "" && indentOf(l) <= dashIndent) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** A scalar value without a trailing ` # comment` or surrounding quotes. */
function scalarValue(raw: string): string {
  const hash = raw.indexOf(" #");
  const v = (hash === -1 ? raw : raw.slice(0, hash)).trim();
  if (v.startsWith("#")) return "";
  const q = v[0];
  if (v.length >= 2 && (q === '"' || q === "'") && v.endsWith(q)) {
    return v.slice(1, -1).trim();
  }
  return v;
}

/** The workflow's lines with comment lines blanked, so line numbers stay true. */
function blankComments(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trimStart().startsWith("#") ? "" : l);
}

/** Every `dtolnay/rust-toolchain` step in one workflow, comments ignored. */
function rustStepsIn(file: string, text: string): RustStep[] {
  const lines = blankComments(text);
  const steps: RustStep[] = [];
  lines.forEach((line, i) => {
    const key = keyOf(line);
    if (!key.startsWith("uses:")) return;
    if (!scalarValue(key.slice(5)).startsWith(RUST_ACTION_PREFIX)) return;
    const block = stepBlock(lines, i);
    let toolchain: string | undefined;
    for (let j = block.start; j < block.end; j++) {
      const k = keyOf(lines[j] ?? "");
      if (k.startsWith("toolchain:")) {
        const value = scalarValue(k.slice("toolchain:".length));
        toolchain = value === "" ? undefined : value;
        break;
      }
    }
    steps.push({ file, toolchain, start: block.start, lines });
  });
  return steps;
}

/** The `dtolnay/rust-toolchain` steps of every workflow, sorted by file. */
function rustToolchainSteps(
  workflows: Workflows,
): { file: string; toolchain: string | undefined }[] {
  return Object.keys(workflows).sort().flatMap((file) =>
    rustStepsIn(file, workflows[file] ?? "").map(({ toolchain }) => ({
      file,
      toolchain,
    }))
  );
}

/** Findings for a toolchain read from `steps.<id>.outputs.version`. */
function rustReaderFindings(step: RustStep, id: string): string[] {
  const { file, lines } = step;
  const readers: { start: number; end: number }[] = [];
  // Only the dtolnay step's own job: scan back to the `steps:` key, the first
  // non-blank line indented less than the step's dash.
  const dashIndent = indentOf(lines[step.start] ?? "");
  let jobStart = 0;
  for (let i = step.start - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (l.trim() !== "" && indentOf(l) < dashIndent) {
      jobStart = i;
      break;
    }
  }
  for (let i = jobStart; i < step.start; i++) {
    if (keyOf(lines[i] ?? "").trimEnd() !== `id: ${id}`) continue;
    const block = stepBlock(lines, i);
    const body = lines.slice(block.start, block.end).map((l) => l.trim());
    const reads = body.includes(RUST_READER_LINE);
    const writes = body.includes(RUST_WRITE_LINE);
    if (reads && writes) readers.push(block);
  }
  const reader = readers[0];
  if (reader === undefined) {
    return [
      `${file}: toolchain reads steps.${id}.outputs.version but no earlier step ${id} reads the rust version from container/tools.json`,
    ];
  }
  const silent = lines.slice(reader.start, reader.end).some((l) =>
    keyOf(l).startsWith("continue-on-error:")
  );
  return silent
    ? [
      `${file}: step ${id} reading the rust version may fail silently (continue-on-error)`,
    ]
    : [];
}

/**
 * Rust toolchain drift findings. A `dtolnay/rust-toolchain` step must install
 * the container's pinned Rust: a literal equal to the manifest version, or the
 * output of an earlier step that reads it from container/tools.json. Any
 * `rustup` mention and any other Rust installer action is a finding (fail
 * closed). YAML comment lines are never read.
 */
function rustToolchainDrift(
  manifest: ToolManifest,
  workflows: Workflows,
): string[] {
  const rust = manifest.toolchains.find((t) => t.id === "rust");
  if (rust === undefined) {
    throw new Error("container/tools.json: no rust toolchain to check against");
  }
  const findings: string[] = [];
  for (const file of Object.keys(workflows).sort()) {
    const text = workflows[file] ?? "";
    for (const step of rustStepsIn(file, text)) {
      const value = step.toolchain;
      if (value === undefined) {
        findings.push(
          `${file}: dtolnay/rust-toolchain names no toolchain; container/tools.json pins Rust ${rust.version}`,
        );
        continue;
      }
      const ref = RUST_OUTPUT_REFERENCE.exec(value);
      if (ref !== null) {
        findings.push(...rustReaderFindings(step, ref[1] ?? ""));
      } else if (value !== rust.version) {
        findings.push(
          `${file}: installs Rust toolchain "${value}"; container/tools.json pins ${rust.version}`,
        );
      }
    }
    blankComments(text).forEach((line, i) => {
      if (/rustup/i.test(line)) {
        findings.push(
          `${file}: line ${
            i + 1
          } uses rustup, which this rule cannot check against the manifest pin`,
        );
      }
      const key = keyOf(line);
      if (!key.startsWith("uses:")) return;
      const value = scalarValue(key.slice(5));
      if (
        (value.includes("rust-toolchain") || value.includes("setup-rust")) &&
        !value.startsWith(RUST_ACTION_PREFIX)
      ) {
        const action = value.split("@")[0];
        findings.push(
          `${file}: line ${
            i + 1
          } installs Rust through ${action}, which this rule cannot check against the manifest pin`,
        );
      }
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Literal fixtures (not read from the repository)
// ---------------------------------------------------------------------------

const ACTIONLINT_SHA = "3".repeat(64);
const ACTIONLINT_SHA_OTHER = "7".repeat(64);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function fixtureManifest(): ToolManifest {
  return {
    toolchains: [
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
  actionlintVersion = "1.7.12",
  actionlintSha = ACTIONLINT_SHA,
): string {
  return actionlintStep(actionlintVersion, actionlintSha);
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

Deno.test("ci parity - an altered actionlint version is reported with both values (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts("1.7.11"),
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [
      'validate-scripts.yml: actionlint ACTIONLINT_VERSION "1.7.11" disagrees with container/tools.json version "1.7.12"',
    ],
  );
});

Deno.test("ci parity - an altered actionlint sha256 is reported with both values (Issue #6017)", () => {
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validateScripts("1.7.12", ACTIONLINT_SHA_OTHER),
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    [
      `validate-scripts.yml: actionlint ACTIONLINT_SHA256 "${ACTIONLINT_SHA_OTHER}" disagrees with container/tools.json sha256.amd64 "${ACTIONLINT_SHA}"`,
    ],
  );
});

Deno.test("ci parity - an altered second actionlint version is reported when the first matches (Issue #6017)", () => {
  const validate = [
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
    "      - name: Install actionlint",
    "        env:",
    `          ACTIONLINT_SHA256: "${ACTIONLINT_SHA}"`,
    "        run: |",
    "          actionlint -version",
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    ["validate-scripts.yml: no ACTIONLINT_VERSION pin found"],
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
    `      # ACTIONLINT_VERSION: "1.7.11"`,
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

Deno.test("ci parity - a huge unterminated ACTIONLINT_VERSION value is a bounded missing-pin finding (Issue #6017)", () => {
  const hostile = 'ACTIONLINT_VERSION: "' + " ".repeat(50000);
  const validate = [
    hostile,
    `          ACTIONLINT_SHA256: "${ACTIONLINT_SHA}"`,
  ].join("\n");
  assertEquals(
    toolPinDrift(fixtureManifest(), {
      "validate-scripts.yml": validate,
      "markdown-lint.yml": markdownLint("0.24.1"),
    }),
    ["validate-scripts.yml: no ACTIONLINT_VERSION pin found"],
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

Deno.test("ci parity - matching Action SHAs and labels in trailing and leading comment forms yield no findings (Issue #6017)", () => {
  const ci = [
    "jobs:",
    "  build:",
    "    steps:",
    `      - uses: actions/checkout@${SHA_A} # v7.0.1`,
  ].join("\n");
  const release = [
    "jobs:",
    "  release:",
    "    steps:",
    "      # actions/checkout@v7.0.1",
    `      - uses: actions/checkout@${SHA_A}`,
  ].join("\n");
  assertEquals(
    actionPinDrift(CATALOGUE, { "ci.yml": ci, "release.yml": release }),
    { findings: [], compared: 1 },
  );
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

Deno.test("ci parity - a catalogue pin with no version comment is reported as a missing label (Issue #6017)", () => {
  assertEquals(
    actionPinDrift(CATALOGUE, {
      "ci.yml": `- uses: actions/checkout@${SHA_A}`,
    }),
    {
      findings: [
        'ci.yml:1: actions/checkout label missing but the catalogue version is "v7.0.1"',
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

Deno.test("ci parity - a non-catalogue action used consistently across workflows yields no findings (Issue #6017)", () => {
  const ci = `- uses: owner/tool@${SHA_C} # v1.2.3`;
  const release = `- uses: owner/tool/sub@${SHA_C} # v1.2.3`;
  assertEquals(
    actionPinDrift(CATALOGUE, { "ci.yml": ci, "release.yml": release }),
    { findings: [], compared: 0 },
  );
});

// ---------------------------------------------------------------------------
// Fixture tests: PowerShell rule
// ---------------------------------------------------------------------------

const PWSH_STEP = [
  "      - name: Install the pinned PowerShell",
  "        run: |",
  "          set -euo pipefail",
  "          sudo env CURL_RETRY=1 \\",
  `            ${PWSH_MANIFEST_ENV} \\`,
  `            ${PWSH_INSTALL}`,
];
const INTEGRATION_STEP = [
  "      - name: Deno integration tests",
  "        run: |",
  `          ${INTEGRATION_RUN}`,
];

const SHARD_STEP = [
  "      - name: Deno tests (shard 1 of 4)",
  "        run: |",
  `          ${SHARD_RUN} 0 4`,
];

function pwshWorkflow(
  integrationSteps: readonly string[],
  validateSteps: readonly string[] = [],
  shardSteps: readonly string[] = [...PWSH_STEP, ...SHARD_STEP],
  shardRunner = "ubuntu-latest",
): string {
  return [
    "jobs:",
    "  validate:",
    "    steps:",
    ...validateSteps,
    "  tests:",
    `    runs-on: ${shardRunner}`,
    "    steps:",
    ...shardSteps,
    "  integration-tests:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...integrationSteps,
    "  run-mode:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...PWSH_STEP,
    `      - run: ${RUN_MODE_RUN}`,
    "  other:",
    "    steps:",
    "      - run: echo done",
  ].join("\n");
}

const PWSH_FILE = "validate-scripts.yml";

Deno.test("ci parity - a well-formed pwsh install in integration-tests yields no findings (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...PWSH_STEP, ...INTEGRATION_STEP]),
    }),
    [],
  );
});

Deno.test("ci parity - a presence check without the install is a missing-install finding (Issue #6017)", () => {
  const check = [
    "      - name: Check PowerShell is available",
    "        run: |",
    "          command -v pwsh",
    "          pwsh --version",
  ];
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...check, ...INTEGRATION_STEP]),
    }),
    [
      `${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`,
    ],
  );
});

Deno.test("ci parity - a pwsh install after the integration run is an ordering finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...INTEGRATION_STEP, ...PWSH_STEP]),
    }),
    [
      `${PWSH_FILE}: integration-tests installs pwsh after "${INTEGRATION_RUN}"`,
    ],
  );
});

Deno.test("ci parity - a commented-out pwsh install is a missing-install finding (Issue #6017)", () => {
  const commented = PWSH_STEP.map((l) => `      # ${l.trim()}`);
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...commented, ...INTEGRATION_STEP]),
    }),
    [
      `${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`,
    ],
  );
});

Deno.test("ci parity - a pwsh install pointing at another manifest is a manifest finding (Issue #6017)", () => {
  const other = PWSH_STEP.map((l) =>
    l.replace("container/tools.json", "other/tools.json")
  );
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...other, ...INTEGRATION_STEP]),
    }),
    [
      `${PWSH_FILE}: integration-tests pwsh install does not set ${PWSH_MANIFEST_ENV}`,
    ],
  );
});

Deno.test("ci parity - a pwsh install only in another job is a missing-install finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(INTEGRATION_STEP, PWSH_STEP),
    }),
    [
      `${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`,
    ],
  );
});

function installStepWith(
  extra: readonly string[],
  install: string = PWSH_INSTALL,
): string[] {
  return [
    "      - name: Install the pinned PowerShell",
    ...extra,
    "        run: |",
    "          set -euo pipefail",
    "          sudo env CURL_RETRY=1 \\",
    `            ${PWSH_MANIFEST_ENV} \\`,
    `            ${install}`,
  ];
}

Deno.test("ci parity - a pwsh install step guarded by if is a finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([
        ...installStepWith(["        if: false"]),
        ...INTEGRATION_STEP,
      ]),
    }),
    [`${PWSH_FILE}: integration-tests pwsh install step is conditional (if:)`],
  );
});

Deno.test("ci parity - a pwsh install step with continue-on-error is a finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([
        ...installStepWith(["        continue-on-error: true"]),
        ...INTEGRATION_STEP,
      ]),
    }),
    [
      `${PWSH_FILE}: integration-tests pwsh install step may fail silently (continue-on-error:)`,
    ],
  );
});

Deno.test("ci parity - a pwsh install written with || true is a missing-install finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([
        ...installStepWith([], `${PWSH_INSTALL} || true`),
        ...INTEGRATION_STEP,
      ]),
    }),
    [`${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`],
  );
});

Deno.test("ci parity - a pwsh install only inside an echo is a missing-install finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([
        ...installStepWith([], `echo "${PWSH_INSTALL}"`),
        ...INTEGRATION_STEP,
      ]),
    }),
    [`${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`],
  );
});

Deno.test("ci parity - pwsh used in another job is a runner-pwsh finding (Issue #6017)", () => {
  const validate = [
    "      - name: Version",
    "        run: |",
    "          pwsh --version",
  ];
  // Line 1 `jobs:`, 2 `validate:`, 3 `steps:`, 4-5 step header, 6 the call.
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...PWSH_STEP, ...INTEGRATION_STEP], validate),
    }),
    [`${PWSH_FILE}:6: uses the runner's pwsh without the pinned install`],
  );
});

Deno.test("ci parity - a line naming pwsh.sh only is not a runner-pwsh finding (Issue #6017)", () => {
  const validate = [
    "      - name: List",
    "        run: |",
    "          ls container/toolchains/pwsh.sh",
  ];
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([...PWSH_STEP, ...INTEGRATION_STEP], validate),
    }),
    [],
  );
});

Deno.test("ci parity - a missing workflow or job fails closed for pwsh (Issue #6017)", () => {
  assertEquals(pwshInstallDrift({}), [
    "validate-scripts.yml: workflow file missing, the pwsh install cannot be checked",
  ]);
  assertEquals(pwshInstallDrift({ [PWSH_FILE]: "jobs:\n  validate:\n" }), [
    `${PWSH_FILE}: no integration-tests job found`,
    `${PWSH_FILE}: no tests job found`,
    `${PWSH_FILE}: no run-mode job found`,
  ]);
});

Deno.test("ci parity - a shard job running the suites on the runner's pwsh is a missing-install finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(
        [...PWSH_STEP, ...INTEGRATION_STEP],
        [],
        SHARD_STEP,
      ),
    }),
    [`${PWSH_FILE}: tests does not run "${PWSH_INSTALL}"`],
  );
});

Deno.test("ci parity - a shard job installing pwsh after the shard run is an ordering finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(
        [...PWSH_STEP, ...INTEGRATION_STEP],
        [],
        [...SHARD_STEP, ...PWSH_STEP],
      ),
    }),
    [`${PWSH_FILE}: tests installs pwsh after "${SHARD_RUN}"`],
  );
});

Deno.test("ci parity - a shard install guarded by if is a finding (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(
        [...PWSH_STEP, ...INTEGRATION_STEP],
        [],
        [...installStepWith(["        if: false"]), ...SHARD_STEP],
      ),
    }),
    [`${PWSH_FILE}: tests pwsh install step is conditional (if:)`],
  );
});

Deno.test("ci parity - a pwsh job on a Windows or macOS runner is a runner-OS finding (Issue #6017)", () => {
  for (const runner of ["windows-latest", "macos-14", "${{ matrix.os }}"]) {
    assertEquals(
      pwshInstallDrift({
        [PWSH_FILE]: pwshWorkflow(
          [...PWSH_STEP, ...INTEGRATION_STEP],
          [],
          [...PWSH_STEP, ...SHARD_STEP],
          runner,
        ),
      }),
      [
        `${PWSH_FILE}: tests runs-on "${runner}" is not an Ubuntu runner the Linux pwsh install supports`,
      ],
    );
  }
});

Deno.test("ci parity - a pwsh job on an Ubuntu arm runner yields no findings (Issue #6017)", () => {
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(
        [...PWSH_STEP, ...INTEGRATION_STEP],
        [],
        [...PWSH_STEP, ...SHARD_STEP],
        "ubuntu-24.04-arm",
      ),
    }),
    [],
  );
});

Deno.test("ci parity - the shard script run in a job without the install is a finding (Issue #6017)", () => {
  // Line 1 `jobs:`, 2 `validate:`, 3 `steps:`, 4-5 step header, 6 the call.
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow(
        [...PWSH_STEP, ...INTEGRATION_STEP],
        SHARD_STEP,
      ),
    }),
    [
      `${PWSH_FILE}:6: runs "${SHARD_RUN}" outside the tests job's pinned pwsh install`,
    ],
  );
});

Deno.test("ci parity - a 50,000-character whitespace line in integration-tests stays bounded for pwsh (Issue #6017)", () => {
  const hostile = " ".repeat(50000) + "x";
  assertEquals(
    pwshInstallDrift({
      [PWSH_FILE]: pwshWorkflow([hostile, ...INTEGRATION_STEP]),
    }),
    [
      `${PWSH_FILE}: integration-tests does not run "${PWSH_INSTALL}"`,
    ],
  );
});

// ---------------------------------------------------------------------------
// Fixture tests: Rust toolchain rule
// ---------------------------------------------------------------------------

const RUST_MANIFEST: ToolManifest = {
  toolchains: [{ id: "rust", version: "1.99.1", sha256: {} }],
};
const RUST_SHA = "d915a31d3cb64096b97269d1c7dd6373c82e7d31";
const RUST_FILE = "cargo-audit.yml";
const RUST_OUTPUT = "${{ steps.rust.outputs.version }}";

const RUST_READER_STEP = [
  "      - name: Read the container's pinned Rust version",
  "        id: rust",
  "        if: hashFiles('Cargo.lock') != ''",
  "        run: |",
  "          set -euo pipefail",
  `          ${RUST_READER_LINE}`,
  '          echo "version=${version}" >> "$GITHUB_OUTPUT"',
];

function rustInstallStep(withLines: readonly string[]): string[] {
  return [
    `      - uses: dtolnay/rust-toolchain@${RUST_SHA} # v1`,
    "        if: hashFiles('Cargo.lock') != ''",
    ...withLines,
  ];
}

function rustWorkflow(...steps: readonly (readonly string[])[]): string {
  return [
    "jobs:",
    "  audit:",
    "    steps:",
    "      - uses: actions/checkout@" + SHA_A + " # v7.0.1",
    ...steps.flat(),
    "      - run: cargo audit",
  ].join("\n");
}

function rustDrift(yaml: string): string[] {
  return rustToolchainDrift(RUST_MANIFEST, { [RUST_FILE]: yaml });
}

function rustLiteral(toolchain: string): string {
  return rustWorkflow(rustInstallStep(["        with:", toolchain]));
}

Deno.test("ci parity - a rust toolchain read from the manifest by an earlier step yields no findings (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustWorkflow(
        RUST_READER_STEP,
        rustInstallStep([
          "        with:",
          `          toolchain: ${RUST_OUTPUT}`,
        ]),
      ),
    ),
    [],
  );
});

Deno.test("ci parity - a rust toolchain literal equal to the manifest version yields no findings (Issue #6017)", () => {
  assertEquals(rustDrift(rustLiteral("          toolchain: 1.99.1")), []);
});

Deno.test("ci parity - a floating stable rust toolchain is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustLiteral("          toolchain: stable")), [
    `${RUST_FILE}: installs Rust toolchain "stable"; container/tools.json pins 1.99.1`,
  ]);
});

Deno.test("ci parity - a quoted rust toolchain with a trailing comment is read without both (Issue #6017)", () => {
  assertEquals(
    rustDrift(rustLiteral('          toolchain: "stable" # floating')),
    [
      `${RUST_FILE}: installs Rust toolchain "stable"; container/tools.json pins 1.99.1`,
    ],
  );
});

Deno.test("ci parity - a rust toolchain other than the manifest version is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustLiteral("          toolchain: 1.100.1")), [
    `${RUST_FILE}: installs Rust toolchain "1.100.1"; container/tools.json pins 1.99.1`,
  ]);
});

Deno.test("ci parity - a dtolnay step naming no toolchain is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustWorkflow(rustInstallStep([]))), [
    `${RUST_FILE}: dtolnay/rust-toolchain names no toolchain; container/tools.json pins Rust 1.99.1`,
  ]);
});

const RUST_OUTPUT_WITH = [
  "        with:",
  `          toolchain: ${RUST_OUTPUT}`,
];
const NO_READER_FINDING =
  `${RUST_FILE}: toolchain reads steps.rust.outputs.version but no earlier step rust reads the rust version from container/tools.json`;

Deno.test("ci parity - an output reference with no reader step is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustWorkflow(rustInstallStep(RUST_OUTPUT_WITH))), [
    NO_READER_FINDING,
  ]);
});

Deno.test("ci parity - a reader step that selects another toolchain is reported (Issue #6017)", () => {
  const node = RUST_READER_STEP.map((l) =>
    l.replace('.id == "rust"', '.id == "node"')
  );
  assertEquals(
    rustDrift(rustWorkflow(node, rustInstallStep(RUST_OUTPUT_WITH))),
    [NO_READER_FINDING],
  );
});

Deno.test("ci parity - a reader step placed after the dtolnay step is reported (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustWorkflow(rustInstallStep(RUST_OUTPUT_WITH), RUST_READER_STEP),
    ),
    [NO_READER_FINDING],
  );
});

Deno.test("ci parity - a reader step with continue-on-error is reported (Issue #6017)", () => {
  const silent = [
    ...RUST_READER_STEP.slice(0, 3),
    "        continue-on-error: true",
    ...RUST_READER_STEP.slice(3),
  ];
  assertEquals(
    rustDrift(rustWorkflow(silent, rustInstallStep(RUST_OUTPUT_WITH))),
    [
      `${RUST_FILE}: step rust reading the rust version may fail silently (continue-on-error)`,
    ],
  );
});

Deno.test("ci parity - a commented-out rust toolchain is never read (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustWorkflow(
        rustInstallStep([
          "        with:",
          "          # toolchain: 1.99.1",
          "          toolchain: stable",
        ]),
      ),
    ),
    [
      `${RUST_FILE}: installs Rust toolchain "stable"; container/tools.json pins 1.99.1`,
    ],
  );
});

Deno.test("ci parity - a rustup default in a run block is reported with its line (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  audit:",
    "    steps:",
    "      # Install Rust the floating way",
    "      - name: Install Rust",
    "        run: |",
    "          rustup default stable",
  ].join("\n");
  assertEquals(rustDrift(yaml), [
    `${RUST_FILE}: line 7 uses rustup, which this rule cannot check against the manifest pin`,
  ]);
});

function rustupYaml(...runLines: string[]): string {
  return [
    "jobs:",
    "  audit:",
    "    steps:",
    "      - name: Install Rust",
    "        run: |",
    ...runLines.map((l) => `          ${l}`),
  ].join("\n");
}
const RUSTUP_FINDING = (n: number) =>
  `${RUST_FILE}: line ${n} uses rustup, which this rule cannot check against the manifest pin`;

Deno.test("ci parity - a rustup continued onto the next line is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustupYaml("rustup \\", "  default stable")), [
    RUSTUP_FINDING(6),
  ]);
});

Deno.test("ci parity - a rustup default with a double space is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustupYaml("rustup  default stable")), [
    RUSTUP_FINDING(6),
  ]);
});

Deno.test("ci parity - a rustup toolchain add is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustupYaml("rustup toolchain add stable")), [
    RUSTUP_FINDING(6),
  ]);
});

Deno.test("ci parity - a rustup override set is reported (Issue #6017)", () => {
  assertEquals(rustDrift(rustupYaml("rustup override set stable")), [
    RUSTUP_FINDING(6),
  ]);
});

Deno.test("ci parity - the sh.rustup.rs installer is reported (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustupYaml(
        "curl -sSf https://sh.rustup.rs | sh -s -- --default-toolchain stable",
      ),
    ),
    [RUSTUP_FINDING(6)],
  );
});

Deno.test("ci parity - a step name that mentions rustup is reported (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  audit:",
    "    steps:",
    "      - name: Not using RustUp here",
    "        run: cargo audit",
  ].join("\n");
  assertEquals(rustDrift(yaml), [RUSTUP_FINDING(4)]);
});

Deno.test("ci parity - another Rust installer action is reported as unchecked (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  audit:",
    "    steps:",
    `      - uses: actions-rust-lang/setup-rust-toolchain@${RUST_SHA} # v1`,
    "        with:",
    "          toolchain: stable",
  ].join("\n");
  assertEquals(rustDrift(yaml), [
    `${RUST_FILE}: line 4 installs Rust through actions-rust-lang/setup-rust-toolchain, which this rule cannot check against the manifest pin`,
  ]);
});

Deno.test("ci parity - a reader writing a different version is reported (Issue #6017)", () => {
  const stable = RUST_READER_STEP.map((l) =>
    l.replace('"version=${version}"', '"version=stable"')
  );
  assertEquals(
    rustDrift(rustWorkflow(stable, rustInstallStep(RUST_OUTPUT_WITH))),
    [NO_READER_FINDING],
  );
});

Deno.test("ci parity - a reader in an earlier job does not serve a later job (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  first:",
    "    steps:",
    ...RUST_READER_STEP,
    "  second:",
    "    steps:",
    ...rustInstallStep(RUST_OUTPUT_WITH),
  ].join("\n");
  assertEquals(rustDrift(yaml), [NO_READER_FINDING]);
});

function namedRustStep(withLines: readonly string[]): string[] {
  return [
    "      - name: Install Rust",
    `        uses: dtolnay/rust-toolchain@${RUST_SHA} # v1`,
    ...withLines,
  ];
}

Deno.test("ci parity - a dtolnay step opened by name with uses on the next line is read (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustWorkflow(RUST_READER_STEP, namedRustStep(RUST_OUTPUT_WITH)),
    ),
    [],
  );
  assertEquals(
    rustDrift(
      rustWorkflow(
        namedRustStep(["        with:", "          toolchain: stable"]),
      ),
    ),
    [`${RUST_FILE}: installs Rust toolchain "stable"; container/tools.json pins 1.99.1`],
  );
});

Deno.test("ci parity - a comment block above the dtolnay step does not change the result (Issue #6017)", () => {
  assertEquals(
    rustDrift(
      rustWorkflow(
        RUST_READER_STEP,
        ["      # one", "      # two", "      # three"],
        rustInstallStep(RUST_OUTPUT_WITH),
      ),
    ),
    [],
  );
});

Deno.test("ci parity - an empty toolchain value names no toolchain (Issue #6017)", () => {
  const NO_TOOLCHAIN =
    `${RUST_FILE}: dtolnay/rust-toolchain names no toolchain; container/tools.json pins Rust 1.99.1`;
  assertEquals(rustDrift(rustLiteral("          toolchain:")), [NO_TOOLCHAIN]);
  assertEquals(rustDrift(rustLiteral("          toolchain: # pinned below")), [
    NO_TOOLCHAIN,
  ]);
});

Deno.test("ci parity - a non-rust action with a toolchain input is not a rust finding (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  build:",
    "    steps:",
    `      - uses: example/setup-go@${SHA_B} # v1`,
    "        with:",
    "          toolchain: stable",
  ].join("\n");
  assertEquals(rustDrift(yaml), []);
});

Deno.test("ci parity - 50,000-space toolchain and uses lines give the exact finding (Issue #6017)", () => {
  const yaml = [
    "jobs:",
    "  audit:",
    "    steps:",
    `      - uses: dtolnay/rust-toolchain@${RUST_SHA} # v1` +
    " ".repeat(50000),
    "        with:",
    "          toolchain:" + " ".repeat(50000) + "x",
  ].join("\n");
  assertEquals(rustDrift(yaml), [
    `${RUST_FILE}: installs Rust toolchain "x"; container/tools.json pins 1.99.1`,
  ]);
});

Deno.test("ci parity - the rust rule throws when the manifest has no rust toolchain (Issue #6017)", () => {
  let message = "";
  try {
    rustToolchainDrift({ toolchains: [] }, {});
  } catch (e) {
    message = (e as Error).message;
  }
  assertEquals(
    message,
    "container/tools.json: no rust toolchain to check against",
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
  // Positive control: each tool this file checks must be parsed, so the drift
  // check cannot pass vacuously on a renamed env key or a moved install line.
  const pins = collectToolPins(workflows);
  for (const tool of ["actionlint", "markdownlint-cli2"]) {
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

Deno.test("ci parity - live integration-tests and tests shards install the container's pinned pwsh (Issue #6017)", async () => {
  const workflows = await loadLiveWorkflows();
  // Positive control: the live job block must contain the fragment invocation.
  const live = findWorkflow(workflows, "validate-scripts.yml");
  assert(live !== undefined, "validate-scripts.yml not found");
  const block = integrationJobBlock(activeText(live.text));
  assert(block !== undefined, "integration-tests job not found");
  assertStringIncludes(block, PWSH_INSTALL);
  // Positive control for the shard job too: it must contain the shard run.
  const lines = activeText(live.text).split("\n");
  const shards = jobRange(lines, "tests");
  assert(shards !== undefined, "tests job not found");
  const shardBlock = lines.slice(shards.start, shards.end).join("\n");
  assertStringIncludes(shardBlock, SHARD_RUN);
  assertStringIncludes(shardBlock, PWSH_INSTALL);
  assertEquals(pwshInstallDrift(workflows), []);
});

Deno.test("ci parity - live workflows install the container's pinned Rust toolchain (Issue #6017)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const workflows = await loadLiveWorkflows();
  // Positive control: both cargo workflows must be parsed, so the rule cannot
  // pass vacuously on a renamed action or a moved toolchain input.
  const steps = rustToolchainSteps(workflows);
  for (const name of ["cargo-audit.yml", "cargo-upgrade.yml"]) {
    const step = steps.find((s) => s.file.endsWith(`/${name}`));
    assert(step !== undefined, `no dtolnay/rust-toolchain step in ${name}`);
    assertEquals(step.toolchain, "${{ steps.rust.outputs.version }}");
  }
  assertEquals(rustToolchainDrift(manifest, workflows), []);
});
