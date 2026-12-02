/**
 * Work fingerprint for self-healing recovery (Issue #5726).
 *
 * A short hash of the work on an issue branch, carried in release comments as
 * `work=<12 hex>` so a later run can tell whether a repeated timeout made
 * progress. It is history-free (it works in the worker's `--depth=1`
 * checkout), identical on every host for the same tree, and changes only when
 * the work on the branch changes.
 *
 * Australian English throughout (behaviour, organisation).
 */

/** Token carried in release comments: `work=<12 lowercase hex>`. */
export const WORK_FINGERPRINT_RE: RegExp = /\bwork=([0-9a-f]{12})\b/;

/** Render the release-comment token for a fingerprint. */
export function formatWorkFingerprintToken(fingerprint: string): string {
  return `work=${fingerprint}`;
}

/** The fingerprint a text carries, or undefined. */
export function parseWorkFingerprint(text: string): string | undefined {
  return WORK_FINGERPRINT_RE.exec(text)?.[1];
}

/**
 * Hash the work on a branch from `git ls-tree -r HEAD` output: blank lines and
 * entries whose path (text after the TAB) is excluded are dropped, the rest
 * sorted and hashed. Excluded paths exist because the worker rewrites its own
 * handover note on every preservation, so it is not progress.
 */
export async function computeWorkFingerprint(
  lsTreeStdout: string,
  excludedPaths: readonly string[],
): Promise<string> {
  const excluded = new Set(excludedPaths);
  const lines = lsTreeStdout.split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim() !== "")
    .filter((line) => {
      const tab = line.indexOf("\t");
      return tab < 0 || !excluded.has(line.slice(tab + 1));
    })
    .sort();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(lines.join("\n")),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}
