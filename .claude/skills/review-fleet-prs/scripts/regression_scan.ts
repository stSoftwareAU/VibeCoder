// Regression-protection scan for /review-fleet-prs (Issue #5692).
//
// The model's `testChanges` verdict is a judgement; this is the deterministic
// floor under it. The comparison itself (statement patterns, `compareFile`)
// lives in worker/deno/lib/test_protection_scan.ts, shared with the worker's
// pre-PR verifier; this file reads the PR's contents through gh and feeds it.
// For every edited test file it compares the test declarations and assertions
// at the merge base with those at the head (and with what every other changed
// test file gained over its own merge base, so a moved or reformatted test is
// not lost). A demonstrated loss needs a review note, whatever the model
// called the change; a statement changed in place is left to the review's
// classification.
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
import { isTestPath } from "../../../../worker/deno/lib/test_protection_scan.ts";
import {
  compareFile,
  type FileLoss,
  lostStatements,
  maskSource,
  protectedStatements,
  skipMarkers,
  squash,
} from "../../../../worker/deno/lib/test_protection_scan.ts";

// Re-exported so existing importers keep one stable path.
export {
  compareFile,
  type FileLoss,
  lostStatements,
  maskSource,
  protectedStatements,
  skipMarkers,
  squash,
};

// SIMPLE-ON-PURPOSE: a fixed cap on contents reads per PR keeps the scan cheap; each edited file gets its head and merge-base pair first, and files beyond the cap are reported as not scanned — upgrade when a real PR needs more than this many test files scanned and the cap is reported as a blocker.
export const MAX_CONTENTS_READS = 60;
const SHA_RE = /^[0-9a-f]{40}$/;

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
