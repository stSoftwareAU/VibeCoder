/** Single-pid signalling with the worker's agent-account permission fallback. */
import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import { asUntrustedUser } from "./untrusted_command_env.ts";

export interface ProcessSignalDeps {
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  run?: (argv: string[]) => Promise<{ code: number; stderr: string }>;
  /** Recheck identity immediately before a cross-account retry. */
  stillSame?: () => Promise<boolean>;
}

export async function signalWorkerProcess(
  pid: number,
  signal: "TERM" | "KILL",
  deps: ProcessSignalDeps = {},
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("Process signal requires a positive PID");
  }
  try {
    (deps.signal ?? Deno.kill)(pid, signal === "TERM" ? "SIGTERM" : "SIGKILL");
    return;
  } catch (err) {
    if (!(err instanceof Deno.errors.PermissionDenied)) throw err;
  }
  if (deps.stillSame && !(await deps.stillSame())) return;
  const run = deps.run ?? (async ([executable, ...args]: string[]) => {
    const out = await commandOutputWithTimeout(executable!, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "piped",
      timeoutMs: 5_000,
      cleanupDescendants: false,
    });
    return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
  });
  const result = await run(
    asUntrustedUser(["kill", "-s", signal, String(pid)], { enabled: true }),
  );
  if (result.code !== 0) {
    throw new Error(
      `sudo -n -u agent -- kill exited ${result.code}: ${
        result.stderr.split("\n")[0]?.trim() ?? ""
      }`,
    );
  }
}
