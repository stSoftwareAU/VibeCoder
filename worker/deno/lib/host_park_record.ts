/**
 * The host-disk park record: what the per-cycle heartbeat tells the operator
 * about a host parked on its disk floor (Issue #5658, building on Issue #5241).
 *
 * A host-disk park is a wait, not a failure, so neither `callbacks.success`
 * nor `callbacks.failure` fires for it, and the health board kept showing an
 * unrelated old failure. The park is therefore recorded in the work directory
 * when a run parks, or when a cycle finds the claim-time disk gates holding
 * the host (no run parks then), cleared when a run ends any other way, and
 * reported to `callbacks.cycle` as `hostPark` (and the
 * `VIBECODER_HOST_PARK_*` variables) for as long as the host stays parked. The hook decides how long is too long.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { join } from "node:path";
import { cargoBudgetNeededBytes } from "./heavy_build_gate.ts";
import { formatGb, type HostDiskStatus } from "./host_disk.ts";
import { type CallbackRunOutcome, isParkedRun } from "./run_callbacks.ts";

/** The file, directly in the work directory, that holds the park record. */
export const HOST_PARK_RECORD_FILE = "host-park-record.json";

/** The only record shape this worker reads or writes. */
export const HOST_PARK_RECORD_SCHEMA_VERSION = 1;

/** The park record as stored on disk. */
export interface HostParkRecord {
  schemaVersion: 1;
  category: "host_disk";
  /** Epoch milliseconds of the first park in this continuous stretch. */
  sinceEpochMs: number;
  /** Host free bytes at the most recent park. */
  freeBytes?: number;
  /** Free bytes the host needed to be let run again, at the most recent park. */
  neededBytes?: number;
  /** What was using the space, as far as measured by then (Issue #6114). */
  breakdown?: string;
}

/** The disk facts a park is recorded or judged against. */
export interface HostParkDiskFacts {
  freeBytes?: number;
  neededBytes?: number;
  /** What was using the space, as far as measured by then (Issue #6114). */
  breakdown?: string;
}

/**
 * Derive the disk facts for a park from the host disk monitor's status.
 *
 * A `low` level is below the floor proper, so the needed bytes are the floor.
 * Otherwise the park was the ephemeral cargo budget, so it needs the floor
 * plus headroom.
 */
export function hostParkDiskFacts(
  status: HostDiskStatus,
  floorBytesFor: (totalBytes: number) => number,
  breakdown?: string,
): HostParkDiskFacts {
  const facts: HostParkDiskFacts = {};
  if (status.availableBytes !== undefined) {
    facts.freeBytes = status.availableBytes;
  }
  if (status.totalBytes !== undefined) {
    const floor = floorBytesFor(status.totalBytes);
    facts.neededBytes = status.level === "low"
      ? floor
      : cargoBudgetNeededBytes(floor);
  }
  if (breakdown !== undefined) facts.breakdown = breakdown;
  return facts;
}

/** The park, as the cycle hook is told about it (Issue #5658). */
export interface HostParkCycleFact {
  category: "host_disk";
  /** When the park began, as an ISO-8601 timestamp. */
  since: string;
  parkedSeconds: number;
  message: string;
}

/**
 * Describe a stored park for the cycle hook, measured at `nowMs`.
 *
 * The message names the free and needed bytes only when the record holds
 * them, so an older record without them still reads truthfully.
 */
export function describeHostPark(
  record: HostParkRecord,
  nowMs: number,
): HostParkCycleFact {
  const parkedSeconds = Math.max(
    0,
    Math.round((nowMs - record.sinceEpochMs) / 1000),
  );
  let message = "parked: host disk below floor";
  if (record.freeBytes !== undefined && record.neededBytes !== undefined) {
    message = `parked: host disk below floor (${
      formatGb(record.freeBytes)
    } free, needs ${formatGb(record.neededBytes)})`;
  } else if (record.freeBytes !== undefined) {
    message = `parked: host disk below floor (${
      formatGb(record.freeBytes)
    } free)`;
  }
  return {
    category: "host_disk",
    since: new Date(record.sinceEpochMs).toISOString(),
    parkedSeconds,
    message,
  };
}

