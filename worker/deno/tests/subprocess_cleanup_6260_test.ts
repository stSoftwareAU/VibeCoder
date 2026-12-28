import { assertEquals, assertRejects } from "@std/assert";
import {
  cleanupTimedOutChild,
  type TimeoutCleanupDeps,
} from "../lib/subprocess_cleanup.ts";
import { signalWorkerProcess } from "../lib/process_signal.ts";

// The fake OS keeps processes alive through TERM so cleanup must escalate.
function fixture(descendants = [20, 30]) {
  let now = 0;
  const starts = new Map([[10, "parent"], [20, "child"], [30, "other-child"]]);
  const deps: TimeoutCleanupDeps = {
    descendants: async () => [...descendants],
    start: async (pid) => starts.get(pid) ?? "",
    signal: async ({ pid }, signal) => {
      if (signal === "KILL") starts.delete(pid);
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  const child: Pick<Deno.ChildProcess, "pid" | "kill"> = {
    pid: 10,
    kill: () => {
      starts.delete(10);
    },
  };
  return { starts, deps, child, elapsed: () => now };
}

async function diagnostics(run: () => Promise<void>): Promise<Set<string>> {
  const lines = new Set<string>();
  const original = console.error;
  console.error = (line: string) => {
    lines.add(line);
  };
  try {
    await run();
    return lines;
  } finally {
    console.error = original;
  }
}

Deno.test("cleanup retains descendants after the parent exits and escalates survivors", async () => {
  for (const order of [[20, 30], [30, 20]]) {
    const f = fixture(order);
    await cleanupTimedOutChild(f.child, 100, "fixture", f.deps);
    assertEquals(f.starts.size, 0);
  }
});

Deno.test("cleanup leaves unidentified and reused processes running before TERM and KILL", async () => {
  for (const reuseBefore of ["TERM", "KILL"]) {
    const f = fixture();
    f.deps.start = async (pid) => {
      if (pid === 30) return ""; // Present but cannot be fingerprinted.
      if (pid === 10 && reuseBefore === "TERM") {
        f.starts.set(20, "stranger");
      }
      return f.starts.get(pid) ?? "";
    };
    f.child.kill = () => {
      f.starts.delete(10);
      if (reuseBefore === "KILL") f.starts.set(20, "stranger");
    };
    // Any signal would stop the replacement/unidentified process in this OS.
    f.deps.signal = async ({ pid }) => {
      f.starts.delete(pid);
    };
    await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
    assertEquals(f.starts, new Map([[20, "stranger"], [30, "other-child"]]));
  }
});

Deno.test("cleanup tolerates exit during signalling and continues after signal failure", async () => {
  for (const exited of [true, false]) {
    const f = fixture();
    f.deps.signal = async ({ pid }, signal) => {
      if (pid === 20 && signal === "TERM") {
        if (exited) {
          f.starts.delete(pid);
          throw new Deno.errors.NotFound("exited");
        }
        throw new Error("permission helper failed");
      }
      f.starts.delete(pid);
    };
    const lines = await diagnostics(() =>
      cleanupTimedOutChild(f.child, 0, "fixture", f.deps)
    );
    assertEquals(f.starts.size, 0);
    assertEquals(
      lines,
      new Set(
        exited
          ? []
          : ["timeout cleanup of fixture failed: permission helper failed"],
      ),
    );
  }
});

Deno.test("cleanup still kills the owned parent and reports discovery failure", async () => {
  const f = fixture();
  f.deps.descendants = async () => {
    throw new Error("ps unavailable");
  };
  const lines = await diagnostics(() =>
    cleanupTimedOutChild(f.child, 0, "fixture", f.deps)
  );
  assertEquals(f.starts, new Map([[20, "child"], [30, "other-child"]]));
  assertEquals(
    lines,
    new Set(["timeout cleanup of fixture failed: ps unavailable"]),
  );
});

Deno.test("agent permission fallback stops only the process whose identity still matches", async () => {
  for (const same of [true, false]) {
    const running = new Set([20, 30]);
    await signalWorkerProcess(20, "TERM", {
      signal: () => {
        throw new Deno.errors.PermissionDenied("agent");
      },
      stillSame: async () => same,
      run: async (args) => {
        // Model the external command boundary, including account and signal semantics.
        const [
          sudo,
          nonInteractive,
          userFlag,
          user,
          separator,
          command,
          signalFlag,
          signal,
          pid,
        ] = args;
        if (
          sudo !== "sudo" || nonInteractive !== "-n" || userFlag !== "-u" ||
          user !== "agent" || separator !== "--" || command !== "kill" ||
          signalFlag !== "-s" || signal !== "TERM"
        ) {
          return { code: 1, stderr: "unsupported signal command" };
        }
        running.delete(Number(pid));
        return { code: 0, stderr: "" };
      },
    });
    assertEquals(running, new Set(same ? [30] : [20, 30]));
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
        run: async () => ({ code: 0, stderr: "" }),
      }),
    Error,
    "unexpected signal error",
  );
});

