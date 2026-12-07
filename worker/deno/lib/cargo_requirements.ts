/**
 * Cargo version requirements (Issue #5717): which versions of a crate the
 * packages that depend on it allow. A lockfile records only the resolved
 * versions, so "is a release a usable replacement" needs the
 * requirements and requested features each dependent states:
 *
 *  - a workspace or path crate states them in its `Cargo.toml`, read here by
 *    {@link parseManifestRequirements} and {@link manifestRequests} (line-oriented, covering the
 *    dependency tables, `[workspace.dependencies]` inheritance and renamed
 *    dependencies; anything it cannot read is unknown, never assumed fine);
 *  - a crates.io crate states them in its sparse-index `deps`
 *    ({@link indexRequests}).
 *
 * {@link versionMatchesRequirement} evaluates one requirement the way Cargo
 * does for a stable version. Every function reports unknown as `null`, so a
 * caller can fail closed.
 *
 * Pure: no I/O and no env reads.
 */
import {
  compareSemver,
  parseSemver,
  type Semver,
} from "./osv_advisory_scan.ts";

/** One dependency entry of a crates.io crate in the sparse index. */
export interface IndexDependency {
  /** The dependency key (the rename, when the crate is renamed). */
  name: string;
  /** The version requirement, such as `^1.2` or `>=1.6.0, <2`. */
  req: string;
  /** `normal`, `dev` or `build`. */
  kind: string;
  /** The real crate name when the dependency is renamed, else null. */
  package: string | null;
  /** Optional: the dependency is only enabled by a feature. Absent means not. */
  optional?: boolean;
  /** The features the entry requests of the dependency. Absent means none. */
  features?: string[];
  /** Whether the entry keeps the dependency's default features. Absent means yes. */
  defaultFeatures?: boolean;
}

/** A dependency entry in a `Cargo.toml`. */
export interface ManifestDependency {
  /** The key the manifest gives the dependency. */
  key: string;
  /** The real crate name: `package = "…"` when renamed, else the key. */
  crate: string;
  /** The version requirement; null when the entry states none or is unreadable. */
  requirement: string | null;
  /** `workspace = true`: the requirement is the workspace table's. */
  inherited: boolean;
  /** The features the entry requests; null when the list is unreadable. */
  features: string[] | null;
  /** False only when the entry says `default-features = false`. */
  defaultFeatures: boolean;
}

/**
 * What one dependent asks of a crate: the version requirement and the features
 * it requests. `features` is null when the request cannot be read, which makes
 * every candidate that needs the features unknown.
 */
export interface CrateRequest {
  requirement: string;
  features: string[] | null;
  /** Whether the dependent keeps the crate's default features. */
  defaultFeatures: boolean;
}

/** What one `Cargo.toml` says about requirements. */
export interface ManifestRequirements {
  /** `[package] name`; null for a virtual workspace manifest. */
  packageName: string | null;
  /** Every dependency table entry (normal, dev, build, target-specific). */
  dependencies: ManifestDependency[];
  /** `[workspace.dependencies]` by dependency key. */
  workspace: Map<string, ManifestDependency>;
  /**
   * The package's own `[features]` table; empty when it has none, null when an
   * entry is unreadable (so the features it enables are unknown).
   */
  features: Record<string, string[]> | null;
}

/** Crate names are equal ignoring case and `-` versus `_`. */
export const normaliseCrateName = (name: string): string =>
  name.toLowerCase().replaceAll("_", "-");

const sv = (major: number, minor: number, patch: number): Semver => ({
  major,
  minor,
  patch,
  pre: [],
});

type Predicate = (version: Semver) => boolean;

