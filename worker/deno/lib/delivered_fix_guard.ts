/**
 * The delivered-fix guard (Issue #5691).
 *
 * A milestone branch that merges the base branch can pull a delivered fix back
 * to an obsolete value with no conflict at all: a clean merge in another file,
 * or a stale test that still expects the old number, is enough. The guard
 * checks the merged tree against what the base branch has changed since the
 * branch's merge base with it.
 *
 * The base tip is the trusted current behaviour. Only fixes delivered since the
 * branch's merge base with that tip count, so fixes delivered after the branch
 * was reviewed are included whatever their labels are now. A later approved
 * change on the base that restores a value supersedes the earlier fix on its
 * own: the tip no longer removes the value, so nothing is left to protect. The
 * branch's own priority or commit dates never authorise reverting a delivered
 * fix. A branch that touches none of the delivered code returns `clear` with no
 * overlaps, so independent work continues.
 *
 * A delivered line is dropped only when the result's diff against the base tip
 * has a hunk that removes it and either adds nothing (a pure deletion) or adds a
 * line the fix itself removed and the tip no longer carries (a restore of the
 * pre-fix line). A hunk that replaces the delivered line with new code is a
 * reconciliation of a conflict, not a regression, so overlap alone never
 * rejects a result. A re-added obsolete number is a finding only when the line
 * is tied to the fix that removed it (same file, dependency, or a shared
 * identifier); an untied match only marks the branch as affected.
 *
 * Callers, by the seam each guards (Issue #5691):
 * - the milestone sync (`git_pull.ts` syncMilestoneBranchWithDefaultBody),
 *   through {@link withDeliveredFixGuard};
 * - the merge-time gate (`merge_fast_checks.ts` verifyMergeBeforePush), which
 *   calls {@link checkDeliveredFixes} directly once the fast checks pass;
 * - the clean-merge seams, through {@link undoMergeThatRegressesDeliveredFixes}:
 *   `mergeOntoBase` (`pr_raise_sync.ts`) and `mergeBaseIntoBranch`
 *   (`git_pull.ts`, behind ensurePrMergeable, syncFeatureBranchWithDefault and
 *   updatePrBranch);
 * - the declined-rebase pass (`branch_conflict_pass.ts` runDeclinedRebasePass),
 *   which calls {@link checkDeliveredFixes} directly after the agent's repair.
 *
 * Git only, and deterministic. A git failure is `unverified`, never a pass, and
 * the check never throws.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { GitRunner } from "./git_base_ref.ts";
import type { MergeGateFn } from "./milestone_merge_gate.ts";

/** Runs one git command in the checkout whose working tree is the result. Same shape as FastCheckGit in merge_fast_checks.ts. */
export type DeliveredFixGit = (
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const DELIVERED_FIX_GUARD_COMMAND = "delivered-fix guard (Issue #5691)";

/** The repair rule every prompt that can meet a guard finding carries. */
export const DELIVERED_FIX_REPAIR_RULE =
  `When the failure or decline names the delivered-fix guard (\`${DELIVERED_FIX_GUARD_COMMAND}\`), the base branch's delivered behaviour is the current approved intent: update this branch's stale tests and consumers to it, and never restore the obsolete value or revert the delivered fix to make an old test pass; a later change only supersedes a delivered fix once it is approved onto the base branch, and neither this branch's priority nor its commit dates authorise reverting it.`;

/**
 * Adapts a house git runner to the guard's git shape. A runner that could not
 * start the command becomes exit 1 carrying its message, never a throw.
 */
export function deliveredFixGitFrom(
  runGit: GitRunner,
  cwd?: string,
): DeliveredFixGit {
  return async (args) => {
    const result = await runGit(args, cwd === undefined ? undefined : { cwd });
    return result.ok
      ? {
        code: result.value.code,
        stdout: result.value.stdout,
        stderr: result.value.stderr,
      }
      : { code: 1, stdout: "", stderr: result.error.message };
  };
}

/**
 * - `restores-obsolete-value`: a non-test file adds a numeric value the fix
 *   removed, and the line is tied to that fix: the same file, a file that names
 *   the fix's file, or a shared identifier with the fix's removed line.
 * - `stale-test-expectation`: the same, in a test file.
 *
 * A value-only match with no tie is not a finding: it marks the branch as
 * affected (an `obsolete-value` overlap), so the existing gate revalidates it.
 * - `drops-delivered-line`: the result removes a line the fix delivered, in a
 *   hunk that adds nothing (pure deletion) or adds a line the fix removed that
 *   the tip no longer carries (restore). Replacing it with new code is a
 *   reconciliation and is not reported; neither is a line re-added elsewhere.
 */
export type DeliveredFixFindingKind =
  | "restores-obsolete-value"
  | "stale-test-expectation"
  | "drops-delivered-line";

export interface DeliveredFixFinding {
  kind: DeliveredFixFindingKind;
  /** Result-tree path holding the evidence line. */
  path: string;
  /** File the delivered fix changed. */
  fixPath: string;
  /** The offending line, trimmed, capped at 160 chars (append "…" when cut). */
  evidence: string;
  /** The obsolete value, normalised (digits only), for the two value kinds. */
  value?: string;
  /** "<12-char sha> <subject>" of the delivered commits touching fixPath, newest first, at most 3. */
  fixCommits: string[];
}

export interface DeliveredFixOverlap {
  fixPath: string;
  /** The branch path that overlaps it. */
  via: string;
  reason: "same-file" | "dependency" | "obsolete-value";
}

export type DeliveredFixGuardOutcome =
  | {
    status: "clear";
    deliveredFiles: number;
    overlaps: DeliveredFixOverlap[];
  }
  | {
    status: "regressed";
    deliveredFiles: number;
    overlaps: DeliveredFixOverlap[];
    findings: DeliveredFixFinding[];
  }
  | { status: "unverified"; detail: string };

export interface DeliveredFixGuardInput {
  git: DeliveredFixGit;
  /** Where the branch stood before the base's fixes were merged in (pre-merge head). */
  sinceRef: string;
  /** The trusted base tip that was merged in (the current default/base behaviour). */
  baseRef: string;
}

/** Most finding lines the description prints; the outcome keeps every finding. */
const MAX_PRINTED_FINDINGS = 20;
const MAX_FIX_COMMITS = 3;
const MAX_EVIDENCE_CHARS = 160;
const MIN_VALUE_DIGITS = 3;
const MIN_DELIVERED_LINE_CHARS = 8;
const MIN_STEM_CHARS = 3;
const MIN_IDENTIFIER_CHARS = 3;
/** An identifier, not the tail of a number such as `30_840`. */
const IDENTIFIER = /(?<![\w$])[A-Za-z_$][\w$]*/g;
/**
 * Language keywords and test-framework calls that every file shares, so a
 * shared one ties nothing to a fix.
 */
const COMMON_IDENTIFIERS: ReadonlySet<string> = new Set([
  "and",
  "any",
  "async",
  "await",
  "bool",
  "case",
  "class",
  "const",
  "def",
  "default",
  "deno",
  "describe",
  "else",
  "elif",
  "enum",
  "export",
  "false",
  "final",
  "for",
  "from",
  "function",
  "impl",
  "import",
  "int",
  "interface",
  "let",
  "mod",
  "mut",
  "new",
  "none",
  "not",
  "null",
  "number",
  "private",
  "protected",
  "pub",
  "public",
  "readonly",
  "return",
  "self",
  "static",
  "str",
  "string",
  "struct",
  "test",
  "this",
  "true",
  "type",
  "undefined",
  "use",
  "var",
  "void",
  "while",
]);
const TEST_CALL = /^(assert|expect)/i;
/** Normalised values keep their digits; `_` and `,` are separators only. */
const NUMERIC_LITERAL = /(?<![\w.#])(\d{1,3}(?:[_,]\d{3})+|\d{3,})(?![\w])/g;
const EXCLUDED_EXTENSIONS: readonly string[] = [
  ".md",
  ".markdown",
  ".txt",
  ".rst",
];
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "deno.lock",
  "Cargo.lock",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
]);
const TEST_PATH =
  /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)s?\.[^/]+$/i;
