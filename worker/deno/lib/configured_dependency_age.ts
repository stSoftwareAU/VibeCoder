/**
 * Repository-configured dependency release age (Issue #5751).
 *
 * The bump phase must not bump a dependency inside a window the repository
 * itself asks for. A repo can state that window in three places, and this
 * module reads all three and keeps the strictest (longest) one:
 *
 *   - `deno.json` / `deno.jsonc` — `minimumDependencyAge` (via
 *     `readConfiguredMinimumDependencyAge`, the Deno enforcement setting).
 *   - Renovate — `minimumReleaseAge` settings in the first Renovate
 *     config file that exists, in Renovate's own precedence order. A
 *     `.json5` file is parsed as JSON5 and the others as JSONC with a JSON5
 *     fallback, as Renovate does. The deprecated package.json `renovate` section is the last fallback.
 *   - pnpm — `minimumReleaseAge` in `pnpm-workspace.yaml`, a number of
 *     minutes.
 *
 * Scoped Renovate ages (including `packageRules`) can raise the scalar bump
 * window. This conservatively applies the longest configured age across the
 * refresh; the native updater still owns package matching and internal
 * packages retain their explicit exemption in the worker audit.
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
 * file that exists is read; package.json is the deprecated last fallback.
 */
export const RENOVATE_CONFIG_FILES: readonly string[] = [
  "renovate.json",
  "renovate.jsonc",
  "renovate.json5",
  ".github/renovate.json",
  ".github/renovate.jsonc",
  ".github/renovate.json5",
  ".gitlab/renovate.json",
  ".gitlab/renovate.jsonc",
  ".gitlab/renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".renovaterc.jsonc",
  ".renovaterc.json5",
  "package.json",
];

/** Deno config files, in the order the root is read: `deno.json` first. */
export const DENO_CONFIG_FILES: readonly string[] = ["deno.json", "deno.jsonc"];

/** The pnpm workspace file that carries `minimumReleaseAge`. */
export const PNPM_WORKSPACE_FILE = "pnpm-workspace.yaml";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the longest `minimumReleaseAge` in a Renovate config file.
 *
 * The value is a duration string or `null`. A missing or `null` key is
 * absent. A string is parsed with Renovate's own duration grammar; a string
 * that does not parse, a non-string value, or an age beyond the technical
 * bound is invalid.
 *
 * @param text - Raw Renovate config text. A `.json5` file is parsed as JSON5
 *   and any other file as JSONC with a JSON5 fallback, as Renovate does.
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
    if (source.endsWith(".json5")) {
      parsed = JSON5.parse(text);
    } else {
      // Mirrors Renovate's `parseJsonWithFallback`: JSONC first, then JSON5.
      try {
        parsed = JSON.parse(stripJsonc(text));
      } catch {
        parsed = JSON5.parse(text);
      }
    }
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
  if (source === "package.json") {
    parsed = (parsed as Record<string, unknown>).renovate;
    if (parsed === undefined) return { kind: "absent" };
    if (
      parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
    ) {
      return invalid("package.json renovate is not a JSON object");
    }
  }
  const ages: ConfiguredDependencyAge[] = [];
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === null || typeof entry !== "object") continue;
    if (!Array.isArray(entry) && Object.hasOwn(entry, "minimumReleaseAge")) {
      const setting = (entry as Record<string, unknown>).minimumReleaseAge;
      if (setting !== null) {
        if (typeof setting !== "string") {
          return invalid("minimumReleaseAge is not a duration string");
        }
        const hours = parseRenovateDurationHours(setting);
        if (hours === null || !isValidDependencyAgeHours(hours)) {
          return invalid(
            `the age ${JSON.stringify(setting).slice(0, 80)} is not recognised`,
          );
        }
        ages.push({ kind: "hours", hours, source });
      }
    }
    for (const child of Object.values(entry)) pending.push(child);
  }
  return strictestConfiguredAge(ages);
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
      return await readConfinedTextFile(
        repoPath,
        relativePath,
        MAX_DEPENDENCY_CONFIG_BYTES,
      );
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  };
}

/** Largest repository config file the age readers will load (1 MiB). */
export const MAX_DEPENDENCY_CONFIG_BYTES = 1024 * 1024;

/**
 * Read a repository-controlled text file, refusing one that resolves (through
 * symlinks) outside `root` or is larger than `maxBytes` (Issue #5751). A
 * refused file throws, so the caller treats it as unreadable and the optional
 * refresh is refused rather than read without bounds. A missing file throws
 * `Deno.errors.NotFound`.
 */
export async function readConfinedTextFile(
  root: string,
  relativePath: string,
  maxBytes: number,
): Promise<string> {
  const realRoot = await Deno.realPath(root);
  const path = await Deno.realPath(`${realRoot}/${relativePath}`);
  if (!path.startsWith(`${realRoot}/`)) {
    throw new Error(`${relativePath} resolves outside the repository`);
  }
  const info = await Deno.stat(path);
  if (!info.isFile) throw new Error(`${relativePath} is not a regular file`);
  if (info.size > maxBytes) {
    throw new Error(
      `${relativePath} is ${info.size} bytes, over the ${maxBytes}-byte limit`,
    );
  }
  return await Deno.readTextFile(path);
}
