/**
 * Tests for the CONNECT egress proxy (Issue #4046).
 *
 * `deno task test:unit` grants no network access by design, so the socket
 * scenarios run in a child process
 * (worker/deno/tests/support/egress_proxy_socket_scenarios.ts) granted
 * `--allow-net=127.0.0.1` only. Each socket test spawns the child for
 * one scenario and asserts on its JSON result. The child exits on its own; the
 * parent also bounds it with a timer and kills it in a finally block.
 *
 * The pure parsing tests run in this process and touch no sockets.
 */

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  formatEgressDenial,
  formatEgressIdle,
  parseEgressAllowlist,
  sanitiseEgressHost,
  startEgressProxy,
} from "../lib/egress_proxy.ts";

const SCENARIO_SCRIPT = new URL(
  "./support/egress_proxy_socket_scenarios.ts",
  import.meta.url,
);
const CHILD_TIMEOUT_MS = 20_000;
const decoder = new TextDecoder();

function killQuietly(child: Deno.ChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // The child has already exited.
  }
}

/**
 * Run one socket scenario in a child process and throw, with the child's
 * stderr attached, if it fails, times out or prints an unreadable result.
 */
async function runScenario(scenario: string): Promise<void> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-lock",
      "--allow-net=127.0.0.1",
      SCENARIO_SCRIPT.href,
      scenario,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killQuietly(child);
  }, CHILD_TIMEOUT_MS);

  try {
    const { code, stdout, stderr } = await child.output();
    const stderrText = decoder.decode(stderr);
    if (timedOut) {
      throw new Error(
        `scenario ${scenario} timed out after ${CHILD_TIMEOUT_MS}ms\n${stderrText}`,
      );
    }

    const lines = decoder.decode(stdout).split("\n").filter((l) => l.trim());
    const last = lines[lines.length - 1] ?? "";
    let result: { scenario?: unknown; ok?: unknown; error?: unknown };
    try {
      result = JSON.parse(last);
    } catch {
      throw new Error(
        `scenario ${scenario} printed no JSON result (exit ${code})\n` +
          `stdout: ${JSON.stringify(decoder.decode(stdout))}\n` +
          `stderr: ${stderrText}`,
      );
    }

    if (code !== 0 || result.ok !== true) {
      throw new Error(
        `scenario ${scenario} failed (exit ${code}): ${
          String(result.error)
        }\n` +
          `stderr: ${stderrText}`,
      );
    }
  } finally {
    clearTimeout(timer);
    killQuietly(child);
  }
}

Deno.test("egress proxy tunnels an allowlisted CONNECT byte-for-byte", async () => {
  await runScenario("tunnel-byte-for-byte");
});

Deno.test("egress proxy refuses a non-allowlisted host with 403 and opens no upstream connection", async () => {
  await runScenario("refuse-non-allowlisted");
});

Deno.test("egress proxy refuses an IP-literal target", async () => {
  await runScenario("refuse-ip-literal");
});

Deno.test("egress proxy refuses allowlisted names resolving to private addresses", async () => {
  await runScenario("refuse-private-resolution");
});

Deno.test("egress proxy refuses a non-CONNECT request", async () => {
  await runScenario("refuse-non-connect");
});

Deno.test("egress proxy writes exactly one denial line per refusal", async () => {
  await runScenario("one-denial-line-per-refusal");
});

Deno.test("egress proxy refuses and sanitises a hostname carrying control characters", async () => {
  await runScenario("sanitise-control-characters");
});

Deno.test("egress proxy cuts off an over-long request header", async () => {
  await runScenario("cut-off-over-long-header");
});

Deno.test("egress proxy cuts off a request header whose blank line arrives past the cap in a later read", async () => {
  await runScenario("cut-off-head-split-across-reads");
});

Deno.test("egress proxy forwards bytes pipelined after the CONNECT head to the upstream", async () => {
  await runScenario("tunnel-bytes-pipelined-after-head");
});

Deno.test("egress proxy refuses bytes pipelined after the CONNECT head of a routed host", async () => {
  await runScenario("refuse-bytes-pipelined-to-route");
});

Deno.test("egress proxy cuts off an idle client", async () => {
  await runScenario("cut-off-idle-client");
});

Deno.test("egress proxy cuts off an idle established tunnel", async () => {
  await runScenario("cut-off-idle-tunnel");
});

Deno.test("egress proxy refuses a non-443 port", async () => {
  await runScenario("refuse-non-443-port");
});

Deno.test("egress proxy refuses at the connection cap", async () => {
  await runScenario("refuse-at-connection-cap");
});

Deno.test("egress proxy hands an allowlisted host with a route to the route, not upstream", async () => {
  await runScenario("hand-off-to-route");
});

Deno.test("egress proxy logs the resolver error as detail and keeps it out of the 403 body", async () => {
  await runScenario("refuse-resolver-error");
});

Deno.test("egress proxy retries a failed resolution and then tunnels the connection", async () => {
  await runScenario("resolve-retry-then-tunnel");
});

