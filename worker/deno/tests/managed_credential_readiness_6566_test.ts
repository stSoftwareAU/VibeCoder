/**
 * Managed-mode readiness, and the commands and auth check that use it
 * (Issue #6566). Keys and tokens are synthetic; no request leaves the process.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createGithubAppAuthCommand } from "../commands/github_app_auth.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { checkGhAuth } from "../lib/gh_auth.ts";
import { setManagedCredentialPolicy } from "../lib/managed_credential.ts";
import {
  checkManagedCredentialReadiness,
  managedReadinessCheck,
  type ManagedReadinessInput,
  type ManagedReadinessReport,
  registerManagedReadiness,
  setManagedReadinessCheck,
} from "../lib/managed_credential_readiness.ts";
import type { WorkerConfig } from "../types.ts";
import { envFrom } from "./support/env_lookup.ts";
import {
  APP_ID,
  INSTALLATION_ID,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import {
  BOT_LOGIN,
  type ReadinessFake,
  readinessFake,
} from "./support/managed_readiness_fake.ts";

const lib = new URL("../lib/", import.meta.url).href;
const support = new URL("./support/", import.meta.url).href;

/** A ready host, which each test then breaks in one way. */
async function input(
  dir: string,
  fake: ReadinessFake,
): Promise<ManagedReadinessInput> {
  return {
    app: {
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: await keyFile(dir),
      claimAssignee: "claimer",
    },
    repositories: ["Acme/One", "acme/two"],
    serviceAccounts: [BOT_LOGIN.toUpperCase()],
    fetchFn: fake.fetchFn,
  };
}

async function check(
  alter: (
    i: ManagedReadinessInput,
    f: ReadinessFake,
    dir: string,
  ) => void | Promise<void> = () => {},
): Promise<{ report: ManagedReadinessReport; fake: ReadinessFake }> {
  return await withTempDir(async (dir) => {
    const fake = readinessFake();
    const i = await input(dir, fake);
    await alter(i, fake, dir);
    return { report: await checkManagedCredentialReadiness(i), fake };
  });
}

const includes = (list: string[], text: string) =>
  assert(
    list.some((entry) => entry.includes(text)),
    `no entry mentions "${text}" in ${JSON.stringify(list)}`,
  );

Deno.test("readiness - a complete host is ready and leaves nothing behind", async () => {
  const { report, fake } = await check();
  assertEquals(report.errors, []);
  assertEquals(report.warnings, []);
  assertEquals(report.ready, true);
  assertEquals(report.repositories.reachable, ["Acme/One", "acme/two"]);
  assertEquals(fake.minted.map((m) => m.body), [
    { permissions: { metadata: "read" } },
  ]);
  assertEquals(fake.revoked, [fake.minted[0]!.token]);
  const text = JSON.stringify(report);
  assert(!text.includes("ghs_") && !text.includes("PRIVATE KEY"));
});

Deno.test("readiness - each unset App field is an error", async () => {
  for (
    const [field, name] of [
      ["appId", "github_app_id"],
      ["installationId", "github_app_installation_id"],
      ["privateKeyPath", "github_app_private_key_path"],
      ["claimAssignee", "github_app_claim_assignee"],
    ] as const
  ) {
    const { report } = await check((i) => void (i.app[field] = ""));
    assertEquals(report.ready, false);
    includes(report.errors, `${name} is not set`);
  }
});

Deno.test("readiness - a missing, empty or non-file key is an error and nothing is requested", async () => {
  const cases: [string, (i: ManagedReadinessInput, dir: string) => unknown][] =
    [
      [
        "cannot be read",
        (i, dir) => i.app.privateKeyPath = `${dir}/absent.pem`,
      ],
      ["not a regular file", (i, dir) => i.app.privateKeyPath = dir],
      [
        "is empty",
        async (i) => await Deno.writeTextFile(i.app.privateKeyPath, ""),
      ],
    ];
  for (const [message, alter] of cases) {
    const { report, fake } = await check(async (i, _f, dir) => {
      await alter(i, dir);
    });
    assertEquals(report.ready, false);
    includes(report.errors, message);
    includes(report.errors, "not checked:");
    assertEquals(fake.calls, []);
  }
});

