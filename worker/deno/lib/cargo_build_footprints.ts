/**
 * Durable, host-local target-cache readings (Issue #5797). A repository's
 * requirement is the largest reading of the last week, so one unusually large
 * build cannot keep a host from building that repository for good.
 */
import { withFileLock } from "./file_lock.ts";
import { atomicWrite } from "./file_utils.ts";

const MAX_FOOTPRINT_FILE_BYTES = 1024 * 1024;

export const CARGO_BUILD_FOOTPRINT_FILE = "cargo-build-footprints-v1.json";

/** How long a reading counts towards a repository's headroom. */
export const CARGO_FOOTPRINT_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** Readings kept per repository: the newest ones, plus the largest. */
const MAX_RECENT_READINGS = 20;

export interface CargoFootprintReading {
  bytes: number;
  measuredAt: number;
}

export interface CargoBuildFootprint extends CargoFootprintReading {
  repository: string;
  /** Every kept reading; absent on a record written before readings expired. */
  recent?: CargoFootprintReading[];
}

/**
 * The record's readings from the last {@link CARGO_FOOTPRINT_WINDOW_MS}. A
 * 0-byte reading means no build left a cache, so it says nothing about size.
 */
export function currentCargoReadings(
  record: CargoBuildFootprint | undefined,
  nowMs: number,
): CargoFootprintReading[] {
  if (record === undefined) return [];
  return (record.recent ?? [record]).filter((r) =>
    r.bytes > 0 && nowMs - r.measuredAt <= CARGO_FOOTPRINT_WINDOW_MS
  );
}

/** `existing` with one more reading; its `bytes` is the largest still current. */
export function addCargoReading(
  existing: CargoBuildFootprint | undefined,
  measurement: CargoBuildFootprint,
): CargoBuildFootprint {
  const { repository, bytes, measuredAt } = measurement;
  const readings = [
    ...currentCargoReadings(existing, measuredAt),
    ...(bytes > 0 ? [{ bytes, measuredAt }] : []),
  ].sort((a, b) => b.measuredAt - a.measuredAt);
  if (readings.length === 0) {
    return { repository, bytes, measuredAt, recent: [] };
  }
  const largest = readings.reduce((a, b) => b.bytes > a.bytes ? b : a);
  const recent = readings.slice(0, MAX_RECENT_READINGS);
  if (!recent.includes(largest)) recent[recent.length - 1] = largest;
  return { repository, ...largest, recent };
}

/** Shared clones and lane worktrees use the same final repository segment. */
export function cargoRepositoryIdentity(checkoutPath: string): string {
  const parts = checkoutPath.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.at(-1) ?? checkoutPath;
}

function isReading(value: unknown): value is CargoFootprintReading {
  if (typeof value !== "object" || value === null) return false;
  const { bytes, measuredAt } = value as Record<string, unknown>;
  return Number.isSafeInteger(bytes) && (bytes as number) >= 0 &&
    Number.isSafeInteger(measuredAt) && (measuredAt as number) > 0;
}

function validateFootprints(
  records: unknown,
  path: string,
): asserts records is CargoBuildFootprint[] {
  if (
    !Array.isArray(records) ||
    records.some((record) =>
      !isReading(record) || !("repository" in record) ||
      typeof record.repository !== "string" || record.repository.length === 0 ||
      record.repository.length > 255 ||
      ("recent" in record && record.recent !== undefined &&
        (!Array.isArray(record.recent) || !record.recent.every(isReading)))
    )
  ) {
    throw new Error(`Invalid cargo build footprints in ${path}`);
  }
}

/** Missing state means unmeasured; malformed or unreadable state fails loudly. */
export function readCargoBuildFootprints(
  logDir: string,
): CargoBuildFootprint[] {
  const path = `${logDir}/${CARGO_BUILD_FOOTPRINT_FILE}`;
  let text: string;
  try {
    if (Deno.statSync(path).size > MAX_FOOTPRINT_FILE_BYTES) {
      throw new Error("measurement file exceeds 1 MiB");
    }
    text = Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw new Error(`Cannot read cargo build footprints: ${error}`, {
      cause: error,
    });
  }
  let records: unknown;
  try {
    records = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid cargo build footprints JSON in ${path}`, {
      cause: error,
    });
  }
  validateFootprints(records, path);
  return records;
}

/** Serialise updates so simultaneous measurements all count. */
export async function recordDurableCargoBuildFootprint(
  logDir: string,
  measurement: CargoBuildFootprint,
): Promise<void> {
  const path = `${logDir}/${CARGO_BUILD_FOOTPRINT_FILE}`;
  validateFootprints([measurement], path);
  await Deno.mkdir(logDir, { recursive: true });
  await withFileLock(`${path}.lock`, async () => {
    const records = readCargoBuildFootprints(logDir);
    const index = records.findIndex((r) =>
      r.repository === measurement.repository
    );
    const updated = addCargoReading(records[index], measurement);
    if (index >= 0) records[index] = updated;
    else records.push(updated);
    const content = JSON.stringify(records) + "\n";
    if (new TextEncoder().encode(content).length > MAX_FOOTPRINT_FILE_BYTES) {
      throw new Error("Cargo build footprints exceed 1 MiB");
    }
    const written = await atomicWrite({
      targetFile: path,
      content,
      mode: 0o644,
    });
    if (!written.ok) throw written.error;
  });
}
