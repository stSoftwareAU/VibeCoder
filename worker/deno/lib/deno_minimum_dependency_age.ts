/**
 * Canonical native-Deno minimum-dependency-age policy (Issue #2539).
 *
 * Deno 2.6+ enforces a supply-chain quarantine on JSR/npm dependencies via
 * the `minimumDependencyAge` setting in `deno.json` (and the matching
 * `--minimum-dependency-age` flag on `deno update` / `deno outdated`). This
 * module is the single source of truth for the *Deno* enforcement
 * mechanism: the 24h external floor and the 0h internal-scope exclusion that
 * sub-issues of #2536 reference.
 *
 * Policy numbers are unchanged from the existing 24h-external / 0h-internal
 * rule (renovate.json `minimumReleaseAge`, `VIBE_BUMP_QUARANTINE_HOURS`).
 * `VIBE_BUMP_QUARANTINE_HOURS` is the fleet floor for npm/cargo/Actions bumps
 * via `bump-deps.sh`; it is not replaced or repurposed by this module. The
 * bump phase also reads the repository's configured ages via
 * `readRepoConfiguredDependencyAge` in configured_dependency_age.ts (deno.json,
 * Renovate and pnpm) and applies the longest of them with the fleet floor, so
 * a repo that asks for a longer age is never bumped inside it (Issue #5751).
 *
 * Canonical config shape (object form, per deno's config-file schema):
 *
 *   "minimumDependencyAge": {
 *     "age": "P1D",
 *     "exclude": ["jsr:@stsoftware/*", "npm:@stsoftware/*"]
 *   }
 *
 *   - `age` accepts integer minutes ("1440"), an ISO-8601 duration ("P1D"
 *     = 24h, "PT24H"), an RFC3339 cutoff date/timestamp, or "0" to disable.
 *   - `exclude` is a list of jsr:/npm: package globs exempted from the
 *     floor (0h quarantine). Each entry must start with `jsr:` or `npm:`
 *     to satisfy deno's exclude schema (`^(?:npm:|jsr:).+`).
 *   - The feature is marked "(Unstable)" in deno's config-file schema but
 *     is accepted by `deno check` / `deno outdated` on Deno v2.x with no
 *     `--unstable-*` flag and no `unstable` array entry required (verified
 *     against Deno 2.8.1).
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import { stripJsonc } from "./jsonc.ts";

/** Canonical external floor as an ISO-8601 duration: 24 hours (one day). */
export const CANONICAL_MINIMUM_DEPENDENCY_AGE = "P1D";

/** Hours the canonical external floor maps to. */
export const CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS = 24;

/**
 * Internal stSoftwareAU Deno deps exempted from the floor (0h quarantine).
 * Mirrors the fleet's first-party immediate-update policy (Renovate's
 * `null`-age rule where a repo manages stSoftwareAU packages). Each glob
 * carries a `jsr:` or `npm:` prefix to satisfy deno's exclude schema. The
 * repo itself imports only `jsr:@std/*` today, so these entries match nothing
 * yet — they pin the canonical pattern for repos that do have internal
 * Deno deps.
 */
export const INTERNAL_SCOPE_EXCLUDES = [
  "jsr:@stsoftware/*",
  "npm:@stsoftware/*",
] as const;

/** Object form of the `minimumDependencyAge` setting in `deno.json`. */
export interface MinimumDependencyAgeConfig {
  /** Floor expressed as minutes, ISO-8601 duration, RFC3339 date, or "0". */
  age: string;
  /** jsr:/npm: package globs exempted from the floor. */
  exclude: string[];
}

/** Build the canonical `minimumDependencyAge` config object. */
export function buildMinimumDependencyAgeConfig(): MinimumDependencyAgeConfig {
  return {
    age: CANONICAL_MINIMUM_DEPENDENCY_AGE,
    exclude: [...INTERNAL_SCOPE_EXCLUDES],
  };
}

/** True when `entry` is a valid deno exclude glob (jsr:/npm: prefixed). */
export function isValidExcludeEntry(entry: string): boolean {
  return /^(?:npm:|jsr:).+/.test(entry);
}

