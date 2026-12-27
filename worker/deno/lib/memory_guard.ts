/**
 * In-guest early-OOM guard for the agent run (Issue #5529).
 *
 * The container guest has no swap, and the kernel does not OOM-kill before
 * it thrashes. A heavy build in one agent run's tree (six `/usr/bin/ld`
 * linkers at about 1.9 GiB each in a 15.7 GiB guest) drove available memory
 * from 1.1 GiB to 168 MiB in ten seconds. The guest then stopped answering
 * `container exec`, and the launcher reaped every lane. The guard acts before
 * that point: when available memory is below a floor, it SIGKILLs the largest
 * process in the agent run's own tree, so the agent's work fails alone and the
 * guest survives.
 *
 * The floor and the victim choice are pure. {@link killMemoryGuardVictim}
 * sends the one signal, and only to a pid it can prove is still the process it
 * chose and still in the agent run's tree, or descended from a process
 * fingerprinted while it was in it (Issue #6225) (CODING-STANDARDS.md, "Never
 * signal a pid you cannot prove is still yours"). The runner's memory watch
 * (`claude_runner.ts`) owns the probe, the process table and the log lines. A
 * reading that carries no byte counts (the darwin pressure level, or an
 * unknown reading) never triggers the guard.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  agentTreeMembership,
  formatBytesShort,
  parseProcessTable,
  type ProcessRow,
} from "./kill_diagnostics.ts";
import type { MemoryPressureReading } from "./memory_pressure.ts";
import {
  captureProcessIdentity,
  getStartTime,
  isSameProcess,
  type ProcessIdentity,
} from "./pid_guard.ts";

/** The floor as a share of total guest memory. */
export const MEMORY_GUARD_FLOOR_FRACTION = 0.03;

/** The floor never drops below this, so a small guest still has headroom. */
export const MEMORY_GUARD_FLOOR_MIN_BYTES = 256 * 1024 * 1024;

/**
 * The smallest process the guard will kill. A tree whose largest member is
 * smaller than this is not what is wedging the guest, so the per-run guard
 * kills nothing. The worker-wide guard's spread fallback (Issue #5653) applies
 * this floor to the tree's total instead: many children each under it can
 * still wedge the guest together.
 */
export const MEMORY_GUARD_MIN_VICTIM_RSS_KB = 256 * 1024;

/** The command cut for the kill line, in characters (ellipsis included). */
const KILL_LINE_COMMAND_CHARS = 90;

/** The guard's floor for a guest of `totalBytes`: 3%, but never under 256 MiB. */
export function memoryGuardFloorBytes(totalBytes: number): number {
  return Math.max(
    MEMORY_GUARD_FLOOR_FRACTION * totalBytes,
    MEMORY_GUARD_FLOOR_MIN_BYTES,
  );
}

/**
 * Whether a reading is below the guard's floor. Only a reading with numeric
 * `totalBytes` and `availableBytes` can be below it; anything else (darwin,
 * unknown) is not.
 */
export function isBelowMemoryGuardFloor(
  reading: MemoryPressureReading,
): boolean {
  const { totalBytes, availableBytes } = reading;
  if (typeof totalBytes !== "number" || typeof availableBytes !== "number") {
    return false;
  }
  if (!Number.isFinite(totalBytes) || !Number.isFinite(availableBytes)) {
    return false;
  }
  return availableBytes < memoryGuardFloorBytes(totalBytes);
}

