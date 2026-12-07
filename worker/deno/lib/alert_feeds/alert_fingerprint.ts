/**
 * Per-alert dedup fingerprints for the alert-feed idle task
 * (Issue #3395, part of #3386 / #3394).
 *
 * The alert-feed template (#3394) must file **at most one open issue per
 * alert** and never re-file on a re-run, matching the label-based dedup the
 * other idle-task templates use. This module supplies the two building blocks
 * that guarantee it:
 *
 *   1. A **stable per-alert fingerprint** — a repo-scoped, colon-separated
 *      identity (e.g. `dependabot:owner/repo:GHSA-xxxx-xxxx-xxxx`,
 *      `code-scanning:owner/repo:<rule-id>:<alert-number>`) computed purely
 *      from the alert's own durable fields. It contains **no** timestamps,
 *      ordering, or run-scoped data, so it is byte-identical across runs.
 *   2. A **known-open list** read from the repo's existing open
 *      finding-labelled issues (the `idle_task_snapshot.ts` /
 *      `listKnownOpenFindingIds` convention, adapted for the colon-bearing
 *      fingerprint), plus a {@link selectNewAlerts} filter that skips any
 *      alert whose fingerprint is already open.
 *
 * The fingerprint is embedded in each filed issue body as a hidden
 * machine-readable marker ({@link alertFingerprintMarker}); the next run reads
 * every open issue's markers back ({@link listKnownOpenAlertFingerprints}) and
 * drops alerts that already have an open issue. Re-running the scan with the
 * same open alerts therefore proposes zero new issues.
 *
 * The `gh` runner is dependency-injected so tests never hit the network,
 * matching the DI convention across `idle_task_templates/` and
 * `idle_task_snapshot.ts`.
 *
 * Australian English throughout (behaviour, normalise, authorised).
 */

// ---------------------------------------------------------------------------
// Token grammar (Issue #1275)
// ---------------------------------------------------------------------------

/**
 * Characters a fingerprint token may contain.
 *
 * The sibling `finding-id` scheme constrains its grammar to `[A-Za-z0-9-]+`
 * (`idle_task_snapshot.ts`); a fingerprint additionally admits `:` and `/` for
 * its `source:owner/repo:key` shape, plus `.` and `_` which real advisory and
 * rule ids use. Everything else — notably `<`, `>`, `!` and whitespace — is
 * percent-encoded, because the marker is rendered **outside** the untrusted
 * fence and would otherwise let a free-text rule id or package name close the
 * comment and open a forged second marker.
 */
const FINGERPRINT_DISALLOWED = /[^A-Za-z0-9:/._-]/gu;

/**
 * Whole-token form: the literal characters above **plus** the `%` introducing
 * a percent-escape. A raw `%` in an alert field is itself escaped (to `%25`),
 * so admitting `%` here does not widen what an attacker can place in a token.
 */
const FINGERPRINT_TOKEN_RE = /^[A-Za-z0-9:/._%-]+$/;

