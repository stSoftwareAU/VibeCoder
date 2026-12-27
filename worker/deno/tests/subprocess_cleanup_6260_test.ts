import { assertEquals, assertRejects } from "@std/assert";
import {
  cleanupTimedOutChild,
  type TimeoutCleanupDeps,
} from "../lib/subprocess_cleanup.ts";
import { signalWorkerProcess } from "../lib/process_signal.ts";

function fixture() {
  let now = 0;
  const starts = new Map([[10, "parent"], [20, "child"], [30, "other-child"]]);
  const sent: string[] = [];
  const deps: TimeoutCleanupDeps = {
    descendants: async () => [20, 30],
    start: async (pid) => starts.get(pid) ?? "",
    signal: async ({ pid }, signal) => {
      sent.push(`${pid}:${signal}`);
      if (signal === "KILL") starts.delete(pid);
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  const child: Pick<Deno.ChildProcess, "pid" | "kill"> = {
    pid: 10,
    kill: (signal) => {
      sent.push(`10:${signal}`);
      starts.delete(10);
    },
  };
  return { starts, sent, deps, child };
}

Deno.test("cleanup retains descendants after the parent exits and escalates survivors", async () => {
  const f = fixture();
  await cleanupTimedOutChild(f.child, 100, "fixture", f.deps);
  assertEquals(f.sent, [
    "20:TERM",
    "30:TERM",
    "10:SIGTERM",
    "20:KILL",
    "30:KILL",
  ]);
  assertEquals([...f.starts], []);
});

Deno.test("cleanup skips missing identities and rechecks PID reuse before TERM and KILL", async () => {
  for (const reuseAt of [2, 3]) {
    const f = fixture();
    let reads = 0;
    f.deps.start = async (pid) =>
      pid === 20
        ? (++reads >= reuseAt ? "stranger" : "child")
        : f.starts.get(pid) ?? "";
    f.starts.delete(30);
    await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
    assertEquals(
      f.sent,
      reuseAt === 2 ? ["10:SIGTERM"] : ["20:TERM", "10:SIGTERM"],
    );
  }
});

Deno.test("cleanup tolerates exit during signalling and continues after signal failure", async () => {
  for (
    const error of [
      new Deno.errors.NotFound("exited"),
      new Error("permission helper failed"),
    ]
  ) {
    const f = fixture();
    f.deps.signal = async ({ pid }, signal) => {
      f.sent.push(`${pid}:${signal}`);
      if (pid === 20 && signal === "TERM") {
        if (error instanceof Deno.errors.NotFound) f.starts.delete(pid);
        throw error;
      }
      f.starts.delete(pid);
    };
    await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
    assertEquals(
      f.sent,
      error instanceof Deno.errors.NotFound
        ? ["20:TERM", "30:TERM", "10:SIGTERM"]
        : ["20:TERM", "30:TERM", "10:SIGTERM", "20:KILL"],
    );

    assertEquals([...f.starts], []);
  }
});

Deno.test("cleanup still kills the owned parent when discovery fails", async () => {
  const f = fixture();
  f.deps.descendants = async () => {
    throw new Error("ps unavailable");
  };
  await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
  assertEquals(f.sent, ["10:SIGTERM"]);
});

Deno.test("agent permission fallback sends the requested signal and checks identity again", async () => {
  for (const same of [true, false]) {
    const calls: string[][] = [];
    await signalWorkerProcess(20, "TERM", {
      signal: () => {
        throw new Deno.errors.PermissionDenied("agent");
      },
      stillSame: async () => same,
      run: async (args) => {
        calls.push(args);
        return { code: 0, stderr: "" };
      },
    });
    assertEquals(
      calls,
      same
        ? [["sudo", "-n", "-u", "agent", "--", "kill", "-s", "TERM", "20"]]
        : [],
    );
  }
});

Deno.test("agent signal failures report the cause and other errors are not retried", async () => {
  await assertRejects(
    () =>
      signalWorkerProcess(20, "KILL", {
        signal: () => {
          throw new Deno.errors.PermissionDenied("agent");
        },
        run: async () => ({
          code: 1,
          stderr: "kill: Operation not permitted\n",
        }),
      }),
    Error,
    "kill exited 1: kill: Operation not permitted",
  );
  await assertRejects(
    () =>
      signalWorkerProcess(20, "TERM", {
        signal: () => {
          throw new Error("unexpected signal error");
        },
        run: async () => {
          throw new Error("must not retry");
        },
      }),
    Error,
    "unexpected signal error",
  );
});

Deno.test("single-process signalling refuses process-group IDs", async () => {
  const sent: number[] = [];
  const deps = {
    signal: (pid: number) => {
      sent.push(pid);
    },
  };
  for (const pid of [0, -20, 1.5, NaN]) {
    await assertRejects(
      () => signalWorkerProcess(pid, "TERM", deps),
      Error,
      "requires a positive PID",
    );
  }
  await signalWorkerProcess(20, "TERM", deps);
  assertEquals(sent, [20]);
});

Deno.test("cleanup reports failed KILLs and stops checking persistent survivors", async () => {
  const f = fixture();
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: string) => {
    lines.push(line);
  };
  f.deps.signal = async ({ pid }, signal) => {
    f.sent.push(`${pid}:${signal}`);
    if (signal === "KILL") throw new Error("agent kill permission denied");
  };
  try {
    await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
    assertEquals(f.sent, [
      "20:TERM",
      "30:TERM",
      "10:SIGTERM",
      "20:KILL",
      "30:KILL",
    ]);
    assertEquals(lines, [
      "timeout cleanup of fixture failed: agent kill permission denied",
      "timeout cleanup of fixture failed: agent kill permission denied",
      "timeout cleanup of fixture failed: processes still present after SIGKILL",
    ]);
    assertEquals([...f.starts], [[20, "child"], [30, "other-child"]]);
  } finally {
    console.error = original;
  }
});
