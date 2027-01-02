/**
 * Tests for crash_notification.ts — crash alerting via GitHub issues
 * and webhooks (Issue #634, #909).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildCrashMessage,
  CRASH_NOTIFICATION_DEFAULTS,
  type CrashNotificationConfig,
  type CrashNotificationParams,
  formatElapsedTime,
  isCrashExit,
  notifyCrashViaIssueComment,
  notifyCrashViaWebhook,
  recordNotificationSent,
  resolveCrashStateDir,
  sendCrashNotification,
  shouldRateLimitNotification,
  signalNameFromExitCode,
} from "../lib/crash_notification.ts";

async function makeTempDir(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "cn-test-" });
}

function testConfig(stateDir: string): CrashNotificationConfig {
  return {
    workerName: "test-worker",
    cooldownSeconds: CRASH_NOTIFICATION_DEFAULTS.cooldownSeconds,
    logTailMaxBytes: CRASH_NOTIFICATION_DEFAULTS.logTailMaxBytes,
    stateDir,
  };
}

function testParams(
  overrides: Partial<CrashNotificationParams> = {},
): CrashNotificationParams {
  return {
    exitCode: 1,
    repo: "org/repo",
    issueNumber: 42,
    logTail: "",
    claudeOutput: "",
    workStage: "running_claude",
    workStartTime: 0,
    plannedShutdown: false,
    ...overrides,
  };
}

// ============================================================================
// formatElapsedTime
// ============================================================================

Deno.test("crash notification - formatElapsedTime for seconds only", () => {
  assertEquals(formatElapsedTime(45), "0m 45s");
});

Deno.test("crash notification - formatElapsedTime for minutes", () => {
  assertEquals(formatElapsedTime(754), "12m 34s");
});

Deno.test("crash notification - formatElapsedTime for hours", () => {
  assertEquals(formatElapsedTime(3723), "1h 2m 3s");
});

Deno.test("crash notification - formatElapsedTime for zero", () => {
  assertEquals(formatElapsedTime(0), "0m 0s");
});

Deno.test("crash notification - formatElapsedTime for negative returns unknown", () => {
  assertEquals(formatElapsedTime(-1), "unknown");
});

Deno.test("crash notification - formatElapsedTime for NaN returns unknown", () => {
  assertEquals(formatElapsedTime(NaN), "unknown");
});

// ============================================================================
// isCrashExit
// ============================================================================

Deno.test("crash notification - exit code 0 is not a crash", () => {
  assertEquals(isCrashExit(0, false), false);
});

Deno.test("crash notification - exit code 1 is a crash", () => {
  assertEquals(isCrashExit(1, false), true);
});

Deno.test("crash notification - planned shutdown is not a crash", () => {
  assertEquals(isCrashExit(137, true), false);
});

Deno.test("crash notification - SIGKILL without planned shutdown is a crash", () => {
  assertEquals(isCrashExit(137, false), true);
});

Deno.test("crash notification - SIGINT (130) is a crash when unplanned", () => {
  assertEquals(isCrashExit(130, false), true);
});

// ============================================================================
// signalNameFromExitCode
// ============================================================================

Deno.test("crash notification - exit code below 128 has no signal name", () => {
  assertEquals(signalNameFromExitCode(1), "");
  assertEquals(signalNameFromExitCode(42), "");
  assertEquals(signalNameFromExitCode(128), "");
});

Deno.test("crash notification - SIGINT is 130", () => {
  assertEquals(signalNameFromExitCode(130), "SIGINT");
});

Deno.test("crash notification - SIGKILL is 137", () => {
  assertEquals(signalNameFromExitCode(137), "SIGKILL");
});

Deno.test("crash notification - SIGTERM is 143", () => {
  assertEquals(signalNameFromExitCode(143), "SIGTERM");
});

Deno.test("crash notification - SIGHUP is 129", () => {
  assertEquals(signalNameFromExitCode(129), "SIGHUP");
});

Deno.test("crash notification - unknown signal returns generic name", () => {
  assertEquals(signalNameFromExitCode(128 + 20), "signal 20");
});

// ============================================================================
// buildCrashMessage
// ============================================================================

Deno.test("crash notification - buildCrashMessage includes worker name", () => {
  const dir = "/tmp/test-state";
  const config = testConfig(dir);
  const params = testParams();
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("test-worker"), true);
});

Deno.test("crash notification - buildCrashMessage includes exit code", () => {
  const config = testConfig("/tmp");
  const params = testParams({ exitCode: 137 });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("137"), true);
  assertEquals(message.includes("SIGKILL"), true);
});

Deno.test("crash notification - buildCrashMessage includes activity info", () => {
  const config = testConfig("/tmp");
  const params = testParams({ repo: "org/myrepo", issueNumber: 99 });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("org/myrepo"), true);
  assertEquals(message.includes("#99"), true);
});

Deno.test("crash notification - buildCrashMessage shows no-issue when none in progress", () => {
  const config = testConfig("/tmp");
  const params = testParams({ repo: "", issueNumber: 0 });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("No issue in progress"), true);
});

Deno.test("crash notification - buildCrashMessage includes work stage", () => {
  const config = testConfig("/tmp");
  const params = testParams({ workStage: "quality_check" });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("quality_check"), true);
});

Deno.test("crash notification - buildCrashMessage shows elapsed time", () => {
  const config = testConfig("/tmp");
  const params = testParams({ workStartTime: 1000 });
  const now = () => 1754; // 754 seconds elapsed = 12m 34s
  const message = buildCrashMessage(config, params, now);
  assertEquals(message.includes("12m 34s"), true);
});

Deno.test("crash notification - buildCrashMessage includes log tail", () => {
  const config = testConfig("/tmp");
  const params = testParams({
    logTail: "Error: something broke\nMore details",
  });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("Worker log tail"), true);
  assertEquals(message.includes("something broke"), true);
});

Deno.test("crash notification - buildCrashMessage includes key errors from log", () => {
  const config = testConfig("/tmp");
  const params = testParams({
    logTail: "Error: critical failure\nInfo: normal line",
  });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("Key Errors"), true);
  assertEquals(message.includes("critical failure"), true);
});

Deno.test("crash notification - buildCrashMessage includes claude output", () => {
  const config = testConfig("/tmp");
  const params = testParams({
    claudeOutput: "Claude was working on something",
  });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("Claude Output"), true);
});

// ============================================================================
// buildCrashMessage — secret redaction (Issue #2486)
// ============================================================================

Deno.test("crash notification - buildCrashMessage redacts GitHub token in claude output", () => {
  const config = testConfig("/tmp");
  const token = `ghs_${"a".repeat(36)}`;
  const params = testParams({
    claudeOutput: `git auth failed using ${token} oops`,
  });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes(token), false);
  assertEquals(message.includes("***REDACTED***"), true);
});

Deno.test("crash notification - buildCrashMessage redacts ghp_ token in log tail", () => {
  const config = testConfig("/tmp");
  const token = `ghp_${"b".repeat(36)}`;
  const params = testParams({ logTail: `Error: push rejected with ${token}` });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes(token), false);
  assertEquals(message.includes("***REDACTED***"), true);
});

Deno.test("crash notification - buildCrashMessage redacts tokenised git clone URL", () => {
  const config = testConfig("/tmp");
  const url = `https://x-access-token:${
    "ghs_" + "c".repeat(36)
  }@github.com/org/repo.git`;
  const params = testParams({ logTail: `fatal: unable to access ${url}` });
  const message = buildCrashMessage(config, params);
  assertEquals(message.includes("ghs_" + "c".repeat(36)), false);
  assertEquals(message.includes("***REDACTED***"), true);
  // Host/path remain visible after the embedded token is masked.
  assertEquals(message.includes("github.com/org/repo.git"), true);
});

// ============================================================================
// shouldRateLimitNotification / recordNotificationSent
// ============================================================================

Deno.test("crash notification - first notification is not rate limited", async () => {
  const dir = await makeTempDir();
  try {
    const config = testConfig(dir);
    const limited = await shouldRateLimitNotification(config);
    assertEquals(limited, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("crash notification - recent notification is rate limited", async () => {
  const dir = await makeTempDir();
  try {
    const config = testConfig(dir);
    const now = () => 1000000;
    await recordNotificationSent(config, now);
    const limited = await shouldRateLimitNotification(config, () => 1000100);
    assertEquals(limited, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("crash notification - notification after cooldown is not rate limited", async () => {
  const dir = await makeTempDir();
  try {
    const config = testConfig(dir);
    const now = () => 1000000;
    await recordNotificationSent(config, now);
    const limited = await shouldRateLimitNotification(
      config,
      () => 1000000 + config.cooldownSeconds + 1,
    );
    assertEquals(limited, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// notifyCrashViaIssueComment — delivery path (Issue #3043)
// ============================================================================

Deno.test("crash notification - issue comment suppressed when repo missing", async () => {
  const config = testConfig("/tmp");
  const ghCalls: string[][] = [];
  const result = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "" }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
  );
  assertEquals(result.ok, true);
  // Guard suppresses delivery — no gh call is made.
  assertEquals(ghCalls.length, 0);
});

Deno.test("crash notification - issue comment suppressed when issueNumber missing", async () => {
  const config = testConfig("/tmp");
  const ghCalls: string[][] = [];
  const result = await notifyCrashViaIssueComment(
    config,
    testParams({ issueNumber: 0 }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
  );
  assertEquals(result.ok, true);
  assertEquals(ghCalls.length, 0);
});

Deno.test("crash notification - issue comment posts crash detail on happy path", async () => {
  const config = testConfig("/tmp");
  const ghCalls: string[][] = [];
  const result = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 77, exitCode: 137 }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
  );
  assertEquals(result.ok, true);
  assertEquals(ghCalls.length, 1);
  const args = ghCalls[0]!;
  // Posts a comment to the right issue/repo.
  assertEquals(args[0], "issue");
  assertEquals(args[1], "comment");
  assertEquals(args[2], "77");
  assertStringIncludes(args.join(" "), "org/myrepo");
  // The body carries the crash detail (exit code / signal name).
  const body = args.at(-1)!;
  assertStringIncludes(body, "137");
  assertStringIncludes(body, "SIGKILL");
});

// ============================================================================
// notifyCrashViaIssueComment — per-streak dedup marker (Issue #343)
// ============================================================================

Deno.test("crash notification - a marked report updates the existing comment", async () => {
  const config = testConfig("/tmp");
  const marker = "<!-- VIBE_CONTAINER_ESCALATION:worker_run:1000 -->";
  const ghCalls: string[][] = [];

  const result = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 77, dedupMarker: marker }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
    () =>
      Promise.resolve(
        JSON.stringify([
          { id: 11, body: "unrelated chatter" },
          { id: 22, body: `${marker}\n\nthe previous report` },
        ]),
      ),
  );

  assertEquals(result.ok, true);
  assertEquals(ghCalls.length, 1);
  const args = ghCalls[0]!;
  // Edited in place, not filed again.
  assertEquals(args[0], "api");
  assertEquals(args[1], "--method");
  assertEquals(args[2], "PATCH");
  assertEquals(args[3], "repos/org/myrepo/issues/comments/22");
  // The updated body carries the marker so the next update finds it too.
  assertStringIncludes(args.at(-1)!, marker);
});

Deno.test("crash notification - an unmatched marker posts a new comment", async () => {
  const config = testConfig("/tmp");
  const marker = "<!-- VIBE_CONTAINER_ESCALATION:worker_run:2000 -->";
  const ghCalls: string[][] = [];

  await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 77, dedupMarker: marker }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
    () => Promise.resolve(JSON.stringify([{ id: 11, body: "unrelated" }])),
  );

  assertEquals(ghCalls.length, 1);
  assertEquals(ghCalls[0]![0], "issue");
  assertEquals(ghCalls[0]![1], "comment");
  assertStringIncludes(ghCalls[0]!.at(-1)!, marker);
});

Deno.test("crash notification - a failed dedup lookup still delivers the report", async () => {
  const config = testConfig("/tmp");
  const ghCalls: string[][] = [];

  // A lookup we could not perform must never swallow the escalation — a
  // duplicate report is recoverable, a lost one is not.
  await notifyCrashViaIssueComment(
    config,
    testParams({
      repo: "org/myrepo",
      issueNumber: 77,
      dedupMarker: "<!-- VIBE_CONTAINER_ESCALATION:worker_run:3000 -->",
    }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
    () => Promise.reject(new Error("gh api exploded")),
  );

  assertEquals(ghCalls.length, 1);
  assertEquals(ghCalls[0]![0], "issue");
  assertEquals(ghCalls[0]![1], "comment");
});

Deno.test("crash notification - no marker means no lookup and no change in behaviour", async () => {
  const config = testConfig("/tmp");
  const ghCalls: string[][] = [];
  let lookups = 0;

  await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 77 }),
    (args) => {
      ghCalls.push(args);
      return Promise.resolve();
    },
    () => {
      lookups++;
      return Promise.resolve("[]");
    },
  );

  assertEquals(lookups, 0);
  assertEquals(ghCalls.length, 1);
  assertEquals(ghCalls[0]![0], "issue");
});

Deno.test("crash notification - issue comment swallows gh runner failure", async () => {
  const config = testConfig("/tmp");
  // A throwing runner must never propagate — cleanup must not be blocked.
  const result = await notifyCrashViaIssueComment(
    config,
    testParams(),
    () => Promise.reject(new Error("gh exploded")),
  );
  assertEquals(result.ok, true);
});

// ============================================================================
// notifyCrashViaWebhook — delivery path (Issue #3043)
// ============================================================================

/** What a local webhook received. */
interface Received {
  method: string;
  path: string;
  contentType: string | null;
  body: string;
}

