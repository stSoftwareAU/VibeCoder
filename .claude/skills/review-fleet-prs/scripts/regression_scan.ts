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
  type Probe,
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

// Each request reads one file; batches bound concurrent gh processes, not PR size.
const CONTENTS_BATCH_SIZE = 4;
const SHA_RE = /^[0-9a-f]{40}$/;

export interface RegressionScan {
  /** Edited file to what it lost; only files that lost something. */
  files: Map<string, FileLoss>;
  mergeBase?: string;
  /** Head file to its path at the merge base (the previous name for a rename). */
  basePaths: Map<string, string>;
  /** Edited file to its text at the merge base ("" when absent there) and at the head. */
  texts: Map<string, { base: string; head: string }>;
  notScanned: { file: string; reason: string }[];
  /** Files other than tests the PR modifies or renames, in the compare's order. */
  production: { path: string; basePath: string }[];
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
    texts: new Map(),
    notScanned: [],
    production: [],
  };
  const edited = pr.testChanges.edited;
  if (edited.length === 0) return result;
  const notScanned = (reason: string): RegressionScan => ({
    files: new Map(),
    basePaths: new Map(),
    texts: new Map(),
    notScanned: edited.map((file) => ({ file, reason })),
    production: [],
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

  for (const f of files.values()) {
    if (
      !isTestPath(f.filename) && f.status !== "added" && f.status !== "removed"
    ) {
      result.production.push({
        path: f.filename,
        basePath: f.previous ?? f.filename,
      });
    }
  }

  // Only immutable refs enter this per-scan cache, including rename sources.
  const contents = new Map<string, Promise<Probe>>();
  const read = (path: string, ref: string): Promise<Probe> => {
    const key = JSON.stringify([ref, path]);
    let pending = contents.get(key);
    if (pending === undefined) {
      pending = probeContents(pr.repo, path, ref, runGh);
      contents.set(key, pending);
    }
    return pending;
  };

  const editedSet = new Set(edited);
  const candidates = new Map<string, CompareFile>();
  for (const file of editedSet) {
    const entry = files.get(file);
    if (entry === undefined || entry.status === "removed") {
      result.notScanned.push({
        file,
        reason: entry === undefined
          ? "not in the compare file list; GitHub lists at most 300 files"
          : "absent at the head",
      });
    } else {
      candidates.set(file, entry);
    }
  }
  // Read additions and additions-only edits too: only their gains credit moves.
  for (const [file, entry] of files) {
    if (
      !editedSet.has(file) && isTestPath(file) && entry.status !== "removed"
    ) {
      candidates.set(file, entry);
    }
  }

  const others: { base: string; head: string; path: string }[] = [];
  const entries = [...candidates.values()];
  for (let start = 0; start < entries.length; start += CONTENTS_BATCH_SIZE) {
    const batch = await Promise.all(
      entries.slice(start, start + CONTENTS_BATCH_SIZE).map(async (entry) => {
        const file = entry.filename;
        const basePath = entry.previous ?? file;
        const head = await read(file, pr.headSha);
        const probe = head.state === "present" &&
            (editedSet.has(file) || entry.status !== "added")
          ? await read(basePath, mergeBase)
          : undefined;
        return { file, basePath, head, probe };
      }),
    );
    for (const { file, basePath, head, probe } of batch) {
      if (head.state === "error") return { ...result, retry: head.message };
      if (probe?.state === "error") return { ...result, retry: probe.message };
      const isEdited = editedSet.has(file);
      if (head.state !== "present") {
        if (isEdited) {
          result.notScanned.push({
            file,
            reason: head.state === "absent"
              ? "absent at the head"
              : "the file could not be read as text at the head",
          });
        }
        continue;
      }
      if (isEdited) result.basePaths.set(file, basePath);
      if (
        probe !== undefined && probe.state !== "present" &&
        probe.state !== "absent"
      ) {
        if (isEdited) {
          result.notScanned.push({
            file,
            reason: "the file could not be read as text at the merge base",
          });
        }
        continue;
      }
      const baseText = probe?.state === "present" ? probe.text : "";
      if (isEdited) {
        result.texts.set(file, { base: baseText, head: head.text });
      } else {
        others.push({ base: baseText, head: head.text, path: file });
      }
    }
  }

  for (const [file, { base: baseText, head: headText }] of result.texts) {
    // A new file, or a fixture or helper with no declarations or assertions:
    // nothing to lose unless an existing test is newly disabled.
    const credit = [
      ...others,
      ...[...result.texts].filter(([f]) => f !== file).map(([f, t]) => ({
        base: t.base,
        head: t.head,
        path: f,
      })),
    ];
    const loss = compareFile(baseText, headText, credit, file);
    if (loss.lost.length > 0 || loss.removed.length > 0) {
      result.files.set(file, loss);
    }
  }
  return result;
}
