/**
 * A managed host records the App's `workflows` permission at start-up
 * (Issue #6566). Synthetic key; no network.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createDefaultRunWorkerDeps } from "../lib/run_worker.ts";
import { WORKFLOW_SCOPE_ENV } from "../lib/workflow_scope.ts";
import {
  APP_ID,
  INSTALLATION_ID,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

async function record(status: number, permissions: Record<string, string>) {
  const set: Record<string, string> = {};
  const logged: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  console.log = console.warn = console.error = (...args: unknown[]) =>
    void logged.push(args.join(" "));
  try {
    await withTempDir(async (dir) => {
      await createDefaultRunWorkerDeps(
        (name, value) => void (set[name] = value),
        () =>
          Promise.resolve(
            new Response(JSON.stringify({ permissions }), { status }),
          ),
      ).logGhScopes({
        ...buildDefaultWorkerConfig(),
        requiredGithubApp: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: await keyFile(dir),
          claimAssignee: "",
          coordinationRepositories: ["org/repo"],
        },
      });
    });
  } finally {
    Object.assign(console, original);
  }
  return { verdict: set[WORKFLOW_SCOPE_ENV], log: logged.join("\n") };
}

Deno.test("managed start-up: `workflows: write` is recorded as true (Issue #6566)", async () => {
  const { verdict } = await record(200, { workflows: "write" });
  assertEquals(verdict, "true");
});

Deno.test("managed start-up: no `workflows` permission is recorded as false and warned (Issue #6566)", async () => {
  const { verdict, log } = await record(200, { contents: "write" });
  assertEquals(verdict, "false");
  assertStringIncludes(log, "grant the GitHub App the `workflows` permission");
});

Deno.test("managed start-up: a failed read records nothing and warns with the cause (Issue #6566)", async () => {
  const { verdict, log } = await record(500, {});
  assertEquals(verdict, undefined);
  assertStringIncludes(log, "GitHub API returned 500");
});
