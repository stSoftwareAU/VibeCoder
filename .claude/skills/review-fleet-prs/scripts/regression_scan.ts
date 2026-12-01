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

// SIMPLE-ON-PURPOSE: a fixed cap on contents reads per PR keeps the scan cheap; files beyond it are reported as not scanned.
export const MAX_CONTENTS_READS = 30;
const MAX_ASSERTION_LINES = 20;
const SHA_RE = /^[0-9a-f]{40}$/;

const DECLARATION = /\b(Deno\.test|it|test|describe)\s*\(/;
const PY_DECLARATION = /^\s*(async\s+)?def\s+test\w*\s*\(/;
const GO_DECLARATION = /^\s*func\s+Test\w*\s*\(/;
const RUST_ATTRIBUTE = /^\s*#\[(\w+::)*test\b[^\]]*\]/;
const ANY_ATTRIBUTE = /^\s*#\[/;
const RUST_FN = /\bfn\s+\w+/;
const ASSERTION = /\bassert\w*!?\s*\(/;
const EXPECT = /\bexpect\s*\(/;
const MATCHER =
  /\.(toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveLength)\w*\s*\(/;
const PY_ASSERT = /^\s*assert\s/;

const isAssertion = (line: string): boolean =>
  ASSERTION.test(line) || EXPECT.test(line) || MATCHER.test(line) ||
  PY_ASSERT.test(line);

const isDeclaration = (line: string): boolean =>
  DECLARATION.test(line) || PY_DECLARATION.test(line) ||
  GO_DECLARATION.test(line);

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

/** The test declarations and assertions of a test file, as statements. */
export function protectedStatements(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  let afterTestAttribute = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (RUST_ATTRIBUTE.test(line)) {
      afterTestAttribute = true;
      continue;
    }
    if (ANY_ATTRIBUTE.test(line)) continue;
    if (afterTestAttribute && line.trim() !== "") {
      afterTestAttribute = false;
      if (RUST_FN.test(line)) {
        out.push(line.trim());
        continue;
      }
    }
    if (isDeclaration(line)) {
      out.push(line.trim());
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

/** Statements of the base that are in none of the head texts. */
export function lostStatements(
  baseText: string,
  headTexts: readonly string[],
): string[] {
  const heads = headTexts.map(squash);
  const lost: string[] = [];
  const seen = new Set<string>();
  for (const statement of protectedStatements(baseText)) {
    const sq = squash(statement);
    if (sq === "" || seen.has(sq)) continue;
    seen.add(sq);
    if (!heads.some((h) => h.includes(sq))) lost.push(statement);
  }
  return lost;
}

export interface RegressionScan {
  lost: Map<string, string[]>;
  mergeBase?: string;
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
  const result: RegressionScan = { lost: new Map(), notScanned: [] };
  const edited = pr.testChanges.edited;
  if (edited.length === 0) return result;
  const notScanned = (reason: string): RegressionScan => ({
    lost: new Map(),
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
  const headOrder = [
    ...edited,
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
    if (own === undefined) continue; // absent at the head
    if (reads >= MAX_CONTENTS_READS) {
      result.notScanned.push({ file, reason: capReason });
      continue;
    }
    reads++;
    const entry = files.get(file);
    const basePath = entry?.status === "renamed" && entry.previous
      ? entry.previous
      : file;
    const probe = await probeContents(pr.repo, basePath, mergeBase, runGh);
    if (probe.state === "error") return { ...result, retry: probe.message };
    if (probe.state === "absent") continue;
    if (probe.state !== "present") {
      result.notScanned.push({
        file,
        reason: "the file could not be read as text at the merge base",
      });
      continue;
    }
    const others = [...heads].filter(([f]) => f !== file).map(([, t]) => t);
    const lost = lostStatements(probe.text, [own, ...others]);
    if (lost.length > 0) result.lost.set(file, lost);
  }
  return result;
}
