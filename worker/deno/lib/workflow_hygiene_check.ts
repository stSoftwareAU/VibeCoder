/**
 * Quality gate check: GitHub Actions workflow hygiene (Issue #3716).
 *
 * Three invariants, all statically decidable from the workflow text:
 *
 * 1. **Every multi-line `run:` block starts with `set -euo pipefail`.**
 *    GitHub runs `run:` steps as `bash -e`, so an unset variable or a
 *    failing command mid-pipeline is silently ignored — the step still
 *    reports green. The security-notification block in
 *    `dependency-audit.yml` had drifted this way: a failed
 *    `notify-audit-failure` would have vanished into a green step, exactly
 *    the never-fail-silently class.
 *
 * 2. **One pinned SHA carries one version comment.** Actions are pinned to
 *    40-character commit SHAs (Issue #2123) and the corresponding tag is
 *    recorded in a comment beside the pin — leading (`# owner/action@v1`
 *    above the `uses:`) or trailing (`uses: owner/action@<sha> # v1`, the
 *    form emitted workflow templates render). When the same SHA is annotated
 *    `v6.0.0` in one workflow and `v6.0.2` in another, the comment — the
 *    only human-readable signal that makes SHA pinning auditable — is
 *    worthless.
 *
 * 3. **The dependency-audit trigger policy (Issue #5716).** Every release-bound
 *    non-draft PR runs the advisory scan, so `dependency-audit.yml`'s
 *    `pull_request` trigger carries no `paths`/`paths-ignore` filter, and the
 *    workflow has no `push` trigger.
 *
 * The scanning functions are pure and exported so they can be tested
 * behaviourally against literal workflow text.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { parse as parseYaml } from "@std/yaml/parse";

/** Kind of workflow-hygiene violation. */
export type WorkflowHygieneKind =
  | "missing-strict-mode"
  | "version-comment-drift"
  | "dependency-audit-trigger";

/** A single workflow-hygiene violation. */
export interface WorkflowHygieneViolation {
  kind: WorkflowHygieneKind;
  /** Repo-relative path of the offending workflow. */
  file: string;
  /** 1-based line number the violation anchors to. */
  line: number;
  /** Human-readable description of what is wrong. */
  detail: string;
}

/** Result of scanning a workflow directory. */
export interface WorkflowHygieneResult {
  violations: WorkflowHygieneViolation[];
  filesScanned: number;
}

/** The strict-mode preamble every multi-line `run:` block must open with. */
export const STRICT_MODE_LINE = "set -euo pipefail";

/** Matches a block-scalar `run:` key, capturing its indentation. */
const RUN_BLOCK_RE = /^(\s*)(- )?run:\s*[|>][-+]?\s*$/;

/** Matches a SHA-pinned `uses:` reference. */
const USES_SHA_RE =
  /uses:\s*([\w.\-]+\/[\w.\-]+(?:\/[\w.\-]+)*)@([0-9a-f]{40})\b/;

/** Matches an `# owner/action@version` pin comment. */
const PIN_COMMENT_RE = /#\s*([\w.\-]+\/[\w.\-]+(?:\/[\w.\-]+)*)@(v?[\w.+\-]+)/;