const DIFF_FLAGS = [
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--no-renames",
];
/** A `--unified=0` hunk header: the old and new start lines. */
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

type GitResult = Awaited<ReturnType<DeliveredFixGit>>;

/** A check that could not give a verdict; its message becomes the detail. */
class Unverified extends Error {}

/** The `+` and `-` lines of one `@@` hunk of a `--unified=0` diff. */
interface PatchHunk {
  added: string[];
  removed: string[];
  /** The old-side line number of each removed line, in order. */
  removedAt: number[];
  /** The new-side line number of each added line, in order. */
  addedAt: number[];
}

/** The `+` and `-` lines of one changed file in a unified diff, whole and by hunk. */
interface PatchSection {
  path: string;
  added: string[];
  removed: string[];
  hunks: PatchHunk[];
}

/** A delivered file, with what it changed for the value and drop checks. */
interface DeliveredFile {
  path: string;
  status: string;
  /** Numeric values removed by the fix that the base tip no longer contains. */
  obsoleteValues: Set<string>;
  /** Base-tip line numbers of the added lines that can identify the fix's own code. */
  deliveredAt: Map<number, string>;
  /** Trimmed lines the fix removed that the base tip no longer contains. */
  obsoleteLines: Set<string>;
  /** For each obsolete value, the identifiers on the removed lines that carried it. */
  valueIds: Map<string, Set<string>>;
}