/** Injectable seams for the park record; defaults use the real filesystem. */
export interface HostParkRecordDeps {
  now?: () => number;
  /** Defaults to `console.warn`. */
  logWarn?: (message: string) => void;
  read?: (path: string) => Promise<string>;
  write?: (path: string, text: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
}

/** Seams for the cycle read, which may also report a recovery. */
export interface HostParkCycleDeps extends HostParkRecordDeps {
  log?: (message: string) => void;
}

/** The park record's path inside the work directory. */
function recordPath(workDir: string): string {
  return join(workDir, HOST_PARK_RECORD_FILE);
}

/** A message for an error of any kind. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a caught error is a file that does not exist. */
function isNotFound(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound;
}

/** Whether a value is a finite number that is not negative. */
function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Parse and validate a record, or say why it is not one. */
function parseHostParkRecord(
  text: string,
): { record: HostParkRecord } | { reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { reason: "it is not valid JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { reason: "it is not a JSON object" };
  }
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== HOST_PARK_RECORD_SCHEMA_VERSION) {
    return {
      reason: `schemaVersion ${String(raw.schemaVersion)} is not supported`,
    };
  }
  if (raw.category !== "host_disk") {
    return { reason: "category is not host_disk" };
  }
  if (!isNonNegativeNumber(raw.sinceEpochMs)) {
    return { reason: "sinceEpochMs is not a finite non-negative number" };
  }
  const record: HostParkRecord = {
    schemaVersion: HOST_PARK_RECORD_SCHEMA_VERSION,
    category: "host_disk",
    sinceEpochMs: raw.sinceEpochMs,
  };
  if (raw.freeBytes !== undefined) {
    if (!isNonNegativeNumber(raw.freeBytes)) {
      return { reason: "freeBytes is not a finite non-negative number" };
    }
    record.freeBytes = raw.freeBytes;
  }
  if (raw.neededBytes !== undefined) {
    if (!isNonNegativeNumber(raw.neededBytes)) {
      return { reason: "neededBytes is not a finite non-negative number" };
    }
    record.neededBytes = raw.neededBytes;
  }
  if (raw.breakdown !== undefined) {
    if (typeof raw.breakdown !== "string") {
      return { reason: "breakdown is not a string" };
    }
    record.breakdown = raw.breakdown;
  }
  return { record };
}

/**
 * Read the park record from the work directory.
 *
 * No file is simply no record. A file that cannot be read or does not match
 * the expected shape is reported and treated as no record, so it never throws.
 */
export async function readHostParkRecord(
  workDir: string,
  deps: HostParkRecordDeps = {},
): Promise<HostParkRecord | null> {
  const path = recordPath(workDir);
  const read = deps.read ?? ((p: string) => Deno.readTextFile(p));
  const warn = deps.logWarn ?? ((m: string) => console.warn(m));
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    warn(`host park record ${path} ignored: ${errorMessage(error)}`);
    return null;
  }
  const parsed = parseHostParkRecord(text);
  if ("reason" in parsed) {
    warn(`host park record ${path} ignored: ${parsed.reason}`);
    return null;
  }
  return parsed.record;
}

