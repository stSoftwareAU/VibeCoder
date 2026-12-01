/**
 * Escaped-regression record parsing and classification (Issue #5695).
 *
 * A fix PR's summary (`docs/archive/pr-summaries/pr-summary-<issue>.md`) may
 * carry one `## Escaped Regression` block, and only for a confirmed regression
 * or an owner-scoped audit:
 *
 *   ## Escaped Regression
 *
 *   ```json
 *   { ...one JSON object... }
 *   ```
 *
 * The parser is line-based and ignores a heading quoted inside a code fence.
 * Refusals name the offending field and never echo its value.
 *
 * Australian English spelling used throughout.
 */

import {
  type FenceLine,
  isClosingFence,
  parseFenceLine,
} from "./markdown_code_spans.ts";

/** The heading that opens the block. */
export const ESCAPED_REGRESSION_HEADING = "## Escaped Regression";

const MAX_TEXT = 500;
const MAX_SLUG = 64;

/** Whether a regression was introduced by a change we can name. */
export type EscapedRegressionClassification =
  | "regression"
  | "pre-existing"
  | "authorised-behaviour";

/** Confirmed regressions, or an audit the owner scoped. */
export type EscapedRegressionScope = "confirmed" | "owner-audit";

/** One validated escaped-regression record. */
export interface EscapedRegressionRecord {
  repo: string;
  contractKey: string;
  contract: string;
  classification: EscapedRegressionClassification;
  scope: EscapedRegressionScope;
  introducedBy: string | null;
  attributionGap: string | null;
  detectedBy: string;
  missed: { tests: string | null; review: string | null; merge: string | null };
  pattern: string | null;
  prevention: string;
  confirmedAt: string;
}

/** Raised when a record field is refused. The message names the field; the value is never echoed. */
export class EscapedRegressionRecordError extends Error {
  constructor(field: string, reason: string) {
    super(`Escaped regression field ${field} is invalid: ${reason}`);
    this.name = "EscapedRegressionRecordError";
  }
}

/** What a fix PR summary says about escaped regressions. */
export type EscapedRegressionParse =
  | { kind: "absent" }
  | { kind: "record"; record: EscapedRegressionRecord }
  | { kind: "invalid"; reason: string };

/** How an escaped-regression record is classified for reporting. */
export interface EscapedRegressionClassificationResult {
  kind: "escaped-regression" | "pre-existing" | "authorised-behaviour";
  attribution: "evidenced" | "unknown" | "not-applicable";
}

const RECORD_KEYS: readonly string[] = [
  "repo",
  "contractKey",
  "contract",
  "classification",
  "scope",
  "introducedBy",
  "attributionGap",
  "detectedBy",
  "missed",
  "pattern",
  "prevention",
  "confirmedAt",
];
const MISSED_KEYS: readonly string[] = ["tests", "review", "merge"];
const CLASSIFICATIONS: readonly EscapedRegressionClassification[] = [
  "regression",
  "pre-existing",
  "authorised-behaviour",
];
const SCOPES: readonly EscapedRegressionScope[] = ["confirmed", "owner-audit"];

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/;
const INTRODUCED_BY_PATTERN =
  /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*|commit:[0-9a-f]{7,40})$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONFIRMED_AT_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** Refuse a field with a named reason. */
function refuse(field: string, reason: string): never {
  throw new EscapedRegressionRecordError(field, reason);
}

/** A non-empty string whose trimmed length is capped. */
function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    refuse(field, "must be a non-empty string");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEXT) {
    refuse(field, `must be at most ${MAX_TEXT} characters`);
  }
  return trimmed;
}

/** A string that matches `rule` and is short enough to store. */
function matching(
  value: unknown,
  field: string,
  rule: RegExp,
  reason: string,
): string {
  if (
    typeof value !== "string" || value.length > MAX_TEXT || !rule.test(value)
  ) {
    refuse(field, reason);
  }
  return value;
}

/** A lower-case slug, bounded in length. */
function slug(value: unknown, field: string): string {
  if (
    typeof value !== "string" || value.length > MAX_SLUG ||
    !SLUG_PATTERN.test(value)
  ) {
    refuse(
      field,
      `must be a lower-case slug of at most ${MAX_SLUG} characters`,
    );
  }
  return value;
}

