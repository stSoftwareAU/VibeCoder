/**
 * Fixed words and digits derived from the guest and host evidence of a hard
 * kill (Issues #5062, #5250).
 *
 * The auto-filed hard-kill issue is public, and the killed run may have been
 * working a private repository. A later recurrence still has to tell a frozen
 * guest VM from an agent hung in a live VM, so the issue carries eight figures
 * read from the evidence record. Five are about the guest: how long the log
 * had been silent before the capture, whether the guest answered the exec
 * probe, its memory and its pressure stall figures, and its last-known memory
 * and pressure from the newest pressure line in the worker log tail (Issue
 * #4815), which an issue run logs every minute while it is in flight. That
 * last figure is there even when the guest probe did not answer, provided
 * such a line is inside the tail. One says whether the two in-run memory
 * guards logged an action, read from the same worker log tail (Issue #5638).
 * Two come from the host
 * itself, not the guest: its free disk and its memory pressure. They say
 * whether the host was short even when the guest never answered. Each figure
 * is either a fixed word or a number that a strict pattern captured. No ps,
 * meminfo or log text is ever returned.
 *
 * Every evidence string is cut to its first {@link SCAN_CHARS} characters
 * before it is matched, and every pattern is linear: no overlapping
 * quantifiers.
 *
 * Uses Australian English spelling throughout (behaviour, colour, etc.).
 */

import {
  GUEST_EXEC_NO_ANSWER_CAUSE,
  type HardKillEvidence,
  LAST_LOG_MODIFIED_AT_RE,
  NOT_COLLECTED_CAUSE,
  UNAVAILABLE_PREFIX,
} from "./hard_kill_evidence.ts";
import {
  GUEST_MEMORY_FLOOR_MARKER,
  GUEST_MEMORY_KILL_FAILED,
} from "./guest_memory_floor.ts";
import { GIB } from "./host_disk.ts";
import { LIVENESS_TICK_MARKER, RUN_PRESSURE_MARKER } from "./liveness_guard.ts";
import {
  MEMORY_GUARD_COULD_NOT,
  MEMORY_GUARD_KILL_PREFIX,
  MEMORY_GUARD_LEFT_ALONE,
} from "./memory_guard.ts";
import {
  WORKER_MEMORY_GUARD_COULD_NOT,
  WORKER_MEMORY_GUARD_FAILED,
  WORKER_MEMORY_GUARD_LEFT_ALONE,
  WORKER_MEMORY_GUARD_NO_VICTIM,
} from "./worker_memory_guard.ts";

/** Cap on each evidence string scanned (cost and ReDoS guard). */
const SCAN_CHARS = 4000;

/** The state of the guest's exec probe, as the issue words it. */
export type GuestProbeState =
  | "answered"
  | "did not answer"
  | "not collected"
  | "unavailable";

/** The note the capture adds when the last log line carries no timestamp. */
const MTIME_NOTE_RE = / \(log file modified time; [^()]{0,200}\)$/;
/** A UTC timestamp once the date and time are joined by `T`. */
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/** `MemTotal` in kB, on its own line; the digit run is bounded. */
const MEM_TOTAL_RE = /^MemTotal:[ \t]+(\d{1,12}) kB/m;
/** `MemAvailable` in kB, on its own line; the digit run is bounded. */
const MEM_AVAILABLE_RE = /^MemAvailable:[ \t]+(\d{1,12}) kB/m;
/** A pressure average: at most three integer digits, two decimals. */
const PRESSURE_NUMBER_RE = /^\d{1,3}(?:\.\d{1,2})?$/;
/** The pressure averages the issue keeps, in the order it prints them. */
const PRESSURE_KEYS = ["avg10", "avg60", "avg300"] as const;

/** The host disk field, `available=<bytes> total=<bytes>`; bounded digits. */
const HOST_DISK_RE = /^available=(\d{1,16}) total=(\d{1,16})$/;
/** The host memory field: a level, then optionally the byte figures. */
const HOST_MEMORY_RE =
  /^level=(ok|high|unknown)(?: available=(\d{1,16}) total=(\d{1,16}))?$/;