const WEBHOOK_SERVER = new URL(
  "./support/webhook_loopback_server.ts",
  import.meta.url,
);

/**
 * Start the loopback webhook child in `mode` and read the port it prints.
 * The unit run grants no network access, so the socket lives in a child.
 */
async function startWebhookServer(
  mode: string[],
  writable?: string,
): Promise<{ port: number; child: Deno.ChildProcess }> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-lock",
      "--allow-net=127.0.0.1",
      ...(writable ? [`--allow-write=${writable}`] : []),
      WEBHOOK_SERVER.href,
      ...mode,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
  } finally {
    reader.releaseLock();
  }
  const port = Number(JSON.parse(text.split("\n")[0] || "{}").port);
  if (!Number.isInteger(port) || port <= 0) {
    stopQuietly(child);
    throw new Error(
      `the loopback webhook printed no port: ${JSON.stringify(text)}`,
    );
  }
  return { port, child };
}

function stopQuietly(child: Deno.ChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // The child has already exited.
  }
}

/**
 * A webhook on loopback that records each request, for `run`. The program
 * sends the POST with curl (Issue #6591), so no `fetch` seam can see it.
 * `received` reads what has arrived so far.
 */
async function withWebhook(
  run: (url: string, received: () => Promise<Received[]>) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe_crash_webhook_" });
  const log = `${dir}/received.jsonl`;
  await Deno.writeTextFile(log, "");
  const { port, child } = await startWebhookServer(["record", log], log);
  const received = async () =>
    (await Deno.readTextFile(log)).split("\n").filter((line) => line)
      .map((line) => JSON.parse(line) as Received);
  try {
    await run(`http://127.0.0.1:${port}/crash`, received);
  } finally {
    stopQuietly(child);
    await child.stdout.cancel().catch(() => {});
    await child.status;
    await Deno.remove(dir, { recursive: true });
  }
}

