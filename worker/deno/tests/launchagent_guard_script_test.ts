/**
 * Runs `infra/host/launchagent-guard.sh` against a stub `launchctl`.
 *
 * Each case is a state a real host was, or can be, left in; the assertions are
 * on what the guard asked launchd to do and what it left on disk.
 *
 * Australian English spelling throughout (behaviour, honoured).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";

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
async function running(host: Host, minutes: number): Promise<void> {
  await Deno.writeTextFile(
    `${host.root}/loaded`,
    "\tstate = running\n\tpid = 4242\n",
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