/** Inputs for {@link selectMemoryGuardVictim}. */
export interface MemoryGuardVictimOptions {
  reading: MemoryPressureReading;
  /** The `ps` table, parsed. */
  rows: readonly ProcessRow[];
  /** The agent run's pid. It is never chosen, only its descendants are. */
  agentPid: number;
  /** The worker's own pid, never chosen. Defaults to `Deno.pid`. */
  selfPid?: number;
  /**
   * Further pids that are never chosen (Issue #5634). The worker-wide guard
   * passes the live agent CLI pids, so it never kills an agent itself. Default
   * empty.
   */
  excludePids?: readonly number[];
  /**
   * Processes fingerprinted while in the tree (Issue #6225). They, and anything
   * whose live parent chain reaches one, are eligible as if still in it. The
   * worker-wide guard passes them; the per-run guard does not.
   */
  escaped?: readonly ProcessIdentity[];
  /**
   * When no single eligible process reaches {@link MEMORY_GUARD_MIN_VICTIM_RSS_KB}
   * but the eligible processes together reach it, choose the largest eligible
   * process anyway (Issue #5653). The worker-wide guard sets it; the per-run
   * guard does not, because its agent run's own guest memory floor (Issue
   * #4815) stops the whole agent first. Default false.
   */
  spreadFallback?: boolean;
}

/** What {@link summariseMemoryGuardTree} found in a process table. */
export interface MemoryGuardTreeSummary {
  /** The largest-RSS eligible row (the first wins a tie), if any. */
  largest: ProcessRow | undefined;
  /** The summed RSS of every eligible row, in KB. */
  totalRssKb: number;
  /** The largest-RSS row outside the tree, never the agent or the worker. */
  largestOutside: ProcessRow | undefined;
  /** How many eligible rows are no longer in the live tree (Issue #6225). */
  escapedCount: number;
}

/**
 * Sum up the guard's tree (Issue #5653). A row is eligible when its live
 * parent chain reaches `agentPid` or an `escaped` process (Issue #6225), and it
 * is not the agent, not `selfPid` (default `Deno.pid`) and not in
 * `excludePids`, whatever its size.
 */
export function summariseMemoryGuardTree(options: {
  rows: readonly ProcessRow[];
  agentPid: number;
  selfPid?: number;
  excludePids?: readonly number[];
  escaped?: readonly ProcessIdentity[];
}): MemoryGuardTreeSummary {
  const selfPid = options.selfPid ?? Deno.pid;
  const excluded = new Set(options.excludePids ?? []);
  const inLiveTree = agentTreeMembership(options.rows, options.agentPid, []);
  const inTree = agentTreeMembership(
    options.rows,
    options.agentPid,
    (options.escaped ?? []).map((e) => e.pid),
  );
  let escapedCount = 0;
  let largest: ProcessRow | undefined;
  let largestOutside: ProcessRow | undefined;
  let totalRssKb = 0;
  for (const row of options.rows) {
    if (row.pid === options.agentPid || row.pid === selfPid) continue;
    if (inTree(row)) {
      if (excluded.has(row.pid)) continue;
      totalRssKb += row.rssKb;
      if (!inLiveTree(row)) escapedCount++;
      if (largest === undefined || row.rssKb > largest.rssKb) largest = row;
    } else if (
      largestOutside === undefined || row.rssKb > largestOutside.rssKb
    ) {
      largestOutside = row;
    }
  }
  return { largest, totalRssKb, largestOutside, escapedCount };
}

/**
 * The process the guard kills, or undefined when there is nothing to kill.
 *
 * Undefined unless the reading is below the floor. Otherwise it is the
 * largest-RSS row whose live parent chain in `rows` reaches the agent or an
 * `escaped` process, is not the agent itself, is not the worker, is not in
 * `excludePids`, and is at least {@link MEMORY_GUARD_MIN_VICTIM_RSS_KB}. With
 * `spreadFallback`, when no such row reaches that size but the eligible rows
 * together do, the largest eligible row is chosen anyway (Issue #5653).
 *
 * The descendant snapshot (Issue #4382) is deliberately not used here. It holds
 * bare pids, and one with no live chain to the agent may have been reaped and
 * reissued to a stranger since. An `escaped` entry carries a start time too,
 * which {@link killMemoryGuardVictim} re-verifies: that is proof (Issue #6225).
 */
