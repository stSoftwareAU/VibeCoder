// Regression-protection scan for /review-fleet-prs (Issue #5692).
//
// The model's `testChanges` verdict is a judgement; this is the deterministic
// floor under it. For every edited test file it compares the test declarations
// and assertions at the merge base with those at the head (and in every other
// changed test file, so a moved or reformatted test is not lost). A statement
// that is gone needs a review note, whatever the model called the change.
//
// Fail closed: a read that cannot run is a `retry`, a file that cannot be
// scanned is reported, never passed. gh is always called with an argument array.

import {
  asRecord,
  firstLine,
  probeContents,
  validBaseRef,
} from "./gh_contents.ts";
import type { RunGh } from "./needs_human.ts";
import { isTestPath } from "./test_change_policy.ts";

// SIMPLE-ON-PURPOSE: a fixed cap on contents reads per PR keeps the scan cheap; files beyond it are reported as not scanned — upgrade when a real PR needs more than this many test files scanned and the cap is reported as a blocker.
const MAX_CONTENTS_READS = 30;
const MAX_ASSERTION_LINES = 40;
const MAX_DECLARATION_LINES = 5;
const SHA_RE = /^[0-9a-f]{40}$/;

const DECLARATION = /\bDeno\.test\s*\(|(?:^|[^.\w$])(?:it|test|describe)\s*\(/;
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

const isAssertion = (line: string): boolean =>
  ASSERTION.test(line) || EXPECT.test(line) || MATCHER.test(line) ||
  PY_ASSERT.test(line) || PESTER_SHOULD.test(line);

const isDeclaration = (line: string): boolean =>
  DECLARATION.test(line) || PY_DECLARATION.test(line) ||
  GO_DECLARATION.test(line) || BATS_DECLARATION.test(line) ||
  SHELL_DECLARATION.test(line) || PESTER_DECLARATION.test(line);

// A comment line is not a statement: a commented-out assertion protects nothing.
function isComment(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") ||
    (t.startsWith("#") && !t.startsWith("#["));
}

// Parentheses added by a line (strings are not parsed: a heuristic that only
// decides how many lines an assertion spans).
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
function gatherDeclaration(lines: string[], i: number): [string, number] {
  const parts: string[] = [];
  let balance = 0;
  let j = i;
  for (; j < lines.length; j++) {
    const line = lines[j]!;
    parts.push(line.trim());
    balance += parenDelta(line);
    if (
      line.includes("{") || line.includes("=>") ||
      line.trimEnd().endsWith(":") || balance <= 0 ||
      parts.length >= MAX_DECLARATION_LINES
    ) break;
  }
  return [parts.join(" "), Math.min(j, lines.length - 1)];
}

/** The test declarations and assertions of a test file, as statements. */
export function protectedStatements(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  let afterTestAttribute = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isComment(line)) continue;
    if (RUST_ATTRIBUTE.test(line) || JAVA_TEST_ANNOTATION.test(line)) {
      afterTestAttribute = true;
      continue;
    }
    if (!BATS_DECLARATION.test(line) && ANY_ATTRIBUTE.test(line)) continue;
    if (afterTestAttribute && line.trim() !== "") {
      afterTestAttribute = false;
      if (RUST_FN.test(line) || JAVA_METHOD.test(line)) {
        out.push(line.trim());
        continue;
      }
    }
    if (isDeclaration(line)) {
      const [statement, end] = gatherDeclaration(lines, i);
      out.push(statement);
      i = end;
      continue;
    }
    if (isAssertion(line)) {
      let balance = parenDelta(line);
      const parts = [line.trim()];
      let j = i;
      while (
        balance > 0 && j + 1 < lines.length &&
        parts.length < MAX_ASSERTION_LINES
      ) {
        j++;
        parts.push(lines[j]!.trim());
        balance += parenDelta(lines[j]!);
      }
      out.push(parts.join(" "));
      i = j;
    }
  }
  return out;
}

