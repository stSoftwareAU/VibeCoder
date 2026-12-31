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
 * rejects a result. A pure deletion of a line that only declares a name (an
 * import or a read-only local binding) is a reconciliation only when the diff
 * removes its consumers from the original scope. Unknown initializer effects
 * are not exempt. This is a conservative textual check, not a proof of
 * behavioural equivalence. The
 * result must also carry fewer copies of the line than
 * the branch's own copies plus the ones the fix delivered, so deleting
 * unrelated code that shares the line's text is not a drop. A language port
 * that had retired the fixed code before the merge and keeps the fix's own
 * tests unchanged is not a drop either (Issue #6438, see excuseLanguagePorts).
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

import { sourceCodeLines, sourceProseLines } from "./doc_prose_scope.ts";
import type { GitRunner } from "./git_base_ref.ts";
import type { MergeGateFn } from "./milestone_merge_gate.ts";

/** Runs one git command in the checkout whose working tree is the result. Same shape as FastCheckGit in merge_fast_checks.ts. */
export type DeliveredFixGit = (
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const DELIVERED_FIX_GUARD_COMMAND = "delivered-fix guard (Issue #5691)";

/**
 * The repair rule every prompt that can meet a guard finding, or a test the
 * base branch has outgrown, carries: the gate-repair section and the
 * declined-rebase pass (both reach guard findings) and the CI-fix prompt
 * (a failing test whose expectation a delivered fix changed). The merge-time
 * repair round (`merge_fast_checks.ts`) is handed the findings through
 * {@link describeDeliveredFixFindings}, whose last line states the same rule.
 */
export const DELIVERED_FIX_REPAIR_RULE =
  `When the failure or decline names the delivered-fix guard (\`${DELIVERED_FIX_GUARD_COMMAND}\`), or a failing test expects a value or behaviour contradicted by a delivered fix on the current trusted base, including when that base is already an ancestor of the PR head, the base branch's delivered behaviour is the current approved intent: update this branch's stale tests and consumers to it, and never restore the obsolete value or revert the delivered fix to make an old test pass; a later change only supersedes a delivered fix once it is approved onto the base branch; a deliberate new contract change requires explicit trusted authorisation and independent review, and neither this branch's priority nor its commit dates authorise reverting it.`;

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
 * - `restores-obsolete-value`: a non-test file re-adds a numeric value the fix
 *   removed from code, as a contract match (see isContractMatch).
 * - `stale-test-expectation`: a test file does the same.
 * - `drops-delivered-line`: the result removes a line the fix delivered, in a
 *   hunk that adds nothing (pure deletion) or adds a line the fix removed that
 *   the tip no longer carries (restore). Replacing it with new code is a
 *   reconciliation and is not reported; neither is a line re-added elsewhere,
 *   nor a binding deleted together with its consumers, nor the drops of a
 *   language port (Issue #6438).
 * - `duplicates-delivered-line`: a clean merge kept two copies of a declaration
 *   whose duplicate in one block is a compile error (`static`/`const` items and
 *   `use` lines in `.rs` files; `import` lines that bind a name (not
 *   side-effect `import "x";` lines) and unindented top-level
 *   `const`/`let`/`class`/`type` declarations in JS/TS files; unindented
 *   top-level `function` declarations only in `.ts`, `.tsx`, `.mts`, `.cts`
 *   and `.mjs` files, since a duplicated `function` is legal in script-mode
 *   `.js`, `.jsx` and `.cjs`; no other file type) because the base and the branch each added the same line
 *   at different places, so the result holds more copies than either parent
 *   and two of them sit at the same indentation in the same block. Copies in
 *   separate scopes and repeated statement boilerplate are not reported.
 */
export type DeliveredFixFindingKind =
  | "restores-obsolete-value"
  | "stale-test-expectation"
  | "drops-delivered-line"
  | "duplicates-delivered-line";

export interface DeliveredFixFinding {
  kind: DeliveredFixFindingKind;
  /** Result-tree path holding the evidence line. */
  path: string;
  /** File the delivered fix changed. */
  fixPath: string;
  /** The offending line, trimmed, capped at 160 chars (append "…" when cut). */
  evidence: string;
  /** The obsolete value, normalised (digits, with a decimal point when its fraction is non-zero), for the two value kinds. */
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

/**
 * A fixed file with dropped delivered lines excused as a language port
 * (Issue #6438): the branch had already retired the code each line went into
 * and carries code of another file type, and the result keeps the delivering
 * commits' own tests unchanged from the base tip. The guard cannot run those
 * tests; CI and review do.
 */
export interface DeliveredFixPort {
  fixPath: string;
  /** Branch files of another type that carry the ported code, at most 5. */
  portedTo: string[];
  /** The delivering commits' tests, kept as the base tip has them. */
  keptTests: string[];
}

export type DeliveredFixGuardOutcome =
  | {
    status: "clear";
    deliveredFiles: number;
    overlaps: DeliveredFixOverlap[];
    /** Present only when a port excused a drop. */
    ports?: DeliveredFixPort[];
  }
  | {
    status: "regressed";
    deliveredFiles: number;
    overlaps: DeliveredFixOverlap[];
    findings: DeliveredFixFinding[];
    /** Present only when a port excused a drop. */
    ports?: DeliveredFixPort[];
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
const MAX_PORTED_TO = 5;
const MAX_EVIDENCE_CHARS = 160;
const MIN_VALUE_DIGITS = 3;
const MIN_DELIVERED_LINE_CHARS = 8;
const MIN_STEM_CHARS = 3;
/**
 * A value this distinctive (five or more digits, counting a decimal fraction's
 * digits, and four of them significant once trailing zeros go) is reported
 * wherever it is re-added, except in a
 * recorded-data file, where it needs a contract match (Issue #5851). A shorter
 * or rounder value, such as an HTTP status or a port, is common enough to recur
 * by coincidence, so it is reported only with a contract match.
 */
const MIN_DISTINCTIVE_DIGITS = 5;
const MIN_DISTINCTIVE_SIGNIFICANT = 4;
const MIN_IDENTIFIER_CHARS = 4;
/**
 * One number literal as one capture group: three or more integer digits (with
 * `_` or `,` separators, or a bare run) and an optional decimal fraction. The
 * lookahead refuses a following word character or a further `.digit`, so a
 * dotted run such as `192.168.1.1` or `331.67.1.1` yields no value (Issue #5880).
 */
const NUMBER_LITERAL_SOURCE =
  /((?:\d{1,3}(?:[_,]\d{3})+|\d{3,})(?:\.\d+)?)(?![\w]|\.\d)/.source;
// Require a value bound to an identifier, not merely a name elsewhere on
// the line (e.g. a function call or an unrelated URL interpolation).
const BOUND_VALUE = new RegExp(
  /(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:=\s*(?!=|>)|:\s*[A-Za-z_$][\w$]*\s*=(?!=|>)|:{1}(?!:)|===?|!==?|<=?|>=?)\s*/
    .source +
    NUMBER_LITERAL_SOURCE,
  "g",
);
const ASSERTED_VALUE = new RegExp(
  /\bassertEquals\s*\(\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*,\s*/
    .source +
    NUMBER_LITERAL_SOURCE,
  "g",
);
// A JSON key bound to the value, as in `"NAME": 30840`. A key that is not an
// identifier, such as `"6. volume"`, never matches.
const QUOTED_KEY_VALUE = new RegExp(
  /"([A-Za-z_$][\w$]*)"\s*:\s*"?/.source + NUMBER_LITERAL_SOURCE,
  "g",
);
const COMMON_WORDS: ReadonlySet<string> = new Set([
  "async",
  "await",
  "break",
  "case",
  "class",
  "const",
  "else",
  "enum",
  "export",
  "false",
  "from",
  "function",
  "import",
  "let",
  "null",
  "number",
  "readonly",
  "return",
  "static",
  "string",
  "this",
  "throw",
  "true",
  "type",
  "undefined",
  "void",
  "while",
  // Member names shared by unrelated code (`response.status`, `result.code`):
  // a value bound to one says nothing about which contract it belongs to.
  "code",
  "count",
  "data",
  "index",
  "length",
  "level",
  "name",
  "result",
  "size",
  "state",
  "status",
  "value",
]);
/**
 * A line that is only a comment; a value removed from one is not behaviour.
 * Code that merely starts with the same character is not a comment: `--flag`,
 * `#field`, `#[attr]` and `#![attr]` are code, only a shebang (`#!/`) is, and
 * a `*` line holding only a number is a continuation of an expression.
 */
const COMMENT_LINE =
  /^(?:\/\/|\/\*|\*(?:\/|$|\s(?!\s*\d[\d_,.]*\s*(?:[;,)\]}+\-*\/%]|$)))|#(?:\s|$|!\s*\/)|--(?:\s|$)|<!--)/;
/** Number literals in a line (group 1), read whole with any decimal fraction; normalise each with normaliseNumber (Issue #5880). */
const NUMERIC_LITERAL = new RegExp(
  String.raw`(?<![\w.#])` + NUMBER_LITERAL_SOURCE,
  "g",
);
const EXCLUDED_EXTENSIONS: readonly string[] = [
  ".md",
  ".markdown",
  ".txt",
  ".rst",
];
// Recorded data (market data, API recordings) holds many numbers, so a
// distinctive value recurs there by coincidence (Issue #5851).
const DATA_EXTENSIONS: readonly string[] = [
  ".json",
  ".jsonl",
  ".ndjson",
  ".csv",
  ".tsv",
];
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "deno.lock",
  "Cargo.lock",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
]);
// A line whose duplicate in one block is a compile error: `.rs` static/const
// items and `use` lines; JS/TS `import` lines that bind a name (not
// side-effect `import "x";` lines; an import is a duplicate only when its
// complete declaration proves a repeated local binding, not its opening `import {` line) and unindented top-level
// const/let/class/type declarations; unindented top-level `function`
// declarations only in `.ts`, `.tsx`, `.mts`, `.cts` and `.mjs` (a duplicated
// `function` is legal in script-mode `.js`, `.jsx` and `.cjs`); nothing in
// other file types.
const DUPLICABLE_RUST_ITEM =
  /^(?:pub(?:\([^)]*\))?\s+)?(?:static|const)\s+(?:mut\s+)?[A-Z][A-Z0-9_]*\s*:/;
const DUPLICABLE_RUST_USE = /^(?:pub(?:\([^)]*\))?\s+)?use\s+\S.*;$/;
const DUPLICABLE_IMPORT = /^import\s+(?!["'])\S/;
const DUPLICABLE_TOP_LEVEL =
  /^(?:export\s+)?(?:const|let|class|type)\s+[A-Za-z_$]/;
const DUPLICABLE_FUNCTION = /^(?:export\s+)?function\s+[A-Za-z_$]/;
const MODULE_FUNCTION_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".mjs"];
const JS_TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const TEST_PATH =
  /(?:(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)s?\.[^/]+$)/i;
const DIFF_FLAGS = [
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--no-renames",
];
/** A diff header whose old and new paths match, which `--no-renames` guarantees. */
const DIFF_HEADER = /^diff --git a\/(.*) b\/\1$/;

type GitResult = Awaited<ReturnType<DeliveredFixGit>>;

/** A check that could not give a verdict; its message becomes the detail. */
class Unverified extends Error {}

/** The `+` and `-` lines of one `@@` hunk of a `--unified=0` diff. */
interface PatchHunk {
  /** One-based old-side start; an empty range is an insertion after it. */
  oldStart: number;
  /** One-based new-side start: the first added line of a hunk that adds any. */
  newStart: number;
  added: string[];
  removed: string[];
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
  /**
   * Numeric values removed from the fix's code (never from a comment) that the
   * base tip no longer contains, each with the identifiers on the lines that
   * carried it.
   */
  obsoleteValues: Map<string, Set<string>>;
  /** Trimmed added lines that can identify the fix's own code. */
  deliveredLines: Set<string>;
  /**
   * How many more times each delivered line occurs at the base tip than at the
   * merge base: the occurrences the fix itself delivered.
   */
  deliveredCounts: Map<string, number>;
  /** Trimmed lines the fix removed that the base tip no longer contains. */
  obsoleteLines: Set<string>;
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
export function isExcludedPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (EXCLUDED_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  const name = baseName(path);
  if (LOCKFILE_NAMES.has(name) || name.endsWith(".lock")) return true;
  return path.startsWith("docs/");
}

/** True for a recorded-data file, where a distinctive value is not evidence alone. */
function isDataPath(path: string): boolean {
  const lower = path.toLowerCase();
  return DATA_EXTENSIONS.some((ext) => lower.endsWith(ext));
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

/** Parses a unified diff into per-file and per-hunk `+` and `-` lines (headers excluded). */
function parsePatch(patch: string): PatchSection[] {
  const sections: PatchSection[] = [];
  let current: PatchSection | undefined;
  let hunk: PatchHunk | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = DIFF_HEADER.exec(line);
      if (match === null || match[1] === undefined) {
        throw new Unverified("could not read the path of a changed file");
      }
      current = { path: match[1], added: [], removed: [], hunks: [] };
      hunk = undefined;
      sections.push(current);
    } else if (current !== undefined && line.startsWith("@@")) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header === null) throw new Unverified("could not read a diff hunk");
      hunk = {
        oldStart: Number(header[1]),
        newStart: Number(header[2]),
        added: [],
        removed: [],
      };
      current.hunks.push(hunk);
    } else if (
      current !== undefined && hunk !== undefined && line.startsWith("+")
    ) {
      current.added.push(line.slice(1));
      hunk.added.push(line.slice(1));
    } else if (
      current !== undefined && hunk !== undefined && line.startsWith("-")
    ) {
      current.removed.push(line.slice(1));
      hunk.removed.push(line.slice(1));
    }
  }
  return sections;
}

