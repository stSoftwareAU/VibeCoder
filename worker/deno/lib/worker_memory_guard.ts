/**
 * Worker-wide early-OOM guard (Issue #5634).
 *
 * The guest wedged during an agent turn with 208 MiB available two minutes
 * before it went silent. The per-run guard (Issue #5529, `memory_guard.ts`,
 * driven from the agent runner) only kills processes inside ONE agent run's
 * own tree, so memory held by anything else the worker starts (another lane's
 * quality gate run through sudo, merge fast checks, milestone gates) was never
 * acted on.
 *
 * This guard runs for the worker's whole life. Every {@link
 * WORKER_MEMORY_GUARD_POLL_MS} it reads available memory; below the same floor
 * as the per-run guard it SIGKILLs the largest process (at least 256 MiB) in
 * the worker's own process tree. An agent CLI itself and the worker are never
 * chosen, but processes inside an agent's tree can be. When the memory is
 * spread over many processes that are each under 256 MiB (parallel test or
 * compiler children of a quality gate) but together reach it, the spread
 * fallback kills the largest of them anyway, again on every tick while memory
 * stays low (Issue #5653). Each tick also remembers, by pid and start time, the
 * processes it sees in the tree, so one that later leaves it (a timed-out
 * command's own children are re-parented to PID 1) may still be killed
 * (Issue #6225). When nothing can be killed, the once-per-low-spell line names
 * the tree's total and the largest process outside it, so the log tail shows
 * where the memory is. The kill goes through {@link killMemoryGuardVictim}, so
 * it is sent only to a pid proven to be the process chosen, and in the worker's
 * tree or from a remembered process. A tick never throws, and a failed probe
 * never kills (fail safe).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { listActiveAgentRuns, readAgentProcessTable } from "./claude_runner.ts";
import {
  agentTreeMembership,
  formatBytesShort,
  parseProcessTable,
} from "./kill_diagnostics.ts";
import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import {
  SpawnFreeProcessTools,
  type StartedProcess,
} from "./spawn_free_process_tools.ts";
import { asUntrustedUser } from "./untrusted_command_env.ts";
import {
  formatMemoryGuardKill,
  formatMemoryGuardProcess,
  isBelowMemoryGuardFloor,
  killMemoryGuardVictim,
  MEMORY_GUARD_MIN_VICTIM_RSS_KB,
  memoryGuardFloorBytes,
  selectMemoryGuardVictim,
  summariseMemoryGuardTree,
} from "./memory_guard.ts";
import {
  type MemoryPressureReading,
  probeHostMemoryPressure,
} from "./memory_pressure.ts";
import {
  captureProcessIdentity,
  getStartTime,
  type ProcessIdentity,
} from "./pid_guard.ts";

/** How often the worker-wide guard reads available memory, in milliseconds. */
export const WORKER_MEMORY_GUARD_POLL_MS = 5_000;

/** Opens the line for a failed process-table read or a failed kill. */
export const WORKER_MEMORY_GUARD_COULD_NOT = "Worker memory guard could not";
/** Opens the line for a victim the worker-wide guard declined to signal. */
export const WORKER_MEMORY_GUARD_LEFT_ALONE = "Worker memory guard left pid=";
/** Opens the line for a tick that threw. */
export const WORKER_MEMORY_GUARD_FAILED = "Worker memory guard failed:";
/** Opens the once-per-low-spell line when no process in the tree qualified. */
export const WORKER_MEMORY_GUARD_NO_VICTIM =
  "Worker memory guard found no process to kill:";

/** Injectable seams for {@link WorkerMemoryGuard}. */
export interface WorkerMemoryGuardDeps {
  /** Reads the guest's memory. A throw means "no reading": nothing is killed. */
  probe: () => Promise<MemoryPressureReading>;
  /** The process table, in the columns of `ps -eo pid,ppid,rss,etime,args`. */
  runPs: () => Promise<string>;
  /**
   * Every process with its start token, read each tick (Issue #6225).
   * Undefined when it cannot be read without starting a command.
   */
  listStartTimes: () => Promise<readonly StartedProcess[] | undefined>;
  /** The SIGKILL itself. May throw; the guard logs the failure. */
  kill: (pid: number) => void | Promise<void>;
  /** Where the guard's lines go. */
  log: (message: string) => void;
  /** Pids of the live agent CLIs, which are never chosen. */
  activeAgentPids: () => readonly number[];
  /** A process's start token; defaults to the real reader. */
  readStartTime?: (pid: number) => Promise<string>;
  /** The worker's own pid, the root of the tree. Defaults to `Deno.pid`. */
  workerPid?: number;
  /** Releases what the seams hold, when the guard stops. */
  close?: () => Promise<void>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The worker-wide memory guard. Drive it with {@link startWorkerMemoryGuard}. */
export class WorkerMemoryGuard {
  readonly #deps: WorkerMemoryGuardDeps;
  readonly #workerPid: number;
  #running = false;
  #noVictimLogged = false;
  #identity: ProcessIdentity | null = null;
  /** Start token of each process seen in the tree, by pid (Issue #6225). */
  readonly #seen = new Map<number, string>();

