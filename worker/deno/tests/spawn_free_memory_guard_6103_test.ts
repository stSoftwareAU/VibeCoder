/**
 * The worker-wide memory guard must be able to kill when nothing new can be
 * started (Issues #6103, #6174).
 *
 * Both hosts were hard-killed with the guest nearly out of memory while a
 * merge check or the quality gate ran. The logs do not show why the guard did
 * not free memory, so this reproduces the condition synthetically: every
 * command the guard would start times out, and a real process holds memory.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type BashLineHelper,
  startBashLineHelper,
} from "../lib/bash_line_helper.ts";
import { parseProcessTable } from "../lib/kill_diagnostics.ts";
import type { MemoryPressureReading } from "../lib/memory_pressure.ts";
import { getStartTime } from "../lib/pid_guard.ts";
import {
  SpawnFreeProcessTools,
  type SpawnFreeProcessToolsOptions,
} from "../lib/spawn_free_process_tools.ts";
import { commandOutputWithTimeout } from "../lib/subprocess_timeout.ts";
import {
  productionWorkerMemoryGuardDeps,
  startWorkerMemoryGuard,
  WorkerMemoryGuard,
} from "../lib/worker_memory_guard.ts";

const MIB = 1024 ** 2;
const LOW: MemoryPressureReading = {
  level: "high",
  totalBytes: 16 * 1024 * MIB,
  availableBytes: 200 * MIB,
};
const HEALTHY: MemoryPressureReading = { ...LOW, availableBytes: 8192 * MIB };
const linuxOnly = { ignore: Deno.build.os !== "linux" };

/** Commands that behave as on a full guest: each one times out. */
function hangingCommands() {
  const started: string[] = [];
  const hang = (name: string) => {
    started.push(name);
    return Promise.reject(new Error(`${name} timed out after 10000ms`));
  };
  return {
    started,
    fallback: {
      listProcesses: () => hang("ps"),
      readStartTime: () => hang("cat"),
      killAsAgent: () => hang("sudo"),
    },
  };
}

/** The refusal the worker gets for a process of the `agent` account. */
function otherAccount(): never {
  throw new Deno.errors.PermissionDenied("Operation not permitted");
}

/**
 * A shell whose child holds about 280 MiB. `line()` reads its output: first
 * the child's pid once it holds the memory, then its exit code.
 */