/** Whitespace and commas removed: a re-wrap or trailing comma is no change. */
export function squash(s: string): string {
  return s.replace(/[\s,]+/g, "");
}

/**
 * Statements of the base that the head texts do not hold as often: a statement
 * is lost for each base occurrence beyond the head count (multiset), so
 * removing one of two identical assertions is a loss.
 */
export function lostStatements(
  baseText: string,
  headTexts: readonly string[],
): string[] {
  const headCount = new Map<string, number>();
  for (const t of headTexts) {
    for (const s of protectedStatements(t)) {
      const sq = squash(s);
      headCount.set(sq, (headCount.get(sq) ?? 0) + 1);
    }
  }
  const used = new Map<string, number>();
  const lost: string[] = [];
  for (const statement of protectedStatements(baseText)) {
    const sq = squash(statement);
    if (sq === "") continue;
    const n = (used.get(sq) ?? 0) + 1;
    used.set(sq, n);
    if (n > (headCount.get(sq) ?? 0)) lost.push(statement);
  }
  return lost;
}

export interface RegressionScan {
  lost: Map<string, string[]>;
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
    lost: new Map(),
    basePaths: new Map(),
    notScanned: [],
  };
  const edited = pr.testChanges.edited;
  if (edited.length === 0) return result;
  const notScanned = (reason: string): RegressionScan => ({
    lost: new Map(),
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

  // Head texts: the edited files first, then every other changed test file.
  const inList = edited.filter((f) => files.has(f));
  const headOrder = [
    ...inList,
    ...[...files.keys()].filter((f) => !edited.includes(f) && isTestPath(f)),
  ].filter((f) => files.get(f)?.status !== "removed");
  const heads = new Map<string, string>();
  const unreadableHead = new Set<string>();
  let reads = 0;
  const capReason =
    `more than ${MAX_CONTENTS_READS} contents reads are needed; the scan stops at that cap`;
  const capped = new Set<string>();
  for (const file of headOrder) {
    if (reads >= MAX_CONTENTS_READS) {
      capped.add(file);
      continue;
    }
    reads++;
    const probe = await probeContents(pr.repo, file, pr.headSha, runGh);
    if (probe.state === "error") {
      return { ...result, retry: probe.message };
    }
    if (probe.state === "present") heads.set(file, probe.text);
    else if (probe.state !== "absent") unreadableHead.add(file);
  }

  for (const file of edited) {
    const entry = files.get(file);
    if (entry === undefined) {
      result.notScanned.push({
        file,
        reason: "not in the compare file list; GitHub lists at most 300 files",
      });
      continue;
    }
    if (capped.has(file)) {
      result.notScanned.push({ file, reason: capReason });
      continue;
    }
    if (unreadableHead.has(file)) {
      result.notScanned.push({
        file,
        reason: "the file could not be read as text at the head",
      });
      continue;
    }
    const own = heads.get(file);
    if (own === undefined) {
      result.notScanned.push({ file, reason: "absent at the head" });
      continue;
    }
    if (reads >= MAX_CONTENTS_READS) {
      result.notScanned.push({ file, reason: capReason });
      continue;
    }
    reads++;
    const basePath = entry.status === "renamed" && entry.previous
      ? entry.previous
      : file;
    result.basePaths.set(file, basePath);
    const probe = await probeContents(pr.repo, basePath, mergeBase, runGh);
    if (probe.state === "error") return { ...result, retry: probe.message };
    if (probe.state === "absent") continue; // a new file: nothing to lose
    if (probe.state !== "present") {
      result.notScanned.push({
        file,
        reason: "the file could not be read as text at the merge base",
      });
      continue;
    }
    if (protectedStatements(probe.text).length === 0) {
      result.notScanned.push({
        file,
        reason: "no test declarations or assertions recognised in this file",
      });
      continue;
    }
    const others = [...heads].filter(([f]) => f !== file).map(([, t]) => t);
    const lost = lostStatements(probe.text, [own, ...others]);
    if (lost.length > 0) result.lost.set(file, lost);
  }
  return result;
}