function firstLine(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
}

function unverifiedFrom(command: string, result: GitResult): Unverified {
  const reason = firstLine(result.stderr) || `exit ${result.code}`;
  return new Unverified(`git ${command} failed: ${reason}`);
}

/** The git subcommand in an argument list, past any leading `-c name=value` pairs. */
function subcommandOf(args: string[]): string {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args[i] ?? "command";
}

async function gitOut(git: DeliveredFixGit, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw unverifiedFrom(subcommandOf(args), result);
  return result.stdout;
}

function isUsableRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith("-");
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Prose, lockfiles and `docs/` never carry a fix's behaviour, so they are not checked. */
function isExcludedPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (EXCLUDED_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  const name = baseName(path);
  if (LOCKFILE_NAMES.has(name) || name.endsWith(".lock")) return true;
  return path.startsWith("docs/");
}

function splitNul(text: string): string[] {
  return text.split("\0").filter((token) => token.length > 0);
}

/** Parses `--name-status -z` output: status and path pairs, NUL-separated. */
function parseNameStatus(
  text: string,
): Array<{ status: string; path: string }> {
  const tokens = text.split("\0");
  const entries: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i] ?? "";
    const path = tokens[i + 1] ?? "";
    if (status.length > 0 && path.length > 0) entries.push({ status, path });
  }
  return entries;
}

/**
 * Parses the unified diff of one path into its `+` and `-` lines, whole and by
 * hunk, with each line's number. The path is the one the diff was asked for,
 * so a header git C-quotes (a `"`, backslash or control character) is never read.
 */
function parsePatch(path: string, patch: string): PatchSection {
  const current: PatchSection = { path, added: [], removed: [], hunks: [] };
  let hunk: PatchHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      hunk = undefined;
    } else if (line.startsWith("@@")) {
      const match = HUNK_HEADER.exec(line);
      if (match === null) {
        throw new Unverified(`could not read a hunk header of ${path}`);
      }
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      hunk = { added: [], removed: [], removedAt: [], addedAt: [] };
      current.hunks.push(hunk);
    } else if (hunk !== undefined && line.startsWith("+")) {
      current.added.push(line.slice(1));
      hunk.added.push(line.slice(1));
      hunk.addedAt.push(newLine++);
    } else if (hunk !== undefined && line.startsWith("-")) {
      current.removed.push(line.slice(1));
      hunk.removed.push(line.slice(1));
      hunk.removedAt.push(oldLine++);
    }
  }
  return current;
}

