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
  ecosystem: "npm" | "crates.io";
  name: string;
  version: string;
}

export interface DenoLockInventory {
  packages: LockPackage[];
  /** Canonical upstream edges and resolved identities, keyed by name@version. */
  exposureByPackage: Map<string, string[]>;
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

/**
 * Keep the graph separate from the deduplicated OSV query inventory. Reverse
 * reachability represents every path to an affected instance without
 * enumerating exponentially many paths (and also handles cycles).
 */
function lockExposure(lock: Record<string, unknown>): Map<string, string[]> {
  const nodes = new Map<string, Record<string, unknown>>();
  const names = new Map<string, string[]>();
  for (const ecosystem of ["npm", "jsr"]) {
    const section = lock[ecosystem];
    if (!isRecord(section)) continue;
    for (const [key, entry] of Object.entries(section)) {
      if (!isRecord(entry)) {
        throw new Error(`invalid deno.lock entry: ${ecosystem}:${key}`);
      }
      const id = `${ecosystem}:${key}`;
      nodes.set(id, entry);
      const name = `${ecosystem}:${parseNpmKey(key).name}`;
      const matches = names.get(name) ?? [];
      matches.push(id);
      names.set(name, matches);
    }
  }

  const rawSpecifiers: unknown = lock.specifiers ?? {};
  if (!isRecord(rawSpecifiers)) {
    throw new Error("deno.lock specifiers is not an object");
  }
  const specifiers: Record<string, unknown> = rawSpecifiers;
  function resolve(raw: string, ecosystem: string): string {
    const prefixed = /^(?:npm|jsr):/.test(raw) ? raw : `${ecosystem}:${raw}`;
    if (nodes.has(prefixed)) return prefixed;
    const colon = prefixed.indexOf(":");
    const key = prefixed.slice(colon + 1);
    const at = key.indexOf("@", 1);
    const name = at < 0 ? key : key.slice(0, at);
    const version = specifiers[prefixed];
    if (typeof version === "string") {
      const resolved = `${prefixed.slice(0, colon + 1)}${name}@${version}`;
      if (nodes.has(resolved)) return resolved;
    }
    const candidates = names.get(`${prefixed.slice(0, colon + 1)}${name}`) ??
      [];
    if (at < 0 && candidates.length === 1) return candidates[0]!;
    throw new Error(`unresolved deno.lock dependency: ${prefixed}`);
  }

  const incoming = new Map<string, { parent: string; edge: string }[]>();
  function add(parent: string, target: string, kind: string, raw: string) {
    const edges = incoming.get(target) ?? [];
    edges.push({ parent, edge: JSON.stringify([kind, parent, raw, target]) });
    incoming.set(target, edges);
  }
  for (const [id, entry] of nodes) {
    const ecosystem = id.slice(0, id.indexOf(":"));
    for (const kind of ["dependencies", "optionalDependencies"]) {
      const dependencies = entry[kind];
      if (dependencies === undefined) continue;
      if (
        !Array.isArray(dependencies) ||
        !dependencies.every((dep) => typeof dep === "string")
      ) {
        throw new Error(`invalid deno.lock ${kind} for ${id}`);
      }
      for (const dep of dependencies) {
        add(id, resolve(dep, ecosystem), kind, dep);
      }
    }
  }
  for (const specifier of Object.keys(specifiers)) {
    if (/^(?:npm|jsr):/.test(specifier)) {
      add("specifier", resolve(specifier, "npm"), "specifier", specifier);
    }
  }
  // Workspace dependencies distinguish new direct use from an already present
  // specifier used transitively. Keep each member's root identity.
  function workspaceRoots(value: unknown, path: string) {
    if (!isRecord(value)) return;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "dependencies" && Array.isArray(entry)) {
        for (const dep of entry) {
          if (typeof dep === "string" && /^(?:npm|jsr):/.test(dep)) {
            add(path, resolve(dep, "npm"), "workspace", dep);
          }
        }
      } else if (isRecord(entry)) {
        workspaceRoots(entry, `${path}/${key}`);
      }
    }
  }
  workspaceRoots(lock.workspace, "workspace");

  const exposure = new Map<string, string[]>();
  for (const [id] of nodes) {
    if (!id.startsWith("npm:")) continue;
    const pkg = parseNpmKey(id.slice(4));
    const key = `${pkg.name}@${pkg.version}`;
    const tokens = new Set(exposure.get(key) ?? []);
    const visited = new Set<string>();
    const pending = [id];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (visited.has(node)) continue;
      visited.add(node);
      const entry = nodes.get(node);
      if (entry !== undefined) {
        tokens.add(JSON.stringify(["instance", node, entry.integrity ?? null]));
      }
      for (const { parent, edge } of incoming.get(node) ?? []) {
        tokens.add(edge);
        if (nodes.has(parent)) pending.push(parent);
      }
    }
    exposure.set(key, [...tokens].sort());
  }
  return exposure;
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
  return { packages, uncoveredJsr, exposureByPackage: lockExposure(lock) };
}
