/**
 * `loop.ps1` installs the host program and writes its launch logs where
 * `vibecoder log-dir` says (Issue #6365).
 *
 * The PowerShell twin of the `loop.sh` cases in `log_dir_launcher_test.ts`.
 * Each case runs a sandboxed copy of the real `loop.ps1` with a stub
 * launcher, a stub installer wrapper and a stub program, and asserts where
 * the first cycle's `launch-*.log` lands:
 *
 * - the installer succeeds: the installed program's answer;
 * - it fails with a program already installed: that program's answer, and
 *   the supervisor says it is using it;
 * - it fails with none: `~/logs`, loudly, naming `log-dir`.
 *
 * Also pins, by reading the source, that neither PowerShell launcher reads
 * `$IsWindows`: Windows PowerShell 5.1 has no such variable, and `run.ps1`'s
 * StrictMode makes reading it a hard error.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { resolvePowerShell } from "./support/pwsh.ts";
import { executableLines } from "../lib/launcher_source.ts";

/** POSIX join: the behavioural cases run only where the stubs are shell scripts. */
const join = (...parts: string[]): string => parts.join("/");

/** tests/ → worker/deno/ → worker/ → repository root. */
const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);

const PWSH = await resolvePowerShell();
const ignore = PWSH === null || Deno.build.os === "windows";

type Installer = "succeeds" | "fails";

/**
 * A sandbox holding a copy of `loop.ps1`, a stub `run.ps1`, a stub
 * `infra/host/ensure-vibecoder.ps1` and a stub `vibecoder` on `bin/`.
 */
async function buildSandbox(tmpDir: string, installer: Installer) {
  await Deno.writeTextFile(
    join(tmpDir, "loop.ps1"),
    await Deno.readTextFile(join(REPO_ROOT, "loop.ps1")),
  );
  // A launcher that does nothing and succeeds: these cases are about the
  // supervisor's own log directory, not about launching.
  await Deno.writeTextFile(join(tmpDir, "run.ps1"), "exit 0\n");

  await Deno.mkdir(join(tmpDir, "worker", "deno"), { recursive: true });
  await Deno.writeTextFile(join(tmpDir, "worker", "deno", "mod.ts"), "");
  await Deno.writeTextFile(join(tmpDir, "worker", "deno", "deno.lock"), "");

  const binDir = join(tmpDir, "bin");
  await Deno.mkdir(binDir, { recursive: true });
  // container-restart-backoff still runs through deno: a one-second wait.
  await writeExecutable(join(binDir, "deno"), "#!/bin/bash\necho 1\n");
  // The program the installer reports answers the configured directory.
  await writeExecutable(
    join(binDir, "vibecoder"),
    `#!/bin/bash\n[[ "$1" == log-dir ]] && { printf '%s\\n' "${tmpDir}/resolved"; exit 0; }\nexit 1\n`,
  );

  await Deno.mkdir(join(tmpDir, "infra", "host"), { recursive: true });
  await Deno.writeTextFile(
    join(tmpDir, "infra", "host", "ensure-vibecoder.ps1"),
    installer === "succeeds"
      ? `Write-Output '${binDir}/vibecoder'\nexit 0\n`
      : `[Console]::Error.WriteLine('build failed')\nexit 1\n`,
  );
}

async function writeExecutable(path: string, text: string): Promise<void> {
  await Deno.writeTextFile(path, text);
  await Deno.chmod(path, 0o755);
}

/** A program installed where the launcher installs it, answering log-dir. */
async function installProgram(tmpDir: string): Promise<void> {
  const stateBin = join(tmpDir, "state", "bin");
  await Deno.mkdir(stateBin, { recursive: true });
  await writeExecutable(
    join(stateBin, "vibecoder"),
    `#!/bin/bash\n[[ "$1" == log-dir ]] && printf '%s\\n' "${tmpDir}/installed-answer"\n`,
  );
}

/** The launch-*.log names present in a directory, or none when it is absent. */
async function launchLogsIn(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.name.startsWith("launch-")) names.push(entry.name);
    }
  } catch {
    // Never created.
  }
  return names;
}

/**
 * Run `loop.ps1` until a launch log appears in any of `watch`, or 30 s pass,
 * then stop it. Returns its stderr.
 */