/** One of an enumerated set of strings. */
function oneOf<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T {
  if (
    typeof value !== "string" || !(allowed as readonly string[]).includes(value)
  ) {
    refuse(field, `must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

/**
 * Validate an untrusted value as one escaped-regression record.
 *
 * Every key is required. An explicit `null` is the empty value only where the
 * record allows it. Unknown keys are refused.
 *
 * @param value - The parsed JSON value.
 * @returns The validated record, with text fields trimmed.
 * @throws {EscapedRegressionRecordError} When a field is refused.
 */
export function validateEscapedRegressionRecord(
  value: unknown,
): EscapedRegressionRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse("(root)", "must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  for (const key of RECORD_KEYS) {
    if (record[key] === undefined) refuse(key, "is required");
  }
  for (const key of Object.keys(record)) {
    if (!RECORD_KEYS.includes(key)) refuse(key, "is not a recognised field");
  }

  const repo = matching(
    record.repo,
    "repo",
    REPO_PATTERN,
    "must be owner/name",
  );
  const contractKey = slug(record.contractKey, "contractKey");
  const contract = text(record.contract, "contract");
  const classification = oneOf(
    record.classification,
    "classification",
    CLASSIFICATIONS,
  );
  const scope = oneOf(record.scope, "scope", SCOPES);
  const introducedBy = record.introducedBy === null ? null : matching(
    record.introducedBy,
    "introducedBy",
    INTRODUCED_BY_PATTERN,
    "must be null, owner/name#<n> or commit:<7-40 lower-case hex>",
  );
  const attributionGap = record.attributionGap === null
    ? null
    : text(record.attributionGap, "attributionGap");
  if (introducedBy !== null && attributionGap !== null) {
    refuse("attributionGap", "must be null when introducedBy is set");
  }
  if (
    introducedBy === null && classification === "regression" &&
    attributionGap === null
  ) {
    refuse(
      "attributionGap",
      "must name why the introducing change is unknown when a regression has no introducedBy",
    );
  }
  const detectedBy = matching(
    record.detectedBy,
    "detectedBy",
    REF_PATTERN,
    "must be owner/name#<n>",
  );

  const missedValue = record.missed;
  if (
    typeof missedValue !== "object" || missedValue === null ||
    Array.isArray(missedValue)
  ) {
    refuse("missed", "must be an object with tests, review and merge");
  }
  const missedRecord = missedValue as Record<string, unknown>;
  for (const key of Object.keys(missedRecord)) {
    if (!MISSED_KEYS.includes(key)) {
      refuse(`missed.${key}`, "is not a recognised field");
    }
  }
  const missed: EscapedRegressionRecord["missed"] = {
    tests: null,
    review: null,
    merge: null,
  };
  for (const key of MISSED_KEYS as ("tests" | "review" | "merge")[]) {
    const raw = missedRecord[key];
    if (raw === undefined) refuse(`missed.${key}`, "is required");
    missed[key] = raw === null ? null : text(raw, `missed.${key}`);
  }
  // A null safeguard was not in the path (for example, no review ran).
  if (
    classification === "regression" &&
    Object.values(missed).every((value) => value === null)
  ) {
    refuse(
      "missed",
      "must name at least one safeguard that missed the regression",
    );
  }

  const pattern = record.pattern === null
    ? null
    : slug(record.pattern, "pattern");
  const prevention = text(record.prevention, "prevention");
  const confirmedAt = record.confirmedAt;
  if (
    typeof confirmedAt !== "string" ||
    !CONFIRMED_AT_PATTERN.test(confirmedAt) ||
    !Number.isFinite(Date.parse(confirmedAt))
  ) {
    refuse(
      "confirmedAt",
      "must be an ISO date (YYYY-MM-DD) or a full ISO timestamp with a timezone",
    );
  }

  return {
    repo,
    contractKey,
    contract,
    classification,
    scope,
    introducedBy,
    attributionGap,
    detectedBy,
    missed,
    pattern,
    prevention,
    confirmedAt,
  };
}

/**
 * Find and validate the single `## Escaped Regression` block in a summary.
 *
 * A heading inside a code fence is ignored. The first non-blank line after the
 * heading must open a `json` fence, which must close before the next `## `
 * heading or the end of the text.
 *
 * @param markdown - The fix PR summary.
 * @returns Absent, a validated record, or the reason the block is invalid.
 */
export function parseEscapedRegressionBlock(
  markdown: string,
): EscapedRegressionParse {
  const lines = markdown.split("\n").map((line) => line.trimEnd());
  const headings: number[] = [];
  let fence: FenceLine | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = parseFenceLine(line);
    if (opened !== null) {
      fence = opened;
      continue;
    }
    if (line.trim() === ESCAPED_REGRESSION_HEADING) {
      headings.push(index);
    }
  }
  if (headings.length === 0) return { kind: "absent" };
  if (headings.length > 1) {
    return {
      kind: "invalid",
      reason: "more than one ## Escaped Regression block",
    };
  }

  let open = headings[0]! + 1;
  while (open < lines.length && lines[open]!.trim() === "") open++;
  const opener = open < lines.length ? parseFenceLine(lines[open]!) : null;
  if (opener === null || opener.rest.trim() !== "json") {
    return {
      kind: "invalid",
      reason:
        "the ## Escaped Regression heading must be followed by a ```json fence",
    };
  }

  const body: string[] = [];
  let close = open + 1;
  while (
    close < lines.length && !isClosingFence(lines[close]!, opener) &&
    !lines[close]!.startsWith("## ")
  ) {
    body.push(lines[close]!);
    close++;
  }
  if (close >= lines.length || !isClosingFence(lines[close]!, opener)) {
    return {
      kind: "invalid",
      reason:
        "the ```json fence is not closed before the next heading or the end of the text",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.join("\n"));
  } catch {
    return {
      kind: "invalid",
      reason: "the ## Escaped Regression JSON is not valid JSON",
    };
  }
  try {
    return { kind: "record", record: validateEscapedRegressionRecord(parsed) };
  } catch (error) {
    return {
      kind: "invalid",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Classify a validated record.
 *
 * A regression is attributed when its introducing change is named; otherwise
 * the attribution is unknown. Other classifications carry no attribution.
 *
 * @param record - A validated record.
 * @returns The reporting kind and attribution.
 */
export function classifyEscapedRegression(
  record: EscapedRegressionRecord,
): EscapedRegressionClassificationResult {
  if (record.classification === "regression") {
    return {
      kind: "escaped-regression",
      attribution: record.introducedBy === null ? "unknown" : "evidenced",
    };
  }
  return { kind: record.classification, attribution: "not-applicable" };
}