/** The `--unified=0` diff of each path between two trees, one git call per path. */
async function diffSections(
  git: DeliveredFixGit,
  paths: readonly string[],
  revs: readonly string[],
): Promise<PatchSection[]> {
  const sections: PatchSection[] = [];
  for (const path of paths) {
    sections.push(
      parsePatch(
        path,
        await gitOut(git, ["diff", ...DIFF_FLAGS, ...revs, "--", path]),
      ),
    );
  }
  return sections;
}

/** The normalised numeric literals in a text, each with at least three digits. */
function numericValues(text: string): Set<string> {
  const values = new Set<string>();
  for (const match of text.matchAll(NUMERIC_LITERAL)) {
    const value = (match[1] ?? "").replace(/[_,]/g, "");
    if (value.length >= MIN_VALUE_DIGITS) values.add(value);
  }
  return values;
}

/** The identifiers in a line that can tie it to a fix: no keywords or test calls. */
function identifiersOf(text: string): Set<string> {
  const ids = new Set<string>();
  for (const [id] of text.matchAll(IDENTIFIER)) {
    if (
      id.length >= MIN_IDENTIFIER_CHARS &&
      !COMMON_IDENTIFIERS.has(id.toLowerCase()) && !TEST_CALL.test(id)
    ) {
      ids.add(id);
    }
  }
  return ids;
}

function isDeliveredLine(trimmed: string): boolean {
  return trimmed.length >= MIN_DELIVERED_LINE_CHARS &&
    /[A-Za-z0-9]/.test(trimmed);
}

function clip(text: string): string {
  return text.length > MAX_EVIDENCE_CHARS
    ? `${text.slice(0, MAX_EVIDENCE_CHARS)}…`
    : text;
}

/** The basename without its last extension, which is what a dependent file names. */
function stemOf(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The delivered (M or A, non-excluded) files, with their obsolete values and lines. */
async function deliveredFilesOf(
  git: DeliveredFixGit,
  mergeBase: string,
  baseRef: string,
): Promise<DeliveredFile[]> {
  const names = parseNameStatus(
    await gitOut(git, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      mergeBase,
      baseRef,
    ]),
  );
  const files: DeliveredFile[] = [];
  const tipValues = new Set<string>();
  for (const { status, path } of names) {
    if ((status !== "M" && status !== "A") || isExcludedPath(path)) continue;
    const [section] = await diffSections(git, [path], [mergeBase, baseRef]);
    if (section === undefined) continue;
    const tipText = await gitOut(git, ["show", `${baseRef}:${path}`]);
    for (const value of numericValues(tipText)) tipValues.add(value);
    const obsoleteValues = new Set<string>();
    const obsoleteLines = new Set<string>();
    const valueIds = new Map<string, Set<string>>();
    if (status === "M") {
      const tipLines = new Set(tipText.split("\n").map((l) => l.trim()));
      for (const line of section.removed) {
        for (const value of numericValues(line)) {
          obsoleteValues.add(value);
          const ids = valueIds.get(value) ?? new Set<string>();
          for (const id of identifiersOf(line)) ids.add(id);
          valueIds.set(value, ids);
        }
        const trimmed = line.trim();
        if (isDeliveredLine(trimmed) && !tipLines.has(trimmed)) {
          obsoleteLines.add(trimmed);
        }
      }
    }
    const deliveredAt = new Map<number, string>();
    for (const hunk of section.hunks) {
      hunk.added.forEach((line, i) => {
        const trimmed = line.trim();
        const at = hunk.addedAt[i];
        if (isDeliveredLine(trimmed) && at !== undefined) {
          deliveredAt.set(at, trimmed);
        }
      });
    }
    files.push({
      path,
      status,
      obsoleteValues,
      deliveredAt,
      obsoleteLines,
      valueIds,
    });
  }
  // A value the base tip still carries in any delivered file (a moved
  // constant, say) is not obsolete, so restating it restores nothing.
  for (const file of files) {
    for (const value of [...file.obsoleteValues]) {
      if (tipValues.has(value)) file.obsoleteValues.delete(value);
    }
  }
  return files;
}