/** Remove the record, treating an absent file as already cleared. */
async function clearRecord(
  path: string,
  remove: (path: string) => Promise<void>,
): Promise<void> {
  try {
    await remove(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/**
 * Write the park record, keeping the first-seen time of an existing valid
 * record and refreshing the disk facts. Throws on a write fault; callers
 * turn that into a warning.
 */
async function upsertRecord(
  workDir: string,
  facts: HostParkDiskFacts,
  deps: HostParkRecordDeps,
): Promise<HostParkRecord> {
  const write = deps.write ??
    ((p: string, text: string) => Deno.writeTextFile(p, text, { mode: 0o600 }));
  const existing = await readHostParkRecord(workDir, deps);
  const nowMs = (deps.now ?? Date.now)();
  const record: HostParkRecord = {
    schemaVersion: HOST_PARK_RECORD_SCHEMA_VERSION,
    category: "host_disk",
    sinceEpochMs: existing?.sinceEpochMs ?? nowMs,
    ...(facts.freeBytes !== undefined ? { freeBytes: facts.freeBytes } : {}),
    ...(facts.neededBytes !== undefined
      ? { neededBytes: facts.neededBytes }
      : {}),
    ...(facts.breakdown !== undefined ? { breakdown: facts.breakdown } : {}),
  };
  await write(recordPath(workDir), `${JSON.stringify(record)}\n`);
  return record;
}

/**
 * Record, keep or clear the park record for one finished run.
 *
 * A host-disk park writes the record, keeping the first-seen time of an
 * existing valid record. A run that is not a park at all clears it. Another
 * park category (a quota stop) leaves it unchanged. Never throws: a write or
 * remove fault is a warning, never a failed run.
 */
export async function recordHostParkOutcome(
  workDir: string,
  run: { result: "success" | "failure"; outcome?: CallbackRunOutcome },
  facts: HostParkDiskFacts,
  deps: HostParkRecordDeps = {},
): Promise<void> {
  const path = recordPath(workDir);
  const warn = deps.logWarn ?? ((m: string) => console.warn(m));
  const remove = deps.remove ?? ((p: string) => Deno.remove(p));
  try {
    if (!isParkedRun(run)) {
      await clearRecord(path, remove);
      return;
    }
    if (run.outcome?.category !== "host_disk") return;
    await upsertRecord(workDir, facts, deps);
  } catch (error) {
    warn(
      `host park record ${path} could not be updated: ${errorMessage(error)}`,
    );
  }
}

/**
 * The park, as the cycle hook should hear it, or undefined when there is none.
 *
 * `held` says the claim-time disk gates are holding this host right now: it is
 * below its floor, or the scan deferred cargo repositories for want of the
 * cargo headroom (Issue #4540). No run parks then, so no run writes a record;
 * the cycle writes one itself, keeping the first-seen time of an existing
 * record, and reports it. This also covers a record a success cleared or a
 * volume recreate deleted before the disk fell below the floor.
 *
 * Otherwise, once the disk has reached the bytes a stored park needed, the
 * park is over: the record is cleared and nothing is reported. A stored park
 * the disk has not recovered from is described. Never throws.
 */
export async function hostParkForCycle(
  workDir: string,
  facts: HostParkDiskFacts,
  deps: HostParkCycleDeps = {},
  held = false,
): Promise<HostParkCycleFact | undefined> {
  const nowMs = (deps.now ?? Date.now)();
  if (held) {
    try {
      return describeHostPark(await upsertRecord(workDir, facts, deps), nowMs);
    } catch (error) {
      (deps.logWarn ?? ((m: string) => console.warn(m)))(
        `host park record ${recordPath(workDir)} could not be updated: ${
          errorMessage(error)
        }`,
      );
      // The park is real even when it could not be stored: report it.
      return describeHostPark(
        {
          schemaVersion: 1,
          category: "host_disk",
          sinceEpochMs: nowMs,
          ...facts,
        },
        nowMs,
      );
    }
  }
  const record = await readHostParkRecord(workDir, deps);
  if (record === null) return undefined;
  if (
    record.neededBytes !== undefined && facts.freeBytes !== undefined &&
    facts.freeBytes >= record.neededBytes
  ) {
    const path = recordPath(workDir);
    const remove = deps.remove ?? ((p: string) => Deno.remove(p));
    try {
      await clearRecord(path, remove);
    } catch (error) {
      (deps.logWarn ?? ((m: string) => console.warn(m)))(
        `host park record ${path} could not be cleared: ${errorMessage(error)}`,
      );
      return undefined;
    }
    (deps.log ?? (() => {}))(
      `host disk recovered (${formatGb(facts.freeBytes)} free, needed ${
        formatGb(record.neededBytes)
      }); host park cleared`,
    );
    return undefined;
  }
  return describeHostPark(record, nowMs);
}