Deno.test("readiness - a group-readable key is only a warning", async () => {
  const { report } = await check((i) => {
    i.statKey = () =>
      Promise.resolve({ isFile: true, size: 10, mode: 0o100644 });
  });
  assertEquals(report.ready, true);
  includes(report.warnings, "readable by group or others");
});

Deno.test("readiness - a refused installation read is an error, not a pass", async () => {
  const { report } = await check((_i, f) => void (f.installationStatus = 401));
  assertEquals(report.ready, false);
  includes(report.errors, "401");
  includes(report.errors, "not checked: role permissions");
});

Deno.test("readiness - a permission a role needs is an error for that role", async () => {
  const { report } = await check((_i, f) => {
    f.permissions.contents = "read";
  });
  assertEquals(report.ready, false);
  assertEquals(report.roles.coordinator.missing, ["contents: write"]);
  assertEquals(report.roles.coding.missing, ["contents: write"]);
  assertEquals(report.roles.read.missing, []);

  const noIssues = await check((_i, f) => void delete f.permissions.issues);
  assertEquals(noIssues.report.roles.read.missing, ["issues: read"]);
});

Deno.test("readiness - a useful permission that is missing is a warning", async () => {
  for (const name of ["workflows", "actions", "checks", "statuses"]) {
    const { report } = await check((_i, f) => void delete f.permissions[name]);
    assertEquals(report.ready, true);
    includes(report.warnings, `does not grant ${name}`);
  }
});

Deno.test("readiness - administration write and organisation permissions are warnings", async () => {
  const { report } = await check((_i, f) => {
    f.permissions.administration = "write";
    f.permissions.organization_secrets = "read";
  });
  assertEquals(report.ready, true);
  includes(
    report.warnings,
    "administration: write, organization_secrets: read",
  );
});

Deno.test("readiness - no reachable repository is an error, some missing a warning", async () => {
  const none = await check((_i, f) => void (f.repositories = ["acme/other"]));
  assertEquals(none.report.ready, false);
  includes(none.report.errors, "reaches none");

  const some = await check((_i, f) => void (f.repositories = ["acme/one"]));
  assertEquals(some.report.ready, true);
  assertEquals(some.report.repositories.missing, ["acme/two"]);
  includes(some.report.warnings, "does not reach acme/two");

  const empty = await check((i) => void (i.repositories = []));
  includes(empty.report.errors, "not checked:");
});

Deno.test("readiness - a transient listing fault is unverified and the token is still revoked", async () => {
  for (const status of [500, 503]) {
    const { report, fake } = await check((_i, f) =>
      void (f.listStatus = status)
    );
    assertEquals(report.ready, false);
    assertEquals(report.errors, []);
    includes(report.unverified, "not checked: repository access");
    assertEquals(fake.revoked, [fake.minted[0]!.token]);
    assert(!JSON.stringify(report).includes("ghs_"));
  }
});

Deno.test("readiness - a refused listing is an error, not unverified", async () => {
  for (const status of [401, 404]) {
    const { report } = await check((_i, f) => void (f.listStatus = status));
    assertEquals(report.unverified, []);
    includes(report.errors, "not checked: repository access");
  }
});

Deno.test("readiness - a 503 reading the installation is unverified", async () => {
  const { report } = await check((_i, f) => void (f.installationStatus = 503));
  assertEquals(report.errors, []);
  includes(report.unverified, "503");
  includes(report.unverified, "not checked: role permissions");
});

Deno.test("readiness - a failed revoke is a warning", async () => {
  const { report } = await check((_i, f) => void (f.revokeStatus = 500));
  assertEquals(report.ready, true);
  includes(report.warnings, "could not revoke");
});

