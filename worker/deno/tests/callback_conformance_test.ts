/**
 * Tests for the callback conformance fixture (Issue #807, parent #796).
 *
 * The fixture is what an external extension runs to prove the post-run
 * callback contract holds where it is deployed. These tests drive the fixture
 * itself: it must pass against a conforming environment, and it must **fail
 * loudly** against a hook that does not conform — a fixture that cannot go red
 * proves nothing.
 *
 * Every case runs against both the TypeScript fixture and its Rust port,
 * `vibecoder callback-conformance` (Issue #6241), where it can be driven.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  type CallbackConformanceReport,
  CONFORMANCE_CHECK_IDS,
  type ConformanceCheckId,
  type ConformanceHooks,
  formatConformanceReport,
  runCallbackConformance,
  writeHook,
} from "../lib/callback_conformance.ts";
import { runWithTimeout } from "../lib/subprocess_timeout.ts";
import { callbackConformanceCommand } from "../commands/callback_conformance.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { rustConformance } from "./fixtures/vibecoder_conformance.ts";

const notPosix = Deno.build.os === "windows";

/** One implementation of the fixture, as the cases below drive it. */
interface Subject {
  label: string;
  conformance(
    options?: { hooks?: ConformanceHooks; timeoutSeconds?: number },
  ): Promise<CallbackConformanceReport>;
  command(
    args: Record<string, unknown>,
  ): Promise<{ success: boolean; message: string }>;
}

const TYPESCRIPT: Subject = {
  label: "",
  conformance: (options) => runCallbackConformance(options),
  command: (args) =>
    callbackConformanceCommand.execute(args, buildDefaultWorkerConfig()),
};

const RUST: Subject = {
  label: " [Rust]",
  conformance: async ({ hooks, timeoutSeconds } = {}) => {
    const result = await rustConformance({
      ...hooks,
      ...(timeoutSeconds !== undefined
        ? { "timeout-seconds": timeoutSeconds }
        : {}),
    });
    assert(result.data, result.message);
    return result.data;
  },
  command: (args) => rustConformance(args),
};

/** Register one case against each implementation. */
function contractTest(
  test: { name: string; ignore: boolean; fn(subject: Subject): Promise<void> },
): void {
  for (const subject of [TYPESCRIPT, RUST]) {
    Deno.test({
      name: `${test.name}${subject.label}`,
      ignore: test.ignore,
      fn: () => test.fn(subject),
    });
  }
}

/** As {@link contractTest}; only the Rust refusal needs a POSIX host. */
function refusalTest(name: string, fn: (subject: Subject) => Promise<void>) {
  for (const subject of [TYPESCRIPT, RUST]) {
    Deno.test({
      name: `${name}${subject.label}`,
      ignore: notPosix && subject === RUST,
      fn: () => fn(subject),
    });
  }
}

/** Scratch directory for hooks written by a test. */
async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-conformance-test-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** The check with this id, or a failed assertion naming what was returned. */
function check(
  checks: readonly {
    id: ConformanceCheckId;
    passed: boolean;
    detail: string;
  }[],
  id: ConformanceCheckId,
) {
  const found = checks.find((c) => c.id === id);
  assert(
    found,
    `no check named ${id} in ${checks.map((c) => c.id).join(", ")}`,
  );
  return found;
}

contractTest({
  name:
    "callback_conformance - the fixture proves all seven contract properties in this environment",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    const report = await conformance();

    assertEquals(
      report.checks.map((c) => c.id),
      [...CONFORMANCE_CHECK_IDS],
      "every documented check runs, in the documented order",
    );
    for (const one of report.checks) {
      assert(one.passed, `${one.id} failed: ${one.detail}`);
      assert(one.title !== "", `${one.id} has no title`);
      assert(one.detail !== "", `${one.id} reported no detail`);
    }
    assert(report.passed);
  },
});

