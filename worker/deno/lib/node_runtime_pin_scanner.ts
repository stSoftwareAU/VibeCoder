/**
 * Native Node runtime pin pre-filer for the github-actions-audit template
 * (Issue #6015).
 *
 * Node 26 through 26.15.0 has a critical V8 `JSON.parse` vulnerability, and
 * the December 2026 security releases set patched floors on the 22 and 24
 * lines. A workflow whose `actions/setup-node` step selects a floating alias
 * (`lts/*`, `latest`, `24`), a vulnerable release, an unsupported line, or no
 * version at all can install a vulnerable runtime. The rule itself lives in
 * `node_runtime_policy.ts`; this scanner only walks the workflow files and
 * reports each offending step.
 *
 * One finding per offending `actions/setup-node` step, `severity:high`:
 *
 *   - `BP-NODE-RUNTIME-<workflow>-<job>-<step index>` — the step's
 *     `node-version` is floating, vulnerable or unsupported, or cannot be
 *     verified from this file alone (an expression other than a plain matrix
 *     reference, or `node-version-file`).
 *   - `BP-NODE-RUNTIME-<workflow>-UNPARSEABLE` — the YAML did not parse but
 *     mentions `setup-node`.
 *
 * The scan reports only. Per the per-repo isolation rule (Issue #3239) the
 * YAML fix rides a normal per-repo worker PR.
 *
 * Pure aside from reading the already-parsed {@link WorkflowFile}. Malformed
 * input is handled by the `isRecord` guards (an unparseable file that mentions
 * `setup-node` is reported as unverifiable); nothing is caught.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { workflowIdSlug } from "./milestone_branch_filter_scanner.ts";
import {
  assessNodeVersion,
  NODE_RUNTIME_LINES,
} from "./node_runtime_policy.ts";
import {
  isFindingSuppressed,
  type WorkflowFile,
  type WorkflowFindingSeverity,
} from "./workflow_scan_common.ts";

/** A single Node runtime pin finding. */
export interface NodeRuntimePinFinding {
  /** Stable id `BP-NODE-RUNTIME-<workflow>-<job>-<step index>`. */
  findingId: string;
  /** Repo-relative workflow path. */
  workflowPath: string;
  /** Always `high`: a vulnerable runtime runs the repo's own code. */
  severity: WorkflowFindingSeverity;
  /** Issue title (carries the severity emoji prefix). */
  title: string;
  /** File the finding is raised against (the workflow path). */
  file: string;
  /** Best-effort 1-based line the finding cites. */
  lines: number;
  /** `## Why this matters` rationale. */
  whyItMatters: string;
  /** `## Suggested fix` guidance. */
  suggestedFix: string;
  /** `## Evidence` block. */
  evidence: string;
}

/** Options for {@link scanNodeRuntimePins}. */
export interface ScanNodeRuntimePinsOptions {
  /** Stable ids suppressed by prior triage — skip these findings. */
  suppressedIds?: Iterable<string>;
  /** Stable ids already open as findings — skip these findings. */
  knownOpenFindingIds?: Iterable<string>;
  /**
   * Contents of the files named by `node-version-file`, keyed by the path as
   * written in the workflow; `null` means missing or unreadable. When given
   * (the audit, which runs inside the repository checkout), a plain version
   * file is judged by its content. When absent (the purely file-scoped
   * callers), `node-version-file` is reported as unverifiable.
   */
  versionFiles?: ReadonlyMap<string, string | null>;
}

type Mapping = Record<string, unknown>;

function isRecord(value: unknown): value is Mapping {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SETUP_NODE_USES = /^actions\/setup-node@/i;
const SETUP_NODE_LINE = /actions\/setup-node@/i;
const MATRIX_REFERENCE = /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/;

/**
 * True for a step mapping whose `uses` names actions/setup-node. This is the
 * one owner of that match (Issue #6015), shared with the test validators so
 * they cannot drift from the scanner.
 */
export function isSetupNodeStep(step: unknown): boolean {
  return isRecord(step) && typeof step["uses"] === "string" &&
    SETUP_NODE_USES.test(step["uses"].trim());
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
    /^-+|-+$/g,
    "",
  );
}

/** Problems found for one value, each naming the value and its cause. */
function problemsForValue(value: string): string[] {
  const verdict = assessNodeVersion(value);
  switch (verdict.kind) {
    case "patched":
      return [];
    case "floating":
      return [`\`${verdict.value}\` is a floating alias`];
    case "unsupported":
      return [
        `\`${verdict.value}\`: line ${verdict.line} is not a supported ` +
        "release line",
      ];
    case "vulnerable":
      return [
        `\`${verdict.value}\` is below the patched floor ${verdict.floor}`,
      ];
  }
}

/**
 * Problems for a `node-version-file` step. Without `versionFiles` the file
 * cannot be read here, so the step is unverifiable. With it, a plain version
 * file (one exact release, optionally `v`-prefixed) is judged by its content;
 * a missing, unreadable or non-plain file is reported naming what was read.
 */