function spawnHog() {
  const shell = new Deno.Command("bash", {
    args: [
      "-c",
      `bash -c 'printf -v held "%0*d" 293601280 0; echo "$$"; read -r _'; echo "$?"`,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = shell.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  return {
    shellPid: shell.pid,
    async line(): Promise<string> {
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the shell ended early");
        text += value;
      }
      const end = text.indexOf("\n");
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      return line;
    },
    /** Closing stdin ends the child, then the shell. */
    async stop() {
      await shell.stdin.close();
      await shell.status;
      await reader.cancel();
    },
  };
}

/** A helper that answers from a script and records what it was asked. */
function fakeHelper(answers: Record<string, string[] | Error>) {
  const asked: string[] = [];
  let closes = 0;
  const helper: BashLineHelper = {
    ask(command) {
      asked.push(command);
      const answer = answers[command] ?? new Error(`unexpected ${command}`);
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    },
    close() {
      closes++;
      return Promise.resolve();
    },
  };
  return { helper, asked, closes: () => closes };
}

function tools(
  options: Partial<SpawnFreeProcessToolsOptions> & {
    fallback: SpawnFreeProcessToolsOptions["fallback"];
  },
) {
  const logs: string[] = [];
  return {
    logs,
    tools: new SpawnFreeProcessTools({
      log: (m) => logs.push(m),
      agentCommand: ["bash"],
      ...options,
    }),
  };
}

for (
  const { name, healthyFirst } of [
    { name: "with helpers started earlier it is killed", healthyFirst: true },
    { name: "without helpers it survives (the defect)", healthyFirst: false },
  ]
) {
  Deno.test({
    name: `memory hog while every command times out: ${name} (Issue #6103)`,
    ...linuxOnly,
    async fn() {
      const hog = spawnHog();
      const commands = hangingCommands();
      const t = tools({ fallback: commands.fallback, signal: otherAccount });
      const logs: string[] = [];
      let reading = healthyFirst ? HEALTHY : LOW;
      const guard = new WorkerMemoryGuard({
        ...productionWorkerMemoryGuardDeps((m) => logs.push(m), {
          probe: () => Promise.resolve(reading),
          tools: t.tools,
        }),
        workerPid: hog.shellPid,
        activeAgentPids: () => [],
      });
      try {
        const pid = await hog.line();
        await guard.tick();
        reading = LOW;
        await guard.tick();
        if (healthyFirst) {
          assertEquals(await hog.line(), "137", "SIGKILL ends the hog");
          assertEquals(commands.started, [], "no command was started");
          assertEquals(logs.length, 1, JSON.stringify(logs));
          assert(logs[0]!.includes(`pid=${pid}`), logs[0]);
        } else {
          assertEquals(commands.started, ["ps", "ps"]);
          assert(logs[0]!.includes("could not read the process table"));
        }
      } finally {
        await t.tools.close();
        await hog.stop();
      }
    },
  });
}

Deno.test({
  name:
    "the listing and start times match ps and getStartTime, whatever the process is called (Issue #6103)",
  ...linuxOnly,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "spawn-free-" });
    const odd = `${dir}/a) S 1 (\nb`;
    // Not `sleep`: a multi-call coreutils exits when it is run by another name.
    // A child copies so parallel forks cannot inherit a write descriptor (ETXTBSY).
    const copied = await commandOutputWithTimeout("/bin/cp", {
      args: ["/bin/bash", odd],
      timeoutMs: 10_000,
      clearEnv: true,
      stdin: "null",
    });
    assert(copied.success, new TextDecoder().decode(copied.stderr));
    await Deno.chmod(odd, 0o755);
    const child = new Deno.Command(odd, {
      args: ["-c", "read -r _"],
      stdin: "piped",
    }).spawn();
    const t = tools({ fallback: hangingCommands().fallback });
    try {
      t.tools.ensureStarted();
      // The child keeps the test's name until it has exec'd.
      let row;
      for (let i = 0; i < 100 && !row?.command.startsWith("a)"); i++) {
        row = parseProcessTable(await t.tools.listProcesses())
          .find((r) => r.pid === child.pid);
      }
      assertEquals(row?.command, "a) S 1 ( b");
      assertEquals(row?.ppid, Deno.pid);
      assert(row!.rssKb > 0);
      assertEquals(row?.elapsed.startsWith("00:00:"), true);
      const token = await t.tools.readStartTime(child.pid);
      assert(token.startsWith("linux:"), token);
      assertEquals(token, await getStartTime(child.pid));
      child.kill("SIGKILL");
      await child.status;
      assertEquals(await t.tools.readStartTime(child.pid), "");
      assertEquals(t.logs, []);
    } finally {
      await child.stdin.close().catch(() => {});
      await t.tools.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("a failed helper falls back to the command, and is replaced on the next healthy reading (Issue #6103)", async () => {
  const first = fakeHelper({ list: new Error("did not answer") });
  const second = fakeHelper({ list: ["1 0 4 00:00:01 init", "end"] });
  const started: string[] = [];
  const readers = [first, second];
  const t = tools({
    os: "linux",
    fallback: {
      ...hangingCommands().fallback,
      listProcesses: () => Promise.resolve("from ps"),
    },
    startHelper: ({ name }) => {
      started.push(name);
      return name === "process reader"
        ? readers.shift()!.helper
        : fakeHelper({}).helper;
    },
  });
  t.tools.ensureStarted();
  t.tools.ensureStarted();
  assertEquals(started, ["process reader", "agent-account killer"]);
  assertEquals(await t.tools.listProcesses(), "from ps");
  assertEquals(first.closes(), 1);
  assertEquals(t.logs.length, 1);
  assertEquals(await t.tools.listProcesses(), "from ps");
  assertEquals(first.asked, ["list"], "a failed helper is not asked again");
  t.tools.ensureStarted();
  assertEquals(await t.tools.listProcesses(), "1 0 4 00:00:01 init");
  await t.tools.close();
  t.tools.ensureStarted();
  assertEquals(started.length, 3, "nothing is started after close");
  assertEquals(second.closes(), 1);
});

Deno.test("a kill goes to the agent-account helper only when the worker may not signal the process (Issue #6103)", async () => {
  const killer = fakeHelper({ "kill 7": ["killed"], "kill 8": ["refused"] });
  const commands = hangingCommands();
  let refuse: () => void = () => {};
  const t = tools({
    os: "linux",
    fallback: commands.fallback,
    signal: () => refuse(),
    startHelper: () => killer.helper,
  });
  t.tools.ensureStarted();
  await t.tools.kill(7);
  assertEquals(killer.asked, []);
  refuse = otherAccount;
  await t.tools.kill(7);
  assertEquals(killer.asked, ["kill 7"]);
  assertEquals(commands.started, []);
  await assertRejects(() => t.tools.kill(8), Error, "sudo timed out");
  refuse = () => {
    throw new Deno.errors.NotFound("no such process");
  };
  await assertRejects(() => t.tools.kill(7), Deno.errors.NotFound);
  await t.tools.close();
});

Deno.test("no helper is started off Linux, and one that cannot start is reported (Issue #6103)", () => {
  let starts = 0;
  const startHelper = () => {
    starts++;
    throw new Error("no such file");
  };
  const { fallback } = hangingCommands();
  tools({ os: "darwin", fallback, startHelper }).tools.ensureStarted();
  assertEquals(starts, 0);
  const linux = tools({ os: "linux", fallback, startHelper });
  linux.tools.ensureStarted();
  assertEquals(starts, 2);
  assert(linux.logs[0]!.includes("no such file"));
});

Deno.test("stopping the guard closes its helpers (Issue #6103)", async () => {
  let closed = false;
  const stop = startWorkerMemoryGuard({
    ...productionWorkerMemoryGuardDeps(() => {}),
    close: () => {
      closed = true;
      return Promise.resolve();
    },
  }, 60_000);
  stop();
  await Promise.resolve();
  assert(closed);
});

Deno.test({
  name:
    "a helper's environment is a PATH and nothing else, which sudo needs to find bash (Issue #6103)",
  ...linuxOnly,
  async fn() {
    const helper = startBashLineHelper({
      name: "probe",
      command: [
        "sh",
        "-c",
        "read -r _; env -u PWD | sort; echo end; read -r _",
      ],
      args: [],
      answerTimeoutMs: 10_000,
      spawnTimeoutMs: 20_000,
    });
    try {
      const lines = await helper.ask("go", (line) => line === "end");
      assertEquals(lines, ["PATH=/usr/local/bin:/usr/bin:/bin", "end"]);
    } finally {
      await helper.close();
    }
  },
});