contractTest({
  name:
    "callback_conformance - an extension's own hooks are driven through the real contract",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    await withDir(async (dir) => {
      const marker = `${dir}/extension-ran.txt`;
      const hooks = {
        success: await writeHook(dir, "s.sh", `echo success >> "${marker}"`),
        failure: await writeHook(dir, "f.sh", `echo failure >> "${marker}"`),
        always: await writeHook(dir, "a.sh", `echo always >> "${marker}"`),
      };

      const report = await conformance({ hooks });

      assert(report.passed, formatConformanceReport(report));
      assertEquals(report.hooks, hooks, "the report echoes the hooks it drove");
      // The extension's own executables really ran: success and failure once
      // each (one per scenario), and always alongside both.
      const ran = (await Deno.readTextFile(marker)).split("\n").filter((l) =>
        l !== ""
      );
      assertEquals(ran.filter((l) => l === "success").length, 1);
      assertEquals(ran.filter((l) => l === "failure").length, 1);
      assert(ran.filter((l) => l === "always").length >= 2, ran.join(","));
    });
  },
});

contractTest({
  name:
    "callback_conformance - a hook that exits non-zero fails the conformance run",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    await withDir(async (dir) => {
      const report = await conformance({
        hooks: { success: await writeHook(dir, "s.sh", "exit 3") },
      });

      assertEquals(report.passed, false);
      const one = check(report.checks, "success-then-always");
      assertEquals(one.passed, false);
      assert(one.detail.includes("failed"), one.detail);
      // The failure hook was never asked to run, so its check still passes.
      assertEquals(check(report.checks, "failure-then-always").passed, true);
    });
  },
});

contractTest({
  name:
    "callback_conformance - a hook path that cannot be spawned fails loudly, never quietly",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    await withDir(async (dir) => {
      const report = await conformance({
        hooks: { always: `${dir}/does-not-exist.sh` },
      });

      assertEquals(report.passed, false);
      const cause = "No such file or directory";
      for (
        const id of [
          "success-then-always",
          "failure-then-always",
          "always-after-outcome-fault",
        ] as const
      ) {
        const one = check(report.checks, id);
        assertEquals(one.passed, false, `${id}: ${one.detail}`);
        assert(one.detail.includes("spawn_failed"), one.detail);
        assert(one.detail.includes(cause), one.detail);
        assert(one.detail.includes(`${dir}/does-not-exist.sh`), one.detail);
      }
      // One invocation failed to spawn here, so its cause is printed once.
      const ordered = check(report.checks, "success-then-always").detail;
      assertEquals(ordered.split(cause).length - 1, 1, ordered);
    });
  },
});

// TypeScript only (needs the `run` seam); its Rust twin is
// `a_fixture_hook_that_cannot_be_spawned_names_the_spawn_error_in_its_check`
// in container/vibecoder/src/callback_conformance.rs.
Deno.test({
  name:
    "callback_conformance - a fixture hook that cannot be spawned names the spawn error in the check it belongs to",
  ignore: notPosix,
  fn: async () => {
    const broken = [
      ["always-after-outcome-fault", "success-exit.sh"],
      ["result-unchanged-by-callback-fault", "failure.sh"],
      ["concurrent-context-isolation", "success.sh"],
      ["session-log-belongs-to-run", "success.sh"],
      ["cycle-heartbeat", "cycle.sh"],
    ] as const;
    // All broken in one run: each run costs about a second (the hang hook).
    const report = await runCallbackConformance({
      run: async (executable, args, options) => {
        // Drop the execute bit, so the error is the operating system's own.
        if (
          broken.some(([id, hook]) => executable.endsWith(`/${id}/${hook}`))
        ) {
          await Deno.chmod(executable, 0o600);
        }
        return await runWithTimeout(executable, args, options);
      },
    });

    for (const [id] of broken) {
      const one = check(report.checks, id);
      assertEquals(one.passed, false, `${id}: ${one.detail}`);
      assert(one.detail.includes("spawn_failed"), `${id}: ${one.detail}`);
      assert(one.detail.includes("Permission denied"), `${id}: ${one.detail}`);
    }
    const fault = check(report.checks, "always-after-outcome-fault").detail;
    assert(
      fault.includes(
        "an outcome hook exiting 7 was recorded as success=spawn_failed(exit -1): ",
      ),
      fault,
    );
    // Control: the checks whose hooks were left alone still pass.
    for (const id of ["success-then-always", "failure-then-always"] as const) {
      const one = check(report.checks, id);
      assert(one.passed, `${id}: ${one.detail}`);
    }
  },
});

