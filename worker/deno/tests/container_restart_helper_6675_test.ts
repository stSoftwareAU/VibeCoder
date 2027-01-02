/**
 * The restart recorder's TypeScript helper and how the program is started
 * for it (Issue #6675).
 *
 * The host program records each launcher outcome and asks
 * `mod.ts container-restart-helper` for the crash report's issue comment and
 * the pool budget. These tests start the helper as the program does, with a
 * `gh` that refuses, and check the budget and paths the recorder gives the
 * program.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  defaultRestartHelper,
  filePathOf,
  recordBudgetMs,
  recordContainerRestartOutcome,
  RESTART_HELPER_TIMEOUT_SECONDS,
} from "../lib/container_restart_backoff.ts";
import { HOST_PROGRAM_TIMEOUT_MS } from "../lib/host_program.ts";
import { WEBHOOK_TIMEOUT_SECONDS } from "../lib/crash_notification.ts";
import { fakeRestartHelper, recordingHook } from "./support/restart_helper.ts";

const MOD_TS = filePathOf(new URL("../mod.ts", import.meta.url));
const LOCK = filePathOf(new URL("../deno.lock", import.meta.url));

/** Start the helper's `issue-comment` step with `gh` answering `status`. */
async function askIssueComment(dir: string, ghStatus: number) {
  const bin = `${dir}/bin`;
  await Deno.mkdir(bin, { recursive: true });
  await Deno.writeTextFile(
    `${bin}/gh`,
    `#!/bin/sh\necho "$*" >> '${dir}/gh-calls'\n` +
      `echo 'HTTP 403: Resource not accessible' >&2\nexit ${ghStatus}\n`,
  );
  await Deno.chmod(`${bin}/gh`, 0o755);
  const request = {
    workDir: dir,
    config: {
      workerName: "test-worker",
      cooldownSeconds: 600,
      logTailMaxBytes: 50_000,
      stateDir: `${dir}/state`,
    },
    params: {
      exitCode: 17,
      repo: "acme/app",
      issueNumber: 12,
      logTail: "the worker stopped",
      claudeOutput: "",
      workStage: "worker run",
      workStartTime: 0,
      plannedShutdown: false,
    },
  };
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--frozen",
      `--lock=${LOCK}`,
      "--allow-env",
      "--allow-read",
      "--allow-write",
      "--allow-run",
      "--allow-net",
      "--allow-sys=hostname",
      MOD_TS,
      "container-restart-helper",
      "--step",
      "issue-comment",
    ],
    clearEnv: true,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${dir}/deno`,
      NO_COLOR: "1",
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(request)));
  await writer.close();
  const output = await child.output();
  const stdout = new TextDecoder().decode(output.stdout);
  const last = stdout.trim().split("\n").at(-1) ?? "";
  return {
    answer: JSON.parse(last) as { delivered: boolean },
    stderr: new TextDecoder().decode(output.stderr),
    ghCalls: await Deno.readTextFile(`${dir}/gh-calls`).catch(() => ""),
  };
}

Deno.test("container-restart-helper - a comment gh refuses is not delivered (Issue #6675)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "restart_helper_refused_" });
  try {
    const { answer, stderr, ghCalls } = await askIssueComment(dir, 1);
    // gh was asked, and said no: nothing reached the issue.
    assert(ghCalls.includes("12"), `gh was not asked: ${ghCalls}\n${stderr}`);
    assertEquals(answer, { delivered: false });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container-restart-helper - a comment gh posts is delivered (Issue #6675)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "restart_helper_posted_" });
  try {
    const { answer, stderr, ghCalls } = await askIssueComment(dir, 0);
    assert(ghCalls.includes("12"), `gh was not asked: ${ghCalls}\n${stderr}`);
    assertEquals(answer, { delivered: true });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("defaultRestartHelper - the lock and entry are file paths, not URL paths (Issue #6675)", () => {
  const moduleUrl = "file:///Users/Jane%20Doe/VibeCoder/worker/deno/lib/" +
    "container_restart_backoff.ts";
  const posix = defaultRestartHelper(moduleUrl, "darwin");
  assertEquals(posix.entry, "/Users/Jane Doe/VibeCoder/worker/deno/mod.ts");
  assertEquals(posix.lock, "/Users/Jane Doe/VibeCoder/worker/deno/deno.lock");
  const windows = defaultRestartHelper(
    "file:///C:/Users/Jane%20Doe/VibeCoder/worker/deno/lib/" +
      "container_restart_backoff.ts",
    "windows",
  );
  assertEquals(
    windows.entry,
    "C:\\Users\\Jane Doe\\VibeCoder\\worker\\deno\\mod.ts",
  );
  // This checkout's own helper names files that exist.
  const own = defaultRestartHelper();
  assert(Deno.statSync(own.entry).isFile, own.entry);
  assert(Deno.statSync(own.lock).isFile, own.lock);
});

Deno.test("recordBudgetMs - the record start outlasts every part it may run (Issue #6675)", () => {
  const helper = defaultRestartHelper();
  const hook = { kind: "hook" as const, path: "/h", timeoutSeconds: 60 };
  const budget = recordBudgetMs(hook, helper);
  // Two helper answers, the webhook and the hook's own limit, with slack.
  assert(
    budget > 2 * RESTART_HELPER_TIMEOUT_SECONDS * 1000 +
        WEBHOOK_TIMEOUT_SECONDS * 1000 + 60_000,
    String(budget),
  );
  // The default for one program start would stop a hook near its default.
  assert(budget > HOST_PROGRAM_TIMEOUT_MS);
  // No hook, no hook time.
  assertEquals(
    recordBudgetMs({ kind: "none" }, helper, 0),
    2 * RESTART_HELPER_TIMEOUT_SECONDS * 1000 + WEBHOOK_TIMEOUT_SECONDS * 1000,
  );
});

Deno.test("recordContainerRestartOutcome - a slow hook inside its own limit is settled (Issue #6675)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "restart_slow_hook_" });
  try {
    const fake = fakeRestartHelper(dir);
    const hook = await recordingHook(dir);
    // The hook takes three seconds of its ten.
    const slow = `${dir}/slow-hook.sh`;
    await Deno.writeTextFile(
      slow,
      `#!/bin/sh\nsleep 3\nexec '${hook.config.path}'\n`,
    );
    await Deno.chmod(slow, 0o755);
    const options = {
      workDir: dir,
      phaseMarker: "container_run",
      config: { escalationThreshold: 1 },
      crashConfig: {
        workerName: "test-worker",
        cooldownSeconds: 600,
        logTailMaxBytes: 50_000,
        stateDir: `${dir}/state`,
      },
      nowSeconds: 1_700_000_000,
      exitStatus: 17,
      hostFailureHook: {
        kind: "hook" as const,
        path: slow,
        timeoutSeconds: 10,
      },
      helper: { ...fake.helper, timeoutSeconds: 1 },
      budgetSlackMs: 0,
    };
    const outcome = await recordContainerRestartOutcome(options);
    assertEquals(outcome.escalated, true, outcome.escalationReason ?? "");
    assertEquals((await hook.documents()).length, 1);

    // A budget shorter than the hook is what stops the program: the start
    // is bounded by the record's own budget, not the default.
    await Deno.mkdir(`${dir}/again`);
    const stopped = await assertRejects(() =>
      recordContainerRestartOutcome({
        ...options,
        workDir: `${dir}/again`,
        budgetSlackMs: -(2_000 + WEBHOOK_TIMEOUT_SECONDS * 1000 + 8_500),
      })
    );
    assertStringIncludes(String(stopped), "did not answer");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
