/** Bounded timeout cleanup; identities survive a parent's exit and reparenting. */
import {
  captureProcessIdentity,
  getStartTime,
  isSameProcess,
  type ProcessIdentity,
} from "./pid_guard.ts";
import { signalWorkerProcess } from "./process_signal.ts";
import { commandOutputWithTimeout } from "./subprocess_timeout.ts";

export interface TimeoutCleanupDeps {
  descendants: (pid: number) => Promise<number[]>;
  start: (pid: number) => Promise<string>;
  signal: (identity: ProcessIdentity, signal: "TERM" | "KILL") => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Production probes share one deadline and never recursively clean descendants. */
function cleanupDeps(graceMs: number): TimeoutCleanupDeps {
  const deadline = Date.now() + graceMs + 3_000;
  const probe = (
    executable: string,
    args: string[],
    stdout: "piped" | "null",
    timeoutMs: number,
  ) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("timeout cleanup probe budget exhausted");
    }
    return commandOutputWithTimeout(executable, {
      args,
      stdout,
      stderr: "piped",
      stdin: "null",
      timeoutMs: Math.min(timeoutMs, remaining),
      cleanupDescendants: false,
    });
  };
  const start = async (pid: number) => {
    if (Deno.build.os !== "linux") {
      const state = await probe(
        "ps",
        ["-p", String(pid), "-o", "stat="],
        "piped",
        200,
      );
      if (
        !state.success ||
        new TextDecoder().decode(state.stdout).trim().startsWith("Z")
      ) return "";
    }
    return await getStartTime(pid, 200, async (...args) => {
      const out = await probe(...args);
      if (Deno.build.os === "linux") {
        const text = new TextDecoder().decode(out.stdout);
        if (
          text.slice(text.lastIndexOf(")") + 1).trim().startsWith("Z ")
        ) return { ...out, success: false };
      }
      return out;
    });
  };
  return {
    descendants: async (pid) => {
      const out = await probe("ps", ["-axo", "pid=,ppid="], "piped", 200);
      if (!out.success) {
        throw new Error(`timeout cleanup ps exited ${out.code}`);
      }
      const children = new Map<number, number[]>();
      for (
        const line of new TextDecoder().decode(out.stdout).trim().split("\n")
      ) {
        const [child, parent] = line.trim().split(/\s+/).map(Number);
        if (!child || !parent) continue;
        const siblings = children.get(parent) ?? [];
        siblings.push(child);
        children.set(parent, siblings);
      }
      const found = new Set<number>([pid]);
      const visit = (parent: number): number[] => {
        const result: number[] = [];
        for (const child of children.get(parent) ?? []) {
          if (found.has(child)) continue;
          found.add(child);
          result.push(...visit(child), child);
        }
        return result;
      };
      return visit(pid);
    },
    start,
    signal: (identity, signal) =>
      signalWorkerProcess(identity.pid, signal, {
        stillSame: () => isSameProcess(identity, start),
        run: async ([exe, ...args]) => {
          const out = await probe(exe!, args, "piped", 500);
          return {
            code: out.code,
            stderr: new TextDecoder().decode(out.stderr),
          };
        },
      }),
    sleep: async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    now: Date.now,
  };
}

/** Capture before signalling the parent; never signal an unidentified descendant. */
export async function cleanupTimedOutChild(
  child: Pick<Deno.ChildProcess, "pid" | "kill">,
  graceMs: number,
  command: string,
  deps: TimeoutCleanupDeps = cleanupDeps(graceMs),
): Promise<void> {
  const targets: ProcessIdentity[] = [];
  const report = (error: unknown) =>
    console.error(
      `timeout cleanup of ${command} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  try {
    for (const pid of await deps.descendants(child.pid)) {
      const identity = await captureProcessIdentity(pid, deps.start);
      if (identity) targets.push(identity);
    }
  } catch (error) {
    report(error);
  }
  const signal = async (identity: ProcessIdentity, kind: "TERM" | "KILL") => {
    try {
      if (await isSameProcess(identity, deps.start)) {
        await deps.signal(identity, kind);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) report(error);
    }
  };
  // Include the direct child in liveness checks, but use its owned handle to kill it.
  let parent: ProcessIdentity | null = null;
  try {
    parent = await captureProcessIdentity(child.pid, deps.start);
  } catch (error) {
    report(error);
  }
  for (const target of targets) await signal(target, "TERM");
  const killParent = (kind: "SIGTERM" | "SIGKILL") => {
    try {
      child.kill(kind);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) report(error);
    }
  };
  killParent("SIGTERM");
  const alive = async () => {
    for (const target of [...targets, ...(parent ? [parent] : [])]) {
      if (await isSameProcess(target, deps.start)) return true;
    }
    return false;
  };
  try {
    const end = deps.now() + graceMs;
    while (await alive()) {
      const remaining = end - deps.now();
      if (remaining <= 0) break;
      await deps.sleep(Math.min(50, remaining));
    }
  } catch (error) {
    report(error);
  }
  for (const target of targets) await signal(target, "KILL");
  let parentAlive = true;
  try {
    parentAlive = !parent || await isSameProcess(parent, deps.start);
  } catch (error) {
    report(error);
  }
  if (parentAlive) {
    console.error(
      `kill of ${command} did not complete within ${graceMs / 1000}s`,
    );
    killParent("SIGKILL");
  }
  try {
    const end = deps.now() + 1_000;
    while (await alive()) {
      if (deps.now() >= end) {
        report(new Error("processes still present after SIGKILL"));
        break;
      }
      await deps.sleep(10);
    }
  } catch (error) {
    report(error);
  }
}