function problemsForVersionFile(
  rawPath: unknown,
  versionFiles: ReadonlyMap<string, string | null> | undefined,
): string[] {
  if (versionFiles === undefined) {
    return [
      "`node-version-file` is unverifiable here: the version lives in " +
      "that file, which a file-scoped check cannot read",
    ];
  }
  const path = typeof rawPath === "string" ? rawPath.trim() : "";
  if (path === "" || path.includes("${{")) {
    return [
      "`node-version-file` does not name a plain path and is unverifiable",
    ];
  }
  const content = versionFiles.get(path);
  if (content === undefined || content === null) {
    return [`\`node-version-file\` \`${path}\` is missing or unreadable`];
  }
  const lines = content.split("\n").map((l) => l.trim()).filter((l) =>
    l !== "" && !l.startsWith("#")
  );
  if (lines.length !== 1) {
    return [
      `\`node-version-file\` \`${path}\` is not a plain version file ` +
      "(expected one exact release)",
    ];
  }
  const value = (lines[0] as string).replace(/^v(?=\d)/, "");
  return problemsForValue(value).map((p) =>
    `\`node-version-file\` \`${path}\` holds ${p}`
  );
}

/** Every plain path a `node-version-file` step names, for the audit to read. */
export function nodeVersionFilePaths(
  files: readonly WorkflowFile[],
): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    if (!isRecord(file.parsed)) continue;
    for (const site of collectSteps(file.parsed, file.kind)) {
      const withBlock = isRecord(site.step["with"]) ? site.step["with"] : {};
      if ("node-version" in withBlock) continue;
      const raw = withBlock["node-version-file"];
      if (typeof raw !== "string") continue;
      const path = raw.trim();
      if (path !== "" && !path.includes("${{")) paths.add(path);
    }
  }
  return [...paths].sort();
}

/** Problems for one setup-node step's `with:` block. */
function problemsForStep(
  step: Mapping,
  job: Mapping | null,
  versionFiles: ReadonlyMap<string, string | null> | undefined,
): string[] {
  const withBlock = isRecord(step["with"]) ? step["with"] : {};
  const hasVersion = "node-version" in withBlock;
  if (!hasVersion) {
    if ("node-version-file" in withBlock) {
      return problemsForVersionFile(
        withBlock["node-version-file"],
        versionFiles,
      );
    }
    return [
      "no `node-version` is set, so the runner's preinstalled Node is used " +
      "(a floating runtime)",
    ];
  }
  const raw = withBlock["node-version"];
  if (typeof raw === "number") {
    return [`\`${raw}\` is a floating alias (a YAML number names a line)`];
  }
  if (typeof raw !== "string") {
    return ["`node-version` is not a string and is unverifiable"];
  }
  const matrix = MATRIX_REFERENCE.exec(raw.trim());
  if (matrix !== null) {
    const key = matrix[1] as string;
    const strategy = job !== null && isRecord(job["strategy"])
      ? job["strategy"]
      : {};
    const ref = raw.trim();
    const matrixValue = strategy["matrix"];
    if (!isRecord(matrixValue)) {
      return [
        `\`${ref}\` is unverifiable: \`strategy.matrix\` is not a plain ` +
        "mapping (for example a computed expression)",
      ];
    }
    const isVersion = (v: unknown) =>
      typeof v === "string" || typeof v === "number";
    const values: unknown[] = [];
    if (key in matrixValue) {
      const list = matrixValue[key];
      if (!Array.isArray(list) || !list.every(isVersion)) {
        return [
          `\`${ref}\` is unverifiable: \`matrix.${key}\` is not a plain ` +
          "list of versions",
        ];
      }
      values.push(...list);
    }
    if ("include" in matrixValue) {
      const include = matrixValue["include"];
      if (!Array.isArray(include)) {
        return [
          `\`${ref}\` is unverifiable: \`matrix.include\` is not a list`,
        ];
      }
      for (const entry of include) {
        if (!isRecord(entry) || !(key in entry)) continue;
        if (!isVersion(entry[key])) {
          return [
            `\`${ref}\` is unverifiable: a \`matrix.include\` entry's ` +
            `\`${key}\` is not a plain version`,
          ];
        }
        values.push(entry[key]);
      }
    }
    if (values.length === 0) {
      return [
        `\`${ref}\` is unverifiable: \`matrix.${key}\` supplies no versions`,
      ];
    }
    return values.flatMap((v) => problemsForValue(String(v)));
  }
  if (raw.includes("${{")) {
    return [`\`${raw.trim()}\` is an expression and is unverifiable`];
  }
  const entries = raw.split("\n").map((s) => s.trim()).filter((s) => s !== "");
  if (entries.length === 0) {
    return ["an empty `node-version` is a floating runtime"];
  }
  return entries.flatMap(problemsForValue);
}

