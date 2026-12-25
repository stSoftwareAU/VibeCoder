// Recognises a dependency-pin refresh in a test file (Issue #5968).
//
// A test that pins a dependency states its immutable revision, so a routine
// bump has to move that expectation. No issue asks for each bump, so the
// test-change policy waives the governing issue and its quote for a change the
// code itself can show is only that: the whole test file is unchanged apart
// from digests and the versions beside them, and a production file in the same
// PR moves from the same old value to the same new one. Nothing here is taken
// from the PR's text, its author or the review's own words.

import { probeContents } from "./gh_contents.ts";
import type { RunGh } from "./needs_human.ts";

// A sha256 or git sha, or an exact three-part version. An address or a longer
// dotted number is not a version.
const PIN =
  /(?<![0-9A-Za-z.])(?:[0-9a-f]{64}|[0-9a-f]{40}|v?\d+\.\d+\.\d+(?!\.?\d))(?![0-9A-Za-z])/g;
// More changed production files than a dependency bump touches.
const MAX_FILES = 30;

export interface PinPair {
  old: string;
  new: string;
}

const isDigest = (pin: string): boolean => /^[0-9a-f]{40,64}$/.test(pin);
const pinsOf = (text: string): string[] => text.match(PIN) ?? [];
const maskPins = (text: string): string => text.replace(PIN, "\0");

/**
 * The pins that moved, when they are all that changed between the two texts.
 * Undefined for any other edit, for a change with no digest in it, and when one
 * old value became two different ones.
 */
export function movedPins(
  base: string,
  head: string,
): PinPair[] | undefined {
  if (maskPins(base) !== maskPins(head)) return undefined;
  const before = pinsOf(base);
  const after = pinsOf(head);
  const moved = new Map<string, string>();
  for (const [i, old] of before.entries()) {
    const now = after[i]!;
    // A digest stays a digest of the same length, and `v1.2.3` keeps its `v`.
    if (
      isDigest(old) !== isDigest(now) ||
      (isDigest(old) && old.length !== now.length) ||
      old.startsWith("v") !== now.startsWith("v")
    ) return undefined;
    if ((moved.get(old) ?? now) !== now) return undefined;
    moved.set(old, now);
  }
  const pairs = [...moved].filter(([old, now]) => old !== now)
    .map(([old, now]) => ({ old, new: now }));
  return pairs.some((p) => isDigest(p.old)) ? pairs : undefined;
}

/**
 * The production files that carry the same pin moves as a test file, or
 * undefined when the edit is not a verified pin refresh. A read that cannot run
 * is a `retry`.
 */
export async function verifiedPinRefresh(
  texts: { base: string; head: string },
  production: readonly { path: string; basePath: string }[],
  refs: { repo: string; mergeBase: string; headSha: string },
  runGh: RunGh,
): Promise<{ files?: string[]; retry?: string }> {
  const pairs = movedPins(texts.base, texts.head);
  if (pairs === undefined || production.length > MAX_FILES) return {};
  const open = new Set(pairs);
  const files: string[] = [];
  for (const { path, basePath } of production) {
    if (open.size === 0) break;
    const base = await probeContents(
      refs.repo,
      basePath,
      refs.mergeBase,
      runGh,
    );
    if (base.state === "error") return { retry: base.message };
    if (base.state !== "present") continue;
    const before = new Set(pinsOf(base.text));
    if (![...open].some((p) => before.has(p.old))) continue;
    const head = await probeContents(refs.repo, path, refs.headSha, runGh);
    if (head.state === "error") return { retry: head.message };
    if (head.state !== "present") continue;
    const after = new Set(pinsOf(head.text));
    const carried = [...open].filter((p) =>
      before.has(p.old) && !after.has(p.old) &&
      after.has(p.new) && !before.has(p.new)
    );
    if (carried.length > 0) files.push(path);
    for (const p of carried) open.delete(p);
  }
  return open.size === 0 ? { files } : {};
}