Deno.test("egress proxy retries resolution the configured number of times before refusing", async () => {
  await runScenario("refuse-after-resolve-retries");
});

Deno.test("egress proxy bounds a resolver that never answers and names the timeout", async () => {
  await runScenario("resolve-timeout-bounds-hang");
});

Deno.test("egress proxy logs the connector error as detail and keeps it out of the 403 body", async () => {
  await runScenario("refuse-connector-error");
});

Deno.test("egress proxy refuses a lone CR in the hostname with one unsplit log line", async () => {
  await runScenario("refuse-lone-carriage-return");
});

Deno.test("egress proxy refuses a trailing-dot host as not-allowlisted with no lookup", async () => {
  await runScenario("refuse-trailing-dot-host");
});

Deno.test("egress proxy writes one line when the idle timer races a delayed resolver", async () => {
  await runScenario("idle-race-delayed-resolver");
});

Deno.test("egress proxy redacts a token carried in the hostname from the denial line", async () => {
  await runScenario("redact-token-in-hostname");
});

Deno.test("formatEgressDenial appends a detail capped at 160 characters", () => {
  const line = formatEgressDenial(
    "allowed.example",
    443,
    "resolve-failed",
    "x".repeat(300),
  );
  assertEquals(
    line,
    `[EGRESS_DENIED] host=allowed.example port=443 reason=resolve-failed detail=${
      "x".repeat(160)
    }`,
  );
});

Deno.test("formatEgressDenial keeps CR and LF out of the host and the detail", () => {
  assertEquals(
    formatEgressDenial("evil\r\n.example", 443, "bad-request", "a\r\nb"),
    "[EGRESS_DENIED] host=evil.example port=443 reason=bad-request detail=ab",
  );
});

Deno.test("formatEgressDenial redacts a token carried in the detail", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const line = formatEgressDenial(
    "allowed.example",
    443,
    "resolve-failed",
    `lookup failed for ${token}`,
  );
  assertEquals(
    line,
    "[EGRESS_DENIED] host=allowed.example port=443 reason=resolve-failed detail=lookup failed for ***REDACTED***",
  );
  assertEquals(/[\r\n]/.test(line), false, "redacted line kept a CR or LF");
});

Deno.test("formatEgressIdle writes an idle line, not a denial", () => {
  assertEquals(
    formatEgressIdle("allowed.example", 443),
    "[EGRESS_IDLE] host=allowed.example port=443",
  );
  assertEquals(
    formatEgressIdle("-", 0),
    "[EGRESS_IDLE] host=- port=0",
  );
});

Deno.test("formatEgressIdle keeps CR and LF out of the host", () => {
  assertEquals(
    formatEgressIdle("evil\r\n.example", 443),
    "[EGRESS_IDLE] host=evil.example port=443",
  );
});

Deno.test("formatEgressIdle redacts a token carried in the hostname", () => {
  const token = `ghp_${"a".repeat(36)}`;
  assertEquals(
    formatEgressIdle(token, 443),
    "[EGRESS_IDLE] host=***REDACTED*** port=443",
  );
});

Deno.test("startEgressProxy validates the resolve bounds before binding", async () => {
  const base = {
    hostname: "127.0.0.1",
    port: 0,
    allowlist: ["allowed.example"],
  };
  await assertRejects(
    () => startEgressProxy({ ...base, resolveRetries: -1 }),
    RangeError,
    "resolveRetries must be a non-negative integer",
  );
  await assertRejects(
    () => startEgressProxy({ ...base, resolveRetries: 1.5 }),
    RangeError,
    "resolveRetries must be a non-negative integer",
  );
  await assertRejects(
    () => startEgressProxy({ ...base, resolveTimeoutMs: 0 }),
    RangeError,
    "resolveTimeoutMs must be a positive integer",
  );
  await assertRejects(
    () => startEgressProxy({ ...base, resolveRetryDelayMs: 0 }),
    RangeError,
    "resolveRetryDelayMs must be a positive integer",
  );
});

Deno.test("parseEgressAllowlist splits a comma-separated string", () => {
  assertEquals(
    parseEgressAllowlist(" Api.Example , *.Cdn.example,, "),
    ["api.example", "*.cdn.example"],
  );
});

Deno.test("parseEgressAllowlist accepts an array", () => {
  assertEquals(
    parseEgressAllowlist(["api.example", "*.cdn.example"]),
    ["api.example", "*.cdn.example"],
  );
});

Deno.test("parseEgressAllowlist rejects an IP literal", () => {
  assertThrows(
    () => parseEgressAllowlist("api.example,10.0.0.1"),
    Error,
    "10.0.0.1",
  );
});

Deno.test("parseEgressAllowlist rejects an empty list", () => {
  assertThrows(() => parseEgressAllowlist(" , "), Error, "empty");
  assertThrows(() => parseEgressAllowlist([]), Error, "empty");
});

Deno.test("sanitiseEgressHost caps the host at 64 characters", () => {
  assertEquals(sanitiseEgressHost("a".repeat(100)), "a".repeat(64));
  assertEquals(sanitiseEgressHost("ok\u0000\r\n.example"), "ok.example");
});