const ISO_8601_DURATION =
  /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/**
 * Parse a deno `minimumDependencyAge` "age" value into hours.
 *
 * Accepts the duration-style forms deno understands: integer minutes
 * (`"1440"` or the number `1440`) and ISO-8601 durations built from
 * weeks/days/hours/minutes/seconds (`"P1D"`, `"PT24H"`, `"PT30M"`). Returns
 * `null` for unrecognised input and for absolute RFC3339 cutoff dates,
 * which are points in time rather than fixed durations. Calendar durations
 * with years or months (`"P1Y"`, `"P1M"`) are also rejected because they do
 * not map to a fixed number of hours.
 */
export function parseMinimumDependencyAgeHours(
  value: string | number | undefined,
): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value / 60 : null;
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed === "0") return 0;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) / 60; // minutes

  if (trimmed === "P" || trimmed === "PT") return null; // empty durations
  const match = ISO_8601_DURATION.exec(trimmed);
  if (!match) return null;
  const [, w, d, h, m, s] = match;
  const weeks = w ? Number(w) : 0;
  const days = d ? Number(d) : 0;
  const hours = h ? Number(h) : 0;
  const minutes = m ? Number(m) : 0;
  const seconds = s ? Number(s) : 0;
  return weeks * 168 + days * 24 + hours + minutes / 60 + seconds / 3600;
}

/** Technical input bound: a century is ample for a release-age window. */
export const MAX_DEPENDENCY_AGE_HOURS = 100 * 366 * 24;

export function isValidDependencyAgeHours(hours: number): boolean {
  return Number.isFinite(hours) && hours >= 0 &&
    hours <= MAX_DEPENDENCY_AGE_HOURS;
}

/**
 * What a repository's configured release age asks for (Deno
 * `minimumDependencyAge`, or a Renovate/pnpm `minimumReleaseAge` read by
 * configured_dependency_age.ts).
 */
export type ConfiguredDependencyAge =
  | { kind: "absent" }
  | { kind: "hours"; hours: number; source: string; cutoffMs?: number }
  | { kind: "invalid"; source: string; reason: string };

/**
 * Read the `minimumDependencyAge` a repository configured in its own
 * `deno.json`/`deno.jsonc` text (Issue #5751).
 *
 * Accepts the number, string and `{ age }` object forms. An RFC3339 cutoff
 * keeps its absolute timestamp alongside the age it implies at `now`. A setting that is present but
 * cannot be understood is `invalid`, never `absent`, so the caller can fail
 * closed rather than silently fall back to a shorter window.
 *
 * @param configText - Raw `deno.json` or `deno.jsonc` text.
 * @param source - File name, quoted in any `hours`/`invalid` result.
 * @param now - Clock used to turn a cutoff date into an age.
 */
export function readConfiguredMinimumDependencyAge(
  configText: string,
  source: string,
  now: Date,
): ConfiguredDependencyAge {
  const invalid = (reason: string): ConfiguredDependencyAge => ({
    kind: "invalid",
    source,
    reason,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(configText));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return invalid(`the file cannot be parsed (${message.slice(0, 120)})`);
  }
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
  ) {
    return invalid("the file is not a JSON object");
  }
  const setting = (parsed as Record<string, unknown>).minimumDependencyAge;
  if (setting === undefined) return { kind: "absent" };

  let age: unknown = setting;
  if (setting !== null && typeof setting === "object") {
    if (Array.isArray(setting)) {
      return invalid("minimumDependencyAge is an array");
    }
    age = (setting as Record<string, unknown>).age;
  }
  if (typeof age !== "number" && typeof age !== "string") {
    return invalid("minimumDependencyAge has no usable age");
  }

  const hours = parseMinimumDependencyAgeHours(age);
  if (hours !== null) {
    if (!isValidDependencyAgeHours(hours)) {
      return invalid(
        `the age must be finite and at most ${MAX_DEPENDENCY_AGE_HOURS} hours`,
      );
    }
    return { kind: "hours", hours, source };
  }

  if (typeof age === "string" && /^\d{4}-\d{2}-\d{2}/.test(age.trim())) {
    const cutoff = Date.parse(age.trim());
    if (Number.isFinite(cutoff)) {
      const hours = Math.max(0, (now.getTime() - cutoff) / 3_600_000);
      if (!isValidDependencyAgeHours(hours)) {
        return invalid(
          `the cutoff implies an age exceeding ${MAX_DEPENDENCY_AGE_HOURS} hours or an invalid clock`,
        );
      }
      return {
        kind: "hours",
        hours,
        cutoffMs: cutoff,
        source,
      };
    }
  }
  return invalid(
    `the age ${JSON.stringify(age).slice(0, 80)} is not recognised`,
  );
}
