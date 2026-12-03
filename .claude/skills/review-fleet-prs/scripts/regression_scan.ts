// Regression-protection scan for /review-fleet-prs (Issue #5692).
//
// The model's `testChanges` verdict is a judgement; this is the deterministic
// floor under it. For every edited test file it compares the test declarations
// and assertions at the merge base with those at the head (and with what every
// other changed test file gained over its own merge base, so a moved or
// reformatted test is not lost). Newly disabling an existing test is a loss;
// adding a conditional test or moving a skipped test is not. A demonstrated
// loss needs a review note, whatever the model called the change; a
// statement changed in place is left to the review's classification.
//
// Fail closed: a read that cannot run is a `retry`, an edited file that cannot
// be scanned is reported, never passed. gh is always called with an argument
// array.

import {
  asRecord,
  firstLine,
  probeContents,
  validBaseRef,
} from "./gh_contents.ts";
import type { RunGh } from "./needs_human.ts";
import { isTestPath } from "./test_change_policy.ts";

// SIMPLE-ON-PURPOSE: a fixed cap on contents reads per PR keeps the scan cheap; each edited file gets its head and merge-base pair first, and files beyond the cap are reported as not scanned — upgrade when a real PR needs more than this many test files scanned and the cap is reported as a blocker.
export const MAX_CONTENTS_READS = 60;
const MAX_ASSERTION_LINES = 40;
const MAX_DECLARATION_LINES = 5;
const SHA_RE = /^[0-9a-f]{40}$/;