/** A loopback URL nothing listens on. */
async function closedWebhookUrl(): Promise<string> {
  const { port, child } = await startWebhookServer(["closed"]);
  await child.stdout.cancel().catch(() => {});
  await child.status;
  return `http://127.0.0.1:${port}/crash/secret-path`;
}

Deno.test("crash notification - webhook suppressed when no URL configured", async () => {
  const config = testConfig("/tmp"); // webhookUrl undefined
  const warnings: string[] = [];
  const originalWarn = console.warn;
  try {
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const result = await notifyCrashViaWebhook(config, testParams());
    // Guard suppresses delivery: nothing is asked, so there is no error and
    // no warning, only "not delivered".
    assertEquals(result, { ok: true, value: { delivered: false } });
    assertEquals(warnings, []);
  } finally {
    console.warn = originalWarn;
  }
});

Deno.test("crash notification - webhook POSTs expected payload when URL configured", async () => {
  await withWebhook(async (url, received) => {
    const config: CrashNotificationConfig = {
      ...testConfig("/tmp"),
      webhookUrl: url,
    };
    const result = await notifyCrashViaWebhook(
      config,
      testParams({ repo: "org/myrepo", issueNumber: 88, exitCode: 143 }),
    );
    assertEquals(result.ok && result.value.delivered, true);
    const calls = await received();
    assertEquals(calls.length, 1);
    const call = calls[0]!;
    assertEquals(call.path, "/crash");
    assertEquals(call.method, "POST");
    assertEquals(call.contentType, "application/json");
    // Payload shape carries the crash detail.
    const payload = JSON.parse(call.body);
    assertEquals(payload.worker_id, "test-worker");
    assertEquals(payload.exit_code, 143);
    assertEquals(payload.signal, "SIGTERM");
    assertEquals(payload.repo, "org/myrepo");
    assertEquals(payload.issue, "88");
  });
});

