/**
 * Repository-configured dependency release age (Issue #5751).
 *
 * The bump phase must not bump a dependency inside a window the repository
 * itself asks for. A repo can state that window in three places, and this
 * module reads all three and keeps the strictest (longest) one:
 *
 *   - `deno.json` / `deno.jsonc` — `minimumDependencyAge` (via
 *     `readConfiguredMinimumDependencyAge`, the Deno enforcement setting).
 *   - Renovate — the top-level `minimumReleaseAge` of the first Renovate
 *     config file that exists, in Renovate's own precedence order. A
 *     `.json5` file is parsed as JSON5 and the others as JSONC, as Renovate
 *     does. The `renovate` key in package.json is NOT read.
 *   - pnpm — `minimumReleaseAge` in `pnpm-workspace.yaml`, a number of
 *     minutes.
 *
 * Only the top-level Renovate key counts: `packageRules` are not read,
 * because they scope an age to particular packages and so do not describe
 * the repository's window as a whole.
 *
 * Any setting that is present but cannot be understood is `invalid`, and an
 * `invalid` result wins over every other, so an unknown window is never
 * masked by a shorter one in another file (fail closed).
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import { parse as parseYaml } from "@std/yaml/parse";
import JSON5 from "json5";
import { stripJsonc } from "./jsonc.ts";
import {
  type ConfiguredDependencyAge,
  isValidDependencyAgeHours,
  MAX_DEPENDENCY_AGE_HOURS,
  readConfiguredMinimumDependencyAge,
} from "./deno_minimum_dependency_age.ts";
import { parseRenovateDurationHours } from "./renovate_release_age.ts";

/**
 * Renovate's own config-file precedence order. Like Renovate, only the first
 * file that exists is read. The `renovate` key in package.json is not read.
 */
export const RENOVATE_CONFIG_FILES: readonly string[] = [
  "renovate.json",
  "renovate.json5",
  ".github/renovate.json",
  ".github/renovate.json5",
  ".gitlab/renovate.json",
  ".gitlab/renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".renovaterc.json5",
];

/** Deno config files, in the order the root is read: `deno.json` first. */
const DENO_CONFIG_FILES: readonly string[] = ["deno.json", "deno.jsonc"];

/** The pnpm workspace file that carries `minimumReleaseAge`. */
const PNPM_WORKSPACE_FILE = "pnpm-workspace.yaml";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the top-level `minimumReleaseAge` of a Renovate config file.
 *
 * The value is a duration string or `null`. A missing or `null` key is
 * absent. A string is parsed with Renovate's own duration grammar; a string
 * that does not parse, a non-string value, or an age beyond the technical
 * bound is invalid.
 *
 * @param text - Raw Renovate config text. A `.json5` file is parsed as JSON5
 *   and any other file as JSONC, as Renovate does.
 * @param source - File name, quoted in any `hours`/`invalid` result.
 */
export function readRenovateMinimumReleaseAge(
  text: string,
  source: string,
): ConfiguredDependencyAge {
  const invalid = (reason: string): ConfiguredDependencyAge => ({
    kind: "invalid",
    source,
    reason,
  });
  let parsed: unknown;
  try {
    parsed = source.endsWith(".json5")
      ? JSON5.parse(text)
      : JSON.parse(stripJsonc(text));
  } catch (error) {
    return invalid(
      `the file cannot be parsed (${messageOf(error).slice(0, 120)})`,
    );
  }
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
  ) {
    return invalid("the file is not a JSON object");
  }
  const setting = (parsed as Record<string, unknown>).minimumReleaseAge;
  if (setting === undefined || setting === null) return { kind: "absent" };
  if (typeof setting !== "string") {
    return invalid("minimumReleaseAge is not a duration string");
  }

  const hours = parseRenovateDurationHours(setting);
  if (hours === null || !isValidDependencyAgeHours(hours)) {
    return invalid(
      `the age ${JSON.stringify(setting).slice(0, 80)} is not recognised`,
    );
  }
  return { kind: "hours", hours, source };
}

/**
 * Read the `minimumReleaseAge` of a `pnpm-workspace.yaml`.
 *
 * pnpm documents this setting as a number of minutes. An empty document or a
 * missing or `null` key is absent. A finite, non-negative number is minutes,
 * converted to hours. Anything else is invalid.
 *
 * @param text - Raw `pnpm-workspace.yaml` text.
 * @param source - File name, quoted in any `hours`/`invalid` result.
 */
