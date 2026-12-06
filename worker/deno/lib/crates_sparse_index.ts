/**
 * crates.io sparse-index lookup of a crate's versions: checksum and yanked flag (Issue #5717).
 *
 * Reads `https://index.crates.io/`, the registry's sparse index, which serves
 * one newline-delimited JSON object per published version. Every non-blank
 * line must carry a string `vers`, a 64-character lower-case hex `cksum` and a
 * boolean `yanked`; any other shape fails the lookup rather than returning
 * partial data.
 *
 * Network access is injected through the `fetchImpl` parameter.
 */
import { readTextBounded } from "./bounded_fetch.ts";
import type { IndexDependency } from "./cargo_requirements.ts";
import { CRATE_NAME, CRATES_USER_AGENT } from "./osv_advisory_scan.ts";

/** One published version of a crate as recorded in the sparse index. */
export interface CrateIndexEntry {
  checksum: string;
  yanked: boolean;
  /**
   * The version's dependency list (`deps`), used to read the requirements it
   * states on another crate. Undefined when the line carries no readable list:
   * the requirements are then unknown rather than none.
   */
  dependencies?: IndexDependency[];
  /**
   * The version's feature table (`features` merged with `features2`), by
   * feature name. Undefined when the line carries no readable table.
   */
  features?: Record<string, string[]>;
}

const INDEX_BASE = "https://index.crates.io/";
const INDEX_TIMEOUT_MS = 30_000;
const INDEX_MAX_BYTES = 16 * 1024 * 1024;
const CHECKSUM = /^[0-9a-f]{64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function indexFailure(name: string, problem: string): Error {
  return new Error(`crates.io index for ${name}: ${problem}`);
}

/**
 * The sparse-index path of a crate (Cargo's layout), lower-cased: `1/<n>`,
 * `2/<n>`, `3/<first char>/<n>`, otherwise `<chars 0-1>/<chars 2-3>/<n>`.
 *
 * @throws Error when the name is not a valid crate name.
 */
function crateIndexPath(name: string): string {
  if (!CRATE_NAME.test(name)) {
    throw new Error(`invalid crate name: ${JSON.stringify(name)}`);
  }
  const lower = name.toLowerCase();
  if (lower.length === 1) return `1/${lower}`;
  if (lower.length === 2) return `2/${lower}`;
  if (lower.length === 3) return `3/${lower.slice(0, 1)}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

/** Parse one non-blank index line; any problem throws naming the field. */
function parseIndexLine(
  name: string,
  lineNumber: number,
  line: string,
): [string, CrateIndexEntry] {
  const fail = (field: string): Error =>
    indexFailure(name, `malformed line ${lineNumber}: ${field}`);
  let body: unknown;
  try {
    body = JSON.parse(line);
  } catch {
    throw fail("not valid JSON");
  }
  if (!isRecord(body)) throw fail("not a JSON object");
  if (typeof body.vers !== "string") throw fail("vers");
  if (typeof body.cksum !== "string" || !CHECKSUM.test(body.cksum)) {
    throw fail("cksum");
  }
  if (typeof body.yanked !== "boolean") throw fail("yanked");
  const entry: CrateIndexEntry = { checksum: body.cksum, yanked: body.yanked };
  const dependencies = parseDependencies(body.deps);
  if (dependencies !== undefined) entry.dependencies = dependencies;
  const features = parseFeatures(body.features, body.features2);
  if (features !== undefined) entry.features = features;
  return [body.vers, entry];
}

/** The `deps` list, or undefined when it is absent or any element is malformed. */
function parseDependencies(deps: unknown): IndexDependency[] | undefined {
  if (!Array.isArray(deps)) return undefined;
  const out: IndexDependency[] = [];
  for (const dep of deps as unknown[]) {
    if (
      !isRecord(dep) || typeof dep.name !== "string" ||
      typeof dep.req !== "string"
    ) return undefined;
    const features = dep.features === undefined ? [] : stringList(dep.features);
    if (features === undefined) return undefined;
    out.push({
      name: dep.name,
      req: dep.req,
      kind: typeof dep.kind === "string" ? dep.kind : "normal",
      package: typeof dep.package === "string" ? dep.package : null,
      optional: dep.optional === true,
      features,
      defaultFeatures: dep.default_features !== false,
    });
  }
  return out;
}

/** An array of strings, or undefined for anything else. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
      (value as unknown[]).every((v) => typeof v === "string")
    ? value as string[]
    : undefined;
}

/**
 * The feature table: `features` and the newer `features2` (the syntax older
 * Cargo cannot read) merged. Undefined when `features` is absent or either
 * table is malformed, so that a candidate needing features stays unknown.
 */
function parseFeatures(
  features: unknown,
  features2: unknown,
): Record<string, string[]> | undefined {
  if (features === undefined) return undefined;
  const merged = new Map<string, string[]>();
  for (
    const table of features2 === undefined ? [features] : [features, features2]
  ) {
    if (!isRecord(table)) return undefined;
    for (const [name, members] of Object.entries(table)) {
      const list = stringList(members);
      if (list === undefined) return undefined;
      merged.set(name, [...(merged.get(name) ?? []), ...list]);
    }
  }
  return Object.fromEntries(merged);
}

/**
 * Every version of a crate from the crates.io sparse index, keyed by version.
 *
 * @throws Error on an invalid name, a non-ok response, an oversized or
 *   unreadable body, a malformed line, or a body with no versions.
 */
export async function fetchCrateIndex(
  name: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Record<string, CrateIndexEntry>> {
  const url = `${INDEX_BASE}${crateIndexPath(name)}`;
  const response = await fetchImpl(url, {
    headers: { "user-agent": CRATES_USER_AGENT },
    signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const notFound = response.status === 404 ? " (crate not in the index)" : "";
    throw indexFailure(name, `HTTP ${response.status}${notFound}`);
  }
  const text = await readTextBounded(response, INDEX_MAX_BYTES);
  if (!text.ok) throw indexFailure(name, text.error);

  const out: Record<string, CrateIndexEntry> = {};
  for (const [i, line] of text.value.split("\n").entries()) {
    if (line.trim() === "") continue;
    const [version, entry] = parseIndexLine(name, i + 1, line);
    out[version] = entry;
  }
  if (Object.keys(out).length === 0) {
    throw indexFailure(name, "no versions");
  }
  return out;
}