Deno.test("crash notification - webhook swallows fetch failure", async () => {
  const config: CrashNotificationConfig = {
    ...testConfig("/tmp"),
    webhookUrl: await closedWebhookUrl(),
  };
  // An unreachable webhook must never propagate — cleanup must not be blocked.
  const result = await notifyCrashViaWebhook(config, testParams());
  assertEquals(result.ok, true);
});

Deno.test("crash notification - an unreachable webhook is reported, not swallowed (Issue #6591)", async () => {
  const stateDir = await makeTempDir();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  try {
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const config = {
      ...testConfig(stateDir),
      webhookUrl: await closedWebhookUrl(),
    };
    const delivery = await notifyCrashViaWebhook(config, testParams());
    assertEquals(delivery.ok && delivery.value.delivered, false);
    const error = delivery.ok ? delivery.value.error ?? "" : "";
    assertStringIncludes(error, "could not be reached");
    // The URL's path is often its secret: only the host is named.
    assertEquals(error.includes("secret-path"), false, error);
    assert(
      warnings.some((w) => w.includes("could not be reached")),
      `the failure must be said: ${warnings.join("\n")}`,
    );

    // With no issue to comment on, the crash is not "no channel": there is a
    // webhook, so the caller is told why it failed and can retry.
    const result = await sendCrashNotification(
      config,
      testParams({ repo: "", issueNumber: 0, exitCode: 1 }),
    );
    assertEquals(result.ok && result.value.notified, false);
    const reason = result.ok ? result.value.reason ?? "" : "";
    assert(reason.startsWith("webhook_unreachable: "), reason);
    assertEquals(await shouldRateLimitNotification(config), false);
  } finally {
    console.warn = originalWarn;
    await Deno.remove(stateDir, { recursive: true });
  }
});

