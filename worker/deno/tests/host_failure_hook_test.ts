/**
 * Unit tests for the host-side `callbacks.host_failure` hook (Issue #2107,
 * parent #2088).
 *
 * Since Issue #6591 the host program reads the configuration and starts the
 * hook, so the targeted read runs against real files and the document,
 * environment and four invocation outcomes against a real `/bin/sh` hook
 * (tests/support/host_failure_hook_probe.ts), with the environment it
 * inherits injected.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type HostFailureHookConfig,
  type HostFailurePayload,
  invokeHostFailureHook,
  readHostFailureHook,
} from "../lib/host_failure_hook.ts";
import {
  CALLBACK_SCHEMA_VERSION,
  INHERITED_ENV_VARS,
} from "../lib/run_callbacks.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";
import { probeHostFailureHook } from "./support/host_failure_hook_probe.ts";

/** Only PATH, so the hook finds its tools and nothing else leaks in. */
const PATH_ONLY = (name: string) => (name === "PATH" ? "/usr/bin" : undefined);

/** Names `/bin/sh` sets for itself, whatever it was started with. */
const SHELL_OWN = ["PWD", "SHLVL", "_", "OLDPWD"];

function payload(
  overrides: Partial<HostFailurePayload> = {},
): HostFailurePayload {
  return {
    host: "worker-1",
    condition: "launcher",
    phase: "container_start",
    consecutiveFailures: 3,
    streakStartedAt: "2026-09-15T01:00:00.000Z",
    delivery: { kind: "first", count: 1 },
    attempt: 3,
    ...overrides,
  };
}