/** Percent-encode one code point as its UTF-8 bytes (`>` → `%3E`). */
function percentEncode(codePoint: string): string {
  return Array.from(new TextEncoder().encode(codePoint))
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

/**
 * Constrain `token` to the fingerprint grammar by percent-encoding every
 * character outside it (Issue #1275).
 *
 * Applied once, where a fingerprint is **built** — not where it is rendered —
 * so the token is inert by construction wherever it is later used. Because `%`
 * is itself outside the grammar it is encoded too, which keeps the mapping
 * injective: two distinct alerts can never collapse onto one fingerprint and
 * silently suppress each other. A token drawn only from the grammar (every
 * real GHSA id, every ordinary rule id such as `js/zipslip`) is returned
 * byte-unchanged, so alerts already filed under the old scheme are not
 * re-filed.
 */
export function sanitiseFingerprintToken(token: string): string {
  return token.replace(FINGERPRINT_DISALLOWED, percentEncode);
}

/** Whether `token` is a well-formed fingerprint token. */
export function isFingerprintToken(token: string): boolean {
  return FINGERPRINT_TOKEN_RE.test(token);
}

/** The subset of a Dependabot alert a fingerprint depends on. */
export interface DependabotFingerprintInput {
  /** Repo-scoped alert number (stable identifier within the repo). */
  number: number;
  /** GitHub Security Advisory id, e.g. `GHSA-xxxx-xxxx-xxxx` (may be ""). */
  ghsaId: string;
}

/**
 * Build the stable fingerprint for a Dependabot alert, scoped to `repo`.
 *
 * Prefers the GHSA advisory id (stable across re-runs and across the alert's
 * lifetime); falls back to the repo-scoped alert `number` (prefixed `n` to
 * keep the token unambiguous) only when the advisory id is absent. Never
 * incorporates run-scoped data, so the result is byte-identical every run.
 */
export function dependabotAlertFingerprint(
  repo: string,
  alert: DependabotFingerprintInput,
): string {
  const ghsa = (alert.ghsaId ?? "").trim();
  const key = ghsa !== "" ? ghsa : `n${alert.number}`;
  return sanitiseFingerprintToken(`dependabot:${repo}:${key}`);
}

/**
 * Build the stable fingerprint for a code-scanning alert, scoped to `repo`.
 *
 * A code-scanning alert is uniquely identified within a repo by its rule id
 * plus its alert number, so the fingerprint carries both. Kept as a
 * primitive-argument builder (rather than taking a code-scanning alert type)
 * so it does not couple this module to the not-yet-merged code-scanning
 * fetcher (#3393) — the caller passes the two fields directly.
 *
 * `ruleId` is documented by the fetcher as free text carried verbatim from the
 * SARIF upload, so the assembled token is constrained to the fingerprint
 * grammar ({@link sanitiseFingerprintToken}, Issue #1275).
 */
export function codeScanningAlertFingerprint(
  repo: string,
  ruleId: string,
  alertNumber: number,
): string {
  return sanitiseFingerprintToken(
    `code-scanning:${repo}:${ruleId}:${alertNumber}`,
  );
}

/**
 * Render the hidden machine-readable body marker carrying `fingerprint`.
 *
 * Mirrors the `<!-- finding-id: … -->` convention but uses a distinct
 * `alert-fingerprint` key because the fingerprint contains colons and slashes
 * that the finding-id grammar (`[A-Za-z0-9-]+`) does not admit.
 *
 * Fails loud on a token outside the grammar (Issue #1275): the marker is the
 * one part of the body rendered outside the untrusted fence, so an unsanitised
 * token reaching here is a defect that would let a forged second marker
 * suppress a real alert for ever. Every builder in this module sanitises, so a
 * throw means a caller has assembled a fingerprint by hand.
 */
export function alertFingerprintMarker(fingerprint: string): string {
  if (!isFingerprintToken(fingerprint)) {
    throw new Error(
      "alert fingerprint is outside the token grammar " +
        "([A-Za-z0-9:/._-]) — build it with " +
        "dependabotAlertFingerprint / codeScanningAlertFingerprint",
    );
  }
  return `<!-- alert-fingerprint: ${fingerprint} -->`;
}

// Hardcoded regex — no dynamic RegExp, no ReDoS risk. The token is any run of
// non-whitespace, non-`>` characters, which admits the colons and slashes in
// a fingerprint while stopping before the trailing `-->`.
const ALERT_FINGERPRINT_RE = /<!--\s*alert-fingerprint:\s*([^\s>]+)\s*-->/gi;

/**
 * Extract every alert fingerprint embedded in an issue body via
 * {@link alertFingerprintMarker}. Returns `[]` when none are present.
 *
 * Tokens outside the fingerprint grammar are dropped rather than admitted to
 * the known-open set (Issue #1275) — every genuine marker is written by
 * {@link alertFingerprintMarker}, which only emits grammar-valid tokens, so an
 * off-grammar token is by definition not one the fleet wrote.
 */
export function extractAlertFingerprints(body: string): string[] {
  const out: string[] = [];
  if (typeof body !== "string") return out;
  for (const match of body.matchAll(ALERT_FINGERPRINT_RE)) {
    const token = match[1];
    if (token && isFingerprintToken(token)) out.push(token);
  }
  return out;
}

/**
 * Return the set of alert fingerprints already carried by open issues in
 * `repo` labelled `label` — the known-open list the next run dedups against.
 *
 * A failed, malformed or possibly truncated listing throws before filing.
 * Only an explicit empty array establishes that there are no existing issues.
 */
export async function listKnownOpenAlertFingerprints(
  repo: string,
  label: string,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<Set<string>> {
  const raw = await ghCommandFn([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--label",
    label,
    "--json",
    "number,body",
    "--limit",
    "200",
  ]);
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error(
      `list ${label} alert fingerprints: response is not valid JSON`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      `list ${label} alert fingerprints: response is not an array`,
    );
  }
  if (rows.length >= 200) {
    throw new Error(
      `list ${label} alert fingerprints: listing may be truncated at 200 issues`,
    );
  }
  const out = new Set<string>();
  for (const item of rows) {
    if (
      item === null || typeof item !== "object" || Array.isArray(item) ||
      !Number.isSafeInteger(item.number) || item.number <= 0
    ) {
      throw new Error(
        `list ${label} alert fingerprints: issue number is missing or invalid`,
      );
    }
    if (
      !("body" in item) || (item.body !== null && typeof item.body !== "string")
    ) {
      throw new Error(
        `list ${label} alert fingerprints: issue ${item.number} body is missing or invalid`,
      );
    }
    for (const fingerprint of extractAlertFingerprints(item.body ?? "")) {
      out.add(fingerprint);
    }
  }
  return out;
}

/** One alert paired with its computed fingerprint. */
export interface FingerprintedAlert<T> {
  /** The original alert. */
  alert: T;
  /** The stable fingerprint computed for it. */
  fingerprint: string;
}

/** The partition {@link selectNewAlerts} returns. */
export interface AlertSelection<T> {
  /** Alerts with no open issue yet — one issue should be filed per entry. */
  toFile: FingerprintedAlert<T>[];
  /** Alerts skipped because their fingerprint is already open (or a
   * duplicate earlier in the same batch). */
  skipped: FingerprintedAlert<T>[];
}

/**
 * Partition `alerts` into the ones to file and the ones to skip.
 *
 * An alert is skipped when its fingerprint is already in `knownOpen` (a
 * previous run already filed an open issue for it) **or** when an earlier
 * alert in this same batch produced the same fingerprint (defence in depth
 * against a fetcher returning the same advisory twice). The result therefore
 * contains at most one entry per distinct fingerprint in `toFile`, so a
 * re-run over the same open alerts proposes zero new issues.
 *
 * `fingerprintOf` computes the stable fingerprint for each alert (typically a
 * closure over {@link dependabotAlertFingerprint} /
 * {@link codeScanningAlertFingerprint} bound to the repo). Pure — no side
 * effects, no network.
 */
export function selectNewAlerts<T>(
  alerts: readonly T[],
  fingerprintOf: (alert: T) => string,
  knownOpen: ReadonlySet<string>,
): AlertSelection<T> {
  const toFile: FingerprintedAlert<T>[] = [];
  const skipped: FingerprintedAlert<T>[] = [];
  const seenThisBatch = new Set<string>();
  for (const alert of alerts) {
    const fingerprint = fingerprintOf(alert);
    if (knownOpen.has(fingerprint) || seenThisBatch.has(fingerprint)) {
      skipped.push({ alert, fingerprint });
      continue;
    }
    seenThisBatch.add(fingerprint);
    toFile.push({ alert, fingerprint });
  }
  return { toFile, skipped };
}
