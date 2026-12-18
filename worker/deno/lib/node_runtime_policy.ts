/**
 * The fleet's Node.js runtime policy (Issue #6015) — the single owner of the
 * rule that decides whether a Node version string is safe to install.
 *
 * Advisories:
 *   - Node 26 through 26.15.0 carries a critical V8 `JSON.parse`
 *     vulnerability, fixed in 26.15.1 (published 2026-12-17):
 *     https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability
 *   - The 9 December 2026 security releases set the patched floors 24.24.0
 *     and 22.24.0:
 *     https://nodejs.org/en/blog/vulnerability/december-2026-security-releases
 *
 * 26.15.1 is the advisory's named fixed version, so the release-age window
 * (SECURITY.md, Issue #5878) does not hold it back; it was published
 * 2026-12-17T15:17Z, so it also clears the one-day window from
 * 2026-12-18T15:17Z. Supported release lines are 22, 24 and 26; odd lines and anything
 * below 22 are unsupported.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

/** One supported Node release line and its patched floor. */
export interface NodeLinePolicy {
  line: number;
  floor: string;
  advisory: string;
}

const SECURITY_RELEASES =
  "https://nodejs.org/en/blog/vulnerability/december-2026-security-releases";
const JSON_PARSE_ADVISORY =
  "https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability";

/** Supported release lines with the lowest patched release of each. */
export const NODE_RUNTIME_LINES: readonly NodeLinePolicy[] = [
  { line: 22, floor: "22.24.0", advisory: SECURITY_RELEASES },
  { line: 24, floor: "24.24.0", advisory: SECURITY_RELEASES },
  { line: 26, floor: "26.15.1", advisory: JSON_PARSE_ADVISORY },
];

/**
 * The exact Node release every generated workflow pins (Issue #6015).
 * `lts/*` resolves to the 26 line today, so the pin keeps that line.
 */
export const FLEET_NODE_VERSION = "26.15.1";

/** The verdict {@link assessNodeVersion} returns for one version string. */
export type NodeVersionVerdict =
  | { kind: "patched"; version: string }
  | { kind: "floating"; value: string }
  | { kind: "unsupported"; value: string; line: number }
  | { kind: "vulnerable"; value: string; floor: string; advisory: string };

/** Anchored, with bounded digit runs: no nested quantifiers to backtrack. */
const EXACT_RELEASE = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/** Is `version` (`major.minor.patch`) numerically below `floor`? */
function isBelow(version: number[], floor: string): boolean {
  const f = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const a = version[i] as number;
    const b = f[i] as number;
    if (a !== b) return a < b;
  }
  return false;
}

/** Classify one `node-version` value against the fleet policy. */
export function assessNodeVersion(value: string): NodeVersionVerdict {
  const trimmed = value.trim();
  const match = EXACT_RELEASE.exec(trimmed);
  if (match === null) return { kind: "floating", value: trimmed };
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const policy = NODE_RUNTIME_LINES.find((p) => p.line === parts[0]);
  if (policy === undefined) {
    return { kind: "unsupported", value: trimmed, line: parts[0] as number };
  }
  if (isBelow(parts, policy.floor)) {
    return {
      kind: "vulnerable",
      value: trimmed,
      floor: policy.floor,
      advisory: policy.advisory,
    };
  }
  return { kind: "patched", version: parts.join(".") };
}