export function selectMemoryGuardVictim(
  options: MemoryGuardVictimOptions,
): ProcessRow | undefined {
  if (!isBelowMemoryGuardFloor(options.reading)) return undefined;
  const { largest, totalRssKb } = summariseMemoryGuardTree(options);
  if (largest === undefined) return undefined;
  if (largest.rssKb >= MEMORY_GUARD_MIN_VICTIM_RSS_KB) return largest;
  if (
    options.spreadFallback === true &&
    totalRssKb >= MEMORY_GUARD_MIN_VICTIM_RSS_KB
  ) {
    return largest;
  }
  return undefined;
}

/** Opens the line {@link formatMemoryGuardKill} builds. */
export const MEMORY_GUARD_KILL_PREFIX = "Guest memory critically low (";
/** Opens the log line for a guard that could not read or kill. */
export const MEMORY_GUARD_COULD_NOT = "Memory guard could not";
/** Opens the log line for a victim the guard declined to signal. */
export const MEMORY_GUARD_LEFT_ALONE = "Memory guard left pid=";

/** Inputs for {@link formatMemoryGuardKill}. */
export interface MemoryGuardKillOptions {
  reading: MemoryPressureReading;
  /** The process the guard killed. */
  victim: ProcessRow;
  /** The floor the reading fell below, in bytes. */
  floorBytes: number;
  /**
   * Whose tree the victim was in: `"agent-run"` (default, Issue #5529) or
   * `"worker"` (the worker-wide guard, Issue #5634).
   */
  scope?: "agent-run" | "worker";
}

/**
 * A process as the guard's lines name it: `pid=<pid> rss=<MiB> MiB <command>`,
 * the command cut to {@link KILL_LINE_COMMAND_CHARS} characters, ellipsis
 * included.
 */
export function formatMemoryGuardProcess(row: ProcessRow): string {
  const command = row.command.length > KILL_LINE_COMMAND_CHARS
    ? `${row.command.slice(0, KILL_LINE_COMMAND_CHARS - 1)}…`
    : row.command;
  return `pid=${row.pid} rss=${Math.round(row.rssKb / 1024)} MiB ${command}`;
}

/**
 * The one-line evidence for a guard kill (Issue #5529). The command is already
 * redacted by `parseProcessTable`; it is cut here to
 * {@link KILL_LINE_COMMAND_CHARS} characters, ellipsis included.
 */
export function formatMemoryGuardKill(options: MemoryGuardKillOptions): string {
  const { reading, victim, floorBytes } = options;
  const available = reading.availableBytes === undefined
    ? "unknown"
    : formatBytesShort(reading.availableBytes);
  const total = reading.totalBytes === undefined
    ? "unknown"
    : formatBytesShort(reading.totalBytes);
  const head =
    `${MEMORY_GUARD_KILL_PREFIX}${available} of ${total} available, ` +
    `floor ${formatBytesShort(floorBytes)}) — killed ` +
    formatMemoryGuardProcess(victim);
  if (options.scope === "worker") {
    return `${head}, the largest process the worker started, so the guest ` +
      `does not wedge (Issue #5634)`;
  }
  return `${head}, the largest process in this agent run's tree, so the ` +
    `guest does not wedge (Issue #5529)`;
}

/** Injectable seams for {@link killMemoryGuardVictim}. */
export interface MemoryGuardKillDeps {
  /** A process's start token; "" when the pid holds nothing identifiable. */
  readStartTime?: (pid: number) => Promise<string>;
  /** `ps -eo pid,ppid,rss,etime,args`, re-read to prove tree membership. */
  runPs: () => Promise<string>;
  /**
   * The SIGKILL itself, awaited when it returns a promise (Issue #5634: a
   * process of another account is signalled through `sudo`). May throw or
   * reject; the caller logs the failure.
   */
  kill: (pid: number) => void | Promise<void>;
}