Deno.test("readiness - the App login must be a service account and must be readable", async () => {
  const unlisted = await check((i) => void (i.serviceAccounts = ["someone"]));
  assertEquals(unlisted.report.ready, false);
  includes(unlisted.report.errors, `${BOT_LOGIN} is not in service_accounts`);

  const unread = await check((_i, f) => void (f.appStatus = 404));
  assertEquals(unread.report.ready, false);
  includes(unread.report.errors, "not checked: App login");

  const later = await check((_i, f) => void (f.appStatus = 500));
  assertEquals(later.report.ready, false);
  assertEquals(later.report.errors, []);
  includes(later.report.unverified, "not checked: App login");
});

Deno.test("readiness - each failing scope is reported and only warns", async () => {
  const failing = (cause: string) => ({
    status: "failing",
    cause,
    firstFailureAt: "2027-01-01T00:00:00.000Z",
    consecutiveFailures: 3,
  });
  const { report } = await check(async (i, _f, dir) => {
    i.healthFile = `${dir}/health.json`;
    await Deno.writeTextFile(
      i.healthFile,
      JSON.stringify({
        version: 1,
        scopes: {
          coordination: { status: "healthy", consecutiveFailures: 0 },
          "acme/one": failing("HTTP 502"),
          "acme/two": failing("HTTP 401"),
        },
      }),
    );
  });
  assertEquals(report.ready, true);
  assertEquals(Object.keys(report.lastHealth ?? {}), ["acme/one", "acme/two"]);
  assertEquals(report.lastHealth?.["acme/one"]?.consecutiveFailures, 3);
  assertEquals(report.warnings.length, 2);
  includes(
    report.warnings,
    "for acme/one has been failing since 2027-01-01T00:00:00.000Z: HTTP 502",
  );
  includes(report.warnings, "for acme/two has been failing since");
});

// --- The command ---

function config(
  privateKeyPath: string,
  managed: boolean,
  over: Partial<WorkerConfig> = {},
): WorkerConfig {
  return {
    ...buildDefaultWorkerConfig(),
    repos: ["acme/one"],
    serviceAccounts: [BOT_LOGIN],
    workDir: "",
    ...(managed
      ? {
        requiredGithubApp: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath,
          claimAssignee: "claimer",
          coordinationRepositories: ["acme/one", "acme/two"],
        },
      }
      : {}),
    ...over,
  };
}

Deno.test("github-app-auth readiness - reports a managed host, and exits non-zero when not ready", async () => {
  await withTempDir(async (dir) => {
    const key = await keyFile(dir);
    const fake = readinessFake();
    const command = createGithubAppAuthCommand({
      env: envFrom({}),
      fetchFn: fake.fetchFn,
    });
    const ready = await command.execute(
      { operation: "readiness" },
      config(key, true),
    );
    assertEquals(ready.success, true, ready.message);
    assertStringIncludes(ready.message, "managed=true");

    const notReady = await command.execute(
      { operation: "readiness" },
      config(key, true, { serviceAccounts: [] }),
    );
    assertEquals(notReady.success, false);
    assertStringIncludes(notReady.message, "GITHUB_APP_NOT_READY");
    assert(!notReady.message.includes("\n"));
    assert(notReady.data);

    fake.listStatus = 503;
    const unverified = await command.execute(
      { operation: "readiness" },
      config(key, true),
    );
    assertEquals(unverified.success, false);
    assertStringIncludes(unverified.message, "not checked: repository access");
  });
});

Deno.test("github-app-auth readiness - checks before switching from arguments", async () => {
  await withTempDir(async (dir) => {
    const key = await keyFile(dir);
    const command = createGithubAppAuthCommand({
      env: envFrom({}),
      fetchFn: readinessFake().fetchFn,
    });
    const result = await command.execute({
      operation: "readiness",
      "app-id": APP_ID,
      "installation-id": INSTALLATION_ID,
      "private-key-path": key,
      "claim-assignee": "claimer",
    }, config(key, false));
    assertEquals(result.success, true, result.message);
    assertStringIncludes(result.message, "managed=false");

    const nothing = await command.execute(
      { operation: "readiness" },
      config(key, false),
    );
    assertEquals(nothing.success, false);
    assertStringIncludes(nothing.message, "github_app_required is not set");
  });
});