/** One comparator such as `^1.2`, `<2`, `=1.2.3` or `1.*`; null when unreadable. */
function parseComparator(text: string): Predicate | null {
  const m =
    /^(\^|~|=|>=|<=|>|<)?\s*(\d+|\*|[xX])(?:\.(\d+|\*|[xX]))?(?:\.(\d+|\*|[xX]))?(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/
      .exec(text.trim());
  // A prerelease requirement is outside what is evaluated here.
  if (m === null || m[5] !== undefined) return null;
  const op = m[1];
  const parts: (number | undefined)[] = [];
  let wildcard = false;
  for (const raw of [m[2], m[3], m[4]]) {
    if (raw === undefined) continue;
    if (/^[*xX]$/.test(raw)) {
      wildcard = true;
      continue;
    }
    // A number after a wildcard (`1.*.3`) is not a requirement.
    if (wildcard) return null;
    parts.push(Number(raw));
  }
  if (parts.length === 0) return op === undefined ? () => true : null;
  const [major, minor, patch] = parts as [
    number,
    number | undefined,
    number | undefined,
  ];
  const lower = sv(major, minor ?? 0, patch ?? 0);
  // The first version past everything the partial version names.
  const bump = parts.length === 1
    ? sv(major + 1, 0, 0)
    : parts.length === 2
    ? sv(major, minor! + 1, 0)
    : sv(major, minor!, patch! + 1);
  const atLeast = (v: Semver, floor: Semver) => compareSemver(v, floor) >= 0;
  const below = (v: Semver, ceiling: Semver) => compareSemver(v, ceiling) < 0;
  switch (wildcard && op === undefined ? "=" : op ?? "^") {
    case "=":
      return (v) => atLeast(v, lower) && below(v, bump);
    case ">":
      return (v) => atLeast(v, bump);
    case ">=":
      return (v) => atLeast(v, lower);
    case "<":
      return (v) => below(v, lower);
    case "<=":
      return (v) => below(v, bump);
    case "~":
      return (v) =>
        atLeast(v, lower) &&
        below(v, parts.length === 1 ? bump : sv(major, minor! + 1, 0));
    default: {
      // Caret: nothing at or past the leftmost non-zero named component.
      const ceiling = major > 0
        ? sv(major + 1, 0, 0)
        : parts.length === 1
        ? sv(1, 0, 0)
        : minor! > 0
        ? sv(0, minor! + 1, 0)
        : parts.length === 2
        ? sv(0, 1, 0)
        : sv(0, 0, patch! + 1);
      return (v) => atLeast(v, lower) && below(v, ceiling);
    }
  }
}

/**
 * Whether a stable `version` satisfies a Cargo `requirement` (comma-separated
 * comparators, all of which must hold); null when either is unreadable or the
 * version is a prerelease.
 */
export function versionMatchesRequirement(
  requirement: string,
  version: string,
): boolean | null {
  const parsed = parseSemver(version);
  if (parsed === null || parsed.pre.length > 0) return null;
  const comparators = requirement.split(",").map(parseComparator);
  if (comparators.some((c) => c === null)) return null;
  return comparators.every((c) => c!(parsed));
}

/**
 * Narrow one dependent's requests to the ones the lockfile's pinned version
 * satisfies: a dependent can state more than one requirement on a crate (another
 * major, a dev-dependency), and the pinned version answers only to its own.
 * Null when a requirement is unreadable or the pinned version satisfies none,
 * since the lockfile and the requirements then disagree.
 */
export function requestsOfPinned(
  requests: readonly CrateRequest[],
  pinned: string,
): CrateRequest[] | null {
  const matching: CrateRequest[] = [];
  for (const request of requests) {
    const matches = versionMatchesRequirement(request.requirement, pinned);
    if (matches === null) return null;
    if (matches) matching.push(request);
  }
  return matching.length > 0 ? matching : null;
}

/**
 * The requests a crates.io crate's sparse-index entry makes of `crate`
 * (dev-dependencies of a published crate do not take part in resolution); null
 * when the entry carries no dependency list or none on `crate`.
 */
export function indexRequests(
  dependencies: readonly IndexDependency[] | undefined,
  crate: string,
): CrateRequest[] | null {
  if (dependencies === undefined) return null;
  const wanted = normaliseCrateName(crate);
  const found = dependencies.filter((d) =>
    d.kind !== "dev" && normaliseCrateName(d.package ?? d.name) === wanted
  ).map((d) => ({
    requirement: d.req,
    features: d.features ?? [],
    defaultFeatures: d.defaultFeatures ?? true,
  }));
  return found.length > 0 ? found : null;
}

/**
 * The features of the dependency `key` that a package's own `[features]` table
 * requests (`key/feature`) through the features on by default. Null when that
 * cannot be told: the table is unreadable, or a feature that is not on by
 * default (so on only if something asks for it) or a weak `key?/feature`
 * request names the dependency, since whether it is active is not established.
 */
export function tableRequestedFeatures(
  table: Record<string, string[]> | null,
  key: string,
): string[] | null {
  if (table === null) return null;
  const reachable = new Set<string>();
  const requested = new Set<string>();
  const queue = Object.hasOwn(table, "default") ? ["default"] : [];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (reachable.has(name)) continue;
    reachable.add(name);
    for (const item of table[name]!) {
      if (Object.hasOwn(table, item)) queue.push(item);
      else if (item.startsWith(`${key}?/`)) return null;
      else if (item.startsWith(`${key}/`)) {
        requested.add(item.slice(key.length + 1));
      }
    }
  }
  for (const [name, items] of Object.entries(table)) {
    if (reachable.has(name)) continue;
    if (
      items.some((i) => i.startsWith(`${key}/`) || i.startsWith(`${key}?/`))
    ) {
      return null;
    }
  }
  return [...requested];
}