/** Where a setup-node step sits: its container and job name. */
interface StepSite {
  jobName: string;
  job: Mapping | null;
  step: Mapping;
  index: number;
}

/** Every setup-node step in traversal order. */
function collectSteps(parsed: Mapping, kind: WorkflowFile["kind"]): StepSite[] {
  const sites: StepSite[] = [];
  const visit = (jobName: string, job: Mapping | null, steps: unknown) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((step, index) => {
      if (!isSetupNodeStep(step)) return;
      sites.push({ jobName, job, step: step as Mapping, index });
    });
  };
  if (kind === "composite-action") {
    if (isRecord(parsed["runs"])) visit("runs", null, parsed["runs"]["steps"]);
  } else if (isRecord(parsed["jobs"])) {
    for (const [name, job] of Object.entries(parsed["jobs"])) {
      if (isRecord(job)) visit(name, job, job["steps"]);
    }
  }
  return sites;
}

/** Line numbers of non-comment `actions/setup-node@` mentions. */
function setupNodeLines(rawText: string): number[] {
  const out: number[] = [];
  rawText.split("\n").forEach((line, i) => {
    if (line.trimStart().startsWith("#")) return;
    if (SETUP_NODE_LINE.test(line)) out.push(i + 1);
  });
  return out;
}

function floorList(): string {
  return NODE_RUNTIME_LINES.map((p) => `${p.line}.x: ${p.floor}`).join(", ");
}

function buildFinding(
  file: WorkflowFile,
  findingId: string,
  line: number,
  where: string,
  problems: string[],
): NodeRuntimePinFinding {
  const list = problems.join("; ");
  return {
    findingId,
    workflowPath: file.path,
    file: file.path,
    severity: "high",
    title: `🔴 Node runtime not pinned to a patched release in ` +
      `\`${file.path}\` (${list})`,
    lines: line,
    whyItMatters:
      `${where} installs Node through \`actions/setup-node\` without an ` +
      "exact, patched release. A floating alias, a release below its line's " +
      "patched floor or an unsupported line can install a Node with known " +
      "critical vulnerabilities (a V8 `JSON.parse` flaw on Node 26 before " +
      "its fix, and the December 2026 security releases on 22 and 24). " +
      "This concerns the runtime `setup-node` installs, not the Node a " +
      "JavaScript action's `runs.using` embeds, which GitHub ships with the " +
      "runner (Issue #6015).",
    suggestedFix:
      "Pin `with.node-version` to an exact patched release of the line the " +
      `repo supports (patched floors: ${floorList()}). Do not move an ` +
      "intentional Node 24 workflow to 26; pin a patched 24 release " +
      "instead. Where the version comes from `node-version-file` or an " +
      "expression, make sure every value it can take is an exact patched " +
      "release.",
    evidence: `\`${file.path}\`:${line} — ${where}: ${list}`,
  };
}

/**
 * Scan every workflow and composite action for `actions/setup-node` steps
 * that do not pin an exact patched Node release. Findings suppressed by an
 * in-source marker, `suppressedIds` or `knownOpenFindingIds` are dropped.
 * Sorted by stable id.
 */
export function scanNodeRuntimePins(
  files: readonly WorkflowFile[],
  opts: ScanNodeRuntimePinsOptions = {},
): NodeRuntimePinFinding[] {
  const suppressed = new Set(opts.suppressedIds ?? []);
  const knownOpen = new Set(opts.knownOpenFindingIds ?? []);
  const findings: NodeRuntimePinFinding[] = [];
  const keep = (file: WorkflowFile, id: string, line: number): boolean =>
    !suppressed.has(id) && !knownOpen.has(id) &&
    !isFindingSuppressed(file, line, id);

  for (const file of files) {
    const slugged = workflowIdSlug(file.path);
    if (!isRecord(file.parsed)) {
      if (!/setup-node/i.test(file.rawText)) continue;
      const id = `BP-NODE-RUNTIME-${slugged}-UNPARSEABLE`;
      const line = setupNodeLines(file.rawText)[0] ?? 1;
      if (!keep(file, id, line)) continue;
      findings.push(buildFinding(
        file,
        id,
        line,
        "this file",
        ["the YAML did not parse, so its `setup-node` step is unverifiable"],
      ));
      continue;
    }
    const lineNumbers = setupNodeLines(file.rawText);
    collectSteps(file.parsed, file.kind).forEach((site, i) => {
      const problems = problemsForStep(
        site.step,
        site.job,
        opts.versionFiles,
      );
      if (problems.length === 0) return;
      const id = `BP-NODE-RUNTIME-${slugged}-${
        slug(site.jobName)
      }-${site.index}`;
      const line = lineNumbers[i] ?? 1;
      if (!keep(file, id, line)) return;
      findings.push(buildFinding(
        file,
        id,
        line,
        `job \`${site.jobName}\` step ${site.index}`,
        problems,
      ));
    });
  }

  findings.sort((a, b) => a.findingId.localeCompare(b.findingId));
  return findings;
}