/**
 * The result's new-side lines around each change of one file, with the lines
 * the change leaves untouched, so a value updated in place is read with the
 * key on the line above it.
 */
interface ContextWindow {
  /** One-based first and last new-side lines the window covers. */
  start: number;
  end: number;
  lines: string[];
}

const CONTEXT_LINES = 3;

function parseContextWindows(patch: string): ContextWindow[] {
  const windows: ContextWindow[] = [];
  let lines: string[] = [];
  let start = 0;
  const flush = () => {
    if (start > 0) {
      windows.push({ start, end: start + lines.length - 1, lines });
    }
    lines = [];
    start = 0;
  };
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      inHunk = false;
    } else if (line.startsWith("@@")) {
      flush();
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header === null) throw new Unverified("could not read a diff hunk");
      start = Number(header[1]);
      inHunk = true;
    } else if (inHunk && (line.startsWith("+") || line.startsWith(" "))) {
      lines.push(line.slice(1));
    }
  }
  flush();
  return windows;
}

/**
 * One value per literal: `_` and `,` are separators, and a fraction drops its trailing zeros (`340.10` is `340.1`, `331.0` is `331`).
 */
function normaliseNumber(literal: string): string {
  const bare = literal.replace(/[_,]/g, "");
  const dot = bare.indexOf(".");
  if (dot < 0) return bare;
  const fraction = bare.slice(dot + 1).replace(/0+$/, "");
  return fraction === ""
    ? bare.slice(0, dot)
    : `${bare.slice(0, dot)}.${fraction}`;
}