// ============================================================================
// Defaults
// ============================================================================

Deno.test("crash notification - defaults have expected values", () => {
  assertEquals(CRASH_NOTIFICATION_DEFAULTS.cooldownSeconds, 600);
  assertEquals(CRASH_NOTIFICATION_DEFAULTS.logTailMaxBytes, 50000);
});

// ---------------------------------------------------------------------------
// Issue #515 — the rate-limit state must not be written to the image layer
// ---------------------------------------------------------------------------

Deno.test("resolveCrashStateDir - in the container the state goes on the work volume, not ~/.vibe-coder", async (t) => {
  // /home/vibe/.vibe-coder is the root-owned parent the runtime creates for
  // the read-only credential and config mounts — an image-layer path that is
  // unwritable today and gone entirely once the root filesystem is read-only.
  const containerEnv: Record<string, string> = {
    HOME: "/home/vibe",
    VIBE_IMAGE_AGENT_PROVIDERS: "claude",
  };
  const lookup = (env: Record<string, string>) => (name: string) => env[name];

  await t.step("container run → the vibe-work volume", () => {
    assertEquals(
      resolveCrashStateDir("/home/vibe/auto-issue-work", lookup(containerEnv)),
      "/home/vibe/auto-issue-work/.crash-state",
    );
  });

  await t.step("host run → unchanged, beside the operator's state", () => {
    assertEquals(
      resolveCrashStateDir(
        "/Users/dev/auto-issue-work",
        lookup({ HOME: "/Users/dev" }),
      ),
      "/Users/dev/.vibe-coder",
    );
  });

  await t.step("an explicit override always wins", () => {
    assertEquals(
      resolveCrashStateDir(
        "/home/vibe/auto-issue-work",
        lookup({
          ...containerEnv,
          CRASH_NOTIFICATION_STATE_DIR: "/somewhere/else",
        }),
      ),
      "/somewhere/else",
    );
  });

  await t.step("no work dir in the container → the host default", () => {
    // Nothing better is known, so the legacy path is kept rather than a
    // guessed one invented.
    assertEquals(
      resolveCrashStateDir(undefined, lookup(containerEnv)),
      "/home/vibe/.vibe-coder",
    );
    assertEquals(
      resolveCrashStateDir("   ", lookup(containerEnv)),
      "/home/vibe/.vibe-coder",
    );
  });
});