/** Cap on the liveness tick line scanned (cost and ReDoS guard). */
const TICK_LINE_CHARS = 2000;
/**
 * The markers of a pressure reading in the worker log, shared with the
 * writers: the end-of-cycle tick and the line an in-flight run logs every
 * minute (Issue #4815).
 */
const TICK_MARKERS = [LIVENESS_TICK_MARKER, RUN_PRESSURE_MARKER] as const;
/** The tick's available memory, a bounded number or `unavailable`. */
const TICK_MEM_RE = / mem_available_mib=(\d{1,9}|unavailable)(?: |$)/;
/** The tick's memory pressure token, bounded. */
const TICK_PRESSURE_MEMORY_RE = / pressure_memory=([^ ]{1,400})/;
/** The tick's CPU pressure token, bounded. */
const TICK_PRESSURE_CPU_RE = / pressure_cpu=([^ ]{1,400})/;
/** A `some` average within a collapsed pressure token. */
const TICK_SOME_RE = /^some,avg10=(\d{1,3}(?:\.\d{1,2})?),/;
/** A `full` average within a collapsed pressure token. */
const TICK_FULL_RE = /,full,avg10=(\d{1,3}(?:\.\d{1,2})?),/;
/** The worker log line's UTC timestamp prefix. */
const LOG_TIME_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})Z\]/;

/** Evidence text, cut to the scan cap. */
function scanned(text: string): string {
  return text.slice(0, SCAN_CHARS);
}

/**
 * Words an elapsed time of whole seconds as `1h 2m 3s`, dropping leading
 * zero units only: `48m 51s`, `1h 0m 3s`, `45s`, `0s`.
 */
