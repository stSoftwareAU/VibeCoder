/**
 * Advisory identity and cross-feed aliasing (Issue #5717).
 *
 * Pure: no I/O and no env reads.
 */

export type AdvisorySeverity =
  | "low"
  | "moderate"
  | "high"
  | "critical"
  | "unknown";

export interface AdvisoryObservation {
  source: string;
  aliases: string[];
  ecosystem: string;
  packageName: string;
  resolvedVersions: string[];
  inventory: string;
  severity: AdvisorySeverity;
  sourceUrl: string;
  knownExploited: boolean;
}

export interface AdvisoryGroup {
  dependencyKey: string;
  aliases: string[];
  resolvedVersions: string[];
  inventories: string[];
  severity: AdvisorySeverity;
  sourceUrls: string[];
  sources: string[];
  knownExploited: boolean;
}

const SEVERITY_RANK: Record<AdvisorySeverity, number> = {
  unknown: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
};
const CVE = /^CVE-\d{4}-\d{4,}$/i;
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/i;
const RUSTSEC = /^RUSTSEC-\d{4}-\d{4}$/i;

/** Canonicalises a CVE, GHSA or RUSTSEC id; anything else is null. */
export function normaliseAdvisoryId(raw: string): string | null {
  const id = raw.trim();
  if (id.length > 64) return null;
  if (CVE.test(id)) return id.toUpperCase();
  if (GHSA.test(id)) return "GHSA-" + id.slice(5).toLowerCase();
  if (RUSTSEC.test(id)) return id.toUpperCase();
  return null;
}

/** Builds the `ecosystem:package` key used to group observations. */
export function dependencyKey(ecosystem: string, packageName: string): string {
  const eco = ecosystem.trim().toLowerCase();
  const pkg = packageName.trim();
  if (!eco) throw new Error("dependencyKey: ecosystem is empty");
  if (!pkg) throw new Error("dependencyKey: packageName is empty");
  return `${eco}:${pkg}`;
}

/**
 * The advisory lifecycle's dependency key for a Dependabot alert's package, or
 * null when the lifecycle does not track that ecosystem. Dependabot names Cargo
 * crates `rust` (GitHub advisory ecosystem); the lifecycle keys them `crates.io`.
 */
export function dependabotDependencyKey(
  ecosystem: string,
  packageName: string,
): string | null {
  if (packageName.trim() === "") return null;
  switch (ecosystem.trim().toLowerCase()) {
    case "npm":
      return dependencyKey("npm", packageName);
    case "rust":
      return dependencyKey("crates.io", packageName);
    default:
      return null;
  }
}

function normaliseAll(ids: readonly string[]): string[] {
  return ids.map((id) => normaliseAdvisoryId(id)).filter((id): id is string =>
    id !== null
  );
}

/** True when any recognised advisory id appears in both lists. */
export function sharesAdvisory(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const left = new Set(normaliseAll(a));
  return normaliseAll(b).some((id) => left.has(id));
}

/** Sorted, de-duplicated copy of the values. */
export const uniqSorted = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort();
/** Three-way string comparison; 0 for equal strings. */
export const compareStrings = (
  x: string,
  y: string,
): number => (x < y ? -1 : x > y ? 1 : 0);

/** The highest severity among the given ones; `unknown` when there are none. */
export function maxSeverity(
  severities: Iterable<AdvisorySeverity>,
): AdvisorySeverity {
  let top: AdvisorySeverity = "unknown";
  for (const s of severities) {
    if (SEVERITY_RANK[s] > SEVERITY_RANK[top]) top = s;
  }
  return top;
}

/**
 * Partition items into buckets of the same dependency key that share an advisory
 * id, transitively (union-find). Bucket and member order follow first appearance.
 */
export function groupByAdvisory<T>(
  items: readonly T[],
  identityOf: (item: T) => { key: string; aliases: readonly string[] },
): T[][] {
  const ids = items.map(identityOf);
  const parent = items.map((_, i) => i);
  const find = (
    i: number,
  ): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const [a, b] = [ids[i]!, ids[j]!];
      if (a.key === b.key && sharesAdvisory(a.aliases, b.aliases)) {
        parent[find(i)] = find(j);
      }
    }
  }
  const buckets = new Map<number, T[]>();
  items.forEach((item, i) => {
    const root = find(i);
    buckets.set(root, [...(buckets.get(root) ?? []), item]);
  });
  return [...buckets.values()];
}

interface Member {
  observation: AdvisoryObservation;
  key: string;
  aliases: string[];
}

/**
 * The one owner of how group-shaped members combine: sorted unique unions,
 * the highest severity, and known-exploited if any member is.
 */
export function mergeGroupFields(
  members: readonly Omit<AdvisoryGroup, "dependencyKey">[],
): Omit<AdvisoryGroup, "dependencyKey"> {
  return {
    aliases: uniqSorted(members.flatMap((m) => m.aliases)),
    resolvedVersions: uniqSorted(members.flatMap((m) => m.resolvedVersions)),
    inventories: uniqSorted(members.flatMap((m) => m.inventories)),
    severity: maxSeverity(members.map((m) => m.severity)),
    sourceUrls: uniqSorted(members.flatMap((m) => m.sourceUrls)),
    sources: uniqSorted(members.flatMap((m) => m.sources)),
    knownExploited: members.some((m) => m.knownExploited),
  };
}

function toGroup(key: string, members: readonly Member[]): AdvisoryGroup {
  return {
    dependencyKey: key,
    ...mergeGroupFields(members.map((m) => ({
      aliases: m.aliases,
      resolvedVersions: m.observation.resolvedVersions,
      inventories: [m.observation.inventory],
      severity: m.observation.severity,
      sourceUrls: [m.observation.sourceUrl],
      sources: [m.observation.source],
      knownExploited: m.observation.knownExploited,
    }))),
  };
}

/** Merges observations of the same dependency that share an advisory id, transitively. */
export function mergeObservations(
  observations: readonly AdvisoryObservation[],
): AdvisoryGroup[] {
  const items: Member[] = observations.map((observation) => {
    const aliases = normaliseAll(observation.aliases);
    if (aliases.length === 0) {
      throw new Error(
        `advisory observation from ${observation.source} for ${observation.packageName} has no recognised advisory id`,
      );
    }
    const key = dependencyKey(observation.ecosystem, observation.packageName);
    return { observation, key, aliases };
  });

  const buckets = groupByAdvisory(
    items,
    (m) => ({ key: m.key, aliases: m.aliases }),
  );

  return buckets
    .map((members) => toGroup(members[0]!.key, members))
    .sort((a, b) =>
      compareStrings(a.dependencyKey, b.dependencyKey) ||
      compareStrings(a.aliases[0] ?? "", b.aliases[0] ?? "")
    );
}
