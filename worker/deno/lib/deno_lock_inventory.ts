/**
 * Package inventory read from a `deno.lock` file (Issue #5717).
 *
 * Supports lockfile versions "4" and "5". npm packages are returned for the
 * advisory scan. JSR packages are reported separately as not scanned: no
 * advisory feed covers JSR, so they must never be presented as clean.
 *
 * Pure: no I/O and no env reads.
 */

export interface LockPackage {
  ecosystem: "npm";
  name: string;
  version: string;
}

export interface DenoLockInventory {
  packages: LockPackage[];
  /** JSR `name@version` entries that no advisory feed covers, sorted. */
  uncoveredJsr: string[];
}

const SUPPORTED_VERSIONS = ["4", "5"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The section's keys; an absent section is empty and a non-object throws. */
function sectionKeys(lock: Record<string, unknown>, name: string): string[] {
  const section = lock[name];
  if (section === undefined) return [];
  if (!isRecord(section)) {
    throw new Error(`deno.lock section "${name}" is not an object`);
  }
  return Object.keys(section);
}

/** Split `name@version` (scoped or not), dropping any `_peer@version` suffix. */
function parseNpmKey(key: string): LockPackage {
  const at = key.indexOf("@", 1); // skip the scope's leading "@"
  if (at <= 0) throw new Error(`unparseable deno.lock npm key: ${key}`);
  const name = key.slice(0, at);
  const version = key.slice(at + 1).split("_", 1)[0] ?? "";
  if (name === "" || version === "") {
    throw new Error(`unparseable deno.lock npm key: ${key}`);
  }
  return { ecosystem: "npm", name, version };
}

/** Parse deno.lock text into its scannable npm packages and uncovered JSR entries. */
export function parseDenoLockInventory(text: string): DenoLockInventory {
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(
      `deno.lock is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isRecord(lock)) throw new Error("deno.lock is not a JSON object");
  const version = lock.version;
  if (typeof version !== "string" || !SUPPORTED_VERSIONS.includes(version)) {
    throw new Error(
      `unsupported deno.lock version: ${
        version === undefined ? "missing" : JSON.stringify(version)
      } (supported: ${SUPPORTED_VERSIONS.join(", ")})`,
    );
  }

  const unique = new Map<string, LockPackage>();
  for (const key of sectionKeys(lock, "npm")) {
    const pkg = parseNpmKey(key);
    unique.set(`${pkg.name}@${pkg.version}`, pkg);
  }
  const packages = [...unique.values()].sort((a, b) =>
    a.name < b.name
      ? -1
      : a.name > b.name
      ? 1
      : a.version < b.version
      ? -1
      : a.version > b.version
      ? 1
      : 0
  );
  const uncoveredJsr = [...new Set(sectionKeys(lock, "jsr"))].sort();
  return { packages, uncoveredJsr };
}