/** The non-excluded paths the branch changed since its merge base with the base. */
async function branchChangedFiles(
  git: DeliveredFixGit,
  mergeBase: string,
  sinceRef: string,
): Promise<string[]> {
  const names = splitNul(
    await gitOut(git, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      mergeBase,
      sinceRef,
    ]),
  );
  return [...new Set(names.filter((name) => !isExcludedPath(name)))];
}

/**
 * Whether a result file names a delivered file's stem (an import, a module
 * path), so it depends on the fix. Git grep reads the working tree.
 */
function dependencyReader(
  git: DeliveredFixGit,
): (path: string, fixPath: string) => Promise<boolean> {
  const cache = new Map<string, boolean>();
  return async (path, fixPath) => {
    const stem = stemOf(fixPath);
    if (stem.length < MIN_STEM_CHARS) return false;
    const key = `${path}\0${stem}`;
    const known = cache.get(key);
    if (known !== undefined) return known;
    const grep = await git([
      "-c",
      "core.quotePath=false",
      "grep",
      "-l",
      "-w",
      "-F",
      "-e",
      stem,
      "--",
      path,
    ]);
    // Exit 1 means the file does not name the stem; that is not an error.
    if (grep.code !== 0 && grep.code !== 1) throw unverifiedFrom("grep", grep);
    const depends = grep.code === 0 && grep.stdout.trim().length > 0;
    cache.set(key, depends);
    return depends;
  };
}

/**
 * The delivered file a re-added value is tied to, or undefined when nothing
 * ties it to any fix that removed it. A tie is the same file, a dependency on
 * the fix's file, or an identifier the line shares with the fix's removed line
 * that carried the value. A bare number in independent work is a coincidence
 * as often as a regression, so it only marks the branch as affected.
 */
async function linkedFix(
  path: string,
  text: string,
  value: string,
  owners: readonly DeliveredFile[],
  dependsOn: (path: string, fixPath: string) => Promise<boolean>,
): Promise<DeliveredFile | undefined> {
  const sameFile = owners.find((owner) => owner.path === path);
  if (sameFile !== undefined) return sameFile;
  const ids = identifiersOf(text);
  const sharesId = owners.find((owner) =>
    [...(owner.valueIds.get(value) ?? [])].some((id) => ids.has(id))
  );
  if (sharesId !== undefined) return sharesId;
  for (const owner of owners) {
    if (await dependsOn(path, owner.path)) return owner;
  }
  return undefined;
}

/**
 * The value and drop findings of the result's own changes against the base,
 * and the value-only matches that tie to no fix (affected, not regressed).
 */
async function regressionFindings(
  git: DeliveredFixGit,
  delivered: readonly DeliveredFile[],
  sections: readonly PatchSection[],
): Promise<
  { findings: DeliveredFixFinding[]; affected: DeliveredFixOverlap[] }
