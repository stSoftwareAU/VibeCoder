/**
 * Structured advisory scan of npm and crates.io packages through OSV (Issue #5717).
 *
 * Queries api.osv.dev for each locked package version, fetches each distinct
 * advisory record once, and turns the result into advisory groups with a fix
 * suitability each. The scan fails closed: any network error, non-2xx status,
 * body over the size cap, malformed body, unsupported pagination or advisory
 * without a recognised id returns `{ kind: "failed", reason }`, never a
 * partial `complete`.
 *
 * Network access is injected through {@link OsvScanDeps}.
 */
import {
  type AdvisoryObservation,
  type AdvisorySeverity,
  mergeObservations,
  normaliseAdvisoryId,
  sharesAdvisory,
} from "./advisory_identity.ts";
import {
  assessFixSuitability,
  type FixSuitability,
  type PatchCandidate,
} from "./advisory_fix_suitability.ts";
import {
  type ExposureFinding,
  type QualificationScan,
  worstSuitability,
} from "./advisory_lifecycle.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import { fetchNpmTimeData } from "./npm_package_age.ts";
import { readTextBounded } from "./bounded_fetch.ts";

export interface OsvScanDeps {
  /** Used for api.osv.dev. */
  fetch: typeof fetch;
  /** The npm registry `time` map (version to publication timestamp). */
  fetchTimeData: (pkg: string) => Promise<Record<string, string>>;
  /** crates.io versions of a crate: publication time and yanked flag by version. */
  fetchCrateVersions: (
    name: string,
  ) => Promise<Record<string, RegistryVersionInfo>>;
  now: Date;
}

/** Publication time and yanked flag of one registry version. */
export type RegistryVersionInfo = { publishedAt: string; yanked: boolean };

/**
 * Every version of a package from its registry (crates.io or npm), with npm's
 * time map normalised to never-yanked entries.
 */
export async function fetchRegistryVersions(
  pkg: Pick<LockPackage, "ecosystem" | "name">,
  deps: Pick<OsvScanDeps, "fetchTimeData" | "fetchCrateVersions">,
): Promise<Record<string, RegistryVersionInfo>> {
  if (pkg.ecosystem === "crates.io") {
    return (await deps.fetchCrateVersions(pkg.name)) ?? {};
  }
  const times = (await deps.fetchTimeData(pkg.name)) ?? {};
  return Object.fromEntries(
    Object.entries(times).map((
      [version, publishedAt],
    ) => [version, { publishedAt, yanked: false }]),
  );
}

export interface OsvScanOptions {
  /** Inventory label recorded on each observation, e.g. `worker/deno/deno.lock`. */
  inventory: string;
  /** The repository's minimum dependency age for a package, or null for none. */
  minimumAgeHoursFor: (packageName: string) => number | null;
}

const OSV_API = "https://api.osv.dev/v1";
const BATCH_SIZE = 1000;
const VULN_CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Cap on one api.osv.dev response body (16 MiB): far above a 1000-query batch
 * or one advisory record, low enough that a hostile stream cannot exhaust the
 * heap.
 */
const OSV_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const CRATES_API = "https://crates.io/api/v1/crates";
export const CRATES_USER_AGENT =
  "VibeCoder advisory scan (https://github.com/stSoftwareAU/VibeCoder)";
const CRATES_PAGE_SIZE = 100;
const CRATES_MAX_PAGES = 50;
/**
 * Cap on one crates.io versions page (16 MiB, Issue #6331). Each version
 * repeats the crate's whole feature list, so a 100-version page of a crate
 * such as `web-sys` measured 4.3 MiB on 2026-12-29: a 1 MiB cap refused it and
 * every Cargo refresh that moved it. The same bound as the sparse-index read
 * (`crates_sparse_index.ts`) and the OSV read above.
 */
export const CRATES_MAX_PAGE_BYTES = 16 * 1024 * 1024;
export const CRATE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** A scan problem that must fail the whole scan. */
class ScanFailure extends Error {}

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Strict `MAJOR.MINOR.PATCH[-pre][+build]`; anything else is null. */
export function parseSemver(text: string): Semver | null {
  const m = SEMVER.exec(text);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split("."),
  };
}

const cmp = <T extends number | string>(a: T, b: T): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Semver precedence (build metadata ignored). */
export function compareSemver(a: Semver, b: Semver): number {
  const core = cmp(a.major, b.major) || cmp(a.minor, b.minor) ||
    cmp(a.patch, b.patch);
  if (core !== 0) return core;
  if (a.pre.length === 0 || b.pre.length === 0) {
    // A release outranks any prerelease of the same core version.
    return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    const c = xNum && yNum
      ? cmp(Number(x), Number(y))
      : xNum
      ? -1
      : yNum
      ? 1
      : cmp(x, y);
    if (c !== 0) return c;
  }
  return 0;
}