Deno.test("single-process signalling refuses process-group IDs", async () => {
  const invalid = [0, -20, 1.5, NaN];
  const running = new Set([...invalid, 20]);
  const deps = {
    signal: (pid: number) => {
      running.delete(pid);
    },
  };
  for (const pid of invalid) {
    await assertRejects(
      () => signalWorkerProcess(pid, "TERM", deps),
      Error,
      "requires a positive PID",
    );
  }
  await signalWorkerProcess(20, "TERM", deps);
  assertEquals(running, new Set(invalid));
});

Deno.test("cleanup reports failed KILLs and stops checking persistent survivors", async () => {
  const f = fixture();
  f.deps.signal = async (_identity, signal) => {
    if (signal === "KILL") throw new Error("agent kill permission denied");
  };
  const lines = await diagnostics(() =>
    cleanupTimedOutChild(f.child, 0, "fixture", f.deps)
  );
  assertEquals(
    lines,
    new Set([
      "timeout cleanup of fixture failed: agent kill permission denied",
      "timeout cleanup of fixture failed: processes still present after SIGKILL",
    ]),
  );
  assertEquals(f.starts, new Map([[20, "child"], [30, "other-child"]]));
  assertEquals(f.elapsed(), 1_000);
});

Deno.test("cleanup skips a reaped parent whose PID has been reused", async () => {
  const f = fixture();
  f.starts.set(10, "stranger");
  const lines = await diagnostics(() =>
    cleanupTimedOutChild(f.child, 0, "fixture", f.deps, () => true)
  );
  assertEquals(
    f.starts,
    new Map([[10, "stranger"], [20, "child"], [30, "other-child"]]),
  );
  assertEquals(lines, new Set());
});

Deno.test("cleanup continues after one capture fails", async () => {
  const f = fixture();
  f.deps.start = async (pid) => {
    if (pid === 30) throw new Error("cat timed out after 500ms");
    return f.starts.get(pid) ?? "";
  };
  const lines = await diagnostics(() =>
    cleanupTimedOutChild(f.child, 0, "fixture", f.deps)
  );
  assertEquals(f.starts, new Map([[30, "other-child"]]));
  assertEquals(
    [...lines].some((line) => line.includes("cat timed out after 500ms")),
    true,
  );
});

Deno.test("cleanup preserves owned-child grace despite failed identity probes", async () => {
  for (const failAfterTerm of [false, true]) {
    for (const exitsGracefully of [false, true]) {
      const f = fixture([]);
      let terminating = false;
      let finishedShutdown = false;
      let forcedAt: number | null = null;
      f.child.kill = (kind) => {
        if (kind === "SIGTERM") terminating = true;
        else {
          forcedAt = f.elapsed();
          f.starts.delete(10);
        }
      };
      f.deps.start = async (pid) => {
        if (!failAfterTerm || terminating) {
          throw new Error("cleanup timed out after probe budget exhausted");
        }
        return f.starts.get(pid) ?? "";
      };
      const sleep = f.deps.sleep;
      f.deps.sleep = async (ms) => {
        await sleep(ms);
        if (terminating && exitsGracefully && f.elapsed() >= 100) {
          finishedShutdown = true;
          f.starts.delete(10);
        }
      };
      const lines = await diagnostics(() =>
        cleanupTimedOutChild(
          f.child,
          200,
          "fixture",
          f.deps,
          () => !f.starts.has(10),
        )
      );
      assertEquals(f.starts.has(10), false);
      assertEquals(finishedShutdown, exitsGracefully);
      assertEquals(forcedAt, exitsGracefully ? null : 200);
      assertEquals(
        [...lines].some((line) => line.includes("probe budget exhausted")),
        true,
      );
    }
  }
});

Deno.test("cleanup rejects a parent reused during discovery", async () => {
  const f = fixture();
  f.deps.descendants = async () => {
    f.starts.set(10, "stranger");
    return [20, 30];
  };
  f.child.kill = () => {
    throw new TypeError("Child process has already terminated");
  };
  const lines = await diagnostics(() =>
    cleanupTimedOutChild(f.child, 0, "fixture", f.deps)
  );
  assertEquals(
    f.starts,
    new Map([[10, "stranger"], [20, "child"], [30, "other-child"]]),
  );
  assertEquals(lines, new Set());
});

Deno.test("cleanup discovers children started by TERM survivors", async () => {
  const f = fixture([20]);
  f.starts.delete(30);
  f.deps.descendants = async (pid) =>
    pid === 10 ? [20] : pid === 20 && f.starts.has(30) ? [30] : [];
  f.deps.signal = async ({ pid }, kind) => {
    if (kind === "TERM") f.starts.set(30, "late-child");
    else f.starts.delete(pid);
  };
  await cleanupTimedOutChild(f.child, 0, "fixture", f.deps);
  assertEquals(f.starts.size, 0);
});