> {
  const ownersOf = new Map<string, DeliveredFile[]>();
  for (const file of delivered) {
    for (const value of file.obsoleteValues) {
      ownersOf.set(value, [...(ownersOf.get(value) ?? []), file]);
    }
  }
  const dependsOn = dependencyReader(git);
  const affected: DeliveredFixOverlap[] = [];
  const deliveredByPath = new Map<string, DeliveredFile>(
    delivered.map((file) => [file.path, file]),
  );
  const addedAnywhere = new Set(
    sections.flatMap((section) => section.added.map((line) => line.trim())),
  );
  const seen = new Set<string>();
  const firstSeen = (key: string): boolean => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const findings: DeliveredFixFinding[] = [];

  for (const section of sections) {
    const kind = TEST_PATH.test(section.path)
      ? "stale-test-expectation"
      : "restores-obsolete-value";
    for (const line of section.added) {
      const text = line.trim();
      for (const value of numericValues(text)) {
        const owners = ownersOf.get(value);
        if (owners === undefined) continue;
        if (!firstSeen(`value\0${section.path}\0${text}\0${value}`)) continue;
        const fix = await linkedFix(
          section.path,
          text,
          value,
          owners,
          dependsOn,
        );
        if (fix === undefined) {
          affected.push({
            fixPath: owners[0]?.path ?? "",
            via: section.path,
            reason: "obsolete-value",
          });
          continue;
        }
        findings.push({
          kind,
          path: section.path,
          fixPath: fix.path,
          evidence: clip(text),
          value,
          fixCommits: [],
        });
      }
    }
  }

  for (const section of sections) {
    const file = deliveredByPath.get(section.path);
    if (file === undefined) continue;
    for (const hunk of section.hunks) {
      // A hunk that replaces the line with new code is a reconciliation.
      const restores = hunk.added.some((added) =>
        file.obsoleteLines.has(added.trim())
      );
      if (hunk.added.length > 0 && !restores) continue;
      for (const [i, line] of hunk.removed.entries()) {
        const text = line.trim();
        // A drop is decided by position: the removed base-tip line must be
        // the one the fix added, not an unrelated copy of the same text.
        const at = hunk.removedAt[i];
        if (at === undefined || file.deliveredAt.get(at) !== text) continue;
        // A line moved within the result is not a drop.
        if (addedAnywhere.has(text)) continue;
        if (!firstSeen(`drop\0${section.path}\0${text}`)) continue;
        findings.push({
          kind: "drops-delivered-line",
          path: section.path,
          fixPath: section.path,
          evidence: clip(text),
          fixCommits: [],
        });
      }
    }
  }
  return { findings, affected };
}

/** The delivered commits touching one fix file, newest first. */
async function fixCommitsFor(
  git: DeliveredFixGit,
  mergeBase: string,
  baseRef: string,
  fixPath: string,
): Promise<string[]> {
  const log = await gitOut(git, [
    "-c",
    "core.quotePath=false",
    "log",
    "--no-merges",
    "--format=%H%x1f%s",
    "-n",
    String(MAX_FIX_COMMITS),
    `${mergeBase}..${baseRef}`,
    "--",
    fixPath,
  ]);
  return log
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\x1f");
      return `${sha.slice(0, 12)} ${subject}`;
    });
}

/**
 * The cheap signal that a branch is affected by a delivered fix, which decides
 * whether the gate is run again. Git grep reads the working tree.
 */
async function overlapsOf(
  git: DeliveredFixGit,
  delivered: readonly DeliveredFile[],
  branchFiles: readonly string[],
  findings: readonly DeliveredFixFinding[],
  affected: readonly DeliveredFixOverlap[],
): Promise<DeliveredFixOverlap[]> {
  const overlaps: DeliveredFixOverlap[] = [];
  const seen = new Set<string>();
  const add = (overlap: DeliveredFixOverlap): void => {
    const key = `${overlap.reason}\0${overlap.fixPath}\0${overlap.via}`;
    if (seen.has(key)) return;
    seen.add(key);
    overlaps.push(overlap);
  };

  const branchSet = new Set(branchFiles);
  for (const file of delivered) {
    if (branchSet.has(file.path)) {
      add({ fixPath: file.path, via: file.path, reason: "same-file" });
    }
  }
  for (const finding of findings) {
    if (finding.value !== undefined) {
      add({
        fixPath: finding.fixPath,
        via: finding.path,
        reason: "obsolete-value",
      });
    }
  }
  for (const overlap of affected) add(overlap);
  for (const file of delivered) {
    const stem = stemOf(file.path);
    const candidates = branchFiles.filter((path) => path !== file.path);
    if (stem.length < MIN_STEM_CHARS || candidates.length === 0) continue;
    const grep = await git([
      "-c",
      "core.quotePath=false",
      "grep",
      "-l",
      "-w",
      "-F",
      "-e",
      stem,
      "--",
      ...candidates,
    ]);
    // Exit 1 means no branch file names the stem; that is not an error.
    if (grep.code === 1) continue;
    if (grep.code !== 0) throw unverifiedFrom("grep", grep);
    for (const via of grep.stdout.split("\n")) {
      if (via.length > 0) {
        add({ fixPath: file.path, via, reason: "dependency" });
      }
    }
  }
  return overlaps;
}