Deno.test("recordNotificationSent - reports failure rather than silently losing the rate limit", async () => {
  // The state directory is a regular file, so the write cannot succeed. A
  // swallowed error here means the next crash in a loop is unthrottled.
  const dir = await makeTempDir();
  try {
    const blocked = `${dir}/blocked`;
    await Deno.writeTextFile(blocked, "");
    const result = await recordNotificationSent(testConfig(blocked));
    assertEquals(result.ok, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ============================================================================
// sendCrashNotification — `notified` must mean somebody was told (Issue #556)
// ============================================================================

Deno.test("crash notification - a crash with no channel is not reported as notified", async () => {
  // The live failure: a launcher crash has no in-flight issue, this host has
  // no webhook, and the orchestrator answered `notified: true` anyway. Its
  // caller then treated the incident as reported and suppressed every later
  // failure of the streak — GRQ-23 was down for ten hours with nobody told.
  const stateDir = await makeTempDir();
  try {
    const result = await sendCrashNotification(
      testConfig(stateDir),
      testParams({ repo: "", issueNumber: 0, exitCode: 1 }),
    );
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(result.value.notified, false);
    assertEquals(result.value.reason, "no_channel");

    // And no cooldown was started: nothing was said, so the next attempt must
    // not be refused against a notification that never happened.
    assertEquals(
      await shouldRateLimitNotification(testConfig(stateDir)),
      false,
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("crash notification - a delivered webhook counts as notified and starts the cooldown", async () => {
  const stateDir = await makeTempDir();
  try {
    await withWebhook(async (url, received) => {
      const config = { ...testConfig(stateDir), webhookUrl: url };
      const result = await sendCrashNotification(
        config,
        testParams({ repo: "", issueNumber: 0, exitCode: 1 }),
      );
      assertEquals(result.ok, true);
      if (!result.ok) {
        return;
      }
      assertEquals(result.value.notified, true);
      assertEquals((await received()).length, 1);
      assertEquals(await shouldRateLimitNotification(config), true);
    });
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("notifyCrashViaIssueComment - reports whether a comment was actually posted", async () => {
  const config = testConfig("/tmp");
  const suppressed = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "", issueNumber: 0 }),
    () => Promise.resolve(),
  );
  assertEquals(suppressed.ok && suppressed.value.delivered, false);

  const posted = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 7 }),
    () => Promise.resolve(),
  );
  assertEquals(posted.ok && posted.value.delivered, true);

  const refused = await notifyCrashViaIssueComment(
    config,
    testParams({ repo: "org/myrepo", issueNumber: 7 }),
    () => Promise.reject(new Error("gh exited 1")),
  );
  assertEquals(refused.ok && refused.value.delivered, false);
});

// ---------------------------------------------------------------------------
// A blank container stamp is a HOST run (Issue #1493, follow-up to #1262)
// ---------------------------------------------------------------------------

/** An environment lookup carrying `base` plus a container image stamp. */
function stampedEnv(
  base: Record<string, string>,
  stamp: string,
): (name: string) => string | undefined {
  const values: Record<string, string> = {
    ...base,
    VIBE_IMAGE_AGENT_PROVIDERS: stamp,
  };
  return (name) => Object.hasOwn(values, name) ? values[name] : undefined;
}

Deno.test("resolveCrashStateDir - a blank container stamp keeps the host path (Issue #1493)", () => {
  // The container branch was keyed on the PRESENCE of the image stamp, so
  // `VIBE_IMAGE_AGENT_PROVIDERS=` scattered a host run's rate-limit state
  // into whatever work directory was passed instead of ~/.vibe-coder, where
  // the operator's other worker state lives — and the cooldown the file
  // exists to enforce then reset on every work-dir change. Blank is a host.
  for (const blank of ["", "   "]) {
    assertEquals(
      resolveCrashStateDir(
        "/Users/dev/auto-issue-work",
        stampedEnv({ HOME: "/Users/dev" }, blank),
      ),
      "/Users/dev/.vibe-coder",
      `a stamp of ${JSON.stringify(blank)} must not take the container branch`,
    );
  }
});

Deno.test("resolveCrashStateDir - a real container stamp still uses the work volume (Issue #1493)", () => {
  // The other direction: #515's image-layer write must stay avoided.
  assertEquals(
    resolveCrashStateDir(
      "/home/vibe/auto-issue-work",
      stampedEnv({ HOME: "/home/vibe" }, " claude "),
    ),
    "/home/vibe/auto-issue-work/.crash-state",
  );
});
