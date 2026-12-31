/**
 * Issue #872: one resolution of the log directory, honoured everywhere.
 *
 * `LOG_DIR` was read by `loop.sh:56` and ignored by `run.sh` and
 * `container_launch.ts`, which both hardcoded `$HOME/logs`. Setting it
 * therefore **split** the logs: `launch-*.log` moved, `run_core.log` and
 * every `worker-*.log` did not, with nothing reporting that the setting had
 * been half-applied.
 *
 * The container mount made it worse than cosmetic. `logDir` is the fleet's
 * only writable host path — the checkout is mounted read-only and work and
 * approval state are named volumes — so the worker's own logs could not be
 * relocated at all, which is the one host path an operator may legitimately
 * need to move (a different volume, a log-shipping directory, somewhere the
 * platform already rotates).
 *
 * Issue #873 moved the default off `$HOME/logs` and onto the platform's own
 * standard location, and Issue #1388 removed the two environment overrides
 * that used to sit above it: on the host, `.config.json` is the only
 * configuration, so `LAUNCH_LOG_DIR` and `LOG_DIR` are ignored rather than
 * honoured. The defaults themselves are covered by `log_dir_default_test.ts`;
 * what this suite pins is that nothing in the environment moves the answer.
 *
 * The rule is `vibecoder log-dir` now (Issue #6365); these cases ask it.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals } from "@std/assert";
import { logDirFor, onlyOn } from "./support/log_dir_program.ts";

const HOME = { HOME: "/home/vibe" };

Deno.test({
  name:
    "log dir - falls back to the platform default when nothing is set (Issues #872, #873)",
  ignore: onlyOn("linux"),
  async fn() {
    // Was `$HOME/logs` until Issue #873 moved the default onto the platform's
    // own location; the fallback step in the chain is what this asserts.
    assertEquals(
      (await logDirFor(HOME)).logDir,
      "/home/vibe/.local/state/vibe-coder",
    );
  },
});

Deno.test({
  name: "log dir - LOG_DIR is ignored (Issue #1388)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({ ...HOME, LOG_DIR: "/var/log/vibe" })).logDir,
      "/home/vibe/.local/state/vibe-coder",
      "an exported LOG_DIR must not move the directory",
    );
  },
});

Deno.test({
  name: "log dir - LAUNCH_LOG_DIR is ignored too (Issue #1388)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({
        ...HOME,
        LAUNCH_LOG_DIR: "/var/log/launch",
        LOG_DIR: "/var/log/vibe",
      })).logDir,
      "/home/vibe/.local/state/vibe-coder",
      "neither variable, nor both together, moves the directory",
    );
  },
});

Deno.test("log dir - only the config key moves it (Issues #873, #1388)", async () => {
  assertEquals(
    (await logDirFor(
      { ...HOME, LAUNCH_LOG_DIR: "/var/log/launch", LOG_DIR: "/var/log/vibe" },
      "/srv/vibe-logs",
    )).logDir,
    "/srv/vibe-logs",
  );
});

Deno.test({
  name:
    "log dir - a blank or hostile value can never become the path (Issue #872)",
  ignore: onlyOn("linux"),
  async fn() {
    // An exported-but-empty variable once meant the empty string, which would
    // have mounted the wrong host path into the container. The variables are
    // ignored now; this pins that nothing they carry can leak into the answer.
    const cases: Record<string, string>[] = [
      { LOG_DIR: "" },
      { LOG_DIR: "   " },
      { LAUNCH_LOG_DIR: "", LOG_DIR: "/var/log/vibe" },
      { LAUNCH_LOG_DIR: "relative/dir" },
    ];
    for (const vars of cases) {
      assertEquals(
        (await logDirFor({ ...HOME, ...vars })).logDir,
        "/home/vibe/.local/state/vibe-coder",
        `must resolve to the default regardless of ${JSON.stringify(vars)}`,
      );
    }
  },
});

Deno.test({
  name: "log dir - a Windows host spells the default its own way (Issue #872)",
  ignore: onlyOn("windows"),
  async fn() {
    const resolved =
      (await logDirFor({ USERPROFILE: "C:\\Users\\vibe" })).logDir;
    assertEquals(resolved.includes("logs"), true);
    assertEquals(resolved.startsWith("C:"), true);
    assertEquals(resolved.includes("/"), false, "no POSIX separators leak in");
  },
});
