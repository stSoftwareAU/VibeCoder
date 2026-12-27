/**
 * Process listing, start times and SIGKILL that start no process
 * (Issues #6103, #6174).
 *
 * The worker-wide memory guard acts when the guest is nearly out of memory. It
 * used to run `ps`, `cat /proc/<pid>/stat` and, for the `agent` account,
 * `sudo ... kill` on every action. A full guest cannot start those in time, so
 * the guard found a process to kill and could not kill it, as the per-agent
 * floor did before Issue #5638. These tools use helpers started while memory
 * is plentiful ({@link startBashLineHelper}).
 *
 * The listing reads only `/proc/<pid>/stat`. `/proc/<pid>/cmdline` needs a lock
 * a process short of memory can hold for minutes, so reading it could stall the
 * guard on the very process it must kill. A row therefore carries the
 * process's name, not its arguments.
 *
 * A tool that replaces a command falls back to it when its helper is missing or
 * fails; {@link SpawnFreeProcessTools.listStartTimes} replaces none and then
 * answers undefined (Issue #6225). A failed helper is replaced once memory has
 * recovered. Linux only: elsewhere
 * {@link SpawnFreeProcessTools.ensureStarted} does nothing.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import {
  type BashLineHelper,
  type BashLineHelperOptions,
  startBashLineHelper,
} from "./bash_line_helper.ts";
import { asUntrustedUser } from "./untrusted_command_env.ts";

/**
 * The helper's program. Bash builtins only once it is reading commands: never
 * add a command substitution, pipe or external command to the loop.
 *
 * - `list` answers `pid ppid rss_kb elapsed name` lines, then `end`
 * - `born` answers `pid ppid ticks` lines (ticks: start time), then `end`
 * - `start <pid>` answers `start <ticks>`, or `start` when the pid is free
 * - `kill <pid>` answers `killed` or `refused`
 */
export const PROCESS_TOOLS_SCRIPT = `
page_kb=$(( $(getconf PAGESIZE) / 1024 ))
read_stat() {
  s=
  { IFS= read -r -d '' s < "/proc/$1/stat"; } 2>/dev/null
  [ -n "$s" ] || return 1
  name=\${s#*(}; name=\${name%)*}; name=\${name//[[:cntrl:]]/ }
  set -f; f=(\${s##*)}); set +f
  ppid=\${f[1]}; ticks=\${f[19]}; rss=\${f[21]}
}
while IFS=' ' read -r cmd pid; do
  case "$cmd" in
    list)
      IFS=' ' read -r up _ < /proc/uptime; up=\${up%%.*}
      for dir in /proc/[0-9]*; do
        read_stat "\${dir#/proc/}" || continue
        t=$((up - ticks / 100)); [ "$t" -ge 0 ] || t=0
        printf '%d %d %d %02d:%02d:%02d %s\\n' "\${dir#/proc/}" "$ppid" \\
          $((rss * page_kb)) $((t / 3600)) $((t / 60 % 60)) $((t % 60)) "$name"
      done
      echo end ;;
    born)
      for dir in /proc/[0-9]*; do
        read_stat "\${dir#/proc/}" || continue
        printf '%d %d %s\\n' "\${dir#/proc/}" "$ppid" "$ticks"
      done
      echo end ;;
    start) if read_stat "$pid"; then echo "start $ticks"; else echo start; fi ;;
    kill) if kill -KILL "$pid" 2>/dev/null; then echo killed; else echo refused; fi ;;
    *) echo "error unknown command" ;;
  esac
done
`;

/** Bound on one answer; reading a busy guest's `/proc` can be slow. */
const ANSWER_TIMEOUT_MS = 30_000;
/** The longest delay a timer takes; the worker closes the helpers itself. */
const HELPER_LIFETIME_MS = 2 ** 31 - 1;

/** A live process and when it started. */
export interface StartedProcess {
  pid: number;
  ppid: number;
  /** The token `getStartTime` gives on Linux: `linux:<ticks>`. */
  startedAt: string;
}

/** The commands the tools replace, used when a helper cannot answer. */
export interface SpawnFreeProcessToolsFallback {
  listProcesses: () => Promise<string>;
  readStartTime: (pid: number) => Promise<string>;
  /** SIGKILL as the `agent` account. */
  killAsAgent: (pid: number) => Promise<void>;
}