/** The normalised numeric literals in a text, each with at least three integer digits. */
function numericValues(text: string): Set<string> {
  const values = new Set<string>();
  for (const match of text.matchAll(NUMERIC_LITERAL)) {
    const value = normaliseNumber(match[1] ?? "");
    const integer = value.split(".")[0] ?? "";
    if (integer.length >= MIN_VALUE_DIGITS) values.add(value);
  }
  return values;
}

/** True when a value is distinctive enough to report without a contract match. */
function isDistinctiveValue(value: string): boolean {
  const digits = value.replace(".", "");
  return digits.length >= MIN_DISTINCTIVE_DIGITS &&
    digits.replace(/0+$/, "").length >= MIN_DISTINCTIVE_SIGNIFICANT;
}

/**
 * Names directly assigned, compared or asserted to this value, or bound to it
 * as a quoted JSON key, not arbitrary identifiers. With `valueFrom`, only a
 * binding whose value occurrence starts at or after that offset counts. With
 * `quotedKeys` false, a quoted JSON key names nothing: a key of a recording is
 * a field name the fix does not own (Issue #5851).
 */
function identifiersOf(
  text: string,
  value: string,
  valueFrom = 0,
  quotedKeys = true,
): Set<string> {
  const names = new Set<string>();
  const patterns = quotedKeys
    ? [BOUND_VALUE, ASSERTED_VALUE, QUOTED_KEY_VALUE]
    : [BOUND_VALUE, ASSERTED_VALUE];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]!;
      // Every pattern ends on its value.
      const valueAt = match.index! + match[0].length - match[2]!.length;
      if (
        valueAt >= valueFrom &&
        normaliseNumber(match[2]!) === value &&
        name.length >= MIN_IDENTIFIER_CHARS &&
        !COMMON_WORDS.has(name.toLowerCase())
      ) {
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * Names bound to a value wrapped onto its own line, as in `"NAME":\n  30840`
 * (Issue #5851). The binding must end on the value in `line` itself, with its
 * key and separator on `line` or on `previous`, the result's immediately
 * preceding non-blank line. A comment line carries no key. An equal value
 * bound elsewhere around the change never names this one.
 */
function wrappedIdentifiersOf(
  previous: string | undefined,
  line: string,
  value: string,
): Set<string> {
  if (previous === undefined || COMMENT_LINE.test(previous.trim())) {
    return new Set();
  }
  const head = `${collapseSpace(previous)} `;
  return identifiersOf(`${head}${collapseSpace(line)}`, value, head.length);
}

function collapseSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function countOf(lines: readonly string[], text: string): number {
  return lines.reduce((n, line) => line.trim() === text ? n + 1 : n, 0);
}

/** The text of a file at a ref, or empty when the ref does not carry it. */
async function textAt(
  git: DeliveredFixGit,
  ref: string,
  path: string,
): Promise<string> {
  const result = await git(["show", `${ref}:${path}`]);
  return result.code === 0 ? result.stdout : "";
}

function isDeliveredLine(trimmed: string): boolean {
  return trimmed.length >= MIN_DELIVERED_LINE_CHARS &&
    !COMMENT_LINE.test(trimmed) && /[A-Za-z0-9]/.test(trimmed);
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
      // Gitlinks are commit pointers, not readable text blobs.
      "--ignore-submodules=all",
      "-z",
      mergeBase,
      baseRef,
    ]),
  );
  const files: DeliveredFile[] = [];
  for (const { status, path } of names) {
    if ((status !== "M" && status !== "A") || isExcludedPath(path)) continue;
    const sections = parsePatch(
      await gitOut(git, [
        "-c",
        "core.quotePath=false",
        "diff",
        ...DIFF_FLAGS,
        mergeBase,
        baseRef,
        "--",
        path,
      ]),
    );
    const obsoleteValues = new Map<string, Set<string>>();
    const obsoleteLines = new Set<string>();
    const tipText = await gitOut(git, ["show", `${baseRef}:${path}`]);
    const tipLineList = tipText.split("\n");
    const baseLineList = status === "M"
      ? (await gitOut(git, ["show", `${mergeBase}:${path}`])).split("\n")
      : [];
    if (status === "M") {
      const tipValues = numericValues(tipText);
      const tipLines = new Set(tipLineList.map((l) => l.trim()));
      for (const section of sections) {
        for (const line of section.removed) {
          const trimmed = line.trim();
          if (!COMMENT_LINE.test(trimmed)) {
            for (const value of numericValues(line)) {
              if (tipValues.has(value)) continue;
              const names = obsoleteValues.get(value) ?? new Set<string>();
              // A quoted key of a removed recorded-data line is a field name,
              // not the fix's binding, so it names no fix.
              for (
                const name of identifiersOf(
                  trimmed,
                  value,
                  0,
                  !isDataPath(path),
                )
              ) names.add(name);
              obsoleteValues.set(value, names);
            }
          }
          if (isDeliveredLine(trimmed) && !tipLines.has(trimmed)) {
            obsoleteLines.add(trimmed);
          }
        }
      }
    }
    const deliveredLines = new Set<string>();
    const deliveredCounts = new Map<string, number>();
    for (const section of sections) {
      for (const line of section.added) {
        const trimmed = line.trim();
        if (!isDeliveredLine(trimmed) || deliveredLines.has(trimmed)) continue;
        deliveredLines.add(trimmed);
        deliveredCounts.set(
          trimmed,
          countOf(tipLineList, trimmed) - countOf(baseLineList, trimmed),
        );
      }
    }
    files.push({
      path,
      status,
      obsoleteValues,
      deliveredLines,
      deliveredCounts,
      obsoleteLines,
    });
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
 * True when an added line re-adds an obsolete value as the fix's contract,
 * not by coincidence: the line sits in the fix's own file, or the value is
 * distinctive and the line is not in a recorded-data file (Issue #5851), or
 * the line restates a line the fix removed, or names what the removed line
 * named, on its own line or across the lines of its hunk, as a JSON key and
 * its value wrapped onto separate lines do. In a recorded-data file a distinctive value needs one of the contract
 * matches.
 */
function isContractMatch(
  file: DeliveredFile,
  value: string,
  path: string,
  text: string,
  hunkNames: (value: string) => ReadonlySet<string>,
): boolean {
  if (path === file.path) return true;
  if (isDistinctiveValue(value) && !isDataPath(path)) return true;
  if (file.obsoleteLines.has(text)) return true;
  const names = file.obsoleteValues.get(value);
  if (names === undefined) return false;
  for (const name of identifiersOf(text, value)) {
    if (names.has(name)) return true;
  }
  // A binding wrapped across lines, as in `"NAME":\n  30840`, is read with the
  // result's line above, since no single line carries both the name and value.
  for (const name of hunkNames(value)) {
    if (names.has(name)) return true;
  }
  return false;
}

/**
 * Identify the brace-delimited scope containing a TS/JS declaration using
 * the existing source lexer. An incomplete lexical scan cannot exempt a drop.
 */
function bindingScope(
  tipText: string,
  path: string,
  declarationLine: number,
): { start: number; end: number } | undefined {
  const lexed = sourceProseLines(tipText, path);
  if (lexed.unterminatedFrom >= 0) return undefined;
  const stack: number[] = [];
  let openerDepth = 0;
  let opener: number | undefined;
  for (let i = 0; i < lexed.lines.length; i++) {
    if (i === declarationLine) {
      openerDepth = stack.length;
      opener = stack.at(-1);
    }
    for (const ch of lexed.lines[i]!.code) {
      if (ch === "{") stack.push(i);
      else if (ch === "}") {
        if (stack.length === 0) return undefined;
        if (
          i >= declarationLine && opener !== undefined &&
          stack.length === openerDepth
        ) return { start: opener, end: i };
        stack.pop();
      }
    }
  }
  return opener === undefined && stack.length === 0
    ? { start: 0, end: lexed.lines.length - 1 }
    : undefined;
}

/** Match whole identifier tokens; the name is data, never a regexp. */
function occurrencesOf(lines: readonly string[], name: string): number {
  return lines.reduce((n, line) => {
    if (COMMENT_LINE.test(line.trim())) return n;
    for (const token of line.matchAll(/[\w$]+/g)) {
      if (token[0] === name) n++;
    }
    return n;
  }, 0);
}

/**
 * Literal data and the worker's environment-read contract can be removed
 * with their consumers. Unknown calls may themselves carry validation or
 * other delivered effects, so do not exempt their deletion.
 */
function isReadOnlyInitialiser(value: string, path: string): boolean {
  if (
    /^(?:Deno\.env\.get|\(deps\.env\s*\?\?\s*Deno\.env\.get\))\(\s*["'][A-Z_][A-Z0-9_]*["']\s*\)$/
      .test(value)
  ) return true;
  if (value.includes("\x60")) return false;
  const masked = sourceProseLines(value, path);
  if (masked.unterminatedFrom >= 0) return false;
  const code = masked.lines.map((line) => line.code).join(" ").trim()
    .replace(/\s+as const$/, "");
  return /^(?:true|false|null|undefined|[\d_]+|["']\s*["']|\[[\d_,"'\s]*\])$/
    .test(code);
}

/**
 * Exempt a pure declaration deletion only if its consumers also disappear
 * from the original scope. The original lines and hunk coordinates prevent
 * deletions of unrelated same-name bindings from hiding a surviving use.
 */
function bindingWentOutOfUse(
  text: string,
  section: PatchSection,
  tipText: string,
  declarationLine: number,
): boolean {
  if (!/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(section.path)) {
    return false;
  }
  const lines = tipText.split("\n");
  if (lines[declarationLine]?.trim() !== text) return false;
  const scope = bindingScope(tipText, section.path, declarationLine);
  if (scope === undefined) return false;
  let names: string[];
  let range = scope;
  const imported = /^import\s+(?:type\s+)?(.+?)\s+from\s+["']/.exec(text);
  const local = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+);$/
    .exec(text);
  const entry = /^(?:type\s+)?(?:[A-Za-z_$][\w$]*\s+as\s+)?([A-Za-z_$][\w$]*),$/
    .exec(text);
  if (imported !== null) {
    names = [...imported[1]!.matchAll(
      /(?:\bas\s+)?([A-Za-z_$][\w$]*)(?=\s*(?:,|\}|$))/g,
    )].map((match) => match[1]!).filter((name) => name !== "type");
    range = { start: 0, end: lines.length - 1 };
  } else if (
    entry !== null &&
    /^\s*import\b/.test(lines[scope.start] ?? "") &&
    /^\s*\}\s*from\b/.test(lines[scope.end] ?? "")
  ) {
    names = [entry[1]!];
    range = { start: 0, end: lines.length - 1 };
  } else if (local !== null && isReadOnlyInitialiser(local[2]!, section.path)) {
    names = [local[1]!];
    // var is function-scoped, not block-scoped; count the whole file.
    if (text.startsWith("var ")) range = { start: 0, end: lines.length - 1 };
  } else return false;
  if (names.length === 0) return false;

  const removed: string[] = [];
  const added: string[] = [];
  for (const hunk of section.hunks) {
    const first = hunk.oldStart - 1;
    const last = first + hunk.removed.length - 1;
    if (hunk.removed.length === 0) {
      if (first >= range.start - 1 && first <= range.end) {
        added.push(...hunk.added);
      }
      continue;
    }
    if (last < range.start || first > range.end) continue;
    // At a boundary, count all added uses rather than assume they are outside.
    removed.push(...hunk.removed.slice(
      Math.max(0, range.start - first),
      Math.min(hunk.removed.length, range.end - first + 1),
    ));
    added.push(...hunk.added);
  }
  const original = lines.slice(range.start, range.end + 1);
  return names.every((name) => {
    const net = occurrencesOf(removed, name) - occurrencesOf(added, name);
    return net >= 2 && occurrencesOf(original, name) === net;
  });
}

/**
 * The context windows of the files whose added lines carry an obsolete value,
 * read from the result so a key left unchanged still names its value.
 */
async function contextWindowsFor(
  git: DeliveredFixGit,
  baseRef: string,
  delivered: readonly DeliveredFile[],
  sections: readonly PatchSection[],
): Promise<Map<string, ContextWindow[]>> {
  const windows = new Map<string, ContextWindow[]>();
  for (const section of sections) {
    const carriesObsolete = section.hunks.some((hunk) =>
      hunk.added.some((line) =>
        [...numericValues(line)].some((value) =>
          delivered.some((file) => file.obsoleteValues.has(value))
        )
      )
    );
    if (!carriesObsolete) continue;
    windows.set(
      section.path,
      parseContextWindows(
        await gitOut(git, [
          "-c",
          "core.quotePath=false",
          "diff",
          ...DIFF_FLAGS,
          `--unified=${CONTEXT_LINES}`,
          baseRef,
          "--",
          section.path,
        ]),
      ),
    );
  }
  return windows;
}

/**
 * The value and drop findings of the result's own changes against the base.
 *
 * A delivered line counts as dropped only when the result carries fewer copies
 * of it than the branch's own copies plus the ones the fix delivered, so a
 * branch deleting unrelated code that shares the line's text is not a drop.
 */
async function regressionFindings(
  git: DeliveredFixGit,
  sinceRef: string,
  baseRef: string,
  delivered: readonly DeliveredFile[],
  sections: readonly PatchSection[],
): Promise<DeliveredFixFinding[]> {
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
  const windowsByPath = await contextWindowsFor(
    git,
    baseRef,
    delivered,
    sections,
  );

  for (const section of sections) {
    const kind = TEST_PATH.test(section.path)
      ? "stale-test-expectation"
      : "restores-obsolete-value";
    const windows = windowsByPath.get(section.path) ?? [];
    for (const hunk of section.hunks) {
      // The result's new-side line `n` (one-based): the hunk's own added
      // lines, else the unchanged lines around it, which carry the key of a
      // value updated in place (Issue #5851).
      const resultLine = (n: number): string | undefined => {
        const index = n - hunk.newStart;
        if (index >= 0 && index < hunk.added.length) return hunk.added[index];
        const window = windows.find((w) => w.start <= n && w.end >= n);
        return window?.lines[n - window.start];
      };
      const previousNonBlank = (n: number): string | undefined => {
        for (let at = n - 1; at >= 1; at--) {
          const line = resultLine(at);
          if (line === undefined) return undefined;
          if (line.trim() !== "") return line;
        }
        return undefined;
      };
      for (const [index, line] of hunk.added.entries()) {
        const text = line.trim();
        if (COMMENT_LINE.test(text)) continue;
        const previous = previousNonBlank(hunk.newStart + index);
        const hunkNames = (value: string): ReadonlySet<string> =>
          wrappedIdentifiersOf(previous, line, value);
        for (const value of numericValues(text)) {
          const owner = delivered.find((file) =>
            file.obsoleteValues.has(value) &&
            isContractMatch(file, value, section.path, text, hunkNames)
          );
          if (owner === undefined) continue;
          if (!firstSeen(`value\0${section.path}\0${text}\0${value}`)) continue;
          findings.push({
            kind,
            path: section.path,
            fixPath: owner.path,
            evidence: clip(text),
            value,
            fixCommits: [],
          });
        }
      }
    }
  }

  for (const section of sections) {
    const file = deliveredByPath.get(section.path);
    if (file === undefined) continue;
    let branchLines: string[] | undefined;
    let tipText: string | undefined;
    for (const hunk of section.hunks) {
      // The hunk's new text with its line breaks and indentation collapsed.
      const rewritten = collapseSpace(hunk.added.join(" "));
      // A hunk that replaces the line with new code is a reconciliation.
      const restores = hunk.added.some((added) =>
        file.obsoleteLines.has(added.trim())
      );
      if (hunk.added.length > 0 && !restores) continue;
      for (const [index, line] of hunk.removed.entries()) {
        const text = line.trim();
        // A line moved within the result is not a drop.
        if (!file.deliveredLines.has(text) || addedAnywhere.has(text)) continue;
        // Re-wrapped, not removed: the delivered text survives in the hunk.
        if (rewritten.includes(collapseSpace(text))) continue;
        // A pure deletion of a binding whose consumers went with it.
        if (hunk.added.length === 0) {
          tipText ??= await textAt(git, baseRef, section.path);
          if (
            bindingWentOutOfUse(
              text,
              section,
              tipText,
              hunk.oldStart - 1 + index,
            )
          ) continue;
        }
        const deliveredCount = file.deliveredCounts.get(text) ?? 0;
        if (deliveredCount <= 0) continue;
        branchLines ??= (await textAt(git, sinceRef, section.path)).split("\n");
        const tipCount = countOf(
          (await textAt(git, baseRef, section.path)).split("\n"),
          text,
        );
        const resultCount = tipCount - countOf(section.removed, text) +
          countOf(section.added, text);
        // The delivered copies are still there beside the branch's own copies.
        if (resultCount >= countOf(branchLines, text) + deliveredCount) {
          continue;
        }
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

  // Both sides added the same declaration at different places: git kept both.
  for (const section of sections) {
    const file = deliveredByPath.get(section.path);
    if (file === undefined) continue;
    const path = section.path;
    const js = JS_TS_EXTENSIONS.some((ext) => path.endsWith(ext));
    const checkImports = js && section.added.some((line) =>
      DUPLICABLE_IMPORT.test(line.trim())
    ) && [...file.deliveredLines].some((line) => DUPLICABLE_IMPORT.test(line));
    const candidates = section.added.filter((line) =>
      file.deliveredLines.has(line.trim()) &&
      isDuplicableDeclaration(line, path)
    );
    if (!checkImports && candidates.length === 0) continue;
    const tip = lexResultSource(
      (await gitOut(git, ["show", `${baseRef}:${path}`])).split("\n"),
      path,
    );
    const branch = lexResultSource(
      (await textAt(git, sinceRef, path)).split("\n"),
      path,
    );
    const result = lexResultSource(
      await resultTextLines(git, baseRef, path),
      path,
    );
    // A lexer that cannot establish executable declarations is not proof of
    // duplication. Leave such syntax to the existing compilation gates.
    if (!tip || !branch || !result) continue;
    if (checkImports) {
      for (
        const evidence of duplicatedImports(
          tip,
          branch,
          result,
          file.deliveredLines,
        )
      ) {
        if (!firstSeen(`dup\0${path}\0${evidence}`)) continue;
        findings.push({
          kind: "duplicates-delivered-line",
          path,
          fixPath: path,
          evidence: clip(evidence),
          fixCommits: [],
        });
      }
    }
    for (const line of candidates) {
      const text = line.trim();
      if (!firstSeen(`dup\0${path}\0${text}`)) continue;
      const tipCount = executableCount(tip, text);
      const resultCount = executableCount(result, text);
      if (
        tipCount === 0 ||
        resultCount <= Math.max(tipCount, executableCount(branch, text))
      ) {
        continue;
      }
      if (!hasSameBlockCopies(result, line)) continue;
      findings.push({
        kind: "duplicates-delivered-line",
        path: section.path,
        fixPath: section.path,
        evidence: clip(text),
        fixCommits: [],
      });
    }
  }
  return findings;
}

/** True when a duplicate of this added line is a redefinition, not repeated boilerplate. */
function isDuplicableDeclaration(raw: string, path: string): boolean {
  const text = raw.trim();
  if (path.endsWith(".rs")) {
    return DUPLICABLE_RUST_ITEM.test(text) || DUPLICABLE_RUST_USE.test(text);
  }
  if (!JS_TS_EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  if (raw !== text) return false;
  if (DUPLICABLE_TOP_LEVEL.test(text)) return true;
  // Only an unambiguous function body, not an overload signature or a
  // complex return-type declaration. Compilation catches other shapes.
  return DUPLICABLE_FUNCTION.test(text) &&
    MODULE_FUNCTION_EXTENSIONS.some((ext) => path.endsWith(ext)) &&
    /\)\s*(?::\s*[A-Za-z_$][\w$]*(?:\[\])?)?\s*\{(?:[^{}]*\})?\s*$/
      .test(text);
}

/** The working-tree lines of a changed file, rebuilt from a whole-file diff against the base. */
async function resultTextLines(
  git: DeliveredFixGit,
  baseRef: string,
  path: string,
): Promise<string[]> {
  const patch = await gitOut(git, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    "--unified=100000000",
    baseRef,
    "--",
    path,
  ]);
  const lines: string[] = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && (line.startsWith(" ") || line.startsWith("+"))) {
      lines.push(line.slice(1));
    }
  }
  if (!inHunk) {
    throw new Unverified(`git diff showed no hunk for ${path}`);
  }
  return lines;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** The merged file's lines beside their comment- and literal-masked forms. */
interface ResultSource {
  raw: readonly string[];
  /** Comments and string contents blanked: what is left is executable. */
  code: readonly string[];
  /** Comments dropped, strings kept: the text of a declaration. */
  stripped: readonly string[];
}

/**
 * Lex the merged file so declaration look-alikes in comments and literals
 * are not read as declarations. An incomplete lexical scan cannot establish
 * a duplicate; never fall back to matching unmasked source.
 */
function lexResultSource(
  raw: readonly string[],
  path: string,
): ResultSource | undefined {
  const lexed = sourceCodeLines(raw.join("\n"), path);
  if (lexed.unterminatedFrom >= 0) return undefined;
  return {
    raw,
    code: lexed.lines.map((line) => line.code),
    stripped: lexed.lines.map((line) => line.stripped),
  };
}

/** Only executable copies contribute to snapshot counts. */
function executableCount(source: ResultSource, text: string): number {
  const first = text.split(/\s/, 1)[0]!;
  return source.raw.reduce(
    (count, line, index) =>
      count + (line.trim() === text &&
          source.code[index]!.trimStart().startsWith(first)
        ? 1
        : 0),
    0,
  );
}

const MAX_IMPORT_LINES = 200;
const IMPORT_FROM_CLAUSE = /\bfrom\s*(?:" *"|' *')/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Local identifiers bound by a complete static import clause. */
function importBindings(clause: string): string[] {
  let remaining = clause.trim().replace(/^type\s+/, "");
  const names: string[] = [];
  if (!remaining.startsWith("{") && !remaining.startsWith("*")) {
    const comma = remaining.indexOf(",");
    const name = (comma < 0 ? remaining : remaining.slice(0, comma)).trim();
    if (!IDENTIFIER.test(name)) return [];
    names.push(name);
    if (comma < 0) return names;
    remaining = remaining.slice(comma + 1).trim();
  }
  if (remaining.startsWith("*")) {
    const match = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(remaining);
    return match ? [...names, match[1]!] : [];
  }
  if (!remaining.startsWith("{") || !remaining.endsWith("}")) return [];
  for (const item of remaining.slice(1, -1).split(",")) {
    const entry = item.trim();
    if (entry === "") continue;
    const words = entry.split(/\s+/);
    if (words[0] === "type" && words.length > 1 && words[1] !== "as") {
      words.shift();
    }
    const name = words.length === 1
      ? words[0]!
      : words.length === 3 && words[1] === "as"
      ? words[2]!
      : "";
    if (!IDENTIFIER.test(name)) return [];
    names.push(name);
  }
  return names;
}

interface ImportDeclaration {
  names: string[];
  lines: readonly string[];
  evidence: string;
}

/** Read full static imports from the shared lexer's executable view. */
function importsOf(source: ResultSource): ImportDeclaration[] {
  const imports: ImportDeclaration[] = [];
  for (const [index, line] of source.code.entries()) {
    if (!DUPLICABLE_IMPORT.test(line.trim())) continue;
    const parts: string[] = [];
    const last = Math.min(source.code.length, index + MAX_IMPORT_LINES);
    for (let i = index; i < last; i++) {
      parts.push(source.code[i]!.trim());
      const joined = parts.join(" ");
      const from = IMPORT_FROM_CLAUSE.exec(joined);
      if (from) {
        const names = importBindings(
          joined.slice(0, from.index).replace(/^import\s+/, ""),
        );
        const lines = source.raw.slice(index, i + 1);
        if (names.length > 0) {
          imports.push({
            names,
            lines,
            evidence: collapseSpace(lines.join(" ")),
          });
        }
        break;
      }
      if (
        /;/.test(source.code[i]!) ||
        (i > index && /^import\s+/.test(source.code[i]!.trim()))
      ) break;
    }
  }
  return imports;
}

/** A collision is evidence about local bindings, not shared opening lines. */
function duplicatedImports(
  tip: ResultSource,
  branch: ResultSource,
  result: ResultSource,
  delivered: ReadonlySet<string>,
): string[] {
  const tipImports = importsOf(tip);
  const counts = (imports: readonly ImportDeclaration[]) => {
    const count = new Map<string, number>();
    for (const item of imports) {
      for (const name of item.names) {
        count.set(name, (count.get(name) ?? 0) + 1);
      }
    }
    return count;
  };
  const tipCounts = counts(tipImports);
  const branchCounts = counts(importsOf(branch));
  const resultCounts = counts(importsOf(result));
  return tipImports.filter((item) =>
    item.lines.some((line) => delivered.has(line.trim())) &&
    item.names.some((name) =>
      (resultCounts.get(name) ?? 0) > Math.max(
        tipCounts.get(name) ?? 0,
        branchCounts.get(name) ?? 0,
      )
    )
  ).map((item) => item.evidence);
}

/**
 * Require both executable copies to share the same brace scope. Track the
 * identity of each opening brace, not just its depth: sibling scopes can have
 * identical indentation. Keep the indentation check as an extra conservative
 * guard for Rust and ambiguous declaration shapes.
 */
function hasSameBlockCopies(result: ResultSource, raw: string): boolean {
  const text = raw.trim();
  const indent = indentOf(raw);
  const firstToken = text.split(/\s/, 1)[0]!;
  const stack: number[] = [];
  let nextScope = 0;
  const previous = new Map<string, number>();
  let duplicate = false;
  for (const [index, line] of result.raw.entries()) {
    const code = result.code[index]!;
    if (
      line.trim() === text && indentOf(line) === indent &&
      code.trimStart().startsWith(firstToken)
    ) {
      const signature = stack.join(",") + "\0" +
        collapseSpace(result.stripped[index]!);
      const earlier = previous.get(signature);
      if (
        earlier !== undefined &&
        result.code.slice(earlier + 1, index).every((between) =>
          between.trim() === "" || indentOf(between) >= indent
        )
      ) duplicate = true;
      previous.set(signature, index);
    }
    for (const char of code) {
      if (char === "{") stack.push(++nextScope);
      else if (char === "}") {
        if (stack.length === 0) return false;
        stack.pop();
      }
    }
  }
  // Do not claim duplication from a source whose scopes cannot be balanced.
  return stack.length === 0 && duplicate;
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

/**
 * Program source a port can move code into, by language family. A port must
 * land in another family than the fixed file's: `.ts` beside `.tsx`, or `.c`
 * beside `.h`, is the same language. Configuration, markup and data (`.toml`,
 * `.yml`, `.json`, `.html`, ...) are left out: a version bump or a workflow
 * edit beside a deletion proves nothing was ported (Issue #6438).
 */
const PORT_SOURCE_FAMILIES: ReadonlyMap<string, string> = new Map([
  [".rs", "rust"],
  [".go", "go"],
  [".py", "python"],
  // TypeScript and JavaScript are one family: either reads the other.
  [".ts", "js"],
  [".tsx", "js"],
  [".mts", "js"],
  [".cts", "js"],
  [".js", "js"],
  [".jsx", "js"],
  [".mjs", "js"],
  [".cjs", "js"],
  [".java", "jvm"],
  [".kt", "jvm"],
  [".swift", "swift"],
  [".c", "c"],
  [".h", "c"],
  [".cc", "c"],
  [".cpp", "c"],
  [".hpp", "c"],
  [".cs", "csharp"],
  [".rb", "ruby"],
  [".sh", "shell"],
  [".bash", "shell"],
  [".ps1", "powershell"],
  [".psm1", "powershell"],
]);

/** The last extension of a path, lower-cased, or empty when it has none. */
function extensionOf(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** One delivering commit's evidence for the port check. */
interface DeliveringCommit {
  /**
   * Per trimmed line the commit added to the fixed file (clipped as a
   * finding's evidence is), the merge-base code it was delivered into.
   */
  anchors: Map<string, Set<string>>;
  /** Tests the commit changed that the base tip still carries. */
  tests: string[];
}

/**
 * The merge-base code each added line of a `--function-context` diff was
 * delivered into: the lines its run of changes replaced, or, for a pure
 * insertion, the nearest unchanged lines above and below it. Only lines that
 * occur once in the merge base's copy count, so boilerplate such as
 * `path: string;` anchors nothing.
 */
function deliveryAnchors(
  patch: string,
  isAnchor: (line: string) => boolean,
): Map<string, Set<string>> {
  const hunks: Array<Array<{ kind: string; text: string }>> = [];
  let hunk: Array<{ kind: string; text: string }> | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) hunk = undefined;
    else if (line.startsWith("@@")) {
      hunk = [];
      hunks.push(hunk);
    } else if (hunk !== undefined && /^[-+ ]/.test(line)) {
      hunk.push({ kind: line[0]!, text: line.slice(1).trim() });
    }
  }
  const anchors = new Map<string, Set<string>>();
  for (const lines of hunks) {
    for (const [index, line] of lines.entries()) {
      if (line.kind !== "+") continue;
      let start = index;
      while (start > 0 && lines[start - 1]!.kind !== " ") start--;
      let end = index;
      while (end < lines.length - 1 && lines[end + 1]!.kind !== " ") end++;
      const found = lines.slice(start, end + 1)
        .filter((l) => l.kind === "-" && isAnchor(l.text))
        .map((l) => l.text);
      if (found.length === 0) {
        const above = lines.slice(0, start).reverse().find((l) =>
          l.kind !== "+" && isAnchor(l.text)
        );
        const below = lines.slice(end + 1).find((l) =>
          l.kind !== "+" && isAnchor(l.text)
        );
        for (const l of [above, below]) if (l !== undefined) found.push(l.text);
      }
      const key = clip(line.text);
      const set = anchors.get(key) ?? new Set<string>();
      for (const anchor of found) set.add(anchor);
      anchors.set(key, set);
    }
  }
  return anchors;
}

/**
 * Excuses the drops of a language port (Issue #6438) and returns the findings
 * left. A branch that moves a job to another language deletes the old code by
 * design, so a fix the base delivered to that code since cannot survive the
 * merge as text. A dropped line is excused only on evidence the branch cannot
 * simply assert, judged per line against the commits that delivered it:
 * - the fixed file is not a test (a dropped test case can fail nowhere), and
 *   is program source whose language its name tells
 *   ({@link PORT_SOURCE_FAMILIES}); an extensionless script such as
 *   `hooks/pre-commit`, or configuration, is never excused;
 * - every non-merge base commit that added the line also changed a test, and
 *   the result keeps each of those tests exactly as the base tip has it, so a
 *   fix with no test of its own is never excused by another commit's test;
 * - the branch itself, before the merge, had already removed the code the line
 *   was delivered into ({@link deliveryAnchors}: the lines its change
 *   replaced, or the nearest distinctive lines around an insertion): each is
 *   gone from the branch's copy of the file (a deleted file has none) and was
 *   not added to any other file, since code moved elsewhere unchanged is still
 *   live. The drop is then the branch's reviewed retirement, not something the
 *   merge resolution chose;
 * - the branch added or changed program source of another language
 *   ({@link PORT_SOURCE_FAMILIES}: another family than the fixed file's, so
 *   `.tsx` beside `.ts` does not count; not a test, configuration, markup or
 *   data) that the result still carries.
 * The guard does not run the kept tests: CI runs them before the PR can merge
 * (and the milestone gate's revalidation where it applies), so a port that
 * lost the behaviour fails there.
 */
async function excuseLanguagePorts(
  git: DeliveredFixGit,
  mergeBase: string,
  sinceRef: string,
  baseRef: string,
  findings: readonly DeliveredFixFinding[],
): Promise<{ findings: DeliveredFixFinding[]; ports: DeliveredFixPort[] }> {
  const fixPaths = [
    ...new Set(
      findings
        .filter((finding) =>
          finding.kind === "drops-delivered-line" &&
          !TEST_PATH.test(finding.fixPath)
        )
        .map((finding) => finding.fixPath),
    ),
  ];
  if (fixPaths.length === 0) return { findings: [...findings], ports: [] };
  const nameStatus = async (args: string[]) =>
    parseNameStatus(
      await gitOut(git, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--name-status",
        "--no-renames",
        "--ignore-submodules=all",
        "-z",
        ...args,
      ]),
    );
  const branchEntries = await nameStatus([mergeBase, sinceRef]);
  // What the merge resolution removed of the branch's own files.
  const goneSinceBranch = new Set(
    (await nameStatus([sinceRef, "--"]))
      .filter((entry) => entry.status === "D")
      .map((entry) => entry.path),
  );
  // Every line the branch added, per file, so code it moved to another file
  // rather than retired keeps its drops refused.
  const branchSections = parsePatch(
    await gitOut(git, [
      "-c",
      "core.quotePath=false",
      "diff",
      ...DIFF_FLAGS,
      mergeBase,
      sinceRef,
    ]),
  );
  const addedElsewhere = (path: string): Set<string> =>
    new Set(
      branchSections
        .filter((section) => section.path !== path)
        .flatMap((section) => section.added.map((line) => line.trim())),
    );
  const testsAtTip = new Map<string, boolean>();
  const atTip = async (path: string): Promise<boolean> => {
    let known = testsAtTip.get(path);
    if (known === undefined) {
      known = (await git(["cat-file", "-e", `${baseRef}:${path}`])).code === 0;
      testsAtTip.set(path, known);
    }
    return known;
  };

  const excused = new Set<DeliveredFixFinding>();
  const ports: DeliveredFixPort[] = [];
  for (const fixPath of fixPaths) {
    if (!branchEntries.some((entry) => entry.path === fixPath)) continue;
    // Fail closed when the fixed file's language cannot be told from its
    // name: an extensionless script, or configuration, is never a port.
    const fixFamily = PORT_SOURCE_FAMILIES.get(extensionOf(fixPath));
    if (fixFamily === undefined) continue;
    const portedTo = branchEntries
      .filter((entry) =>
        (entry.status === "A" || entry.status === "M") &&
        entry.path !== fixPath &&
        !TEST_PATH.test(entry.path) &&
        !isExcludedPath(entry.path) &&
        PORT_SOURCE_FAMILIES.has(extensionOf(entry.path)) &&
        PORT_SOURCE_FAMILIES.get(extensionOf(entry.path)) !== fixFamily &&
        !goneSinceBranch.has(entry.path)
      )
      .map((entry) => entry.path);
    if (portedTo.length === 0) continue;

    const baseCounts = new Map<string, number>();
    for (const l of (await textAt(git, mergeBase, fixPath)).split("\n")) {
      baseCounts.set(l.trim(), (baseCounts.get(l.trim()) ?? 0) + 1);
    }
    const isAnchor = (line: string): boolean =>
      isDeliveredLine(line) && baseCounts.get(line) === 1;
    const branchLines = new Set(
      (await textAt(git, sinceRef, fixPath)).split("\n").map((l) => l.trim()),
    );
    const moved = addedElsewhere(fixPath);
    const commits: DeliveringCommit[] = [];
    const shas = (await gitOut(git, [
      "log",
      "--no-merges",
      "--format=%H",
      `${mergeBase}..${baseRef}`,
      "--",
      fixPath,
    ])).split("\n").filter((sha) => sha.length > 0);
    for (const sha of shas) {
      const anchors = deliveryAnchors(
        await gitOut(git, [
          "-c",
          "core.quotePath=false",
          "show",
          "--format=",
          "--function-context",
          "--no-color",
          "--no-ext-diff",
          "--no-renames",
          sha,
          "--",
          fixPath,
        ]),
        isAnchor,
      );
      const tests: string[] = [];
      for (
        const path of splitNul(
          await gitOut(git, [
            "-c",
            "core.quotePath=false",
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--name-only",
            "--no-renames",
            "-z",
            sha,
          ]),
        )
      ) {
        if (TEST_PATH.test(path) && await atTip(path)) tests.push(path);
      }
      commits.push({ anchors, tests });
    }

    const keptTests = new Set<string>();
    const candidates: DeliveredFixFinding[] = [];
    for (const finding of findings) {
      if (
        finding.kind !== "drops-delivered-line" || finding.fixPath !== fixPath
      ) continue;
      const line = finding.evidence;
      const delivering = commits.filter((c) => c.anchors.has(line));
      if (delivering.length === 0) continue;
      const proven = delivering.every((c) => {
        const anchors = c.anchors.get(line) ?? new Set<string>();
        return c.tests.length > 0 && anchors.size > 0 &&
          [...anchors].every((anchor) =>
            !branchLines.has(anchor) && !moved.has(anchor)
          );
      });
      if (!proven) continue;
      for (const c of delivering) for (const t of c.tests) keptTests.add(t);
      candidates.push(finding);
    }
    if (candidates.length === 0) continue;
    const tests = [...keptTests];
    const changed = splitNul(
      await gitOut(git, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        baseRef,
        "--",
        ...tests.map((path) => `:(literal)${path}`),
      ]),
    );
    if (changed.length > 0) continue;
    for (const finding of candidates) excused.add(finding);
    ports.push({
      fixPath,
      portedTo: portedTo.slice(0, MAX_PORTED_TO),
      keptTests: tests,
    });
  }
  return {
    findings: findings.filter((finding) => !excused.has(finding)),
    ports,
  };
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
  const sections = parsePatch(
    await gitOut(git, [
      "-c",
      "core.quotePath=false",
      "diff",
      ...DIFF_FLAGS,
      baseRef,
      "--",
    ]),
  ).filter((section) => !isExcludedPath(section.path));

  const rawFindings = await regressionFindings(
    git,
    sinceRef,
    baseRef,
    delivered,
    sections,
  );
  const { findings, ports } = await excuseLanguagePorts(
    git,
    mergeBase,
    sinceRef,
    baseRef,
    rawFindings,
  );
  const portField = ports.length > 0 ? { ports } : {};
  const overlaps = await overlapsOf(git, delivered, branchFiles, findings);
  if (findings.length === 0) {
    return {
      status: "clear",
      deliveredFiles: delivered.length,
      overlaps,
      ...portField,
    };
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
    ...portField,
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
    `Delivered-fix guard (Issue #5691): ${findings.length} finding(s) — this branch restores behaviour the base branch has already replaced or duplicates a line it delivered.`,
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
    "Reconcile this branch's stale tests and consumers to the delivered behaviour; never restore the obsolete value to make an old test pass; where a declaration is duplicated, keep one copy.",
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