/** Read a `.config.json` written into a temp directory, then remove it. */
async function readConfig(
  contents: string,
): Promise<HostFailureHookConfig> {
  const dir = await Deno.makeTempDir({ prefix: "vibecoder-host-failure-" });
  try {
    const path = `${dir}/.config.json`;
    await Deno.writeTextFile(path, contents);
    return await readHostFailureHook(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("host_failure_hook - a missing config file configures no hook", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibecoder-host-failure-" });
  try {
    const hook = await readHostFailureHook(`${dir}/.config.json`);
    assertEquals(hook, { kind: "none" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("host_failure_hook - a config with no callbacks block configures no hook", async () => {
  const hook = await readConfig(JSON.stringify({ repos: ["owner/repo"] }));
  assertEquals(hook, { kind: "none" });
});

Deno.test("host_failure_hook - a callbacks block without host_failure configures no hook", async () => {
  const hook = await readConfig(
    JSON.stringify({ callbacks: { success: "/opt/hooks/s.sh" } }),
  );
  assertEquals(hook, { kind: "none" });
});

Deno.test("host_failure_hook - a valid host_failure path is returned with its timeout", async () => {
  const hook = await readConfig(
    JSON.stringify({
      callbacks: {
        success: "/opt/hooks/s.sh",
        host_failure: "  /opt/hooks/host-failure.sh  ",
        timeout_seconds: 120,
      },
    }),
  );
  assertEquals(hook, {
    kind: "hook",
    path: "/opt/hooks/host-failure.sh",
    timeoutSeconds: 120,
  });
});

Deno.test("host_failure_hook - the read ignores container-only keys it does not use", async () => {
  // `success` is invalid, but the host never spawns it; failing the host read
  // on it would silence the host hook over a fault that is not its own.
  const hook = await readConfig(
    JSON.stringify({
      callbacks: { success: 42, host_failure: "/opt/hooks/host-failure.sh" },
    }),
  );
  assertEquals(hook, {
    kind: "hook",
    path: "/opt/hooks/host-failure.sh",
    timeoutSeconds: 60,
  });
});

Deno.test("host_failure_hook - invalid JSON is reported, not treated as absent", async () => {
  const hook = await readConfig("{ not json");
  assertEquals(hook.kind, "invalid");
  assert(hook.kind === "invalid" && hook.error.includes("not valid JSON"));
});

Deno.test("host_failure_hook - a non-object config file is reported", async () => {
  const hook = await readConfig(JSON.stringify(["callbacks"]));
  assertEquals(hook.kind, "invalid");
  assert(hook.kind === "invalid" && hook.error.includes("JSON object"));
});

Deno.test("host_failure_hook - an array callbacks block is reported", async () => {
  const hook = await readConfig(JSON.stringify({ callbacks: ["/opt/h.sh"] }));
  assertEquals(hook.kind, "invalid");
  assert(
    hook.kind === "invalid" &&
      hook.error.includes("callbacks must be an object"),
    hook.kind === "invalid" ? hook.error : "",
  );
});

Deno.test("host_failure_hook - a relative host_failure path is reported", async () => {
  const hook = await readConfig(
    JSON.stringify({ callbacks: { host_failure: "hooks/host-failure.sh" } }),
  );
  assertEquals(hook.kind, "invalid");
  assert(hook.kind === "invalid" && hook.error.includes("absolute"));
  assert(
    hook.kind === "invalid" && hook.error.includes("callbacks.host_failure"),
  );
});

Deno.test("host_failure_hook - a timeout_seconds out of range is reported", async () => {
  const hook = await readConfig(
    JSON.stringify({
      callbacks: { host_failure: "/opt/hooks/h.sh", timeout_seconds: 99999 },
    }),
  );
  assertEquals(hook.kind, "invalid");
  assert(hook.kind === "invalid" && hook.error.includes("timeout_seconds"));
});

Deno.test("host_failure_hook - an unreadable config file is reported, never thrown", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibecoder-host-failure-" });
  try {
    // A directory where a file is expected: readable path, unreadable content.
    const hook = await readHostFailureHook(dir);
    assertEquals(hook.kind, "invalid");
    assert(hook.kind === "invalid" && hook.error.includes("could not be read"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("host_failure_hook - the document carries every supplied fact", async () => {
  const { document } = await probeHostFailureHook(
    payload({
      condition: "checkout_update",
      lastExitStatus: 128,
      backoffSeconds: 300,
      delivery: { kind: "repeat", count: 4 },
      logTail: "fatal: unable to access\nremote hung up",
      detail: "origin unreachable",
      checkout: { branch: "main", dirtyFiles: 2 },
    }),
    { env: PATH_ONLY },
  );
  assert(document, "the hook was given no document");
  assertEquals(document.schemaVersion, CALLBACK_SCHEMA_VERSION);
  assertEquals(document.event, "host_failure");
  assertEquals(document.host, "worker-1");
  assertEquals(document.condition, "checkout_update");
  assertEquals(document.phase, "container_start");
  assertEquals(document.consecutiveFailures, 3);
  assertEquals(document.lastExitStatus, 128);
  assertEquals(document.backoffSeconds, 300);
  assertEquals(document.streakStartedAt, "2026-09-15T01:00:00.000Z");
  assertEquals(document.delivery, { kind: "repeat", count: 4 });
  assertEquals(document.attempt, 3);
  assertEquals(document.logTail, "fatal: unable to access\nremote hung up");
  assertEquals(document.detail, "origin unreachable");
  assertEquals(document.checkout, { branch: "main", dirtyFiles: 2 });
});

Deno.test("host_failure_hook - absent optionals are omitted from the document", async () => {
  const { document } = await probeHostFailureHook(payload(), {
    env: PATH_ONLY,
  });
  assert(document, "the hook was given no document");
  for (
    const field of [
      "lastExitStatus",
      "backoffSeconds",
      "logTail",
      "detail",
      "checkout",
    ]
  ) {
    assert(!(field in document), `${field} should be omitted`);
  }
});

Deno.test("host_failure_hook - the environment exports the scalar facts", async () => {
  const { env } = await probeHostFailureHook(
    payload({ lastExitStatus: 1, backoffSeconds: 60 }),
    { env: PATH_ONLY },
  );
  assertEquals(
    env.VIBECODER_CALLBACK_SCHEMA_VERSION,
    String(CALLBACK_SCHEMA_VERSION),
  );
  assertEquals(env.VIBECODER_CALLBACK_EVENT, "host_failure");
  assert(
    env.VIBECODER_CALLBACK_CONTEXT?.endsWith(".json"),
    `the context path is not a document: ${env.VIBECODER_CALLBACK_CONTEXT}`,
  );
  assertEquals(env.VIBECODER_HOST, "worker-1");
  assertEquals(env.VIBECODER_HOST_FAILURE_CONDITION, "launcher");
  assertEquals(env.VIBECODER_HOST_FAILURE_PHASE, "container_start");
  assertEquals(env.VIBECODER_CONSECUTIVE_FAILURES, "3");
  assertEquals(env.VIBECODER_LAST_EXIT_STATUS, "1");
  assertEquals(env.VIBECODER_BACKOFF_SECONDS, "60");
  assertEquals(env.VIBECODER_STREAK_STARTED_AT, "2026-09-15T01:00:00.000Z");
  assertEquals(env.VIBECODER_DELIVERY_KIND, "first");
  assertEquals(env.VIBECODER_DELIVERY_COUNT, "1");
  assertEquals(env.VIBECODER_ATTEMPT, "3");
  assertEquals(env.PATH, "/usr/bin");
});

Deno.test("host_failure_hook - absent optionals are omitted from the environment", async () => {
  const { env } = await probeHostFailureHook(payload(), { env: PATH_ONLY });
  assert(!("VIBECODER_LAST_EXIT_STATUS" in env));
  assert(!("VIBECODER_BACKOFF_SECONDS" in env));
});

Deno.test("host_failure_hook - multi-line facts stay out of the environment", async () => {
  const { env, document } = await probeHostFailureHook(
    payload({ logTail: "line one\nline two", detail: "origin unreachable" }),
    { env: PATH_ONLY },
  );
  // `env` prints one variable a line, so a multi-line value would show as a
  // line with no `=`, which the probe drops: look for its parts instead.
  for (const value of Object.values(env)) {
    assert(!value.includes("line one"), `the log tail is in: ${value}`);
    assert(!value.includes("origin unreachable"), `the detail is in ${value}`);
  }
  assert(!("VIBECODER_LOG_TAIL" in env));
  assert(!("VIBECODER_DETAIL" in env));
  // Positive control: the same facts reached the document.
  assertEquals(document?.logTail, "line one\nline two");
});

Deno.test("host_failure_hook - a successful hook is recorded ok", async () => {
  const { invocation, document } = await probeHostFailureHook(payload(), {
    env: PATH_ONLY,
    body: "echo sent",
  });
  assertEquals(invocation.event, "host_failure");
  assert(invocation.path.endsWith("/host-failure.sh"), invocation.path);
  assertEquals(invocation.status, "ok");
  assertEquals(invocation.exitCode, 0);
  assertEquals(invocation.stdout, "sent");
  // The hook was started once, with its context document.
  assertEquals(document?.event, "host_failure");
});

Deno.test("host_failure_hook - a non-zero hook is recorded failed", async () => {
  const { invocation } = await probeHostFailureHook(payload(), {
    env: PATH_ONLY,
    body: "echo 'no channel configured' >&2\nexit 2",
  });
  assertEquals(invocation.status, "failed");
  assertEquals(invocation.exitCode, 2);
  assertEquals(invocation.stderr, "no channel configured");
});

Deno.test("host_failure_hook - a hook that exceeds its budget is recorded timed_out", async () => {
  const { invocation } = await probeHostFailureHook(payload(), {
    env: PATH_ONLY,
    body: "sleep 30",
    timeoutSeconds: 1,
  });
  assertEquals(invocation.status, "timed_out");
  assertEquals(invocation.exitCode, 124);
  assertStringIncludes(invocation.stderr, "Timed out after 1000ms");
});

Deno.test("host_failure_hook - an un-spawnable hook is recorded spawn_failed", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibecoder-host-failure-" });
  try {
    const invocation = await invokeHostFailureHook(
      payload(),
      { path: `${dir}/missing.sh`, timeoutSeconds: 30 },
      { env: PATH_ONLY },
    );
    assertEquals(invocation.status, "spawn_failed");
    assertEquals(invocation.exitCode, -1);
    assert(invocation.stderr.includes("No such file"), invocation.stderr);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("host_failure_hook - the child environment carries nothing beyond the contract", async () => {
  // The worker's own environment is full of things a hook must not see.
  const worker: Record<string, string> = {
    PATH: "/usr/bin",
    GH_TOKEN: "gho_not_for_hooks",
    AWS_SECRET_ACCESS_KEY: "not-for-hooks",
  };
  const { env } = await probeHostFailureHook(
    payload({ lastExitStatus: 1, backoffSeconds: 60 }),
    { env: (name) => worker[name] },
  );
  for (const name of Object.keys(env)) {
    assert(
      name.startsWith("VIBECODER_") || INHERITED_ENV_VARS.includes(name) ||
        SHELL_OWN.includes(name),
      `unexpected variable in the child environment: ${name}`,
    );
  }
  assertEquals(env.PATH, "/usr/bin");
});

// --- Egress proxy inheritance (Issue #4496) --------------------------------

const EGRESS_PROXY: Record<string, string> = {
  PATH: "/usr/bin",
  HTTPS_PROXY: "http://172.17.0.2:3128",
  HTTP_PROXY: "http://172.17.0.2:3129",
  NO_PROXY: "localhost,127.0.0.1",
  https_proxy: "http://172.17.0.2:3130",
  http_proxy: "http://172.17.0.2:3131",
  no_proxy: "localhost,127.0.0.1,::1",
};

const CREDENTIAL_PROXY_URL = "http://ci-user:s3cret-pass@proxy:3128";
const CREDENTIAL_TEXT = "s3cret-pass";

Deno.test("host_failure_hook - proxy variables reach the hook as the worker set them (Issue #4496)", async () => {
  const { env } = await probeHostFailureHook(payload(), {
    env: (name) => EGRESS_PROXY[name],
  });
  for (const [name, value] of Object.entries(EGRESS_PROXY)) {
    assertEquals(env[name], value, name);
  }
});

Deno.test("host_failure_hook - a proxy URL with userinfo is not passed through (Issue #4496)", async () => {
  const worker: Record<string, string> = {
    PATH: "/usr/bin",
    NO_PROXY: "localhost,127.0.0.1",
    HTTPS_PROXY: CREDENTIAL_PROXY_URL,
    HTTP_PROXY: CREDENTIAL_PROXY_URL,
    https_proxy: CREDENTIAL_PROXY_URL,
    http_proxy: CREDENTIAL_PROXY_URL,
  };
  const { env } = await probeHostFailureHook(payload(), {
    env: (name) => worker[name],
  });
  for (
    const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]
  ) {
    assert(!(name in env), `${name} must not be exported`);
  }
  for (const value of Object.values(env)) {
    assert(!value.includes(CREDENTIAL_TEXT), "a credential reached a hook");
  }
  // Positive control: clean siblings in the same fixture still cross.
  assertEquals(env.PATH, "/usr/bin");
  assertEquals(env.NO_PROXY, "localhost,127.0.0.1");
});

Deno.test("host_failure_hook - a secret in the redacted log tail never reaches the hook (Issue #6591)", async () => {
  const token = `ghp_${"A1b2C3d4".repeat(5)}`;
  const { document, env } = await probeHostFailureHook(
    payload({ logTail: redactSecrets(`clone failed\nGH_TOKEN=${token}`) }),
    { env: PATH_ONLY },
  );
  assert(document, "the hook was given no document");
  assertStringIncludes(String(document.logTail), "clone failed");
  assert(!JSON.stringify(document).includes(token), "the document has it");
  for (const value of Object.values(env)) {
    assert(!value.includes(token), "the environment has it");
  }
});

Deno.test("host_failure_hook - a log tail too large for an argument still reaches the hook (Issue #6591)", async () => {
  // Over Linux's 128 KiB limit on one argument: the request goes on the
  // program's stdin, so the hook gets the whole tail.
  const logTail = `clone failed\n${"x".repeat(200_000)}`;
  const { invocation, document } = await probeHostFailureHook(
    payload({ logTail }),
    { env: PATH_ONLY },
  );
  assertEquals(invocation.status, "ok", invocation.stderr);
  assertEquals(document?.logTail, logTail);
});