export interface SpawnFreeProcessToolsOptions {
  fallback: SpawnFreeProcessToolsFallback;
  log: (message: string) => void;
  /** Direct SIGKILL; `Deno.kill` is a system call and starts nothing. */
  signal?: (pid: number) => void;
  /** Starts a helper. Tests replace it. */
  startHelper?: (options: BashLineHelperOptions) => BashLineHelper;
  /** Runs bash as the `agent` account. Default through `sudo`. */
  agentCommand?: string[];
  os?: typeof Deno.build.os;
  answerTimeoutMs?: number;
}

type HelperName = "process reader" | "agent-account killer";

/** The tools. Call {@link ensureStarted} while memory is plentiful. */
export class SpawnFreeProcessTools {
  readonly #options: SpawnFreeProcessToolsOptions;
  readonly #helpers = new Map<HelperName, BashLineHelper>();
  #closed = false;

  constructor(options: SpawnFreeProcessToolsOptions) {
    this.#options = options;
  }

  /** Start any helper that is not running. Never throws. */
  ensureStarted(): void {
    if (this.#closed || (this.#options.os ?? Deno.build.os) !== "linux") return;
    this.#start("process reader", ["bash"]);
    this.#start(
      "agent-account killer",
      this.#options.agentCommand ??
        asUntrustedUser(["bash"], { enabled: true }),
    );
  }

  #start(name: HelperName, command: string[]): void {
    if (this.#helpers.has(name)) return;
    try {
      this.#helpers.set(
        name,
        (this.#options.startHelper ?? startBashLineHelper)({
          name,
          command,
          args: [PROCESS_TOOLS_SCRIPT, "worker-memory-guard"],
          answerTimeoutMs: this.#options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS,
          spawnTimeoutMs: HELPER_LIFETIME_MS,
        }),
      );
    } catch (error) {
      this.#report(name, error);
    }
  }

  #report(name: HelperName, error: unknown): void {
    const cause = error instanceof Error ? error.message : String(error);
    this.#options.log(
      `Worker memory guard helper (${name}) is unavailable: ${cause}; ` +
        `commands are started instead until it is replaced (Issue #6103)`,
    );
  }

  /** Ask a helper, or return undefined when there is none or it failed. */
  async #ask(
    name: HelperName,
    command: string,
    last: (line: string) => boolean = () => true,
  ): Promise<string[] | undefined> {
    const helper = this.#helpers.get(name);
    if (helper === undefined) return undefined;
    try {
      return await helper.ask(command, last);
    } catch (error) {
      if (this.#helpers.get(name) === helper) this.#helpers.delete(name);
      this.#report(name, error);
      // The failure is already reported, and closing a dead helper adds nothing.
      helper.close().catch(() => {});
      return undefined;
    }
  }

  /** The process table, one `pid ppid rss_kb elapsed name` line a process. */
  async listProcesses(): Promise<string> {
    const lines = await this.#ask("process reader", "list", (l) => l === "end");
    return lines?.slice(0, -1).join("\n") ??
      await this.#options.fallback.listProcesses();
  }

  /**
   * Every process with its parent and start token, or undefined without a
   * working helper. There is deliberately no fallback command: this runs on
   * every healthy tick, which must not start `ps` every 5 seconds.
   */
  async listStartTimes(): Promise<StartedProcess[] | undefined> {
    const lines = await this.#ask("process reader", "born", (l) => l === "end");
    return lines?.flatMap((line) => {
      const match = /^(\d+) (\d+) (\d{1,20})$/.exec(line);
      return match
        ? [{
          pid: Number(match[1]),
          ppid: Number(match[2]),
          startedAt: `linux:${match[3]}`,
        }]
        : [];
    });
  }

  /** The token `getStartTime` gives, so the two can be compared. */
  async readStartTime(pid: number): Promise<string> {
    const line = (await this.#ask("process reader", `start ${pid}`))?.[0];
    if (line === "start") return "";
    const ticks = line === undefined ? null : /^start (\d{1,20})$/.exec(line);
    return ticks ? `linux:${ticks[1]}` : await this.#options.fallback
      .readStartTime(pid);
  }

  /** SIGKILL a process of the worker's account or of the `agent` account. */
  async kill(pid: number): Promise<void> {
    try {
      (this.#options.signal ?? ((p) => Deno.kill(p, "SIGKILL")))(pid);
      return;
    } catch (error) {
      if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
    }
    const answer = await this.#ask("agent-account killer", `kill ${pid}`);
    if (answer?.[0] === "killed") return;
    await this.#options.fallback.killAsAgent(pid);
  }

  /** Stop the helpers; nothing is started afterwards. */
  async close(): Promise<void> {
    this.#closed = true;
    const helpers = [...this.#helpers.values()];
    this.#helpers.clear();
    await Promise.all(helpers.map((helper) => helper.close()));
  }
}