/** Matches a same-line trailing comment on a SHA-pinned `uses:` line. */
const TRAILING_COMMENT_RE =
  /uses:\s*(["']?)[\w.\-]+\/[\w.\-]+(?:\/[\w.\-]+)*@[0-9a-f]{40}\1\s+(#\s*\S.*?)\s*$/;

/** Matches a step-level `shell:` key. */
const SHELL_KEY_RE = /^\s*(- )?shell:\s*(\S+)/;

/** Shells for which `set -euo pipefail` is meaningful. */
const POSIX_SHELLS = new Set(["bash", "sh", "bash{0}", "/bin/bash", "/bin/sh"]);

/** Indentation width of a line (tabs count as one column). */
function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * Column at which the mapping keys of the step owning this `run:` sit.
 * For `- run: |` the key column is two past the dash.
 */
function keyColumn(match: RegExpMatchArray): number {
  return (match[1] ?? "").length + (match[2] ?? "").length;
}

/**
 * Resolve the `shell:` declared by the step owning the `run:` block at
 * `keyLine`, or `undefined` when the step does not declare one.
 *
 * Only keys at the same column and inside the same step (bounded by the
 * enclosing sequence dashes) are considered, so a sibling step's `shell:`
 * never leaks in.
 */
export function findStepShell(
  lines: string[],
  keyLine: number,
  column: number,
): string | undefined {
  const isStepBoundary = (line: string): boolean =>
    line.trimStart().startsWith("- ") && indentOf(line) < column;

  const matchShell = (line: string): string | undefined => {
    const m = line.match(SHELL_KEY_RE);
    return m?.[2]?.replace(/["']/g, "");
  };

  const scan = (from: number, step: -1 | 1): string | undefined => {
    for (let i = from; i >= 0 && i < lines.length; i += step) {
      const line = lines[i] ?? "";
      if (line.trim() === "") continue;
      const ind = indentOf(line);
      if (ind < column && !isStepBoundary(line)) break;
      if (isStepBoundary(line)) {
        // Upwards this is our own step's dash; downwards it is the next step.
        return step === -1 ? matchShell(line) : undefined;
      }
      if (ind !== column) continue;
      const shell = matchShell(line);
      if (shell) return shell;
    }
    return undefined;
  };

  return scan(keyLine - 1, -1) ?? scan(keyLine + 1, 1);
}

/**
 * Scan one workflow's text for `run:` blocks that do not open with
 * `set -euo pipefail`.
 *
 * A block is exempt when it carries a single effective command (nothing
 * can be silently skipped after it) or when the step declares a
 * non-POSIX shell such as `python`.
 *
 * @param content - Raw workflow YAML.
 * @param repoRelPath - Repo-relative path recorded on each violation.
 */
export function scanWorkflowForStrictMode(
  content: string,
  repoRelPath: string,
): WorkflowHygieneViolation[] {
  const lines = content.split("\n");
  const violations: WorkflowHygieneViolation[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = (lines[i] ?? "").match(RUN_BLOCK_RE);
    if (!match) continue;

    const column = keyColumn(match);
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (line.trim() !== "" && indentOf(line) <= column) break;
      body.push(line.trim());
    }

    const effective = body.filter((l) => l !== "" && !l.startsWith("#"));
    if (effective.length < 2) continue;

    const shell = findStepShell(lines, i, column);
    if (shell !== undefined && !POSIX_SHELLS.has(shell)) continue;

    if (effective[0] !== STRICT_MODE_LINE) {
      violations.push({
        kind: "missing-strict-mode",
        file: repoRelPath,
        line: i + 1,
        detail:
          `multi-line \`run:\` block does not open with \`${STRICT_MODE_LINE}\``,
      });
    }
  }

  return violations;
}

/** One SHA-pinned action reference plus the version its comment claims. */
export interface ActionPinComment {
  action: string;
  sha: string;
  /** Version from the trailing or leading comment; absent when neither. */
  version?: string;
  file: string;
  /** 1-based line of the `uses:` reference. */
  line: number;
}

/**
 * The whole same-line trailing comment of a SHA-pinned `uses:` line, from its
 * `#` to the last non-blank character, or `undefined` when there is none.
 */
export function trailingComment(line: string): string | undefined {
  return line.match(TRAILING_COMMENT_RE)?.[2];
}

/**
 * Version claimed by a same-line trailing comment on a SHA-pinned `uses:`
 * line — `uses: owner/action@<sha> # v1.2.3`, the form `pinnedAction()`
 * renders into every emitted workflow template.
 *
 * A trailing comment written in the fuller `# owner/action@v1.2.3` form is
 * read the same way, and one naming a *different* action is not borrowed —
 * the same rule the leading-comment search applies.
 *
 * Shared with the supply-chain gate, so both read version comments one way.
 */
export function trailingVersion(
  line: string,
  action: string,
): string | undefined {
  const comment = trailingComment(line);
  if (comment === undefined) return undefined;
  const qualified = comment.match(PIN_COMMENT_RE);
  if (qualified) return qualified[1] === action ? qualified[2] : undefined;
  return comment.replace(/^#\s*/, "");
}

/**
 * Version a leading `# owner/action@version` comment claims for `action`,
 * searched up to three lines above `index` so an intervening
 * `- name:`/blank line does not hide it. Shared with the supply-chain gate.
 */
export function leadingVersion(
  lines: readonly string[],
  index: number,
  action: string,
): string | undefined {
  for (let j = index - 1; j >= 0 && j >= index - 3; j--) {
    const comment = (lines[j] ?? "").match(PIN_COMMENT_RE);
    if (comment && comment[1] === action) return comment[2];
  }
  return undefined;
}

/**
 * Collect every SHA-pinned `uses:` reference and the version its comments
 * record — a same-line trailing comment, a leading comment, or both.
 *
 * A pin annotated **both** ways emits one entry per *distinct* version, so
 * two forms disagreeing about one SHA reach {@link findVersionCommentDrift}
 * as a drift violation instead of one silently losing to the other. The
 * ordinary case — one comment, or two that agree — is a single entry.
 */
export function collectActionPins(
  content: string,
  repoRelPath: string,
): ActionPinComment[] {
  const lines = content.split("\n");
  const pins: ActionPinComment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const uses = (lines[i] ?? "").match(USES_SHA_RE);
    if (!uses) continue;

    const [, action, sha] = uses;
    if (action === undefined || sha === undefined) continue;

    const claimed = [
      trailingVersion(lines[i] ?? "", action),
      leadingVersion(lines, i, action),
    ].filter((v): v is string => v !== undefined);
    const versions = [...new Set(claimed)];

    for (const version of versions.length === 0 ? [undefined] : versions) {
      pins.push({
        action,
        sha,
        ...(version === undefined ? {} : { version }),
        file: repoRelPath,
        line: i + 1,
      });
    }
  }

  return pins;
}

/**
 * Report every SHA annotated with more than one distinct version comment.
 * One violation is emitted per offending reference so the operator sees
 * each site that needs reconciling.
 */
export function findVersionCommentDrift(
  pins: ActionPinComment[],
): WorkflowHygieneViolation[] {
  const bySha = new Map<string, ActionPinComment[]>();
  for (const pin of pins) {
    const group = bySha.get(pin.sha) ?? [];
    group.push(pin);
    bySha.set(pin.sha, group);
  }

  const violations: WorkflowHygieneViolation[] = [];
  for (const [sha, group] of bySha) {
    const versions = new Set(
      group.map((p) => p.version).filter((v): v is string => v !== undefined),
    );
    if (versions.size < 2) continue;

    const claimed = [...versions].sort().join(", ");
    for (const pin of group) {
      violations.push({
        kind: "version-comment-drift",
        file: pin.file,
        line: pin.line,
        detail: `${pin.action}@${sha.slice(0, 8)} is annotated ${
          pin.version ?? "(no version comment)"
        } here but ${claimed} across the repo`,
      });
    }
  }

  return violations;
}

/** List workflow files (`.yml`/`.yaml`) in a directory, sorted by name. */
async function listWorkflowFiles(dir: string): Promise<string[]> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile && /\.ya?ml$/.test(e.name))
    .map((e) => `${dir}/${e.name}`)
    .sort();
}

/**
 * Scan `.github/workflows` under `repoRoot` for every hygiene invariant.
 *
 * @param repoRoot - Absolute repo root (trailing slash optional).
 */
export async function scanWorkflowsForHygiene(
  repoRoot: string,
): Promise<WorkflowHygieneResult> {
  const root = repoRoot.replace(/\/$/, "");
  const files = await listWorkflowFiles(`${root}/.github/workflows`);

  const violations: WorkflowHygieneViolation[] = [];
  const pins: ActionPinComment[] = [];

  for (const absFile of files) {
    const repoRel = absFile.slice(root.length + 1);
    const content = await Deno.readTextFile(absFile);
    violations.push(...scanWorkflowForStrictMode(content, repoRel));
    if (repoRel === DEPENDENCY_AUDIT_WORKFLOW) {
      violations.push(
        ...findDependencyAuditTriggerViolations(content, repoRel),
      );
    }
    pins.push(...collectActionPins(content, repoRel));
  }

  violations.push(...findVersionCommentDrift(pins));

  return { violations, filesScanned: files.length };
}

/** Repo-relative path of the workflow the Issue #5716 trigger policy governs. */
export const DEPENDENCY_AUDIT_WORKFLOW =
  ".github/workflows/dependency-audit.yml";

/** Keys that would stop a release-bound PR from being evaluated. */
const FORBIDDEN_PR_FILTER_KEYS = ["paths", "paths-ignore"] as const;

/** Normalise the `on:` value (string, list or map form) to a trigger map. */
function triggersOf(on: unknown): Record<string, unknown> {
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on)) {
    return Object.fromEntries(on.map((event) => [String(event), null]));
  }
  if (on !== null && typeof on === "object") {
    return on as Record<string, unknown>;
  }
  return {};
}

