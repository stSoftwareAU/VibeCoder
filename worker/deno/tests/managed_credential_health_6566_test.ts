/** The managed credential health ledger (Issue #6566). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  managedCredentialHealthFile,
  readCredentialHealth,
  recordCredentialFailure,
  recordCredentialSuccess,
} from "../lib/managed_credential_health.ts";
import {
  MINUTE,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const T0 = Date.parse("2027-01-01T00:00:00Z");

const fail = (
  path: string,
  nowMs: number,
  failureClass: "transient" | "permanent" = "transient",
  cause = "HTTP 502",
  scope = "coordination",
) => recordCredentialFailure(path, { scope, failureClass, cause, nowMs });

const succeed = (path: string, nowMs: number, scope = "coordination") =>
  recordCredentialSuccess(path, { scope, nowMs, expiresAtMs: nowMs + 1 });

/** The ledger's scopes; fails the test when there is no readable ledger. */
async function scopes(path: string) {
  const read = await readCredentialHealth(path);
  assert(read.kind === "record", read.kind);
  return read.ledger.scopes;
}

Deno.test("credential health - a success clears the failure streak (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = managedCredentialHealthFile(dir);
    assertEquals(await readCredentialHealth(path), { kind: "absent" });
    await fail(path, T0);
    assertEquals(await succeed(path, T0 + 1), { recovered: true });
    assertEquals(await readCredentialHealth(path), {
      kind: "record",
      ledger: {
        version: 1,
        scopes: {
          coordination: {
            status: "healthy",
            consecutiveFailures: 0,
            lastSuccessAt: new Date(T0 + 1).toISOString(),
            tokenExpiresAt: new Date(T0 + 2).toISOString(),
          },
        },
      },
    });
    assertEquals(Deno.statSync(path).mode! & 0o777, 0o600);
  });
});

Deno.test("credential health - a transient streak alerts on the third failure, then hourly (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    const alerts: boolean[] = [];
    for (
      const at of [0, 1, 2, 3, 2 + 60 * MINUTE - 1, 2 + 60 * MINUTE]
    ) {
      alerts.push((await fail(path, T0 + at)).alert);
    }
    assertEquals(alerts, [false, false, true, false, false, true]);
  });
});

Deno.test("credential health - a transient streak alerts at fifteen minutes old (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    for (
      const [age, alert] of [[15 * MINUTE - 1, false], [15 * MINUTE, true]]
    ) {
      const path = `${dir}/health-${age}.json`;
      await fail(path, T0);
      assertEquals((await fail(path, T0 + Number(age))).alert, alert);
    }
  });
});

Deno.test("credential health - a permanent failure alerts at once, once (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    assertEquals((await fail(path, T0, "permanent")).alert, true);
    assertEquals((await fail(path, T0 + 1, "permanent")).alert, false);
  });
});

Deno.test("credential health - a transient streak turning permanent alerts at once (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    await fail(path, T0);
    await fail(path, T0 + 1);
    assertEquals((await fail(path, T0 + 2)).alert, true);
    assertEquals((await fail(path, T0 + MINUTE, "permanent")).alert, true);
    assertEquals((await fail(path, T0 + 2 * MINUTE, "permanent")).alert, false);
  });
});

Deno.test("credential health - a corrupt file starts a new streak (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    for (
      const content of [
        "{not json",
        '{"version":2}',
        '{"version":1,"scopes":[]}',
        '{"version":1,"scopes":{"a/b":{"status":"odd"}}}',
      ]
    ) {
      await Deno.writeTextFile(path, content);
      assertEquals((await readCredentialHealth(path)).kind, "unreadable");
      assertEquals((await fail(path, T0)).record.consecutiveFailures, 1);
    }
  });
});

Deno.test("credential health - an unwritable path is reported, not thrown (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/file`, "");
    const path = `${dir}/file/health.json`;
    assertStringIncludes(
      (await fail(path, T0)).writeError ?? "",
      "target path is not a directory",
    );
    assertStringIncludes(
      (await succeed(path, T0)).writeError ?? "",
      "target path is not a directory",
    );
  });
});

Deno.test("credential health - the cause is redacted and capped (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const { record } = await fail(
      path,
      T0,
      "permanent",
      `token ${secret} ${"x".repeat(400)}`,
    );
    assertStringIncludes(record.cause!, "token ");
    assert(record.cause!.length <= 300);
    assert(!(await Deno.readTextFile(path)).includes(secret));
  });
});

Deno.test("credential health - one scope's success leaves another's streak alone (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    const a = () => fail(path, T0, "transient", "HTTP 502", "acme/a");
    assertEquals((await a()).alert, false);
    assertEquals((await a()).alert, false);
    assertEquals(await succeed(path, T0 + 1), { recovered: false });
    assertEquals((await scopes(path))["acme/a"]?.status, "failing");
    assertEquals((await a()).alert, true, "the third failure still alerts");
    assertEquals(await succeed(path, T0 + 2, "acme/a"), { recovered: true });
  });
});

Deno.test("credential health - entries idle for over a day are dropped, and at most fifty kept (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    const day = 24 * 60 * MINUTE;
    await fail(path, T0, "transient", "HTTP 502", "acme/stale");
    await succeed(path, T0 + 1, "acme/edge");
    await succeed(path, T0 + 1 + day);
    assertEquals(Object.keys(await scopes(path)).sort(), [
      "acme/edge",
      "coordination",
    ]);
    for (let i = 0; i < 51; i++) {
      await succeed(path, T0 + 2 * day + i, `acme/r${i}`);
    }
    const kept = Object.keys(await scopes(path));
    assertEquals(kept.length, 50);
    assert(!kept.includes("acme/r0") && kept.includes("acme/r50"));
  });
});