/**
 * The requests the manifests of the crate named `parent` make of `crate`;
 * null when no manifest is for `parent`, none requests `crate`, or one entry's
 * requirement cannot be read (an inherited entry is read from
 * `[workspace.dependencies]` of any manifest, and its own features join the
 * workspace entry's).
 */
export function manifestRequests(
  manifests: readonly ManifestRequirements[],
  parent: string,
  crate: string,
): CrateRequest[] | null {
  const wantedParent = normaliseCrateName(parent);
  const wanted = normaliseCrateName(crate);
  const own = manifests.filter((m) =>
    m.packageName !== null && normaliseCrateName(m.packageName) === wantedParent
  );
  const found: CrateRequest[] = [];
  for (const manifest of own) {
    for (const entry of manifest.dependencies) {
      let resolved: ManifestDependency | undefined = entry;
      let features = entry.features;
      let defaultFeatures = entry.defaultFeatures;
      if (entry.inherited) {
        resolved = manifests.map((m) => m.workspace.get(entry.key)).find((w) =>
          w !== undefined
        );
        if (resolved === undefined) {
          // Unreadable inheritance on a dependency that may be this crate.
          if (normaliseCrateName(entry.crate) === wanted) return null;
          continue;
        }
        features = features === null || resolved.features === null
          ? null
          : [...features, ...resolved.features];
        defaultFeatures = defaultFeatures || resolved.defaultFeatures;
      }
      if (normaliseCrateName(resolved.crate) !== wanted) continue;
      if (resolved.requirement === null) return null;
      const stated = entry.inherited ? features : resolved.features;
      const viaTable = tableRequestedFeatures(manifest.features, entry.key);
      found.push({
        requirement: resolved.requirement,
        features: stated === null || viaTable === null
          ? null
          : [...stated, ...viaTable],
        defaultFeatures: entry.inherited
          ? defaultFeatures
          : resolved.defaultFeatures,
      });
    }
  }
  return found.length > 0 ? found : null;
}

/** `text` without a trailing `#` comment (a `#` inside quotes stays). */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return text.slice(0, i);
  }
  return text;
}

/** Split `a."b.c".d` into its keys; null when a quote is not closed. */
function splitDotted(text: string): string[] | null {
  const keys: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else current += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ".") {
      keys.push(current.trim());
      current = "";
    } else current += c;
  }
  if (quote !== null) return null;
  keys.push(current.trim());
  return keys;
}

const STRING = /^(?:"([^"\\]*)"|'([^']*)')$/;

const stringValue = (text: string): string | null => {
  const m = STRING.exec(text.trim());
  return m === null ? null : m[1] ?? m[2] ?? null;
};

/** Split an inline table body on commas outside quotes and brackets. */
function splitInline(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote !== null) {
      if (c === "\\" && quote === '"') {
        current += c + (body[++i] ?? "");
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim() !== "") out.push(current);
  return out;
}

interface Fields {
  version?: string | null;
  package?: string | null;
  workspace?: boolean;
  unreadable?: boolean;
  features?: string[] | null;
  defaultFeatures?: boolean;
}

