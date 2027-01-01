/**
 * Each launcher starts a host `vibecoder` that refuses an unlisted program
 * (Issue #6242).
 *
 * `run.sh`, `loop.sh`, `run.ps1` and `loop.ps1` install or select the host
 * program and start it (today for `log-dir`, Issue #6365). Here the program at
 * that place is a wrapper round the real one: on the launcher's first
 * `log-dir` call it asks `start-process`, in the environment and PATH the
 * launcher gave it, to run `curl` under every command group, and `git` under
 * its own group as a control.
 *
 * One more `loop.sh` case proves that nothing the launcher started is still
 * writing in its directory once the run returns (Issue #6565).
 *
 * Australian English spelling throughout (behaviour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  BASH_LAUNCHER,
  type LauncherInvocation,
  POWERSHELL_LAUNCHER,
  REPO_ROOT,
  runLauncher,
  setupHarness,
} from "./fixtures/launcher_harness.ts";
import { realVibecoderPath } from "./support/log_dir_program.ts";
import { pollUntil } from "./support/poll.ts";
import { resolvePowerShell } from "./support/pwsh.ts";

const GROUPS = ["gh", "git", "python-gate"];
const PWSH = await resolvePowerShell();
const windows = Deno.build.os === "windows";

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Install the probing wrapper at `program`, and a `curl` stub in `binDir`. */
async function installProbe(dir: string, program: string, binDir: string) {
  await writeExecutableScript(
    program,
    `#!/bin/bash
real=${quote(realVibecoderPath())}
record=${quote(`${dir}/probe`)}
if [[ "$1" == log-dir && ! -e "$record" ]]; then
  mkdir -p "$record.partial"
  for group in ${GROUPS.join(" ")}; do
    "$real" start-process --group "$group" --timeout-ms 10000 -- curl probe \\
      </dev/null >"$record.partial/$group.out" 2>"$record.partial/$group.err"
    echo $? >"$record.partial/$group.code"
  done
  "$real" start-process --group git --timeout-ms 10000 -- git --version \\
    </dev/null >"$record.partial/control.out" 2>&1
  echo $? >"$record.partial/control.code"
  mv "$record.partial" "$record"
fi
exec "$real" "$@"
`,
  );
  await writeExecutableScript(
    `${binDir}/curl`,
    `#!/bin/bash\necho "$*" >>${quote(`${dir}/curl-ran`)}\n`,
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** A launcher's directory; `run` sets it up, runs it and returns its stderr. */
interface Prepared {
  dir: string;
  run: () => Promise<string>;
}

/** `run.sh` or `run.ps1`, under the shared launcher harness. */
async function prepareRun(launcher: LauncherInvocation): Promise<Prepared> {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  return {
    dir: harness.tmpDir,
    run: async () => {
      await installProbe(
        harness.tmpDir,
        `${harness.env.HOME}/.vibe-coder/bin/vibecoder`,
        `${harness.tmpDir}/bin`,
      );
      const outcome = await runLauncher(harness, launcher);
      assertEquals(outcome.code, 0, outcome.stderr);
      return outcome.stderr;
    },
  };
}

/**
 * A copy of `loop.sh` or `loop.ps1` with a stub launcher, a stub `deno` and a
 * stub host installer that reports the wrapper's path. `run` kills the launcher
 * once the file `ready` appears in its directory, and returns only once every
 * process the launcher started has ended.
 */
async function prepareLoop(
  source: string,
  ready = "probe",
): Promise<Prepared> {
  const loop = source.slice(source.lastIndexOf("/") + 1);
  const dir = await Deno.makeTempDir({ prefix: "vibe_loop_start_" });
  const program = `${dir}/state/bin/vibecoder`;
  const run = async () => {
    for (const sub of ["bin", "state/bin", "worker/deno", "infra/host"]) {
      await Deno.mkdir(`${dir}/${sub}`, { recursive: true });
    }
    await Deno.copyFile(source, `${dir}/${loop}`);
    for (const file of ["mod.ts", "deno.lock"]) {
      await Deno.writeTextFile(`${dir}/worker/deno/${file}`, "");
    }
    await Deno.writeTextFile(`${dir}/config.json`, "{}");
    await writeExecutableScript(`${dir}/bin/deno`, "#!/bin/bash\necho 1\n");
    if (loop === "loop.sh") {
      await writeExecutableScript(`${dir}/run.sh`, "#!/bin/bash\nexit 0\n");
      await Deno.writeTextFile(
        `${dir}/infra/host/ensure-vibecoder.sh`,
        `printf '%s\\n' ${quote(program)}\n`,
      );
    } else {
      await Deno.writeTextFile(`${dir}/run.ps1`, "exit 0\n");
      await Deno.writeTextFile(
        `${dir}/infra/host/ensure-vibecoder.ps1`,
        `Write-Output '${program.replaceAll("'", "''")}'\nexit 0\n`,
      );
    }
    await installProbe(dir, program, `${dir}/bin`);

    const [command, args] = loop === "loop.sh"
      ? ["bash", [`${dir}/${loop}`]]
      : [PWSH!, [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        `${dir}/${loop}`,
      ]];
    const pwshDir = PWSH?.includes("/")
      ? PWSH.slice(0, PWSH.lastIndexOf("/"))
      : "";
    // Everything the launcher starts inherits descriptor 9, a second copy of the
    // stderr pipe, even a command whose stderr is discarded. So the end of
    // `stderr` means all of them have ended and nothing still writes under `dir`
    // (Issue #6565).
    const child = new Deno.Command("bash", {
      args: ["-c", 'exec "$@" 9>&2', "bash", command, ...args],
      cwd: dir,
      clearEnv: true,
      env: {
        LOOP_SLEEP_SECONDS: "1",
        PATH: [`${dir}/bin`, pwshDir, Deno.env.get("PATH")]
          .filter(Boolean).join(":"),
        HOME: dir,
        VIBE_STATE_DIR: `${dir}/state`,
        CONFIG_PATH: `${dir}/config.json`,
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        POWERSHELL_TELEMETRY_OPTOUT: "1",
      },
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const stderr = new Response(child.stderr).text();
    // A record that never appears is reported below, with the stderr.
    await pollUntil(`the ${ready} record`, () => exists(`${dir}/${ready}`), {
      limitMs: 60_000,
    }).catch(() => {});
    try {
      child.kill("SIGKILL");
    } catch (error) {
      // Deno's answer for a child that has already exited.
      if (!(error instanceof TypeError)) throw error;
    }
    await child.status;
    return await stderr;
  };
  return { dir, run };
}

// The probing host program is a POSIX shell script, so Windows cannot run it;
// the `.ps1` launchers also need PowerShell.
const LAUNCHERS = [
  {
    name: "run.sh",
    ignore: windows,
    prepare: () => prepareRun(BASH_LAUNCHER),
  },
  {
    name: "loop.sh",
    ignore: windows,
    prepare: () => prepareLoop(`${REPO_ROOT}/loop.sh`),
  },
  {
    name: "run.ps1",
    ignore: windows || POWERSHELL_LAUNCHER === null,
    prepare: () => prepareRun(POWERSHELL_LAUNCHER!),
  },
  {
    name: "loop.ps1",
    ignore: windows || PWSH === null,
    prepare: () => prepareLoop(`${REPO_ROOT}/loop.ps1`),
  },
];

for (const { name, ignore, prepare } of LAUNCHERS) {
  Deno.test({
    name:
      `${name} - the host program it starts refuses an unlisted program for every group (Issue #6242)`,
    ignore,
    async fn() {
      const { dir, run } = await prepare();
      try {
        const stderr = await run();
        const record = `${dir}/probe`;
        assert(
          await exists(record),
          `${name} never made its log-dir call: ${stderr}`,
        );
        const read = async (file: string) =>
          (await Deno.readTextFile(`${record}/${file}`)).trim();

        const probed: string[] = [];
        for await (const entry of Deno.readDir(record)) {
          const group = entry.name.match(/^(.+)\.code$/)?.[1];
          if (group && group !== "control") probed.push(group);
        }
        assertEquals(probed.sort(), GROUPS);
        for (const group of GROUPS) {
          const said = await read(`${group}.err`);
          assertEquals(await read(`${group}.code`), "126", said);
          assert(
            said.split("\n").includes(
              `vibecoder start-process: refused: program "curl" is not on the ${group} list`,
            ),
            `${group}: ${said}`,
          );
        }
        assert(!await exists(`${dir}/curl-ran`), "curl must never run");

        const control = await read("control.out");
        assertEquals(await read("control.code"), "0", control);
        assertStringIncludes(control, "git version");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  });
}

Deno.test({
  name:
    "loop.sh - nothing it started is still writing once the run returns (Issue #6565)",
  ignore: windows,
  async fn() {
    const { dir, run } = await prepareLoop(
      `${REPO_ROOT}/loop.sh`,
      "mkdir-started",
    );
    try {
      await Deno.mkdir(`${dir}/bin`, { recursive: true });
      // loop.sh discards this command's stderr, so the stderr pipe alone does
      // not show it is running. loop.sh is killed only once the stub has started,
      // so the stub's `$PPID` is loop.sh and not init.
      await writeExecutableScript(
        `${dir}/bin/mkdir`,
        `#!/bin/bash
if [[ "$*" != *${quote(`${dir}/probe`)}* ]]; then
  : >${quote(`${dir}/mkdir-started`)}
  while kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done
  sleep 1
  /bin/mkdir "$@"
  : >${quote(`${dir}/mkdir-ended`)}
  exit 0
fi
exec /bin/mkdir "$@"
`,
      );

      const stderr = await run();

      assert(
        await exists(`${dir}/mkdir-started`),
        `loop.sh never created its log directory: ${stderr}`,
      );
      assert(
        await exists(`${dir}/mkdir-ended`),
        "a mkdir loop.sh started was still to write when the run returned",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