Deno.test("github-app-auth - an incomplete config fails only in managed mode", async () => {
  for (const operation of ["check-auth", "ensure-token"]) {
    const command = createGithubAppAuthCommand({ env: envFrom({}) });
    const managed = await command.execute({ operation }, config("", true));
    assertEquals(managed.success, false);
    const unmanaged = await command.execute({ operation }, config("", false));
    assertEquals(unmanaged.success, true);
    assertEquals(unmanaged.message, "GITHUB_APP_NOT_CONFIGURED");
  }
});

Deno.test("github-app-auth - managed check-auth and ensure-token mint a capped token", async () => {
  await withTempDir(async (dir) => {
    const key = await keyFile(dir);
    for (const operation of ["check-auth", "ensure-token"]) {
      setManagedCredentialPolicy(undefined);
      setManagedCredentialPolicy({ coordinationRepositories: [] });
      const fake = readinessFake();
      const command = createGithubAppAuthCommand({
        env: envFrom({}),
        fetchFn: fake.fetchFn,
      });
      const result = await command.execute({ operation }, config(key, true));
      assertEquals(result.success, true, result.message);
      const last = fake.minted.at(-1)!.body as {
        permissions?: Record<string, string>;
      };
      assert(last.permissions, "the token must be capped");
      assertEquals(Object.values(last.permissions).includes("write"), false);
    }
    setManagedCredentialPolicy(undefined);
    const fake = readinessFake();
    fake.installationStatus = 401;
    const refused = await createGithubAppAuthCommand({
      env: envFrom({}),
      fetchFn: fake.fetchFn,
    }).execute({ operation: "check-auth" }, config(key, true));
    assertEquals(refused.success, false);
    assertStringIncludes(refused.message, "401");
    fake.installationStatus = 503;
    const transient = await createGithubAppAuthCommand({
      env: envFrom({}),
      fetchFn: fake.fetchFn,
    }).execute({ operation: "check-auth" }, config(key, true));
    assertEquals(transient.success, false);
    assertStringIncludes(transient.message, "GitHub App installation check");
    assertStringIncludes(transient.message, "503");
    setManagedCredentialPolicy(undefined);
  });
});

// --- checkGhAuth ---

const report = (
  errors: string[],
  warnings: string[],
  unverified: string[] = [],
): ManagedReadinessReport => ({
  ready: errors.length === 0 && unverified.length === 0,
  errors,
  unverified,
  warnings,
  roles: {
    coordinator: { missing: [] },
    coding: { missing: [] },
    read: { missing: [] },
  },
  repositories: { reachable: [], missing: [] },
});

Deno.test("checkGhAuth - managed mode logs each readiness warning once and fails on an error", async () => {
  await withTempDir(async (dir) => {
    setManagedCredentialPolicy(undefined);
    const fake = readinessFake();
    const logged: string[] = [];
    const options = {
      githubAppRequired: true,
      githubAppId: APP_ID,
      githubAppInstallationId: INSTALLATION_ID,
      githubAppPrivateKeyPath: await keyFile(dir),
      fetchFn: fake.fetchFn,
      logger: {
        warn: (m: string) => void logged.push(m),
        security: () => {},
      },
    };
    const warned = () =>
      Promise.resolve(report([], ["synthetic warning 6566"]));
    for (let i = 0; i < 2; i++) {
      const ok = await checkGhAuth({ ...options, readiness: warned });
      assert(ok.ok && ok.value.valid);
    }
    assertEquals(logged.length, 1);

    const passed = await checkGhAuth({
      ...options,
      readiness: () => Promise.resolve(report([], [], ["synthetic 503 6566"])),
    });
    assert(passed.ok && passed.value.valid);
    assertStringIncludes(logged[1]!, "synthetic 503 6566");

    const failed = await checkGhAuth({
      ...options,
      readiness: () => Promise.resolve(report(["synthetic fault"], [])),
    });
    assert(!failed.ok);
    assertStringIncludes(failed.error.message, "synthetic fault");

    // The registered check is the default; with none, the mint decides.
    setManagedReadinessCheck(() => Promise.resolve(report(["registered"], [])));
    try {
      assertEquals((await checkGhAuth(options)).ok, false);
    } finally {
      setManagedReadinessCheck(undefined);
    }
    assertEquals((await checkGhAuth(options)).ok, true);
    setManagedCredentialPolicy(undefined);
  });
});