async function runCheck(
  input: DeliveredFixGuardInput,
): Promise<DeliveredFixGuardOutcome> {
  const { git, sinceRef, baseRef } = input;
  const mergeBase = firstLine(
    await gitOut(git, ["merge-base", sinceRef, baseRef]),
  );
  if (mergeBase === "") {
    throw new Unverified("git merge-base returned no commit");
  }

  const delivered = await deliveredFilesOf(git, mergeBase, baseRef);
  if (delivered.length === 0) {
    return { status: "clear", deliveredFiles: 0, overlaps: [] };
  }

  const branchFiles = await branchChangedFiles(git, mergeBase, sinceRef);
  const resultPaths = splitNul(
    await gitOut(git, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      baseRef,
      "--",
    ]),
  ).filter((path) => !isExcludedPath(path));
  const sections = await diffSections(git, resultPaths, [baseRef]);

  const { findings, affected } = await regressionFindings(
    git,
    delivered,
    sections,
  );
  const overlaps = await overlapsOf(
    git,
    delivered,
    branchFiles,
    findings,
    affected,
  );
  if (findings.length === 0) {
    return { status: "clear", deliveredFiles: delivered.length, overlaps };
  }

  const commitsByFix = new Map<string, string[]>();
  for (const finding of findings) {
    if (!commitsByFix.has(finding.fixPath)) {
      commitsByFix.set(
        finding.fixPath,
        await fixCommitsFor(git, mergeBase, baseRef, finding.fixPath),
      );
    }
    finding.fixCommits = commitsByFix.get(finding.fixPath) ?? [];
  }
  return {
    status: "regressed",
    deliveredFiles: delivered.length,
    overlaps,
    findings,
  };
}

/**
 * Checks the result against the fixes the base branch delivered since the
 * branch's merge base with it. Never throws: a git failure is `unverified`.
 */
export async function checkDeliveredFixes(
  input: DeliveredFixGuardInput,
): Promise<DeliveredFixGuardOutcome> {
  if (!isUsableRef(input.sinceRef) || !isUsableRef(input.baseRef)) {
    return {
      status: "unverified",
      detail: "refused an empty or option-shaped ref",
    };
  }
  try {
    return await runCheck(input);
  } catch (error) {
    if (error instanceof Unverified) {
      return { status: "unverified", detail: error.message };
    }
    return {
      status: "unverified",
      detail: `git could not run: ${firstLine(String(error))}`,
    };
  }
}

/** The multi-line evidence for a gate output and the repair prompt. */
export function describeDeliveredFixFindings(
  findings: readonly DeliveredFixFinding[],
): string {
  const lines = [
    `Delivered-fix guard (Issue #5691): ${findings.length} finding(s) — this branch restores behaviour the base branch has already replaced.`,
  ];
  for (const finding of findings.slice(0, MAX_PRINTED_FINDINGS)) {
    const value = finding.value === undefined
      ? ""
      : ` (obsolete value ${finding.value})`;
    lines.push(
      `- ${finding.kind}: ${finding.path} carries "${finding.evidence}"${value} — delivered by ${
        finding.fixCommits.join("; ")
      } in ${finding.fixPath}`,
    );
  }
  if (findings.length > MAX_PRINTED_FINDINGS) {
    lines.push(`- and ${findings.length - MAX_PRINTED_FINDINGS} more`);
  }
  lines.push(
    "Reconcile this branch's stale tests and consumers to the delivered behaviour; never restore the obsolete value to make an old test pass.",
  );
  return lines.join("\n");
}

/**
 * Wraps a merge gate with the delivered-fix check. An unverified check fails
 * the tree without charging it as bad. A regressed tree fails it on the tree's
 * merits. An affected branch that the gate cleared is run through `revalidate`,
 * which can only make the verdict stricter.
 */
