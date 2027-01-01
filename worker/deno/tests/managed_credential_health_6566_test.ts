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
) => recordCredentialFailure(path, { failureClass, cause, nowMs });

Deno.test("credential health - a success clears the failure streak (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = managedCredentialHealthFile(dir);
    assertEquals(await readCredentialHealth(path), { kind: "absent" });
    await fail(path, T0);
    assertEquals(
      await recordCredentialSuccess(path, {
        nowMs: T0 + 1,
        expiresAtMs: T0 + 2,
      }),
      { recovered: true },
    );
    assertEquals(await readCredentialHealth(path), {
      kind: "record",
      record: {
        version: 1,
        status: "healthy",
        consecutiveFailures: 0,
        lastSuccessAt: new Date(T0 + 1).toISOString(),
        tokenExpiresAt: new Date(T0 + 2).toISOString(),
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

Deno.test("credential health - a corrupt file starts a new streak (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/health.json`;
    for (const content of ["{not json", '{"version":2}']) {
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
    assert((await fail(path, T0)).writeError);
    assert(
      (await recordCredentialSuccess(path, { nowMs: T0, expiresAtMs: T0 }))
        .writeError,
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