Deno.test("checkGhAuth - a readiness error is logged with its cause (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    setManagedCredentialPolicy(undefined);
    const fake = readinessFake();
    const i = await input(dir, fake);
    fake.permissions.contents = "read";
    const events: [string, string][] = [];
    const result = await checkGhAuth({
      githubAppRequired: true,
      githubAppId: APP_ID,
      githubAppInstallationId: INSTALLATION_ID,
      githubAppPrivateKeyPath: i.app.privateKeyPath,
      fetchFn: fake.fetchFn,
      readiness: () => checkManagedCredentialReadiness(i),
      logger: {
        warn: () => {},
        security: (event, details) => void events.push([event, details]),
      },
    });
    assert(!result.ok);
    assertEquals(events.map(([event]) => event), ["GITHUB_APP_NOT_READY"]);
    assertStringIncludes(events[0]![1], "contents: write");
    assertStringIncludes(
      events[0]![1],
      "github-app-auth --operation readiness",
    );
    setManagedCredentialPolicy(undefined);
  });
});

// A process of its own: production reads the App settings from the environment.
const productionProbe = `
import { createProductionRunCoreDeps } from "${lib}run_core_production_deps.ts";
import { buildDefaultWorkerConfig } from "${lib}config_defaults.ts";
import { createLogger } from "${lib}logger.ts";
import { setManagedReadinessCheck } from "${lib}managed_credential_readiness.ts";
import { readinessFake } from "${support}managed_readiness_fake.ts";
const dir = Deno.args[0]!;
globalThis.fetch = readinessFake().fetchFn as typeof fetch;
setManagedReadinessCheck(() => Promise.resolve(JSON.parse(Deno.args[1]!)));
const lines: string[] = [];
const { deps } = await createProductionRunCoreDeps({
  repoDir: dir,
  workDir: dir,
  githubUser: "test-user",
  logger: createLogger({ write: (line) => void lines.push(line) }),
  config: buildDefaultWorkerConfig(),
});
await deps.checkGhAuth();
console.log("RESULT" + JSON.stringify(lines));
Deno.exit(0);
`;

Deno.test("production checkGhAuth - the readiness cause reaches the worker log (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/probe.ts`, productionProbe);
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--no-check",
        "--config",
        new URL("../deno.json", import.meta.url).pathname,
        `${dir}/probe.ts`,
        dir,
        JSON.stringify(report(["synthetic production fault"], [])),
      ],
      env: {
        VIBE_IMAGE_AGENT_PROVIDERS: "",
        GH_CONFIG_DIR: `${dir}/no-gh`,
        VIBE_CREDENTIAL_DIR: "",
        GITHUB_APP_REQUIRED: "true",
        GITHUB_APP_ID: APP_ID,
        GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
        GITHUB_APP_PRIVATE_KEY_PATH: await keyFile(dir),
      },
      cwd: dir,
    }).output();
    const line = new TextDecoder().decode(output.stdout).split("\n")
      .find((l) => l.startsWith("RESULT"));
    assert(line, new TextDecoder().decode(output.stderr));
    const lines: string[] = JSON.parse(line.slice("RESULT".length));
    assertStringIncludes(
      lines.join("\n"),
      "[GITHUB_APP_NOT_READY] synthetic production fault",
    );
  });
});

Deno.test("registerManagedReadiness - registers only a managed config", () => {
  try {
    registerManagedReadiness(config("/k", false));
    assertEquals(managedReadinessCheck(), undefined);
    registerManagedReadiness(config("/k", true));
    assert(managedReadinessCheck());
  } finally {
    setManagedReadinessCheck(undefined);
  }
});