contractTest({
  name:
    "callback_conformance - a hook that ignores the timeout budget fails the run",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    await withDir(async (dir) => {
      const report = await conformance({
        hooks: { always: await writeHook(dir, "a.sh", "exec sleep 30") },
        timeoutSeconds: 1,
      });

      assertEquals(report.passed, false);
      const one = check(report.checks, "success-then-always");
      assert(one.detail.includes("timed_out"), one.detail);
    });
  },
});

contractTest({
  name:
    "callback_conformance - the report renders every check with a verdict a person can read",
  ignore: notPosix,
  fn: async ({ conformance }) => {
    const report = await conformance();
    const text = formatConformanceReport(report);

    for (const id of CONFORMANCE_CHECK_IDS) {
      assert(text.includes(id), `${id} missing from the report`);
    }
    assert(text.includes("PASS"), text);
    assert(text.includes("7/7"), text);
  },
});

contractTest({
  name: "callback_conformance command - a conforming environment succeeds",
  ignore: notPosix,
  fn: async ({ command }) => {
    const result = await command({});

    assertEquals(result.success, true, result.message);
    assert(result.message.includes("success-then-always"), result.message);
  },
});

contractTest({
  name:
    "callback_conformance command - a non-conforming hook exits the command non-zero",
  ignore: notPosix,
  fn: async ({ command }) => {
    await withDir(async (dir) => {
      const result = await command({
        always: await writeHook(dir, "a.sh", "exit 1"),
      });

      assertEquals(result.success, false);
      assert(result.message.includes("FAIL"), result.message);
    });
  },
});

refusalTest(
  "callback_conformance command - a non-string hook path is refused",
  async ({ command }) => {
    const result = await command({ success: 42 });

    assertEquals(result.success, false);
    assert(result.message.includes("--success"), result.message);
  },
);

refusalTest(
  "callback_conformance command - argument paths are judged by the production parser",
  async ({ command }) => {
    // Each of these is rejected by `.config.json` validation, so the fixture
    // must refuse it too rather than passing for an unloadable configuration.
    const cases: [Record<string, unknown>, string][] = [
      [{ success: "hooks/success.sh" }, "absolute"],
      [{ failure: "~/hooks/failure.sh" }, "absolute"],
      [{ always: "/opt/hooks/a\u0000.sh" }, "NUL"],
      [{ cycle: "hooks/cycle.sh" }, "absolute"],
      [{ success: "   " }, "--success"],
      [{ always: true }, "--always"],
    ];

    for (const [args, expected] of cases) {
      const result = await command(args);
      assertEquals(result.success, false, JSON.stringify(args));
      assert(
        result.message.includes(expected),
        `${JSON.stringify(args)} → ${result.message}`,
      );
      // The operator typed flags, so the message must name flags.
      assert(!result.message.includes("callbacks."), result.message);
    }
  },
);

refusalTest(
  "callback_conformance command - an out-of-range timeout is refused",
  async ({ command }) => {
    for (const value of [0, -1, 1.5, 3601, "soon"]) {
      const result = await command({ "timeout-seconds": value });
      assertEquals(result.success, false, String(value));
      assert(
        result.message.includes("--timeout-seconds"),
        `${value} → ${result.message}`,
      );
    }
  },
);

refusalTest(
  "callback_conformance command - --host_failure is refused, never silently dropped (Issue #2107)",
  async ({ command }) => {
    // The fixture runs inside the container; the hook is a host path. Accepting
    // the flag and ignoring it would report a green contract for a hook that
    // never ran.
    const result = await command({
      host_failure: "/opt/hooks/host-failure.sh",
    });

    assertEquals(result.success, false);
    assert(result.message.includes("--host_failure"), result.message);
    assert(result.message.includes("host"), result.message);
  },
);

refusalTest(
  "callback_conformance command - the kebab spelling is refused too (Issue #2184)",
  async ({ command }) => {
    // `parseArgs` does no dash/underscore normalisation, so `--host-failure` —
    // the spelling every other flag on this command uses (`--timeout-seconds`)
    // — arrives under a different key. Guarding only `host_failure` let the
    // kebab form be dropped and the fixture report a proven contract for a hook
    // it never ran: the exact fail-silent outcome the Issue #2107 guard above
    // exists to prevent, left open for one spelling.
    const result = await command({
      "host-failure": "/opt/hooks/host-failure.sh",
    });

    assertEquals(result.success, false);
    assert(result.message.includes("--host_failure"), result.message);
  },
);