/** `["a", "b"]` on one line as its strings; null when it is anything else. */
function stringArray(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const out: string[] = [];
  for (const part of splitInline(trimmed.slice(1, -1))) {
    const value = stringValue(part);
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

function setField(fields: Fields, name: string, value: string): void {
  if (name === "version") {
    const text = stringValue(value);
    if (text === null) fields.unreadable = true;
    else fields.version = text;
  } else if (name === "package") {
    const text = stringValue(value);
    if (text === null) fields.unreadable = true;
    else fields.package = text;
  } else if (name === "workspace") {
    fields.workspace = value.trim() === "true";
  } else if (name === "features") {
    fields.features = stringArray(value);
  } else if (name === "default-features" || name === "default_features") {
    // Only an explicit false narrows the features; anything else keeps them.
    fields.defaultFeatures = value.trim() !== "false";
  }
}

function toDependency(key: string, fields: Fields): ManifestDependency {
  const inherited = fields.workspace === true;
  return {
    key,
    crate: fields.package ?? key,
    requirement: fields.unreadable === true || inherited
      ? null
      : fields.version ?? null,
    inherited,
    features: fields.features === undefined ? [] : fields.features,
    defaultFeatures: fields.defaultFeatures ?? true,
  };
}

const DEPENDENCY_TABLES = [
  "dependencies",
  "dev-dependencies",
  "build-dependencies",
];

type Section =
  | { kind: "other" }
  | { kind: "package" }
  | { kind: "features" }
  | { kind: "table"; workspace: boolean }
  | { kind: "subtable"; workspace: boolean; key: string };

function classifyHeader(keys: string[]): Section {
  if (keys.length === 1 && keys[0] === "package") return { kind: "package" };
  if (keys.length === 1 && keys[0] === "features") return { kind: "features" };
  let rest = keys;
  let workspace = false;
  if (rest[0] === "workspace") {
    workspace = true;
    rest = rest.slice(1);
  } else if (rest[0] === "target") {
    rest = rest.slice(2);
  }
  const tables = workspace ? ["dependencies"] : DEPENDENCY_TABLES;
  if (rest[0] === undefined || !tables.includes(rest[0])) {
    return { kind: "other" };
  }
  if (rest.length === 1) return { kind: "table", workspace };
  if (rest.length === 2) return { kind: "subtable", workspace, key: rest[1]! };
  return { kind: "other" };
}

/**
 * Read the requirements a `Cargo.toml` states. Line-oriented: it understands the
 * shapes Cargo documents for dependency tables (`name = "req"`,
 * `name = { version = "req", package = "real", workspace = true }`, dotted
 * `name.version = "req"` and `[dependencies.name]` tables). A shape it does not
 * understand yields an entry with no requirement, which callers treat as unknown.
 */
export function parseManifestRequirements(text: string): ManifestRequirements {
  const result: ManifestRequirements = {
    packageName: null,
    dependencies: [],
    workspace: new Map(),
    features: {},
  };
  let pending: { key: string; text: string } | null = null;
  let section: Section = { kind: "other" };
  let fields = new Map<string, Fields>();
  let subtable: Fields = {};

  const finish = () => {
    if (section.kind === "table") {
      for (const [key, f] of fields) {
        const entry = toDependency(key, f);
        if (section.workspace) result.workspace.set(key, entry);
        else result.dependencies.push(entry);
      }
    } else if (section.kind === "subtable") {
      const entry = toDependency(section.key, subtable);
      if (section.workspace) result.workspace.set(section.key, entry);
      else result.dependencies.push(entry);
    }
    fields = new Map();
    subtable = {};
  };

  for (const rawLine of text.split("\n")) {
    const line = stripComment(rawLine).trim();
    if (line === "") continue;
    if (pending !== null) {
      // The rest of a multi-line `[features]` array.
      pending.text += ` ${line}`;
      if (line.endsWith("]")) {
        addFeature(result, pending.key, pending.text);
        pending = null;
      }
      continue;
    }
    if (line.startsWith("[")) {
      finish();
      const close = line.lastIndexOf("]");
      const keys = line.startsWith("[[") || close === -1
        ? null
        : splitDotted(line.slice(1, close));
      section = keys === null ? { kind: "other" } : classifyHeader(keys);
      continue;
    }
    const assignment =
      /^("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.\s*([A-Za-z0-9_-]+)\s*)?=\s*(.*)$/
        .exec(line);
    if (assignment === null) continue;
    const key = stringValue(assignment[1]!) ?? assignment[1]!;
    const sub = assignment[2];
    const value = assignment[3]!.trim();
    if (section.kind === "features") {
      if (sub !== undefined) result.features = null;
      else if (value.startsWith("[") && !value.endsWith("]")) {
        pending = { key, text: value };
      } else addFeature(result, key, value);
    } else if (section.kind === "package") {
      if (key === "name" && sub === undefined) {
        result.packageName = stringValue(value);
      }
    } else if (section.kind === "subtable") {
      setField(subtable, key, value);
    } else if (section.kind === "table") {
      const f = fields.get(key) ?? {};
      fields.set(key, f);
      if (sub !== undefined) setField(f, sub, value);
      else if (value.startsWith("{")) {
        if (!value.endsWith("}")) f.unreadable = true;
        else {
          for (const part of splitInline(value.slice(1, -1))) {
            const eq = part.indexOf("=");
            if (eq === -1) f.unreadable = true;
            else setField(f, part.slice(0, eq).trim(), part.slice(eq + 1));
          }
        }
      } else setField(f, "version", value);
    }
  }
  finish();
  // A `[features]` array left open is unreadable.
  if (pending !== null) result.features = null;
  return result;
}

/** Record one `[features]` entry; an entry that is not a string array makes the table unreadable. */
function addFeature(
  result: ManifestRequirements,
  name: string,
  value: string,
): void {
  const items = stringArray(value);
  if (items === null || name === "__proto__") result.features = null;
  else if (result.features !== null) result.features[name] = items;
}
