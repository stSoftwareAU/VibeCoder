/**
 * Runs `infra/host/launchagent-guard.sh` against a stub `launchctl`.
 *
 * Each case is a state a real host was, or can be, left in; the assertions are
 * on what the guard asked launchd to do and what it left on disk.
 *
 * Australian English spelling throughout (behaviour, honoured).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { pollUntil } from "./support/poll.ts";

const GUARD =
  new URL("../../../infra/host/launchagent-guard.sh", import.meta.url).pathname;
const LABEL = "com.vibe.auto-issue-worker";

/** Records every call; answers from files in the test's own directory. */
const LAUNCHCTL = `#!/bin/bash
root="$(cd "$(dirname "$0")/.." && pwd)"
printf '%s\\n' "$*" >>"$root/calls"
case "$1" in
  print)
    case "$2" in
      */*/*) [ -f "$root/loaded" ] || exit 113; cat "$root/loaded" ;;
      *) [ ! -f "$root/logged-out" ] ;;
    esac ;;
  print-disabled) cat "$root/disabled" 2>/dev/null ;;
  kickstart)
    # launchd ends the launcher alone; what it started is left running.
    if [ -f "$root/launcher" ]; then
      pid="$(cat "$root/launcher")"
      kill -KILL "$pid"
      while kill -0 "$pid" 2>/dev/null; do sleep 0.05; done
    fi ;;
esac
exit $?
`;

interface Host {
  root: string;
  plist: string;
  guard(): Promise<number>;
  /** The state-changing launchctl verbs the guard used. */
  actions(): Promise<string[]>;
}