/** Compatible: newer, not a prerelease, and within the same major (minor for 0.x). */
function isCompatible(resolved: Semver, candidate: Semver): boolean {
  if (compareSemver(candidate, resolved) <= 0) return false;
  if (candidate.pre.length > 0) return false;
  if (candidate.major !== resolved.major) return false;
  return resolved.major >= 1 || candidate.minor === resolved.minor;
}

/**
 * Whether a fix candidate `version` is compatible with the resolved version, or
 * null when that cannot be told. A yanked crates.io release is never a suitable
 * fix, and an unknown yanked status (failed lookup or version absent) is
 * indeterminate rather than assumed fine. `info` is the registry's entry for
 * `version`, if any.
 */
function fixCandidateCompatible(
  pkg: LockPackage,
  resolved: Semver | null,
  version: string,
  info: RegistryVersionInfo | undefined,
): boolean | null {
  if (info?.yanked === true) return false;
  if (pkg.ecosystem === "crates.io" && info === undefined) return null;
  const parsed = parseSemver(version);
  return resolved === null || parsed === null
    ? null
    : isCompatible(resolved, parsed);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function malformed(what: string, field: string): ScanFailure {
  return new ScanFailure(`OSV ${what} is malformed: ${field}`);
}

async function osvRequest(
  deps: Pick<OsvScanDeps, "fetch">,
  url: string,
  init: RequestInit,
  what: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    throw new ScanFailure(
      `OSV ${what} request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ScanFailure(`OSV ${what} returned HTTP ${response.status}`);
  }
  const read = await readTextBounded(response, OSV_MAX_RESPONSE_BYTES);
  if (!read.ok) {
    throw new ScanFailure(`OSV ${what} body could not be read: ${read.error}`);
  }
  try {
    return JSON.parse(read.value);
  } catch (error: unknown) {
    throw new ScanFailure(
      `OSV ${what} body is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** Advisory ids reported for one package version. */
function parseBatchEntry(entry: unknown, index: number): string[] {
  if (!isRecord(entry)) throw malformed("querybatch", `results[${index}]`);
  if (entry.next_page_token !== undefined && entry.next_page_token !== null) {
    throw new ScanFailure(
      `OSV querybatch results[${index}] is paginated (next_page_token); pagination is not supported`,
    );
  }
  if (entry.vulns === undefined) return [];
  if (!Array.isArray(entry.vulns)) {
    throw malformed("querybatch", `results[${index}].vulns`);
  }
  return entry.vulns.map((v: unknown, i: number) => {
    if (!isRecord(v) || typeof v.id !== "string" || v.id === "") {
      throw malformed("querybatch", `results[${index}].vulns[${i}].id`);
    }
    return v.id;
  });
}

interface AffectedPackage {
  hasRanges: boolean;
  fixed: string[];
}

interface VulnRecord {
  id: string;
  aliases: string[];
  severity: AdvisorySeverity;
  /** Affected entries by `${ecosystem}:${name}`, ecosystem lower case (npm and crates.io only). */
  affected: Map<string, AffectedPackage[]>;
}

function parseSeverity(record: Record<string, unknown>): AdvisorySeverity {
  const specific = record.database_specific;
  const raw = isRecord(specific) ? specific.severity : undefined;
  if (typeof raw !== "string") return "unknown";
  const level = raw.toLowerCase();
  return level === "low" || level === "moderate" || level === "high" ||
      level === "critical"
    ? level
    : "unknown";
}

function parseVuln(requestedId: string, body: unknown): VulnRecord {
  const what = `vulnerability ${requestedId}`;
  if (!isRecord(body) || typeof body.id !== "string" || body.id === "") {
    throw malformed(what, "id");
  }
  if (
    body.aliases !== undefined &&
    (!Array.isArray(body.aliases) ||
      !body.aliases.every((a: unknown) => typeof a === "string"))
  ) {
    throw malformed(what, "aliases");
  }
  if (body.affected !== undefined && !Array.isArray(body.affected)) {
    throw malformed(what, "affected");
  }
  const affected = new Map<string, AffectedPackage[]>();
  for (const [i, entry] of ((body.affected ?? []) as unknown[]).entries()) {
    if (!isRecord(entry) || !isRecord(entry.package)) {
      throw malformed(what, `affected[${i}].package`);
    }
    const { ecosystem, name } = entry.package;
    if (typeof ecosystem !== "string" || typeof name !== "string") {
      throw malformed(what, `affected[${i}].package.ecosystem/name`);
    }
    const ecosystemKey = ecosystem.toLowerCase();
    if (ecosystemKey !== "npm" && ecosystemKey !== "crates.io") continue;
    if (entry.ranges !== undefined && !Array.isArray(entry.ranges)) {
      throw malformed(what, `affected[${i}].ranges`);
    }
    const ranges = (entry.ranges ?? []) as unknown[];
    const fixed: string[] = [];
    for (const [r, range] of ranges.entries()) {
      if (!isRecord(range) || !Array.isArray(range.events)) {
        throw malformed(what, `affected[${i}].ranges[${r}].events`);
      }
      for (const event of range.events as unknown[]) {
        if (!isRecord(event)) {
          throw malformed(what, `affected[${i}].ranges[${r}].events`);
        }
        if (event.fixed !== undefined) {
          if (typeof event.fixed !== "string") {
            throw malformed(what, `affected[${i}].ranges[${r}].events.fixed`);
          }
          fixed.push(event.fixed);
        }
      }
    }
    const key = `${ecosystemKey}:${name}`;
    const list = affected.get(key) ?? [];
    list.push({ hasRanges: ranges.length > 0, fixed });
    affected.set(key, list);
  }
  return {
    id: body.id,
    aliases: (body.aliases ?? []) as string[],
    severity: parseSeverity(body),
    affected,
  };
}

/** Distinct fixed versions newer than the resolved one; unparseable versions are kept so they surface as unknown. */
function fixCandidates(
  entries: readonly AffectedPackage[],
  resolved: string,
): string[] {
  const current = parseSemver(resolved);
  const out = new Set<string>();
  for (const fixed of entries.flatMap((e) => e.fixed)) {
    const parsed = parseSemver(fixed);
    if (current === null || parsed === null) out.add(fixed);
    else if (compareSemver(parsed, current) > 0) out.add(fixed);
  }
  return [...out].sort();
}

/** Most OSV `query` pages {@link fetchAdvisoryFixedVersions} follows before failing. */
const QUERY_MAX_PAGES = 10;

/**
 * Every version an OSV advisory names as the fix for a package (a range's
 * `fixed` event), mapped to the advisory ids that name it. Used to let a
 * security fix skip the release-age quarantine: the quarantine guards against
 * supply-chain attacks on routine bumps, not against adopting the version an
 * advisory says closes a vulnerability. Any network, status, body or
 * pagination problem rejects, so the caller keeps the quarantine.
 */
export async function fetchAdvisoryFixedVersions(
  ecosystem: "npm" | "crates.io",
  name: string,
  deps: Pick<OsvScanDeps, "fetch">,
): Promise<Map<string, string[]>> {
  const fixes = new Map<string, string[]>();
  const key = `${ecosystem}:${name}`;
  let pageToken: string | undefined;
  for (let page = 0; page < QUERY_MAX_PAGES; page++) {
    const body = await osvRequest(
      deps,
      `${OSV_API}/query`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          package: { ecosystem, name },
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        }),
      },
      "query",
    );
    if (!isRecord(body)) throw malformed("query", "body");
    if (body.vulns !== undefined && !Array.isArray(body.vulns)) {
      throw malformed("query", "vulns");
    }
    for (const [i, raw] of ((body.vulns ?? []) as unknown[]).entries()) {
      const record = parseVuln(`query vulns[${i}]`, raw);
      for (const entry of record.affected.get(key) ?? []) {
        for (const version of entry.fixed) {
          const ids = fixes.get(version) ?? [];
          if (!ids.includes(record.id)) ids.push(record.id);
          fixes.set(version, ids);
        }
      }
    }
    const next = body.next_page_token;
    if (next === undefined || next === null || next === "") return fixes;
    if (typeof next !== "string") throw malformed("query", "next_page_token");
    pageToken = next;
  }
  throw new ScanFailure(
    `OSV query for ${key} has more than ${QUERY_MAX_PAGES} pages`,
  );
}