async function runLoopUntilLogged(
  tmpDir: string,
  watch: string[],
): Promise<string> {
  const pwshDir = PWSH!.includes("/")
    ? PWSH!.slice(0, PWSH!.lastIndexOf("/"))
    : "";
  const child = new Deno.Command(PWSH!, {
    args: ["-NoProfile", "-NonInteractive", "-File", join(tmpDir, "loop.ps1")],
    cwd: tmpDir,
    clearEnv: true,
    env: {
      LOOP_SLEEP_SECONDS: "1",
      PATH: [join(tmpDir, "bin"), pwshDir, "/usr/bin", "/bin"]
        .filter(Boolean).join(":"),
      HOME: tmpDir,
      VIBE_STATE_DIR: join(tmpDir, "state"),
      // Exported variables move nothing (Issue #1388).
      LAUNCH_LOG_DIR: join(tmpDir, "exported"),
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      POWERSHELL_TELEMETRY_OPTOUT: "1",
    },
    stdout: "null",
    stderr: "piped",
  }).spawn();
  const stderr = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      let found = false;
      for (const dir of watch) {
        if ((await launchLogsIn(dir)).length > 0) found = true;
      }
      if (found) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    try {
      child.kill("SIGKILL");
    } catch { /* already dead */ }
    await child.status;
  }
  return await stderr;
}

/** Every directory a launch log could land in, for one sandbox. */
function candidates(tmpDir: string): string[] {
  return ["resolved", "installed-answer", "logs", "exported"].map((d) =>
    join(tmpDir, d)
  );
}

Deno.test({
  name:
    "loop.ps1 - an installed program's log-dir answer is where the launch log goes (Issue #6365)",
  ignore,
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_loop_ps1_" });
    try {
      await buildSandbox(tmpDir, "succeeds");
      const stderr = await runLoopUntilLogged(tmpDir, candidates(tmpDir));
      assert(
        (await launchLogsIn(join(tmpDir, "resolved"))).length > 0,
        `the launch log must be written where the program says: ${stderr}`,
      );
      assertEquals(await launchLogsIn(join(tmpDir, "logs")), []);
      assertEquals(await launchLogsIn(join(tmpDir, "exported")), []);
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name:
    "loop.ps1 - a failed install keeps the installed program, which answers log-dir (Issue #6365)",
  ignore,
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_loop_ps1_" });
    try {
      await buildSandbox(tmpDir, "fails");
      await installProgram(tmpDir);
      const stderr = await runLoopUntilLogged(tmpDir, candidates(tmpDir));
      assertStringIncludes(stderr, "using the one already installed");
      assert(
        (await launchLogsIn(join(tmpDir, "installed-answer"))).length > 0,
        `the launch log must be written where the installed program says: ${stderr}`,
      );
      assertEquals(await launchLogsIn(join(tmpDir, "logs")), []);
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name:
    "loop.ps1 - with no program, the fallback to ~/logs is loud and names log-dir (Issue #6365)",
  ignore,
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_loop_ps1_" });
    try {
      await buildSandbox(tmpDir, "fails");
      const stderr = await runLoopUntilLogged(tmpDir, candidates(tmpDir));
      assertStringIncludes(stderr, "cannot resolve the log directory");
      assertStringIncludes(stderr, "log-dir");
      assert(
        (await launchLogsIn(join(tmpDir, "logs"))).length > 0,
        `the launch log must land in ~/logs: ${stderr}`,
      );
      assertEquals(await launchLogsIn(join(tmpDir, "resolved")), []);
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("loop.ps1 - PowerShell availability is reported, never assumed", () => {
  // Fail loud rather than silently passing an untested supervisor.
  if (Deno.build.os === "windows") return;
  assertEquals(PWSH === null, ignore);
  if (ignore) {
    console.warn(
      "loop.ps1 behavioural tests skipped: PowerShell (pwsh) is not " +
        "installed on this host. Set VIBE_PWSH to run them locally.",
    );
  }
});

Deno.test("PowerShell launchers read no $IsWindows (Issue #6365)", async () => {
  // Windows PowerShell 5.1 has no `$IsWindows`, and run.ps1's StrictMode
  // makes reading an undefined variable a hard error. Runs everywhere.
  for (const script of ["run.ps1", "loop.ps1"]) {
    const lines = executableLines(
      await Deno.readTextFile(join(REPO_ROOT, script)),
      "powershell",
    );
    const readers = lines.filter((line) => /\$IsWindows\b/.test(line));
    assertEquals(readers, [], `${script} must not read $IsWindows`);
  }
});