const DECLARATION =
  /\bDeno\.test(?:\.(?:ignore|skip|only|todo))?\s*\(|(?:^|[^.\w$])(?:it|test|describe)(?:\.(?:ignore|skip|only|todo))?\s*\(/;
const PY_DECLARATION = /^\s*(async\s+)?def\s+test\w*\s*\(/;
const GO_DECLARATION = /^\s*func\s+Test\w*\s*\(/;
const BATS_DECLARATION = /^\s*@test\s/;
const SHELL_DECLARATION = /^\s*(function\s+)?test_\w+\s*\(\)/;
const PESTER_DECLARATION = /^\s*(It|Describe|Context)\s+['"]/;
const RUST_ATTRIBUTE = /^\s*#\[(\w+::)*test\b[^\]]*\]/;
const JAVA_TEST_ANNOTATION = /^\s*@Test\b/;
const ANY_ATTRIBUTE = /^\s*(#\[|@\w)/;
const RUST_FN = /\bfn\s+\w+/;
const JAVA_METHOD = /\w\s*\(/;
const ASSERTION = /\bassert\w*!?\s*\(/;
const EXPECT = /\bexpect\s*\(/;
const MATCHER =
  /\.(toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveLength)\w*\s*\(/;
const PY_ASSERT = /^\s*assert\s/;
const PESTER_SHOULD = /\bShould\s+-/;

// Markers that switch a test off or narrow a run to some tests: Deno's
// `ignore:` option and `.ignore(`, `.skip(` / `.only(` / `.todo(`, pytest and unittest
// skips, Rust `#[ignore]`, Go `t.Skip`, JUnit `@Disabled` / `@Ignore`, bats
// `skip` and Pester `-Skip`.
const SKIP_MARKERS: readonly RegExp[] = [
  /\b(?:Deno\.test|it|test|describe)\.(ignore|skip|only|todo)\s*\(/,
  /@(pytest\.mark\.)?(skip|skipif|xfail)\b/,
  /@unittest\.skip/,
  /\b(pytest\.skip|skipTest)\s*\(/,
  /#\[ignore\b/,
  /\.Skip(Now|f)?\s*\(/,
  /@(Disabled|Ignore)\b/,
  /\s-Skip\b/,
];

const isAssertion = (line: string): boolean =>
  ASSERTION.test(line) || EXPECT.test(line) || MATCHER.test(line) ||
  PY_ASSERT.test(line) || PESTER_SHOULD.test(line);

const isDeclaration = (line: string): boolean =>
  DECLARATION.test(line) || PY_DECLARATION.test(line) ||
  GO_DECLARATION.test(line) || BATS_DECLARATION.test(line) ||
  SHELL_DECLARATION.test(line) || PESTER_DECLARATION.test(line);

const isSkip = (line: string, path: string): boolean =>
  SKIP_MARKERS.some((m) => m.test(line)) ||
  (/\.(sh|bash|bats)$/i.test(path) && /^\s*skip(?:\s|$)/.test(line));

const WORD = /[\w$]/;
// A `/` after one of these (or at the start of a line) opens a regex literal.
const REGEX_AFTER = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_KEYWORD = /\b(return|typeof|case|in|of|void|yield|await)$/;

/**
 * Two views of a source file, line for line. `text` has comments blanked and
 * literals kept: it is what a statement quotes. `code` also blanks the inside
 * of string, template, triple-quoted and regex literals: it is what the
 * patterns match and what parentheses are counted on, so a `/*`, `(` or
 * `assert(` inside a literal is never read as code. A small tokeniser, not a
 * parser: `//` is always a comment (Python floor division is misread), and a
 * single or double quote string ends at the end of its line.
 */
export function maskSource(
  source: string,
  path = "",
): { text: string[]; code: string[] } {
  const shell = /\.(?:sh|bash|bats|ps1|psm1|psd1)$/i.test(path);
  const powerShell = /\.(?:ps1|psm1|psd1)$/i.test(path);
  const text: string[] = [];
  const code: string[] = [];
  const s = source;
  let t: string[] = [];
  let c: string[] = [];
  // The last few code characters with trailing blanks dropped, and whether
  // the character just emitted was blank (or the line is empty so far).
  let tail = "";
  let blank = true;
  const emit = (tp: string, cp: string) => {
    t.push(tp);
    c.push(cp);
    if (cp.trim() === "") {
      blank = true;
      return;
    }
    tail = (tail + (blank && tail !== "" ? " " : "") + cp).slice(-8);
    blank = /\s$/.test(cp);
  };
  const endLine = () => {
    text.push(t.join(""));
    code.push(c.join(""));
    t = [];
    c = [];
    tail = "";
    blank = true;
  };
  // The closing delimiter of the literal or block comment we are inside.
  let inside: string | undefined;
  let comment = false;
  // Open `${` substitutions of enclosing template literals, each with its
  // count of unclosed braces: at its own `}` the template resumes.
  const substitutions: number[] = [];
  const restOfLine = (i: number) => {
    const end = s.indexOf("\n", i);
    return (end < 0 ? s.length : end) - i;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\n") {
      endLine();
      // A one-line string that never closed ends with its line.
      if (inside === '"' || inside === "'") inside = undefined;
      continue;
    }
    if (inside !== undefined) {
      if (s.startsWith(inside, i)) {
        const d = comment ? " ".repeat(inside.length) : inside;
        emit(d, d);
        i += inside.length - 1;
        inside = undefined;
        comment = false;
      } else if (comment) {
        emit(" ", " ");
      } else if (inside === "`" && ch === "$" && s[i + 1] === "{") {
        emit("${", "${");
        i++;
        substitutions.push(0);
        inside = undefined;
      } else if (ch === "\\" && i + 1 < s.length && s[i + 1] !== "\n") {
        emit(ch + s[i + 1], "  ");
        i++;
      } else {
        emit(ch, " ");
      }
      continue;
    }
    if (substitutions.length > 0 && (ch === "{" || ch === "}")) {
      const top = substitutions.length - 1;
      if (ch === "{") substitutions[top]!++;
      else if (substitutions[top] === 0) {
        substitutions.pop();
        inside = "`";
        emit(ch, ch);
        continue;
      } else substitutions[top]!--;
    }
    const last = tail[tail.length - 1];
    const glued = !blank && last !== undefined;
    if (
      (ch === "/" && s[i + 1] === "/") ||
      (ch === "#" && !glued && s[i + 1] !== "[" && s[i + 1] !== "!")
    ) {
      const n = restOfLine(i);
      const fill = " ".repeat(n);
      emit(fill, fill);
      i += n - 1;
      continue;
    }
    if (
      (!shell && ch === "/" && s[i + 1] === "*") ||
      (powerShell && ch === "<" && s[i + 1] === "#")
    ) {
      inside = powerShell ? "#>" : "*/";
      comment = true;
      emit("  ", "  ");
      i++;
      continue;
    }
    if (s.startsWith('"""', i) || s.startsWith("'''", i)) {
      inside = s.slice(i, i + 3);
      emit(inside, inside);
      i += 2;
      continue;
    }
    const prefix = glued && /[rRbBfFuU]/.test(last!) &&
      !WORD.test(tail[tail.length - 2] ?? "");
    if (
      ch === '"' || ch === "`" ||
      (ch === "'" && (!glued || !WORD.test(last!) || prefix))
    ) {
      inside = ch;
      emit(ch, ch);
      continue;
    }
    if (
      ch === "/" &&
      (last === undefined || REGEX_AFTER.has(last) || REGEX_KEYWORD.test(tail))
    ) {
      const close = regexEnd(s, i);
      if (close > i) {
        emit(s.slice(i, close + 1), "/" + " ".repeat(close - i - 1) + "/");
        i = close;
        continue;
      }
    }
    emit(ch, ch);
  }
  endLine();
  return { text, code };
}

// The index of the slash closing a regex literal opened at `start`, on the same
// line, or -1 when there is none (then the slash was not a regex).
function regexEnd(s: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i === start + 1 ? -1 : i;
  }
  return -1;
}

// Parentheses added by a masked line (literals are already blanked).
function parenDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === "(") d++;
    else if (ch === ")") d--;
  }
  return d;
}

// A declaration ends at its first line with `{`, `=>` or a trailing `:`, or
// when its parentheses balance; at most MAX_DECLARATION_LINES lines.
function gatherDeclaration(
  text: string[],
  code: string[],
  i: number,
): [string, number] {
  const parts: string[] = [];
  let balance = 0;
  let j = i;
  for (; j < code.length; j++) {
    const line = code[j]!;
    parts.push(text[j]!.trim());
    balance += parenDelta(line);
    if (
      line.includes("{") || line.includes("=>") ||
      line.trimEnd().endsWith(":") || balance <= 0 ||
      parts.length >= MAX_DECLARATION_LINES
    ) break;
  }
  return [
    parts.filter((p) => p !== "").join(" "),
    Math.min(j, code.length - 1),
  ];
}

type Kind = "declaration" | "assertion" | "skip";

interface Statement {
  text: string;
  kind: Kind;
  /** Named Deno object registration, for associating an ignore option. */
  owner?: string;
}

/** Find only top-level name/ignore fields of masked Deno.test({...}) calls. */
function denoOptions(
  text: string[],
  code: string[],
): Map<number, { owner: string; skip?: string }> {
  const source = code.join("\n");
  const raw = text.join("\n");
  const result = new Map<number, { owner: string; skip?: string }>();
  let lastMatch = 0;
  let line = 0;
  for (const match of source.matchAll(/\bDeno\.test\s*\(\s*\{/g)) {
    line += source.slice(lastMatch, match.index).split("\n").length - 1;
    lastMatch = match.index;
    const start = match.index + match[0].length;
    let depth = 0;
    let fieldStart = start;
    let owner: string | undefined;
    let skip: string | undefined;
    const readField = (end: number) => {
      const field = /^\s*(name|ignore)\s*:/.exec(source.slice(fieldStart, end));
      if (field === null) return;
      const valueStart = fieldStart + field[0].length;
      const value = raw.slice(valueStart, end).trim();
      if (field[1] === "name" && value) owner = value;
      if (
        field[1] === "ignore" && value &&
        normaliseIgnoreLiteral(source.slice(valueStart, end)) !== "false"
      ) skip = "ignore: " + normaliseIgnoreLiteral(value).replace(/\s+/g, " ");
    };
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (depth === 0 && (ch === "," || ch === "}")) {
        readField(i);
        if (ch === "}") break;
        fieldStart = i + 1;
      } else if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
    }
    if (owner !== undefined) result.set(line, { owner, skip });
  }
  return result;
}

/** The test declarations and assertions of a test file, as statements. */
export function protectedStatements(text: string, path = ""): string[] {
  return statementsOf(text, path).filter((s) => s.kind !== "skip").map((s) =>
    s.text
  );
}

/** The skip and focus markers of a test file. */
export function skipMarkers(text: string, path = ""): string[] {
  return statementsOf(text, path).filter((s) => s.kind === "skip").map((s) =>
    s.text
  );
}

function statementsOf(source: string, path: string): Statement[] {
  const { text, code } = maskSource(source, path);
  const out: Statement[] = [];
  const options = denoOptions(text, code);
  const push = (t: string, kind: Kind, owner?: string) =>
    out.push({ text: t, kind, owner });
  let afterTestAttribute = false;
  for (let i = 0; i < code.length; i++) {
    const line = code[i]!;
    if (line.trim() === "") continue;
    const deno = options.get(i);
    if (deno?.skip !== undefined) push(deno.skip, "skip", deno.owner);
    if (isSkip(line, path)) push(text[i]!.trim(), "skip");
    if (RUST_ATTRIBUTE.test(line) || JAVA_TEST_ANNOTATION.test(line)) {
      afterTestAttribute = true;
      continue;
    }
    if (!BATS_DECLARATION.test(line) && ANY_ATTRIBUTE.test(line)) continue;
    if (afterTestAttribute) {
      afterTestAttribute = false;
      if (RUST_FN.test(line) || JAVA_METHOD.test(line)) {
        push(text[i]!.trim(), "declaration");
        continue;
      }
    }
    if (isDeclaration(line)) {
      const [statement, end] = gatherDeclaration(text, code, i);
      push(statement, "declaration", deno?.owner);
      i = end;
      continue;
    }
    if (isAssertion(line)) {
      let balance = parenDelta(line);
      const parts = [text[i]!.trim()];
      let j = i;
      while (
        balance > 0 && j + 1 < code.length &&
        parts.length < MAX_ASSERTION_LINES
      ) {
        j++;
        parts.push(text[j]!.trim());
        balance += parenDelta(code[j]!);
      }
      push(parts.filter((p) => p !== "").join(" "), "assertion");
      i = j;
    }
  }
  return out;
}

/** Whitespace and commas removed: a re-wrap or trailing comma is no change. */
export function squash(s: string): string {
  return s.replace(/[\s,]+/g, "");
}

/** Canonicalise only boolean literals wrapped in balanced parentheses. */
function normaliseIgnoreLiteral(value: string): string {
  let text = value.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    text = text.slice(1, -1).trim();
  }
  return text === "true" || text === "false" ? text : value;
}

function statementKey(statement: Statement): string {
  return statement.kind === "skip" && statement.owner !== undefined
    ? JSON.stringify([statement.owner, squash(statement.text)])
    : squash(statement.text);
}

function countOf(statements: readonly Statement[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const s of statements) {
    const sq = statementKey(s);
    count.set(sq, (count.get(sq) ?? 0) + 1);
  }
  return count;
}

/** What an edited test file lost between its merge base and the head. */
export interface FileLoss {
  /** Every base declaration or assertion the head does not hold as often. */
  lost: string[];
  /**
   * The demonstrated loss: the lost statements of a kind (declarations, or
   * assertions) the head has fewer of, plus newly disabled existing tests.
   * A statement changed in place (a rename, a reworded or tightened
   * assertion: the count of its kind is unchanged) is in `lost` only.
   */
  removed: string[];
}

/**
 * Compare one edited file. `others` are the other changed test files: each
 * is credited only with what it gained over its own merge base, so an
 * assertion it already held does not mask a removal here (an added file has
 * an empty base). */
export function compareFile(
  baseText: string,
  headText: string,
  others: readonly { base: string; head: string; path?: string }[] = [],
  path = "",
): FileLoss {
  const head = statementsOf(headText, path);
  const base = statementsOf(baseText, path);
  const headCount = countOf(head);
  const existingNames = new Set(
    base.filter((s) => s.kind === "declaration").map((s) => s.owner)
      .filter((owner): owner is string => owner !== undefined),
  );
  const localNames = new Set(existingNames);
  const previouslySkippedNames = new Set(
    base.filter((s) => s.kind === "skip").map((s) => s.owner)
      .filter((owner): owner is string => owner !== undefined),
  );
  const movedSkips = new Map<string, number>();
  for (const o of others) {
    const beforeStatements = statementsOf(o.base, o.path ?? "");
    const afterStatements = statementsOf(o.head, o.path ?? "");
    // Names are module-local. Only a registration removed from another
    // module can supply prior state for a newly added registration here.
    const retainedNames = new Set(
      afterStatements.filter((s) => s.kind === "declaration").map((s) =>
        s.owner
      ),
    );
    const removedNames = new Set(
      beforeStatements.filter((s) =>
        s.kind === "declaration" && s.owner !== undefined &&
        !retainedNames.has(s.owner) && !localNames.has(s.owner)
      ).map((s) => s.owner).filter((owner): owner is string =>
        owner !== undefined
      ),
    );
    for (const owner of removedNames) {
      existingNames.add(owner);
      if (
        beforeStatements.some((s) => s.kind === "skip" && s.owner === owner)
      ) previouslySkippedNames.add(owner);
    }
    const before = countOf(beforeStatements);
    const after = countOf(afterStatements);
    for (
      const [key, count] of countOf(
        beforeStatements.filter((s) =>
          s.kind === "skip" &&
          (s.owner === undefined || removedNames.has(s.owner))
        ),
      )
    ) {
      const removed = count - (after.get(key) ?? 0);
      if (removed > 0) {
        movedSkips.set(key, (movedSkips.get(key) ?? 0) + removed);
      }
    }
    for (const [sq, n] of after) {
      const gained = n - (before.get(sq) ?? 0);
      if (gained > 0) headCount.set(sq, (headCount.get(sq) ?? 0) + gained);
    }
  }
  const lost: Statement[] = [];
  const used = new Map<string, number>();
  for (const statement of base) {
    if (statement.kind === "skip") continue;
    const sq = statementKey(statement);
    if (sq === "") continue;
    const n = (used.get(sq) ?? 0) + 1;
    used.set(sq, n);
    if (n > (headCount.get(sq) ?? 0)) lost.push(statement);
  }
  // Statements the head file holds more often than its base: what a lost
  // statement of the same kind may have been changed into.
  const baseCount = countOf(base);
  const seen = new Map<string, number>();
  const gained: Record<Kind, number> = {
    declaration: 0,
    assertion: 0,
    skip: 0,
  };
  const skipsAdded: Statement[] = [];
  for (const statement of head) {
    const sq = statementKey(statement);
    const n = (seen.get(sq) ?? 0) + 1;
    seen.set(sq, n);
    if (n > (baseCount.get(sq) ?? 0)) {
      gained[statement.kind]++;
      if (statement.kind === "skip") skipsAdded.push(statement);
    }
  }
  const removed: string[] = [];
  for (const kind of ["declaration", "assertion"] as const) {
    const ofKind = lost.filter((s) => s.kind === kind);
    if (ofKind.length > gained[kind]) {
      removed.push(...ofKind.map((s) => s.text));
    }
  }
  // For markers without a named Deno registration, a net new declaration
  // can account for a new skip. Ambiguous mixed changes remain for review.
  // A focus modifier disables other tests even on a new declaration.
  let newDeclarations = Math.max(
    0,
    head.filter((s) => s.kind === "declaration").length -
      base.filter((s) => s.kind === "declaration").length,
  );
  for (const marker of skipsAdded) {
    const key = statementKey(marker);
    const focus = /\.only\s*\(/.test(marker.text);
    const moved = movedSkips.get(key) ?? 0;
    if (!focus && moved > 0) {
      movedSkips.set(key, moved - 1);
      continue;
    }
    if (marker.owner !== undefined) {
      if (!existingNames.has(marker.owner)) {
        newDeclarations = Math.max(0, newDeclarations - 1);
        continue;
      }
      // A changed predicate on an already conditional test is not proof
      // that protection was lost. Leave it to semantic review, except
      // when the test is now unconditionally ignored.
      if (
        previouslySkippedNames.has(marker.owner) &&
        squash(marker.text) !== "ignore:true"
      ) continue;
    } else if (!focus && newDeclarations > 0) {
      newDeclarations--;
      continue;
    }
    removed.push(marker.text);
  }
  return { lost: lost.map((s) => s.text), removed };
}

/**
 * Statements of the base that the heads do not hold as often (multiset, so
 * removing one of two identical assertions is a loss). */
export function lostStatements(
  baseText: string,
  headTexts: readonly string[],
  others: readonly { base: string; head: string; path?: string }[] = [],
  path = "",
): string[] {
  return compareFile(baseText, headTexts.join("\n"), others, path).lost;
}

export const CAP_REASON =
  `more than ${MAX_CONTENTS_READS} contents reads are needed; the scan stops at that cap`;

export interface RegressionScan {
  /** Edited file to what it lost; only files that lost something. */
  files: Map<string, FileLoss>;
  mergeBase?: string;
  /** Head file to its path at the merge base (the previous name for a rename). */
  basePaths: Map<string, string>;
  notScanned: { file: string; reason: string }[];
  retry?: string;
}

interface CompareFile {
  filename: string;
  status: string;
  previous?: string;
}

export async function scanRemovedProtection(
  pr: {
    repo: string;
    headSha: string;
    baseRef?: string;
    testChanges: { removed: string[]; edited: string[] };
  },
  runGh: RunGh,
): Promise<RegressionScan> {
  const result: RegressionScan = {
    files: new Map(),
    basePaths: new Map(),
    notScanned: [],
  };
  const edited = pr.testChanges.edited;
  if (edited.length === 0) return result;
  const notScanned = (reason: string): RegressionScan => ({
    files: new Map(),
    basePaths: new Map(),
    notScanned: edited.map((file) => ({ file, reason })),
  });
  const base = validBaseRef(pr.baseRef);
  if (base === undefined) {
    return notScanned("the base branch name is missing or invalid");
  }
  if (!SHA_RE.test(pr.headSha)) {
    return notScanned("the head commit id is not a full 40-character sha");
  }

  let compare: Record<string, unknown> | undefined;
  try {
    compare = asRecord(JSON.parse(
      await runGh([
        "api",
        `repos/${pr.repo}/compare/${encodeURIComponent(base)}...${pr.headSha}`,
        "--jq",
        "{merge_base: .merge_base_commit.sha, files: [.files[] | {filename, status, previous_filename}]}",
      ]),
    ));
  } catch (e) {
    return { ...result, retry: `compare could not be read: ${firstLine(e)}` };
  }
  const mergeBase = compare?.merge_base;
  if (typeof mergeBase !== "string" || !SHA_RE.test(mergeBase)) {
    return { ...result, retry: "compare gave no merge base commit" };
  }
  result.mergeBase = mergeBase;
  const files = new Map<string, CompareFile>();
  for (const f of Array.isArray(compare?.files) ? compare.files : []) {
    const r = asRecord(f);
    if (typeof r?.filename !== "string") continue;
    files.set(r.filename, {
      filename: r.filename,
      status: typeof r.status === "string" ? r.status : "",
      previous: typeof r.previous_filename === "string"
        ? r.previous_filename
        : undefined,
    });
  }

  let reads = 0;
  // One contents read within the cap: undefined when the cap is reached.
  const read = async (path: string, ref: string) => {
    if (reads >= MAX_CONTENTS_READS) return undefined;
    reads++;
    return await probeContents(pr.repo, path, ref, runGh);
  };

  // Each edited file gets its head and merge-base pair before any other
  // changed test file is read, so other files cannot starve the scan.
  const heads = new Map<string, string>();
  const bases = new Map<string, string>();
  for (const file of edited) {
    const entry = files.get(file);
    if (entry === undefined) {
      result.notScanned.push({
        file,
        reason: "not in the compare file list; GitHub lists at most 300 files",
      });
      continue;
    }
    if (entry.status === "removed") {
      result.notScanned.push({ file, reason: "absent at the head" });
      continue;
    }
    if (reads + 2 > MAX_CONTENTS_READS) {
      result.notScanned.push({ file, reason: CAP_REASON });
      continue;
    }
    const head = await read(file, pr.headSha);
    if (head?.state === "error") return { ...result, retry: head.message };
    if (head?.state === "absent") {
      result.notScanned.push({ file, reason: "absent at the head" });
      continue;
    }
    if (head?.state !== "present") {
      result.notScanned.push({
        file,
        reason: "the file could not be read as text at the head",
      });
      continue;
    }
    heads.set(file, head.text);
    const basePath = entry.status === "renamed" && entry.previous
      ? entry.previous
      : file;
    result.basePaths.set(file, basePath);
    const probe = await read(basePath, mergeBase);
    if (probe?.state === "error") return { ...result, retry: probe.message };
    if (probe?.state === "absent") {
      bases.set(file, ""); // a new file: nothing to lose
      continue;
    }
    if (probe?.state !== "present") {
      result.notScanned.push({
        file,
        reason: "the file could not be read as text at the merge base",
      });
      continue;
    }
    bases.set(file, probe.text);
  }

  // Every other changed test file, for moves: an added file needs only its
  // head; any other needs its merge-base text too, so only what it gained is
  // credited. One the cap leaves unread is not credited (never a mask).
  const others: { base: string; head: string; path: string }[] = [];
  for (const [file, entry] of files) {
    if (edited.includes(file) || !isTestPath(file)) continue;
    if (entry.status === "removed") continue;
    const added = entry.status === "added";
    if (reads + (added ? 1 : 2) > MAX_CONTENTS_READS) continue;
    const head = await read(file, pr.headSha);
    if (head?.state === "error") return { ...result, retry: head.message };
    if (head?.state !== "present") continue;
    let baseText = "";
    if (!added) {
      const probe = await read(entry.previous ?? file, mergeBase);
      if (probe?.state === "error") return { ...result, retry: probe.message };
      if (probe?.state === "present") baseText = probe.text;
      else if (probe?.state !== "absent") continue;
    }
    others.push({ base: baseText, head: head.text, path: file });
  }

  for (const [file, baseText] of bases) {
    // A new file, or a fixture or helper with no declarations or assertions:
    // nothing to lose unless an existing test is newly disabled.
    const credit = [
      ...others,
      ...[...bases].filter(([f]) => f !== file).map(([f, b]) => ({
        base: b,
        head: heads.get(f)!,
        path: f,
      })),
    ];
    const loss = compareFile(baseText, heads.get(file)!, credit, file);
    if (loss.lost.length > 0 || loss.removed.length > 0) {
      result.files.set(file, loss);
    }
  }
  return result;
}