/** Inputs for {@link killMemoryGuardVictim}. */
export interface KillMemoryGuardVictimOptions {
  /** The process {@link selectMemoryGuardVictim} chose. */
  victim: ProcessRow;
  /** The agent run's pid, the root of the tree (but see `escaped`). */
  agentPid: number;
  /**
   * The agent's fingerprint, taken at spawn. `null` (it could not be taken)
   * means the tree's root is unproven, so nothing is signalled.
   */
  agentIdentity: ProcessIdentity | null;
  /** Processes fingerprinted while in the tree (Issue #6225). */
  escaped?: readonly ProcessIdentity[];
}

/** What {@link killMemoryGuardVictim} did. */
export type MemoryGuardKillOutcome =
  | { killed: true }
  | { killed: false; reason: string };

/**
 * The remembered identity `row` came from: the highest one on its live parent
 * chain (at most 32 hops, `row` included).
 */
function rememberedOrigin(
  row: ProcessRow,
  rows: readonly ProcessRow[],
  escaped: readonly ProcessIdentity[],
): ProcessIdentity | undefined {
  const remembered = new Map(escaped.map((e) => [e.pid, e]));
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  let origin: ProcessIdentity | undefined;
  let cursor: ProcessRow | undefined = row;
  for (let hops = 0; cursor && hops < 32; hops++) {
    origin = remembered.get(cursor.pid) ?? origin;
    cursor = byPid.get(cursor.ppid);
  }
  return origin;
}

/**
 * SIGKILL the chosen victim, but only when it is provably still the process
 * that was chosen and still in the agent run's tree (Issue #5529).
 *
 * The order is what makes the proof hold. The victim is fingerprinted first,
 * then the process table is re-read and its live parent chain must reach the
 * agent, then the agent and the victim are both re-verified against their
 * fingerprints immediately before the signal. A victim whose start time is
 * unchanged across that span is the same process the re-read placed in the
 * tree, and an agent whose start time still matches its spawn fingerprint is
 * still our child. Anything unproven is left alone, never signalled.
 *
 * A victim no longer in the live tree (Issue #6225) must be, or descend from,
 * an `escaped` process, whose start time is verified in place of the agent's.
 *
 * A `runPs` or `kill` that throws or rejects propagates, so the caller can log it.
 */
export async function killMemoryGuardVictim(
  options: KillMemoryGuardVictimOptions,
  deps: MemoryGuardKillDeps,
): Promise<MemoryGuardKillOutcome> {
  const { victim, agentPid, agentIdentity } = options;
  const readStartTime = deps.readStartTime ?? getStartTime;
  if (agentIdentity === null) {
    return {
      killed: false,
      reason: "the root of the tree could not be fingerprinted",
    };
  }
  const identity = await captureProcessIdentity(victim.pid, readStartTime);
  if (identity === null) {
    return { killed: false, reason: "it no longer holds a process" };
  }
  const rows = parseProcessTable(await deps.runPs());
  const inTree = agentTreeMembership(rows, agentPid, []);
  const row = rows.find((r) => r.pid === victim.pid);
  const unplaced: MemoryGuardKillOutcome = {
    killed: false,
    reason: "the re-read process table does not place it in the tree",
  };
  if (row === undefined || row.pid === agentPid) return unplaced;
  let anchor = agentIdentity;
  let anchorLost = "the root pid no longer holds the process it held";
  if (!inTree(row)) {
    const origin = rememberedOrigin(row, rows, options.escaped ?? []);
    if (origin === undefined) return unplaced;
    anchor = origin;
    anchorLost = "the process it came from no longer holds the pid it held";
  }
  if (!(await isSameProcess(anchor, readStartTime))) {
    return { killed: false, reason: anchorLost };
  }
  if (!(await isSameProcess(identity, readStartTime))) {
    return {
      killed: false,
      reason: "the pid changed hands between selection and the kill",
    };
  }
  await deps.kill(victim.pid);
  return { killed: true };
}