  constructor(deps: WorkerMemoryGuardDeps) {
    this.#deps = deps;
    this.#workerPid = deps.workerPid ?? Deno.pid;
  }

  /** One check. Single-flight, and never throws. */
  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.#check();
    } catch (err) {
      try {
        this.#deps.log(
          `${WORKER_MEMORY_GUARD_FAILED} ${errorMessage(err)} (Issue #5634)`,
        );
      } catch {
        // Logging must not break the guard either.
      }
    } finally {
      this.#running = false;
    }
  }

  /**
   * Update the remembered processes from a fresh listing and return those it
   * proves are ours. Without a listing nothing is proven, but the memory is
   * kept for a later tick.
   */
  async #refreshSeen(): Promise<ProcessIdentity[]> {
    let listed: readonly StartedProcess[] | undefined;
    try {
      listed = await this.#deps.listStartTimes();
    } catch (err) {
      // No listing: the guard acts on the live tree alone.
      this.#deps.log(
        `${WORKER_MEMORY_GUARD_FAILED} ${errorMessage(err)} (Issue #6225)`,
      );
      return [];
    }
    if (listed === undefined) return [];
    const kept = listed
      .filter((p) => this.#seen.get(p.pid) === p.startedAt)
      .map((p) => p.pid);
    const ours = agentTreeMembership(listed, this.#workerPid, kept);
    const proven = listed.filter((p) => p.pid !== this.#workerPid && ours(p));
    this.#seen.clear();
    for (const p of proven) this.#seen.set(p.pid, p.startedAt);
    return proven.map(({ pid, startedAt }) => ({ pid, startedAt }));
  }

  async #check(): Promise<void> {
    const deps = this.#deps;
    let reading: MemoryPressureReading;
    try {
      reading = await deps.probe();
    } catch {
      return;
    }
    const escaped = await this.#refreshSeen();
    if (!isBelowMemoryGuardFloor(reading)) {
      this.#noVictimLogged = false;
      return;
    }
    let psText: string;
    try {
      psText = await deps.runPs();
    } catch (err) {
      deps.log(
        `${WORKER_MEMORY_GUARD_COULD_NOT} read the process table: ${
          errorMessage(err)
        } (Issue #5634)`,
      );
      return;
    }
    const workerPid = this.#workerPid;
    const rows = parseProcessTable(psText);
    const excludePids = deps.activeAgentPids();
    const victim = selectMemoryGuardVictim({
      reading,
      rows,
      agentPid: workerPid,
      selfPid: workerPid,
      excludePids,
      escaped,
      spreadFallback: true,
    });
    const floorBytes = memoryGuardFloorBytes(reading.totalBytes ?? 0);
    if (victim === undefined) {
      if (this.#noVictimLogged) return;
      this.#noVictimLogged = true;
      const available = formatBytesShort(reading.availableBytes ?? 0);
      const total = formatBytesShort(reading.totalBytes ?? 0);
      const { totalRssKb, largestOutside, escapedCount } =
        summariseMemoryGuardTree({
          rows,
          agentPid: workerPid,
          selfPid: workerPid,
          excludePids,
          escaped,
        });
      const tree = escapedCount === 0
        ? "the worker's own tree"
        : `the worker's own tree, with ${escapedCount} ` +
          `${escapedCount === 1 ? "process" : "processes"} that left it,`;
      const outside = largestOutside === undefined
        ? "no process runs outside that tree"
        : `the largest process outside that tree is ${
          formatMemoryGuardProcess(largestOutside)
        }`;
      deps.log(
        `${WORKER_MEMORY_GUARD_NO_VICTIM} guest memory critically low ` +
          `(${available} of ${total} available, floor ` +
          `${formatBytesShort(floorBytes)}), and ${tree} holds ` +
          `only ${formatBytesShort(totalRssKb * 1024)} in processes it may ` +
          `kill, under ${MEMORY_GUARD_MIN_VICTIM_RSS_KB / 1024} MiB; ` +
          `${outside} (Issue #5653)`,
      );
      return;
    }
    const readStartTime = deps.readStartTime ?? getStartTime;
    // Only a proven identity is kept: a failed first capture is retried on
    // the next tick rather than refusing every later kill.
    if (this.#identity === null) {
      this.#identity = await captureProcessIdentity(workerPid, readStartTime);
    }
    try {
      const outcome = await killMemoryGuardVictim({
        victim,
        agentPid: workerPid,
        agentIdentity: this.#identity,
        escaped,
      }, { runPs: deps.runPs, kill: deps.kill, readStartTime });
      if (outcome.killed) {
        deps.log(formatMemoryGuardKill({
          reading,
          victim,
          floorBytes,
          scope: "worker",
        }));
      } else {
        deps.log(
          `${WORKER_MEMORY_GUARD_LEFT_ALONE}${victim.pid} alone: ${outcome.reason} ` +
            `(Issue #5634)`,
        );
      }
    } catch (err) {
      deps.log(
        `${WORKER_MEMORY_GUARD_COULD_NOT} kill pid=${victim.pid}: ${
          errorMessage(err)
        } (Issue #5634)`,
      );
    }
  }
}

/**
 * Start the guard on a timer. The timer is unref'd so it never holds the
 * process open. Returns a function that stops it.
 */
export function startWorkerMemoryGuard(
  deps: WorkerMemoryGuardDeps,
  intervalMs: number = WORKER_MEMORY_GUARD_POLL_MS,
): () => void {
  const guard = new WorkerMemoryGuard(deps);
  const id = setInterval(() => void guard.tick(), intervalMs);
  Deno.unrefTimer(id);
  return () => {
    clearInterval(id);
    deps.close?.().catch((err) =>
      deps.log(`${WORKER_MEMORY_GUARD_FAILED} ${errorMessage(err)}`)
    );
  };
}

/** Seams for {@link productionWorkerMemoryGuardDeps}; the defaults are real. */
export interface ProductionWorkerMemoryGuardOptions {
  probe?: () => Promise<MemoryPressureReading>;
  tools?: SpawnFreeProcessTools;
}

/**
 * The production wiring for {@link startWorkerMemoryGuard}. Its helpers are
 * started by a reading above the floor, never by one below it, because a full
 * guest cannot start them (Issues #6103, #6174).
 */
export function productionWorkerMemoryGuardDeps(
  log: (message: string) => void,
  options: ProductionWorkerMemoryGuardOptions = {},
): WorkerMemoryGuardDeps {
  const probe = options.probe ?? (() => probeHostMemoryPressure({}));
  const tools = options.tools ?? new SpawnFreeProcessTools({
    log,
    fallback: {
      listProcesses: () => readAgentProcessTable(),
      readStartTime: getStartTime,
      killAsAgent: (pid) => killWorkerTreeProcess(pid),
    },
  });
  return {
    probe: async () => {
      const reading = await probe();
      if (!isBelowMemoryGuardFloor(reading)) tools.ensureStarted();
      return reading;
    },
    runPs: () => tools.listProcesses(),
    listStartTimes: () => tools.listStartTimes(),
    readStartTime: (pid) => tools.readStartTime(pid),
    kill: (pid) => tools.kill(pid),
    close: () => tools.close(),
    log,
    activeAgentPids: () => listActiveAgentRuns().map((r) => r.pid),
  };
}

/** Bound on the `sudo ... kill` fallback, in milliseconds. */
const SUDO_KILL_TIMEOUT_MS = 5_000;

/** Injectable seams for {@link killWorkerTreeProcess}. */
export interface KillWorkerTreeProcessDeps {
  /** The direct SIGKILL. Defaults to `Deno.kill(pid, "SIGKILL")`. */
  signal?: (pid: number) => void;
  /** Runs an argv and reports its exit code and stderr. Defaults to the bounded command runner. */
  run?: (argv: string[]) => Promise<{ code: number; stderr: string }>;
}

async function runBounded(
  argv: string[],
): Promise<{ code: number; stderr: string }> {
  const [executable, ...args] = argv;
  const out = await commandOutputWithTimeout(executable!, {
    args,
    stdin: "null",
    stdout: "null",
    stderr: "piped",
    timeoutMs: SUDO_KILL_TIMEOUT_MS,
  });
  return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
}

/**
 * SIGKILL a process in the worker's tree (Issue #5634). The worker runs as
 * `vibe`, but quality gates run as the separate `agent` account, which `vibe`
 * cannot signal directly (EPERM). On `PermissionDenied` the kill is retried
 * as `sudo -n -u agent -- kill -s KILL <pid>`; any other error rethrows.
 */
export async function killWorkerTreeProcess(
  pid: number,
  deps: KillWorkerTreeProcessDeps = {},
): Promise<void> {
  const signal = deps.signal ?? ((p: number) => Deno.kill(p, "SIGKILL"));
  const run = deps.run ?? runBounded;
  try {
    signal(pid);
    return;
  } catch (err) {
    if (!(err instanceof Deno.errors.PermissionDenied)) throw err;
  }
  const result = await run(
    asUntrustedUser(["kill", "-s", "KILL", String(pid)], { enabled: true }),
  );
  if (result.code !== 0) {
    const cause = result.stderr.split("\n")[0]?.trim() ?? "";
    throw new Error(
      `sudo -n -u agent -- kill exited ${result.code}: ${cause}`,
    );
  }
}