function formatElapsed(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

/**
 * A log write and its file's modified time are milliseconds apart, so a
 * minute or more between the two silences means the guest clock and the host
 * clock disagree.
 */
const CLOCK_DISAGREEMENT_SECONDS = 60;

/**
 * How long the worker log had been silent before the capture.
 *
 * Elapsed time runs from the last log line's timestamp (the guest's clock) to
 * the capture time (the host's clock), floored to whole seconds. A timestamp
 * taken from the log file's modified time is marked as such. The evidence also
 * holds the newest worker log's modified time as the host sees it, the clock
 * the early silent-guest reap measures silence by (Issue #5161). When the two
 * silences are {@link CLOCK_DISAGREEMENT_SECONDS} or more apart, or the line's
 * timestamp is later than the capture, the host-clock figure comes first and
 * the guest's clock is named as the disagreeing one (Issue #5674). When no
 * usable line timestamp was read (the worker log was listed but unreadable or
 * empty, or its stamp is not a UTC time) and the modified time is usable, the
 * host-clock figure is given alone. Evidence without the modified time, or
 * with an unusable one (malformed or later than the capture), behaves as
 * before. Only fixed words and digits are returned, never evidence text.
 *
 * @param evidence - The evidence record
 * @returns A duration such as `48m 51s`; the two-clock wording; the host-clock
 *   figure alone, such as `28s by the log file's modified time (host clock)`,
 *   when no usable line timestamp was read; or `unknown` when neither a line
 *   timestamp nor a modified time no later than the capture is usable
 */
export function hardKillSilentFor(evidence: HardKillEvidence): string {
  const raw = scanned(evidence.lastLogTimestamp);
  const note = MTIME_NOTE_RE.exec(raw);
  const stamp = (note ? raw.slice(0, note.index) : raw).replace(" ", "T");
  const captured = Date.parse(scanned(evidence.capturedAt));
  const last = UTC_RE.test(stamp) ? Date.parse(stamp) : NaN;
  const lineKnown = !Number.isNaN(last) && !Number.isNaN(captured) &&
    last <= captured;
  if (lineKnown && note) {
    return `${
      formatElapsed(Math.floor((captured - last) / 1000))
    } (from the log file's modified time)`;
  }
  const lineSeconds = lineKnown ? Math.floor((captured - last) / 1000) : NaN;
  const hostSeconds = hostSilentSeconds(evidence, captured);
  if (lineKnown) {
    if (
      Number.isNaN(hostSeconds) ||
      Math.abs(lineSeconds - hostSeconds) < CLOCK_DISAGREEMENT_SECONDS
    ) {
      return formatElapsed(lineSeconds);
    }
    return `${formatElapsed(hostSeconds)} by ${HOST_CLOCK_WORDS}; ` +
      `the last line's own timestamp gives ${
        formatElapsed(lineSeconds)
      }, so ${CLOCKS_DISAGREED}`;
  }
  if (Number.isNaN(hostSeconds)) return "unknown";
  const later = !Number.isNaN(last) && !Number.isNaN(captured) &&
    last > captured;
  return later
    ? `${formatElapsed(hostSeconds)} by ${HOST_CLOCK_WORDS}; ` +
      `the last line's own timestamp is later than the capture, so ${CLOCKS_DISAGREED}`
    : `${formatElapsed(hostSeconds)} by ${HOST_CLOCK_WORDS}`;
}

/** Fixed words naming the host-clock figure. */
const HOST_CLOCK_WORDS = "the log file's modified time (host clock)";
/** Fixed words naming the disagreement. */
const CLOCKS_DISAGREED = "the guest's clock disagreed with the host's";

/**
 * Whole seconds from the worker log's host-side modified time to the capture,
 * or NaN when the evidence has none, it is malformed, or it is later than the
 * capture.
 */
function hostSilentSeconds(
  evidence: HardKillEvidence,
  captured: number,
): number {
  const modifiedAt = evidence.lastLogModifiedAt;
  if (modifiedAt === undefined || Number.isNaN(captured)) return NaN;
  const text = scanned(modifiedAt);
  if (!LAST_LOG_MODIFIED_AT_RE.test(text)) return NaN;
  const modified = Date.parse(text);
  if (Number.isNaN(modified) || modified > captured) return NaN;
  return Math.floor((captured - modified) / 1000);
}

/**
 * The state of the guest's exec probe, read from the `ps` field the capture
 * wrote. The cause prefixes come from `hard_kill_evidence.ts`, the same
 * constants the capture writes.
 *
 * @param evidence - The evidence record
 * @returns `did not answer` when the runtime's exec failed, `not collected`
 *   when the capture cap ended first, `unavailable` for any other failed
 *   step, and `answered` when the guest's process list was read
 */
export function hardKillGuestProbe(
  evidence: HardKillEvidence,
): GuestProbeState {
  const ps = scanned(evidence.evidence.guest.ps);
  if (ps.startsWith(`${UNAVAILABLE_PREFIX}${GUEST_EXEC_NO_ANSWER_CAUSE}`)) {
    return "did not answer";
  }
  if (ps.startsWith(`${UNAVAILABLE_PREFIX}${NOT_COLLECTED_CAUSE}`)) {
    return "not collected";
  }
  if (ps.startsWith(UNAVAILABLE_PREFIX)) return "unavailable";
  return "answered";
}

/**
 * The guest's memory total and available memory, in MB (kB divided by 1024,
 * rounded down), read from `/proc/meminfo`.
 *
 * @param evidence - The evidence record
 * @returns For example `MemTotal 4096 MB, MemAvailable 120 MB`, each figure
 *   present in that order, or `not available` when neither parses
 */
export function hardKillGuestMemory(evidence: HardKillEvidence): string {
  const text = scanned(evidence.evidence.guest.meminfo);
  const parts: string[] = [];
  const total = MEM_TOTAL_RE.exec(text);
  if (total) parts.push(`MemTotal ${mebibytes(total[1]!)} MB`);
  const available = MEM_AVAILABLE_RE.exec(text);
  if (available) parts.push(`MemAvailable ${mebibytes(available[1]!)} MB`);
  return parts.length > 0 ? parts.join(", ") : "not available";
}

/** A kilobyte count, as whole megabytes rounded down. */
function mebibytes(kilobytes: string): number {
  return Math.floor(Number(kilobytes) / 1024);
}

/**
 * The `some` and `full` pressure lines of one resource, as `<label> <kind>
 * avgN=...` segments. Only averages that are present and well formed are kept;
 * `total=` is skipped.
 */
function pressureSegments(label: string, field: string): string[] {
  const segments: string[] = [];
  for (const line of scanned(field).split("\n")) {
    const tokens = line.trim().split(/\s+/);
    const kind = tokens[0];
    if (kind !== "some" && kind !== "full") continue;
    const figures: string[] = [];
    for (const key of PRESSURE_KEYS) {
      const token = tokens.find((entry) => entry.startsWith(`${key}=`));
      const value = token?.slice(key.length + 1) ?? "";
      if (PRESSURE_NUMBER_RE.test(value)) {
        figures.push(`${key}=${value}`);
      }
    }
    if (figures.length > 0) {
      segments.push(`${label} ${kind} ${figures.join(" ")}`);
    }
  }
  return segments;
}

/**
 * The guest's CPU, memory and I/O pressure averages, read from
 * `/proc/pressure/*`.
 *
 * @param evidence - The evidence record
 * @returns For example `cpu some avg10=0.00 avg60=0.00 avg300=0.00; memory
 *   some avg10=99.00`, or `not available` when no line parses
 */
export function hardKillGuestPressure(evidence: HardKillEvidence): string {
  const guest = evidence.evidence.guest;
  const segments = [
    ...pressureSegments("cpu", guest.pressureCpu),
    ...pressureSegments("memory", guest.pressureMemory),
    ...pressureSegments("io", guest.pressureIo),
  ];
  return segments.length > 0 ? segments.join("; ") : "not available";
}

/**
 * The guest's last-known memory and pressure, read from the newest
 * `[liveness] run-pressure` or `[liveness] tick=` line in the worker log tail
 * (Issue #4815). An issue run logs the first every minute while it is in
 * flight; the second is the end-of-cycle tick. The reading survives a guest
 * that no longer answers the exec probe.
 *
 * @param evidence - The evidence record
 * @returns For example `MemAvailable 120 MiB, memory some avg10=45.00 (logged
 *   2026-11-04 21:17:02Z)`, `no readable figures` when the tick parses to
 *   nothing, or `not in the log tail` when no tick is in the tail
 */
export function hardKillLastLivenessTick(evidence: HardKillEvidence): string {
  const lines = evidence.evidence.workerLogTail.split("\n");
  let tick: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (TICK_MARKERS.some((marker) => line.includes(marker))) {
      tick = line.slice(0, TICK_LINE_CHARS);
      break;
    }
  }
  if (tick === undefined) return "not in the log tail";
  const figures: string[] = [];
  const mem = TICK_MEM_RE.exec(tick)?.[1];
  if (mem !== undefined) {
    figures.push(
      mem === "unavailable"
        ? "MemAvailable unavailable"
        : `MemAvailable ${mem} MiB`,
    );
  }
  const memory = TICK_PRESSURE_MEMORY_RE.exec(tick)?.[1];
  if (memory !== undefined) {
    const some = TICK_SOME_RE.exec(memory)?.[1];
    if (some !== undefined) figures.push(`memory some avg10=${some}`);
    const full = TICK_FULL_RE.exec(memory)?.[1];
    if (full !== undefined) figures.push(`memory full avg10=${full}`);
  }
  const cpu = TICK_PRESSURE_CPU_RE.exec(tick)?.[1];
  if (cpu !== undefined) {
    const some = TICK_SOME_RE.exec(cpu)?.[1];
    if (some !== undefined) figures.push(`cpu some avg10=${some}`);
  }
  const body = figures.length > 0 ? figures.join(", ") : "no readable figures";
  const logged = LOG_TIME_RE.exec(tick)?.[1];
  return logged === undefined ? body : `${body} (logged ${logged}Z)`;
}