export function readPnpmMinimumReleaseAge(
  text: string,
  source: string,
): ConfiguredDependencyAge {
  const invalid = (reason: string): ConfiguredDependencyAge => ({
    kind: "invalid",
    source,
    reason,
  });
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    return invalid(
      `the file cannot be parsed (${messageOf(error).slice(0, 120)})`,
    );
  }
  if (parsed === undefined || parsed === null) return { kind: "absent" };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid("the file is not a YAML mapping");
  }
  const setting = (parsed as Record<string, unknown>).minimumReleaseAge;
  if (setting === undefined || setting === null) return { kind: "absent" };
  if (
    typeof setting !== "number" || !Number.isFinite(setting) || setting < 0
  ) {
    return invalid(
      "minimumReleaseAge is not a finite, non-negative number of minutes",
    );
  }

  const hours = setting / 60;
  if (!isValidDependencyAgeHours(hours)) {
    return invalid(
      `the age must be finite and at most ${MAX_DEPENDENCY_AGE_HOURS} hours`,
    );
  }
  return { kind: "hours", hours, source };
}

/**
 * Combine several configured ages into the strictest one.
 *
 * The first `invalid` entry wins, so an unknown window is never masked by
 * another file. Otherwise the `hours` entry with the largest hours wins. On a
 * tie the earliest entry is kept, with its own source and `cutoffMs`. All
 * absent, or an empty list, is absent.
 */
export function strictestConfiguredAge(
  ages: readonly ConfiguredDependencyAge[],
): ConfiguredDependencyAge {
  let strictest: ConfiguredDependencyAge = { kind: "absent" };
  for (const age of ages) {
    if (age.kind === "invalid") return age;
    if (
      age.kind === "hours" &&
      (strictest.kind !== "hours" || age.hours > strictest.hours)
    ) {
      strictest = age;
    }
  }
  return strictest;
}

/**
 * Read the first of `names` that exists, then parse it with `parse`.
 *
 * A thrown read error is `invalid` for that file. It is not skipped, because
 * a file that cannot be read may be the one that decides the window.
 */
async function ageFromFirstFile(
  readText: (relativePath: string) => Promise<string | null>,
  names: readonly string[],
  parse: (text: string, source: string) => ConfiguredDependencyAge,
): Promise<ConfiguredDependencyAge> {
  for (const name of names) {
    let text: string | null;
    try {
      text = await readText(name);
    } catch (error) {
      return { kind: "invalid", source: name, reason: messageOf(error) };
    }
    if (text !== null) return parse(text, name);
  }
  return { kind: "absent" };
}

/**
 * Read every release-age setting a repository configures and return the
 * strictest one (Issue #5751).
 *
 * Reads `deno.json` (else `deno.jsonc`), the first Renovate config file that
 * exists, and `pnpm-workspace.yaml`. `readText` returns `null` for a missing
 * file and throws for any other read error. Production binds it with
 * `readRepoTextFile(repoPath)` (see {@link readRepoTextFile}).
 *
 * @param readText - Reads a repo-relative file; `null` when missing.
 * @param now - Clock used to turn a Deno cutoff date into an age.
 */
export async function readRepoConfiguredDependencyAge(
  readText: (relativePath: string) => Promise<string | null>,
  now: Date,
): Promise<ConfiguredDependencyAge> {
  const ages = [
    await ageFromFirstFile(
      readText,
      DENO_CONFIG_FILES,
      (text, source) => readConfiguredMinimumDependencyAge(text, source, now),
    ),
    await ageFromFirstFile(
      readText,
      RENOVATE_CONFIG_FILES,
      readRenovateMinimumReleaseAge,
    ),
    await ageFromFirstFile(
      readText,
      [PNPM_WORKSPACE_FILE],
      readPnpmMinimumReleaseAge,
    ),
  ];
  return strictestConfiguredAge(ages);
}

/**
 * Production `readText` for {@link readRepoConfiguredDependencyAge}: reads
 * `${repoPath}/${relativePath}`, mapping a missing file to `null`. Any other
 * read error is rethrown.
 */
export function readRepoTextFile(
  repoPath: string,
): (relativePath: string) => Promise<string | null> {
  return async (relativePath) => {
    try {
      return await Deno.readTextFile(`${repoPath}/${relativePath}`);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  };
}
