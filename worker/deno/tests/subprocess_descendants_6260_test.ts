import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  _resetKillGraceMsForTests,
  _setKillGraceMsForTests,
  commandOutputWithTimeout,
  runWithTimeout,
} from "../lib/subprocess_timeout.ts";

// A FIFO handshake installs the descendant's handler before the parent waits.
for (const wrapper of ["run", "output"] as const) {
  for (const mode of ["normal", "ignore", "queued"]) {
    const ignoreTerm = mode === "ignore";
    Deno.test(`timeout ${wrapper} stops descendants (mode: ${mode})`, async () => {
      const dir = await Deno.makeTempDir();
      const script = `mkfifo "$1/ready"
bash -c '${
        ignoreTerm ? 'trap "" TERM;' : ""
      } echo "$BASHPID" > "$1/pid"; ps -p "$BASHPID" -o lstart= > "$1/start"; echo ready > "$1/ready"; ${
        mode === "queued"
          ? 'sleep 60; echo escaped > "$1/escaped"; sleep 61'
          : "exec sleep 60"
      }' child "$1" &
read -r ready < "$1/ready"
echo "$ready" > "$1/handshake"
wait`;
      _setKillGraceMsForTests(100);
      try {
        if (wrapper === "run") {
          const result = await runWithTimeout("bash", [
            "-c",
            script,
            "parent",
            dir,
          ], { timeoutMs: 700 });
          assert(result.ok);
          assertEquals(result.value.code, 124);
          assertEquals(result.value.timedOut, true);
        } else {
          await assertRejects(
            () =>
              commandOutputWithTimeout("bash", {
                args: ["-c", script, "parent", dir],
                timeoutMs: 700,
              }),
            Error,
            "bash timed out after 700ms",
          );
        }
        assertEquals(
          (await Deno.readTextFile(`${dir}/handshake`)).trim(),
          "ready",
        );
        if (mode === "queued") {
          await assertRejects(
            () => Deno.readTextFile(`${dir}/escaped`),
            Deno.errors.NotFound,
          );
        }
        const pid = Number(await Deno.readTextFile(`${dir}/pid`));
        const state = await new Deno.Command("ps", {
          args: ["-p", String(pid), "-o", "stat="],
          stdout: "piped",
          signal: AbortSignal.timeout(1_000),
        }).output();
        assertEquals(
          state.success &&
            !new TextDecoder().decode(state.stdout).trim().startsWith("Z"),
          false,
          `descendant ${pid} still running`,
        );
      } finally {
        _resetKillGraceMsForTests();
        await killFixture(dir);
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}

async function killFixture(dir: string): Promise<void> {
  try {
    const pid = Number(await Deno.readTextFile(`${dir}/pid`));
    const start = await new Deno.Command("ps", {
      args: ["-p", String(pid), "-o", "lstart="],
      stdout: "piped",
      signal: AbortSignal.timeout(1_000),
    }).output();
    if (
      start.success &&
      new TextDecoder().decode(start.stdout).trim() ===
        (await Deno.readTextFile(`${dir}/start`)).trim()
    ) {
      Deno.kill(pid, "SIGKILL");
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