/**
 * A worker log line's head: timestamp and a warning or error level, as the
 * logger writes them. The in-run memory guards (per-run, Issue #5529, and worker-wide,
 * Issue #5634) log at these levels only.
 */
const GUARD_LINE_RE =
  /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})Z\] (?:WARNING|ERROR): /;
/**
 * The optional slot tag the logger puts before the message: an issue slot's
 * `[sN owner/repo#N]`, or a PR-feedback pass's `[pr owner/repo#N]` (Issue
 * #6090).
 */
const SLOT_TAG_RE = /^\[(?:[a-z]\d{1,3}|pr)(?: [^\]\n]{1,200})?\] /;

/**
 * Whether the in-run memory guards (the per-run guard, Issue #5529, and the
 * worker-wide guard, Issue #5634) logged an action, read from the worker log
 * tail (Issue #5638). The worker-wide guard's no-victim line counts as "could
 * not act": it saw low memory and killed nothing. A marker counts only where the logger writes the
 * message: straight after the level, or after one slot tag (an issue slot's
 * `[sN …]` or a PR-feedback pass's `[pr …]`). A marker quoted
 * mid-message or inside an agent-progress line does not count.
 *
 * @param evidence - The evidence record
 * @returns Fixed words and the newest log time of each kind seen, for example
 *   `guest memory floor stopped the agent (logged 2026-11-26 00:34:34Z)`, or
 *   `none logged in the log tail`
 */