export function withDeliveredFixGuard(
  gate: MergeGateFn,
  input: DeliveredFixGuardInput,
  revalidate?: MergeGateFn,
): MergeGateFn {
  return async (repoDir) => {
    const verdict = await gate(repoDir);
    const guard = await checkDeliveredFixes(input);
    if (guard.status === "unverified") {
      return {
        status: "failed",
        cause: "check-could-not-run",
        detail: `${DELIVERED_FIX_GUARD_COMMAND} could not run: ${guard.detail}`,
        output: "",
      };
    }
    if (guard.status === "regressed") {
      const described = describeDeliveredFixFindings(guard.findings);
      return {
        status: "failed",
        cause: "tree-check-failed",
        detail:
          `${DELIVERED_FIX_GUARD_COMMAND}: ${guard.findings.length} finding(s) against fixes the base branch delivered`,
        output: verdict.status === "failed"
          ? `${described}\n\n${verdict.output}`
          : described,
      };
    }
    if (verdict.status === "failed") return verdict;
    if (
      guard.overlaps.length > 0 && revalidate !== undefined &&
      revalidate !== gate
    ) {
      const again = await revalidate(repoDir);
      if (again.status === "failed") {
        return {
          ...again,
          detail:
            `revalidated because the branch overlaps a delivered fix: ${again.detail}`,
        };
      }
    }
    return verdict;
  };
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Undoes a merge of `baseRef` that landed cleanly on `preMergeSha` when the
 * result restores behaviour the base delivered (Issue #5691).
 *
 * Call it right after a merge commit of `baseRef` succeeded with no conflict.
 * A clean textual merge is where a stale copy of an obsolete value rides in
 * unseen, so the result is checked with `sinceRef` = `preMergeSha`:
 * - `clear` is `{ ok: true }` and the merge stays;
 * - `regressed` fails with the findings as the detail;
 * - `unverified` fails closed, because an unchecked merge is not a pass.
 *
 * Both failures undo the merge with `git reset --keep <preMergeSha>`. `--keep`
 * (never `--hard`) refuses rather than destroy uncommitted work, so the only
 * thing discarded is the merge commit just made, which stays in the reflog. The
 * reset is refused unless `preMergeSha` is a full 40-character hex sha; when it
 * is refused or fails, the detail says the merge could not be undone.
 *
 * Inventory of clean-merge seams that call it: `mergeOntoBase`
 * (`pr_raise_sync.ts`) and `mergeBaseIntoBranch` (`git_pull.ts`, used by
 * ensurePrMergeable, syncFeatureBranchWithDefault and updatePrBranch). The
 * milestone sync uses {@link withDeliveredFixGuard}; the merge-time gate and the
 * declined-rebase pass call {@link checkDeliveredFixes} directly, and the pass
 * restores its own tip.
 */
export async function undoMergeThatRegressesDeliveredFixes(input: {
  git: DeliveredFixGit;
  preMergeSha: string;
  baseRef: string;
  check?: (i: DeliveredFixGuardInput) => Promise<DeliveredFixGuardOutcome>;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
  const { git, preMergeSha, baseRef } = input;
  const outcome = await (input.check ?? checkDeliveredFixes)({
    git,
    sinceRef: preMergeSha,
    baseRef,
  });
  if (outcome.status === "clear") return { ok: true };
  const detail = outcome.status === "regressed"
    ? describeDeliveredFixFindings(outcome.findings)
    : `${DELIVERED_FIX_GUARD_COMMAND} could not run: ${outcome.detail}`;

  let undone = "";
  if (!FULL_SHA.test(preMergeSha)) {
    undone = "the pre-merge commit is not a full sha";
  } else {
    try {
      const reset = await git(["reset", "--keep", preMergeSha]);
      if (reset.code !== 0) {
        undone = firstLine(reset.stderr) || `exit ${reset.code}`;
      }
    } catch (error) {
      undone = firstLine(String(error)) || "git could not run";
    }
  }
  return {
    ok: false,
    detail: undone === ""
      ? detail
      : `${detail}; the merge could not be undone: ${undone}`,
  };
}