/**
 * 1-based line of the first `key:` at or after the top-level `on:` line.
 * YAML parsing yields no positions, so the anchor is a text search; it falls
 * back to line 1 when the key is not found.
 */
function lineOfTriggerKey(lines: string[], key: string): number {
  const onIndex = Math.max(
    lines.findIndex((line) => /^on:/.test(line)),
    0,
  );
  const keyPrefix = `${key}:`;
  for (let i = onIndex; i < lines.length; i++) {
    if ((lines[i] ?? "").trimStart().startsWith(keyPrefix)) return i + 1;
  }
  return 1;
}

/**
 * Trigger-policy findings for `dependency-audit.yml` (Issue #5716).
 *
 * Every release-bound non-draft PR runs a fresh advisory evaluation of the
 * complete resolved inventory, even when no lockfile changed. So the
 * `pull_request` trigger must carry no `paths`/`paths-ignore` filter, and the
 * workflow must have no `push` trigger: the scheduled run is the post-merge
 * check and re-audits unchanged trees on its own.
 *
 * @param content - Raw workflow YAML, parsed here with `@std/yaml`.
 * @param repoRelPath - Repo-relative path recorded on each violation.
 */
export function findDependencyAuditTriggerViolations(
  content: string,
  repoRelPath: string,
): WorkflowHygieneViolation[] {
  const lines = content.split("\n");
  const doc = parseYaml(content) as { on?: unknown } | null;
  const triggers = triggersOf(doc?.on);
  const violations: WorkflowHygieneViolation[] = [];

  const pullRequest = triggers["pull_request"];
  if (pullRequest !== null && typeof pullRequest === "object") {
    for (const key of FORBIDDEN_PR_FILTER_KEYS) {
      if (key in pullRequest) {
        violations.push({
          kind: "dependency-audit-trigger",
          file: repoRelPath,
          line: lineOfTriggerKey(lines, key),
          detail:
            `\`pull_request\` carries a \`${key}:\` filter, so a PR that ` +
            `changes no lockfile is never evaluated against the advisory ` +
            `inventory (Issue #5716)`,
        });
      }
    }
  }

  if ("push" in triggers) {
    violations.push({
      kind: "dependency-audit-trigger",
      file: repoRelPath,
      line: lineOfTriggerKey(lines, "push"),
      detail: "the workflow declares a `push:` trigger; the scheduled run is " +
        "the post-merge check and no push-time CVE check is wanted (Issue #5716)",
    });
  }

  return violations;
}