export function hardKillMemoryGuards(evidence: HardKillEvidence): string {
  let floor: string | undefined;
  let kill: string | undefined;
  let couldNot: string | undefined;
  for (const raw of evidence.evidence.workerLogTail.split("\n")) {
    const line = raw.slice(0, TICK_LINE_CHARS);
    const head = GUARD_LINE_RE.exec(line);
    if (!head) continue;
    let rest = line.slice(head[0].length);
    const slot = SLOT_TAG_RE.exec(rest);
    if (slot) rest = rest.slice(slot[0].length);
    const logged = head[1]!;
    if (rest.startsWith(GUEST_MEMORY_FLOOR_MARKER)) floor = logged;
    else if (rest.startsWith(MEMORY_GUARD_KILL_PREFIX)) kill = logged;
    else if (
      rest.startsWith(MEMORY_GUARD_COULD_NOT) ||
      rest.startsWith(MEMORY_GUARD_LEFT_ALONE) ||
      rest.startsWith(GUEST_MEMORY_KILL_FAILED) ||
      rest.startsWith(WORKER_MEMORY_GUARD_COULD_NOT) ||
      rest.startsWith(WORKER_MEMORY_GUARD_LEFT_ALONE) ||
      rest.startsWith(WORKER_MEMORY_GUARD_FAILED) ||
      rest.startsWith(WORKER_MEMORY_GUARD_NO_VICTIM)
    ) couldNot = logged;
  }
  const parts: string[] = [];
  if (floor) {
    parts.push(`guest memory floor stopped the agent (logged ${floor}Z)`);
  }
  if (kill) parts.push(`early-OOM guard killed a process (logged ${kill}Z)`);
  if (couldNot) {
    parts.push(`a memory guard could not act (logged ${couldNot}Z)`);
  }
  return parts.length > 0 ? parts.join("; ") : "none logged in the log tail";
}

/**
 * Bytes as GiB to one decimal. Unlike `formatMemoryBytes`, which switches to
 * MiB below 1 GiB, the public issue keeps one fixed GiB shape for both host
 * figures.
 */
function gib(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

/**
 * The host's free disk, read on the host from the filesystem holding the
 * evidence directory.
 *
 * @param evidence - The evidence record
 * @returns For example `3.2 GiB free of 460.0 GiB (0% free)`, or
 *   `not available` when the field is not a well-formed reading
 */
export function hardKillHostDisk(evidence: HardKillEvidence): string {
  const match = HOST_DISK_RE.exec(scanned(evidence.evidence.hostState.disk));
  if (!match) return "not available";
  const available = Number(match[1]);
  const total = Number(match[2]);
  if (!(total > 0) || available > total) return "not available";
  const percent = Math.floor(available * 100 / total);
  return `${gib(available)} GiB free of ${gib(total)} GiB (${percent}% free)`;
}

/**
 * The host's memory pressure, read on the host.
 *
 * @param evidence - The evidence record
 * @returns For example `pressure high, 0.8 GiB available of 16.0 GiB`,
 *   `pressure ok`, or `not available` when the level is unknown or the field
 *   is not well formed
 */
export function hardKillHostMemory(evidence: HardKillEvidence): string {
  const match = HOST_MEMORY_RE.exec(
    scanned(evidence.evidence.hostState.memory),
  );
  if (!match || match[1] === "unknown") return "not available";
  const level = match[1]!;
  if (match[2] === undefined || match[3] === undefined) {
    return `pressure ${level}`;
  }
  const available = Number(match[2]);
  const total = Number(match[3]);
  if (!(total > 0) || available > total) return "not available";
  return `pressure ${level}, ${gib(available)} GiB available of ${
    gib(total)
  } GiB`;
}