async function withHost(fn: (host: Host) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir();
  try {
    for (const dir of ["bin", "state", "agents", "logs"]) {
      await Deno.mkdir(`${root}/${dir}`);
    }
    await Deno.writeTextFile(`${root}/bin/launchctl`, LAUNCHCTL, {
      mode: 0o755,
    });
    await Deno.writeTextFile(`${root}/state/agent.plist`, "<plist/>");
    await Deno.writeTextFile(
      `${root}/state/launch-agent-dir`,
      `${root}/agents`,
    );
    await Deno.writeTextFile(`${root}/state/log-dir`, `${root}/logs`);
    const plist = `${root}/agents/${LABEL}.plist`;
    await Deno.writeTextFile(plist, "<plist/>");
    await fn({
      root,
      plist,
      async guard() {
        const output = await new Deno.Command("bash", {
          args: [GUARD, `${root}/state`],
          clearEnv: true,
          env: { PATH: `${root}/bin:/usr/bin:/bin` },
        }).output();
        return output.code;
      },
      async actions() {
        const calls = await Deno.readTextFile(`${root}/calls`).catch(() => "");
        return calls.split("\n").map((call) => call.split(" ")[0] ?? "")
          .filter((verb) => verb !== "" && !verb.startsWith("print"));
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** launchd holds a running launcher whose newest log is `minutes` old. */
async function running(
  host: Host,
  minutes: number,
  pid = 4242,
): Promise<void> {
  await Deno.writeTextFile(
    `${host.root}/loaded`,
    `\tstate = running\n\tpid = ${pid}\n`,
  );
  const log = `${host.root}/logs/run_core.log`;
  await Deno.writeTextFile(log, "x");
  const when = new Date(Date.now() - minutes * 60_000);
  await Deno.utime(log, when, when);
}

/** Record that an earlier check already found launcher `pid` silent. */
async function seenSilent(
  host: Host,
  pid: number,
  secondsAgo: number,
): Promise<void> {
  await Deno.writeTextFile(
    `${host.root}/state/silent-since`,
    `${pid} ${Math.floor(Date.now() / 1000) - secondsAgo}\n`,
  );
}

/** Starts a child that outlives it, as a hung build outlives its launcher. */
const LAUNCHER = `#!/bin/bash
sleep 300 &
echo "$!" >"$1/child"
echo "$$" >"$1/launcher"
wait
`;

/**
 * Run a real launcher and hand `fn` its pid and its child's. `set -m` gives
 * each job a process group of its own, so the launcher leads that group when
 * it is the job, and only belongs to it when the job is a shell around it.
 */
async function withLauncher(
  host: Host,
  leadsGroup: boolean,
  fn: (launcher: number, child: number) => Promise<void>,
): Promise<void> {
  await Deno.writeTextFile(`${host.root}/launcher.sh`, LAUNCHER);
  const start = 'bash "$1/launcher.sh" "$1"';
  const job = leadsGroup ? start : `(${start}; true)`;
  const parent = new Deno.Command("bash", {
    args: [
      "-c",
      `set -m; ${job} & echo "$!" >"$1/group"; wait`,
      "_",
      host.root,
    ],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const pidIn = async (name: string) =>
    Number(await Deno.readTextFile(`${host.root}/${name}`).catch(() => ""));
  try {
    await pollUntil(
      "the launcher to start",
      async () => await pidIn("launcher") > 0 && await pidIn("group") > 0,
    );
    await fn(await pidIn("launcher"), await pidIn("child"));
  } finally {
    const group = await pidIn("group");
    if (group > 0) {
      await new Deno.Command("bash", {
        args: ["-c", `kill -KILL -- "-$1" 2>/dev/null; true`, "_", `${group}`],
      }).output();
    }
    await parent.status;
  }
}

/** Whether `pid` still runs; one that ended but is not yet reaped does not. */
async function alive(pid: number): Promise<boolean> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-o", "stat=", "-p", `${pid}`],
  }).output();
  const state = new TextDecoder().decode(stdout).trim();
  return state !== "" && !state.startsWith("Z");
}

Deno.test("launchagent guard - an agent launchd has lost is loaded again", async () => {
  await withHost(async (host) => {
    assertEquals(await host.guard(), 0);
    assertEquals(await host.actions(), ["bootstrap"]);
    assertStringIncludes(
      await Deno.readTextFile(`${host.root}/logs/launchagent-guard.log`),
      "loaded it again",
    );
  });
});

Deno.test("launchagent guard - a missing plist is restored before it is loaded", async () => {
  await withHost(async (host) => {
    await Deno.remove(host.plist);
    assertEquals(await host.guard(), 0);
    assertEquals(await Deno.readTextFile(host.plist), "<plist/>");
    assertEquals(await host.actions(), ["bootstrap"]);
  });
});

Deno.test("launchagent guard - a launcher that is writing logs is left alone", async () => {
  await withHost(async (host) => {
    await running(host, 1);
    await seenSilent(host, 4242, 300);
    assertEquals(await host.guard(), 0);
    assertEquals(await host.actions(), []);
  });
});

Deno.test("launchagent guard - a silent launcher is restarted on the second check, not the first", async () => {
  await withHost(async (host) => {
    await running(host, 180);
    assertEquals(await host.guard(), 0);
    assertEquals(await host.actions(), []);

    await seenSilent(host, 4242, 300);
    assertEquals(await host.guard(), 0);
    assertEquals(await host.actions(), ["kickstart"]);
  });
});

Deno.test("launchagent guard - a restart ends what the stuck launcher left running", async () => {
  await withHost((host) =>
    withLauncher(host, true, async (launcher, child) => {
      await running(host, 180, launcher);
      await seenSilent(host, launcher, 300);
      assertEquals(await alive(child), true);
      assertEquals(await host.guard(), 0);
      assertEquals(await host.actions(), ["kickstart"]);
      assertEquals(await alive(child), false);
    })
  );
});

Deno.test("launchagent guard - a restart spares a process group the launcher does not lead", async () => {
  await withHost((host) =>
    withLauncher(host, false, async (launcher, child) => {
      await running(host, 180, launcher);
      await seenSilent(host, launcher, 300);
      assertEquals(await host.guard(), 0);
      assertEquals(await host.actions(), ["kickstart"]);
      assertEquals(await alive(child), true);
    })
  );
});

Deno.test("launchagent guard - an old sighting, or another launcher's, does not count as the first check", async () => {
  await withHost(async (host) => {
    await running(host, 180);
    // The Mac slept between the two checks.
    await seenSilent(host, 4242, 7200);
    await host.guard();
    await seenSilent(host, 99, 300);
    await host.guard();
    assertEquals(await host.actions(), []);
  });
});

Deno.test("launchagent guard - does nothing when logged out, disabled or uninstalled", async () => {
  for (const state of ["logged-out", "disabled", "uninstalled"]) {
    await withHost(async (host) => {
      if (state === "uninstalled") {
        await Deno.remove(`${host.root}/state/agent.plist`);
      } else {
        await Deno.writeTextFile(
          `${host.root}/${state}`,
          `\t"${LABEL}" => disabled\n`,
        );
      }
      assertEquals(await host.guard(), 0);
      assertEquals(await host.actions(), [], state);
    });
  }
});