/** Fetch every distinct vulnerability record once; failures reject. */
async function fetchVulns(
  ids: readonly string[],
  deps: OsvScanDeps,
): Promise<Map<string, VulnRecord>> {
  const records = new Map<string, VulnRecord>();
  for (let i = 0; i < ids.length; i += VULN_CONCURRENCY) {
    const slice = ids.slice(i, i + VULN_CONCURRENCY);
    const fetched = await Promise.all(slice.map(async (id) =>
      parseVuln(
        id,
        await osvRequest(
          deps,
          `${OSV_API}/vulns/${encodeURIComponent(id)}`,
          { method: "GET" },
          `vulnerability ${id}`,
        ),
      )
    ));
    slice.forEach((id, j) => records.set(id, fetched[j]!));
  }
  return records;
}

/** Scan npm and crates.io packages for known advisories; any problem fails the whole scan. */
export async function scanPackagesWithOsv(
  packages: readonly LockPackage[],
  options: OsvScanOptions,
  deps: OsvScanDeps,
): Promise<QualificationScan> {
  try {
    return {
      kind: "complete",
      findings: await scan(packages, options, deps),
    };
  } catch (error: unknown) {
    if (error instanceof ScanFailure) {
      return { kind: "failed", reason: error.message };
    }
    return {
      kind: "failed",
      reason: `advisory scan error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

async function scan(
  packages: readonly LockPackage[],
  options: OsvScanOptions,
  deps: OsvScanDeps,
): Promise<ExposureFinding[]> {
  if (packages.length === 0) return [];

  // 1. Which advisory ids affect each package version.
  const hits: { pkg: LockPackage; id: string }[] = [];
  for (let start = 0; start < packages.length; start += BATCH_SIZE) {
    const chunk = packages.slice(start, start + BATCH_SIZE);
    const body = await osvRequest(
      deps,
      `${OSV_API}/querybatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          queries: chunk.map((p) => ({
            package: { ecosystem: p.ecosystem, name: p.name },
            version: p.version,
          })),
        }),
      },
      "querybatch",
    );
    if (!isRecord(body) || !Array.isArray(body.results)) {
      throw malformed("querybatch", "results");
    }
    if (body.results.length !== chunk.length) {
      throw new ScanFailure(
        `OSV querybatch returned ${body.results.length} results for ${chunk.length} queries`,
      );
    }
    body.results.forEach((entry: unknown, i: number) => {
      for (const id of parseBatchEntry(entry, i)) {
        hits.push({ pkg: chunk[i]!, id });
      }
    });
  }
  if (hits.length === 0) return [];

  // 2. Each distinct advisory record, fetched once.
  const records = await fetchVulns([...new Set(hits.map((h) => h.id))], deps);

  // 3. One observation and one suitability per (package version, advisory).
  type TimeData = { times: Record<string, RegistryVersionInfo> } | {
    error: string;
  };
  const timeCache = new Map<string, Promise<TimeData>>();
  const timeData = (pkg: LockPackage): Promise<TimeData> => {
    const cacheKey = `${pkg.ecosystem}:${pkg.name}`;
    let cached = timeCache.get(cacheKey);
    if (cached === undefined) {
      const lookup = fetchRegistryVersions(pkg, deps);
      cached = lookup.then(
        (times): TimeData => ({ times: times ?? {} }),
        (error: unknown): TimeData => ({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      timeCache.set(cacheKey, cached);
    }
    return cached;
  };

  const observations: AdvisoryObservation[] = [];
  const suitabilities: { obs: AdvisoryObservation; s: FixSuitability }[] = [];
  for (const { pkg, id } of hits) {
    const record = records.get(id)!;
    const aliases = [...new Set([id, record.id, ...record.aliases])];
    if (!aliases.some((a) => normaliseAdvisoryId(a) !== null)) {
      throw new ScanFailure(
        `advisory ${id} for ${pkg.name}@${pkg.version} has no recognised advisory id (aliases: ${
          aliases.join(", ")
        }); treating the package as possibly compromised`,
      );
    }
    const obs: AdvisoryObservation = {
      source: "osv",
      aliases,
      ecosystem: pkg.ecosystem,
      packageName: pkg.name,
      resolvedVersions: [pkg.version],
      inventory: options.inventory,
      severity: record.severity,
      sourceUrl: `https://osv.dev/vulnerability/${id}`,
      knownExploited: false,
    };
    observations.push(obs);

    const dependencyKey = `${pkg.ecosystem}:${pkg.name}`;
    const entries = record.affected.get(dependencyKey) ?? [];
    const fixed = fixCandidates(entries, pkg.version);
    const patchStatus = entries.length === 0
      ? "unknown"
      : fixed.length > 0
      ? "patched"
      : entries.some((e) => e.hasRanges)
      ? "no-patch"
      : "unknown";
    let candidates: PatchCandidate[] = [];
    let registryError: string | undefined;
    if (patchStatus === "patched") {
      const data = await timeData(pkg);
      const times = "times" in data ? data.times : null;
      registryError = "error" in data ? data.error : undefined;
      const resolved = parseSemver(pkg.version);
      candidates = fixed.map((version) => ({
        version,
        publishedAt: times?.[version]?.publishedAt ?? null,
        compatible: fixCandidateCompatible(
          pkg,
          resolved,
          version,
          times?.[version],
        ),
      }));
    }
    const assessed = assessFixSuitability({
      dependencyKey,
      patchStatus,
      candidates,
      minimumAgeHours: options.minimumAgeHoursFor(pkg.name),
      now: deps.now,
      advisoryFixes: true,
    });
    // An unknown caused by an unreachable registry must name that cause.
    suitabilities.push({
      obs,
      s: assessed.kind === "unknown" && registryError !== undefined
        ? {
          kind: "unknown",
          reason:
            `publication dates unavailable for ${pkg.name}: ${registryError}`,
        }
        : assessed,
    });
  }

  // 4. Group; a group is as bad as its worst member: unknown, then suitable, else the first no-suitable-fix.
  return mergeObservations(observations).map((group) => {
    const members = suitabilities.filter(({ obs }) =>
      `${obs.ecosystem}:${obs.packageName}` === group.dependencyKey &&
      sharesAdvisory(group.aliases, obs.aliases)
    ).map((m) => m.s);
    const suitability = worstSuitability(members);
    if (suitability === undefined) {
      throw new ScanFailure(`no assessment for ${group.dependencyKey}`);
    }
    return { group, suitability };
  });
}

function crateFailure(name: string, problem: string): Error {
  return new Error(`crates.io versions for ${name}: ${problem}`);
}

/** Every version of a crate from the crates.io API, following pagination. */
export async function fetchCrateVersions(
  name: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Record<string, { publishedAt: string; yanked: boolean }>> {
  if (!CRATE_NAME.test(name)) {
    throw new Error(`invalid crate name: ${JSON.stringify(name)}`);
  }
  const base = `${CRATES_API}/${encodeURIComponent(name)}/versions`;
  const out: Record<string, { publishedAt: string; yanked: boolean }> = {};
  let query: string | null = `?per_page=${CRATES_PAGE_SIZE}`;
  let total: number | null = null;
  let count = 0;
  let pages = 0;
  while (query !== null) {
    if (++pages > CRATES_MAX_PAGES) {
      throw crateFailure(name, `more than ${CRATES_MAX_PAGES} pages`);
    }
    const response = await fetchImpl(`${base}${query}`, {
      headers: { "user-agent": CRATES_USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw crateFailure(name, `HTTP ${response.status}`);
    }
    const page = await readTextBounded(response, CRATES_MAX_PAGE_BYTES);
    if (!page.ok) throw crateFailure(name, page.error);
    let body: unknown;
    try {
      body = JSON.parse(page.value);
    } catch (error: unknown) {
      throw crateFailure(
        name,
        `body is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (!isRecord(body) || !Array.isArray(body.versions)) {
      throw crateFailure(name, "malformed body: versions");
    }
    if (!isRecord(body.meta) || typeof body.meta.total !== "number") {
      throw crateFailure(name, "malformed body: meta.total");
    }
    total = body.meta.total;
    for (const [i, v] of (body.versions as unknown[]).entries()) {
      if (
        !isRecord(v) || typeof v.num !== "string" ||
        typeof v.created_at !== "string" || typeof v.yanked !== "boolean"
      ) {
        throw crateFailure(name, `malformed body: versions[${i}]`);
      }
      out[v.num] = { publishedAt: v.created_at, yanked: v.yanked };
      count++;
    }
    const next: unknown = body.meta.next_page;
    if (next === undefined || next === null) {
      query = null;
    } else if (typeof next === "string" && next.startsWith("?")) {
      query = next;
    } else {
      throw crateFailure(name, "malformed body: meta.next_page");
    }
  }
  if (count !== total) {
    throw crateFailure(
      name,
      `collected ${count} versions but meta.total is ${total}`,
    );
  }
  return out;
}

/** Production deps: real fetch, the npm and crates.io registries and the system clock. */
export function defaultOsvScanDeps(): OsvScanDeps {
  return {
    fetch: globalThis.fetch,
    fetchTimeData: (pkg) => fetchNpmTimeData(pkg),
    fetchCrateVersions: (name) => fetchCrateVersions(name),
    now: new Date(),
  };
}
