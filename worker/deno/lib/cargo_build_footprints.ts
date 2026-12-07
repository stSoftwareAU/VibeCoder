/** Durable, host-local target-cache high-water readings (Issue #5797). */
import { withFileLock } from "./file_lock.ts";
import { atomicWrite } from "./file_utils.ts";

export const CARGO_BUILD_FOOTPRINT_FILE = "cargo-build-footprints-v1.json";

export interface CargoBuildFootprint {
  repository: string;
  bytes: number;
  measuredAt: number;
}

/** Shared clones and lane worktrees use the same final repository segment. */
export function cargoRepositoryIdentity(checkoutPath: string): string {
  const parts = checkoutPath.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.at(-1) ?? checkoutPath;
}

/** Missing state means unmeasured; malformed or unreadable state fails loudly. */
export function readCargoBuildFootprints(logDir: string): CargoBuildFootprint[] {
  const path = `${logDir}/${CARGO_BUILD_FOOTPRINT_FILE}`;
  let text: string;
  try {
    if (Deno.statSync(path).size > 1024 * 1024) {
      throw new Error("measurement file exceeds 1 MiB");
    }
    text = Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw new Error(`Cannot read cargo build footprints: ${error}`, { cause: error });
  }
  const records: unknown = JSON.parse(text);
  if (!Array.isArray(records) || records.some((record) =>
    typeof record !== "object" || record === null ||
    typeof record.repository !== "string" || record.repository.length === 0 ||
    record.repository.length > 255 ||
    !Number.isSafeInteger(record.bytes) || record.bytes < 0 ||
    !Number.isSafeInteger(record.measuredAt) || record.measuredAt <= 0
  )) {
    throw new Error(`Invalid cargo build footprints in ${path}`);
  }
  return records;
}

/** Serialise updates so simultaneous measurements retain the largest reading. */
export async function recordDurableCargoBuildFootprint(
  logDir: string,
  measurement: CargoBuildFootprint,
): Promise<void> {
  await Deno.mkdir(logDir, { recursive: true });
  const path = `${logDir}/${CARGO_BUILD_FOOTPRINT_FILE}`;
  await withFileLock(`${path}.lock`, async () => {
    const records = readCargoBuildFootprints(logDir);
    const index = records.findIndex((r) => r.repository === measurement.repository);
    if (index >= 0 && records[index]!.bytes > measurement.bytes) return;
    if (index >= 0) records[index] = measurement;
    else records.push(measurement);
    const written = await atomicWrite({ targetFile: path, content: JSON.stringify(records) + "\n", mode: 0o644 });
    if (!written.ok) throw written.error;
  });
}
