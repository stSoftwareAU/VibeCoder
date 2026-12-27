/**
 * The worker-wide memory guard must still kill a process that has left the
 * worker's tree (Issue #6225).
 *
 * A timed-out command has only its direct child signalled, so that command's
 * own children are re-parented to PID 1. The guard saw them while they were in
 * the tree, and remembers them by pid and start time.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { assert, assertEquals } from "@std/assert";
import { parseProcessTable } from "../lib/kill_diagnostics.ts";
import type { MemoryPressureReading } from "../lib/memory_pressure.ts";
import { getStartTime } from "../lib/pid_guard.ts";
import { SpawnFreeProcessTools } from "../lib/spawn_free_process_tools.ts";
import {
  productionWorkerMemoryGuardDeps,
  WorkerMemoryGuard,
  type WorkerMemoryGuardDeps,
} from "../lib/worker_memory_guard.ts";

const MIB = 1024 ** 2;
const LOW: MemoryPressureReading = {
  level: "high",
  totalBytes: 16 * 1024 * MIB,
  availableBytes: 200 * MIB,
};
const HEALTHY: MemoryPressureReading = { ...LOW, availableBytes: 8192 * MIB };
const linuxOnly = { ignore: Deno.build.os !== "linux" };

/**
 * Shell A (the worker) runs shell B (a check that will time out), which runs a
 * hog holding about 280 MiB. A and B have a trailing command so bash does not
 * exec them away, and all three share the piped stdin.
 */
