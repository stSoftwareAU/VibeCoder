/**
 * Install the host Rust program once setup's probe passes (Issue #6364).
 *
 * The launchers build and install `vibecoder` through the host installer
 * wrappers (`infra/host/ensure-vibecoder.sh`, `infra/host/ensure-vibecoder.ps1`,
 * Issue #6363) before they need it. Setup runs the same wrapper once, after the
 * prerequisites are in place, so the first launch has nothing to build. The
 * wrapper is idempotent: a binary already at the `container/vibecoder` version
 * is left alone, so a second setup run changes nothing.
 *
 * The wrapper prints the installed path on stdout and says why it failed on
 * stderr, which this step passes straight through to the operator.
 */

import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";
import { findFilesOnPath, type PathFileSystem } from "./prerequisites.ts";

/** Join path parts with the host's separator (no `@std/path` in this tree). */
function join(...parts: string[]): string {
  const separator = parts[0]!.includes("\\") ? "\\" : "/";
  return parts.map((part, index) =>
    index === 0 ? part.replace(/[\\/]+$/, "") : part
  ).join(separator);
}

/** What running the wrapper produced. */
export interface HostInstallOutput {
  success: boolean;
  /** The wrapper's stdout: the installed executable's path. */
  stdout: string;
}

/** Runs one wrapper argv; stderr goes to the operator, not into the result. */
export type HostInstallRunner = (
  command: readonly string[],
) => Promise<HostInstallOutput>;

/** The PowerShell hosts the Windows wrapper can run under. */
export type WindowsPowerShell = "pwsh" | "powershell";

/** Options for {@link installHostVibecoder}. */
export interface HostInstallOptions {
  /** Host operating system, as `Deno.build.os` names it. */
  os?: string;
  env?: EnvLookup;
  runner?: HostInstallRunner;
  /** The file lookups the PowerShell search makes (testing). */
  pathFs?: PathFileSystem;
}

/**
 * The PowerShell host `run.ps1` runs the wrapper under: `pwsh` when it is on
 * PATH, else Windows PowerShell. The two keep separate execution policies, so
 * setup must pick the same one or a host the launcher can run is refused
 * here (Issue #6364).
 */
export async function windowsPowerShell(
  env: EnvLookup,
  fs: PathFileSystem = Deno,
): Promise<WindowsPowerShell> {
  const found = await findFilesOnPath("pwsh", "windows", env, fs);
  // With no PATH to read the search hands back the bare name, which says
  // nothing about whether pwsh is installed.
  return found.some((path) => path !== "pwsh") ? "pwsh" : "powershell";
}

/** The outcome {@link installHostVibecoder} reports. */
export type HostInstallResult =
  | { ok: true; path: string }
  | { ok: false; message: string };

/**
 * The directory the launchers install into: `$VIBE_STATE_DIR/bin`, else
 * `~/.vibe-coder/bin` (`run.sh` and `run.ps1` resolve the state dir the same
 * way).
 */
export function hostBinDirectory(os: string, env: EnvLookup): string {
  const state = env("VIBE_STATE_DIR");
  if (state) return join(state, "bin");
  const home = (os === "windows" ? env("USERPROFILE") : undefined) ??
    env("HOME") ?? (os === "windows" ? undefined : "/tmp");
  if (!home) {
    throw new Error("cannot find the home directory (set VIBE_STATE_DIR)");
  }
  return join(home, ".vibe-coder", "bin");
}

/**
 * The wrapper argv for this host: `bash ensure-vibecoder.sh` on Linux and
 * macOS, `ensure-vibecoder.ps1` under `powershell` on Windows (the host
 * {@link windowsPowerShell} picks; the script supports 5.1). Like `run.ps1`,
 * it leaves the execution policy as the host set it.
 */
export function hostInstallCommand(
  repoRoot: string,
  os: string,
  env: EnvLookup,
  powershell: WindowsPowerShell = "powershell",
): string[] {
  const bin = hostBinDirectory(os, env);
  if (os === "windows") {
    return [
      powershell,
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(repoRoot, "infra", "host", "ensure-vibecoder.ps1"),
      "-Checkout",
      repoRoot,
      "-BinDirectory",
      bin,
    ];
  }
  return [
    "bash",
    join(repoRoot, "infra", "host", "ensure-vibecoder.sh"),
    repoRoot,
    bin,
  ];
}

/** The programs {@link hostInstallCommand} starts: the wrappers' shells. */
const WRAPPER_SHELLS: ReadonlySet<string> = new Set([
  "bash",
  "pwsh",
  "powershell",
]);

/**
 * Run the wrapper with stderr shown to the operator and no stdin. Only a
 * wrapper's shell is started: this is not a general command runner.
 */
const defaultRunner: HostInstallRunner = async (command) => {
  const [program, ...args] = command;
  if (program === undefined || !WRAPPER_SHELLS.has(program)) {
    throw new Error(
      `host vibecoder install: refusing to start ${program ?? "nothing"}; ` +
        `only the installer wrapper runs here`,
    );
  }
  const output = await new Deno.Command(program, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "inherit",
  }).output();
  return {
    success: output.success,
    stdout: new TextDecoder().decode(output.stdout),
  };
};

/**
 * Build and install the host Rust program through the installer wrapper.
 *
 * @param repoRoot - The checkout setup runs from
 * @returns The installed path, or why the install did not happen
 */
export async function installHostVibecoder(
  repoRoot: string,
  opts: HostInstallOptions = {},
): Promise<HostInstallResult> {
  const os = opts.os ?? Deno.build.os;
  const env = opts.env ?? processEnvLookup;
  const runner = opts.runner ?? defaultRunner;
  let command: string[];
  try {
    command = hostInstallCommand(
      repoRoot,
      os,
      env,
      os === "windows"
        ? await windowsPowerShell(env, opts.pathFs ?? Deno)
        : "powershell",
    );
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
  let output: HostInstallOutput;
  try {
    output = await runner(command);
  } catch (error) {
    return {
      ok: false,
      message: `could not run ${command[0]}: ${(error as Error).message}`,
    };
  }
  const path = output.stdout.trim();
  if (!output.success || path === "") {
    return {
      ok: false,
      message:
        "could not install the host vibecoder executable (see the installer's message above)",
    };
  }
  return { ok: true, path };
}