function spawnCheckWithHog() {
  const worker = new Deno.Command("bash", {
    args: [
      "-c",
      'bash -c "$1" check "$2"; read -r _',
      "worker",
      'bash -c "$1"; :',
      'printf -v held "%0*d" 293601280 0; echo "$PPID $$"; read -r _',
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = worker.stdout.pipeThrough(new TextDecoderStream()).getReader();
  return {
    workerPid: worker.pid,
    /** The check's pid and the hog's, once the hog holds the memory. */
    async pids(): Promise<{ check: number; hog: number }> {
      let text = "";
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the shell ended early");
        text += value;
      }
      const [check, hog] = text.trim().split(" ").map(Number);
      return { check: check!, hog: hog! };
    },
    /** Closing stdin ends whatever is left. */
    async stop() {
      await worker.stdin.close();
      await worker.status;
      // The hog shares stdout, so this waits for it to end too.
      while (!(await reader.read()).done);
    },
  };
}

Deno.test({
  name:
    "a hog whose parent was killed, so it left the tree, is still killed (Issue #6225)",
  ...linuxOnly,
  async fn() {
    const shells = spawnCheckWithHog();
    const started: string[] = [];
    const refuse = (name: string) => {
      started.push(name);
      return Promise.reject(new Error(`${name} must not be started`));
    };
    const signalled: number[] = [];
    const logs: string[] = [];
    const tools = new SpawnFreeProcessTools({
      log: (m) => logs.push(m),
      agentCommand: ["bash"],
      fallback: {
        listProcesses: () => refuse("ps"),
        readStartTime: () => refuse("cat"),
        killAsAgent: () => refuse("sudo"),
      },
      signal: (pid) => {
        signalled.push(pid);
        Deno.kill(pid, "SIGKILL");
      },
    });
    let reading = HEALTHY;
    const guard = new WorkerMemoryGuard({
      ...productionWorkerMemoryGuardDeps((m) => logs.push(m), {
        probe: () => Promise.resolve(reading),
        tools,
      }),
      workerPid: shells.workerPid,
      activeAgentPids: () => [],
    });
    try {
      const { check, hog } = await shells.pids();
      await guard.tick(); // healthy, with the hog in the tree
      Deno.kill(check, "SIGKILL");
      let ppid: number | undefined = check;
      for (let i = 0; i < 1000 && ppid === check; i++) {
        ppid = parseProcessTable(await tools.listProcesses())
          .find((r) => r.pid === hog)?.ppid;
      }
      assert(ppid !== undefined && ppid !== check, `hog's parent is ${ppid}`);
      reading = LOW;
      await guard.tick();
      assertEquals(signalled, [hog], JSON.stringify(logs));
      assertEquals(started, [], "no command was started");
      assertEquals(logs.length, 1, JSON.stringify(logs));
      assert(logs[0]!.includes(`pid=${hog}`), logs[0]);
    } finally {
      await tools.close();
      await shells.stop();
    }
  },
});

const WORKER = 500;
const AGENT = 600;
const HEADER = "  PID  PPID       RSS     ELAPSED COMMAND";

/** One fake process: pid, parent, RSS in MiB. */
type Proc = [pid: number, ppid: number, mib: number];

const ROOT: Proc = [WORKER, 1, 200];
/** A check (510) running a 1 GiB build step (511). */
const IN_TREE: Proc[] = [ROOT, [510, WORKER, 9], [511, 510, 1024]];
/** The check is gone and its build step hangs off init. */
const ORPHANED: Proc[] = [ROOT, [511, 1, 1024]];

/**
 * A guard over a fake table. `table` is what `ps` and the listing see, and
 * `tokens` overrides a pid's start token.
 */
function harness(overrides: Partial<WorkerMemoryGuardDeps> = {}) {
  const logs: string[] = [];
  const killed: number[] = [];
  const state = {
    table: IN_TREE,
    reading: HEALTHY,
    listing: true,
    tokens: new Map<number, string>(),
    agents: [] as number[],
    psCalls: 0,
  };
  const token = (pid: number) => state.tokens.get(pid) ?? `linux:${pid}`;
  const deps: WorkerMemoryGuardDeps = {
    workerPid: WORKER,
    probe: () => Promise.resolve(state.reading),
    runPs: () => {
      state.psCalls++;
      return Promise.resolve([
        HEADER,
        ...state.table.map(([pid, ppid, mib]) =>
          `${pid} ${ppid} ${mib * 1024} 00:01 proc${pid}`
        ),
      ].join("\n"));
    },
    listStartTimes: () =>
      Promise.resolve(
        state.listing
          ? state.table.map(([pid, ppid]) => ({
            pid,
            ppid,
            startedAt: token(pid),
          }))
          : undefined,
      ),
    kill: (pid) => {
      killed.push(pid);
    },
    log: (m) => logs.push(m),
    activeAgentPids: () => state.agents,
    readStartTime: (pid) => Promise.resolve(token(pid)),
    ...overrides,
  };
  const guard = new WorkerMemoryGuard(deps);
  /** One tick on the given table and reading. */
  const tick = async (table: Proc[], reading = LOW) => {
    state.table = table;
    state.reading = reading;
    await guard.tick();
  };
  return { guard, deps, state, logs, killed, tick };
}

/** The no-victim line for a worker tree of `tree`, up to its outside clause. */
function noVictim(tree: string, mib: number): string {
  return "Worker memory guard found no process to kill: guest memory " +
    "critically low (200 MiB of 16.0 GiB available, floor 492 MiB), and " +
    `${tree} holds only ${mib} MiB in processes it may kill, under 256 MiB; `;
}

Deno.test("an orphan never seen in the tree is not killed (Issue #6225)", async () => {
  const h = harness();
  await h.tick(ORPHANED, HEALTHY);
  await h.tick(ORPHANED);
  assertEquals(h.killed, []);
  assertEquals(h.logs, [
    noVictim("the worker's own tree", 0) +
    "the largest process outside that tree is pid=511 rss=1024 MiB proc511 " +
    "(Issue #5653)",
  ]);
});

for (
  const { name, token, expected } of [
    {
      name: "with the same start token is killed",
      token: "linux:511",
      expected: [511],
    },
    {
      name: "with another start token is left alone",
      token: "linux:999",
      expected: [],
    },
  ]
) {
  Deno.test(`a remembered pid ${name} (Issue #6225)`, async () => {
    const h = harness();
    await h.tick(IN_TREE, HEALTHY);
    h.state.tokens.set(511, token);
    await h.tick(ORPHANED);
    assertEquals(h.killed, expected, JSON.stringify(h.logs));
  });
}

Deno.test("a child started by an escaped process after it left the tree is killed (Issue #6225)", async () => {
  const h = harness();
  await h.tick([ROOT, [510, WORKER, 9], [511, 510, 10]], HEALTHY);
  await h.tick([ROOT, [511, 1, 10], [512, 511, 1024]]);
  assertEquals(h.killed, [512], JSON.stringify(h.logs));
});

Deno.test("an escaped 3 GiB process is chosen over many small in-tree children (Issue #6225)", async () => {
  const h = harness();
  const small: Proc[] = [[520, WORKER, 200], [521, WORKER, 220]];
  await h.tick([ROOT, [510, WORKER, 9], [511, 510, 3072], ...small], HEALTHY);
  await h.tick([ROOT, [511, 1, 3072], ...small]);
  assertEquals(h.killed, [511], JSON.stringify(h.logs));
});

Deno.test("a remembered agent CLI outside the tree is never killed (Issue #6225)", async () => {
  const h = harness();
  h.state.agents = [AGENT];
  await h.tick(
    [ROOT, [510, WORKER, 9], [AGENT, 510, 4096], [610, WORKER, 300]],
    HEALTHY,
  );
  await h.tick([ROOT, [AGENT, 1, 4096], [610, WORKER, 300]]);
  assertEquals(h.killed, [610], JSON.stringify(h.logs));
});

for (
  const { changed, reason } of [
    {
      changed: 510,
      reason: "the process it came from no longer holds the pid it held",
    },
    {
      changed: 511,
      reason: "the pid changed hands between selection and the kill",
    },
  ]
) {
  Deno.test(`pid ${changed} changing hands before the kill leaves the victim alone (Issue #6225)`, async () => {
    let victimReads = 0;
    const h = harness({
      // The first read of the victim is its capture; later reads of the
      // changed pid report another process.
      readStartTime: (pid) => {
        if (pid === 511) victimReads++;
        const moved = pid === changed && (pid !== 511 || victimReads > 1);
        return Promise.resolve(moved ? "linux:999" : `linux:${pid}`);
      },
    });
    await h.tick(IN_TREE, HEALTHY);
    // The check itself has left the tree, taking its build step with it.
    await h.tick([ROOT, [510, 1, 9], [511, 510, 1024]]);
    assertEquals(h.killed, []);
    assertEquals(h.logs, [
      `Worker memory guard left pid=511 alone: ${reason} (Issue #5634)`,
    ]);
  });
}

Deno.test("without a listing no escaped process is killed, and a later listing still knows it (Issue #6225)", async () => {
  const h = harness();
  await h.tick(IN_TREE, HEALTHY);
  h.state.listing = false;
  await h.tick(ORPHANED);
  assertEquals(h.killed, []);
  h.state.listing = true;
  await h.tick(ORPHANED);
  assertEquals(h.killed, [511], JSON.stringify(h.logs));
});

Deno.test("a listing that rejects still lets an in-tree victim be killed (Issue #6225)", async () => {
  const h = harness({
    listStartTimes: () => Promise.reject(new Error("no listing")),
  });
  await h.tick(IN_TREE);
  assertEquals(h.killed, [511], JSON.stringify(h.logs));
  assertEquals(h.logs.length, 2, JSON.stringify(h.logs));
  assertEquals(
    h.logs[0],
    "Worker memory guard failed: no listing (Issue #6225)",
  );
  assertEquals(
    h.logs[1],
    "Guest memory critically low (200 MiB of 16.0 GiB available, floor " +
      "492 MiB) — killed pid=511 rss=1024 MiB proc511, the largest process " +
      "the worker started, so the guest does not wedge (Issue #5634)",
  );
});

for (
  const { orphans, tree } of [
    {
      orphans: [511],
      tree: "the worker's own tree, with 1 process that left it,",
    },
    {
      orphans: [511, 512],
      tree: "the worker's own tree, with 2 processes that left it,",
    },
  ]
) {
  Deno.test(`the no-victim line counts ${orphans.length} escaped (Issue #6225)`, async () => {
    const h = harness();
    await h.tick(
      [ROOT, ...orphans.map((pid): Proc => [pid, WORKER, 50])],
      HEALTHY,
    );
    await h.tick([ROOT, ...orphans.map((pid): Proc => [pid, 1, 50])]);
    assertEquals(h.killed, []);
    assertEquals(h.logs, [
      noVictim(tree, 50 * orphans.length) +
      "no process runs outside that tree (Issue #5653)",
    ]);
  });
}

Deno.test("a healthy tick refreshes the memory without reading the process table (Issue #6225)", async () => {
  const h = harness();
  await h.tick([ROOT], HEALTHY);
  await h.tick(IN_TREE, HEALTHY);
  assertEquals(h.state.psCalls, 0);
  await h.tick(ORPHANED);
  assertEquals(h.killed, [511], JSON.stringify(h.logs));
});

Deno.test({
  name:
    "listStartTimes gives the token getStartTime gives, and starts no command without a helper (Issue #6225)",
  ...linuxOnly,
  async fn() {
    const child = new Deno.Command("bash", {
      args: ["-c", "read -r _; :"],
      stdin: "piped",
    }).spawn();
    const started: string[] = [];
    const refuse = (name: string) => {
      started.push(name);
      return Promise.reject(new Error(`${name} must not be started`));
    };
    const logs: string[] = [];
    const tools = new SpawnFreeProcessTools({
      log: (m) => logs.push(m),
      agentCommand: ["bash"],
      fallback: {
        listProcesses: () => refuse("ps"),
        readStartTime: () => refuse("cat"),
        killAsAgent: () => refuse("sudo"),
      },
    });
    try {
      assertEquals(await tools.listStartTimes(), undefined);
      tools.ensureStarted();
      const row = (await tools.listStartTimes())?.find((p) =>
        p.pid === child.pid
      );
      assertEquals(row, {
        pid: child.pid,
        ppid: Deno.pid,
        startedAt: await getStartTime(child.pid),
      });
      assert(row!.startedAt.startsWith("linux:"), row!.startedAt);
      assertEquals(started, []);
      assertEquals(logs, []);
    } finally {
      await child.stdin.close();
      await child.status;
      await tools.close();
    }
  },
});

Deno.test("a helper that fails on `born` answers undefined and starts no command (Issue #6225)", async () => {
  const started: string[] = [];
  const refuse = (name: string) => {
    started.push(name);
    return Promise.reject(new Error(`${name} must not be started`));
  };
  const logs: string[] = [];
  const tools = new SpawnFreeProcessTools({
    log: (m) => logs.push(m),
    os: "linux",
    agentCommand: ["bash"],
    startHelper: () => ({
      ask: () => Promise.reject(new Error("no answer")),
      close: () => Promise.resolve(),
    }),
    fallback: {
      listProcesses: () => refuse("ps"),
      readStartTime: () => refuse("cat"),
      killAsAgent: () => refuse("sudo"),
    },
  });
  try {
    tools.ensureStarted();
    assertEquals(await tools.listStartTimes(), undefined);
    assertEquals(started, []);
    assertEquals(logs, [
      "Worker memory guard helper (process reader) is unavailable: no answer; " +
      "commands are started instead until it is replaced (Issue #6103)",
    ]);
  } finally {
    await tools.close();
  }
});
