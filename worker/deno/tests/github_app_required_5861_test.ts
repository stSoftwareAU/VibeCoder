/**
 * `github_app_required`: the worker authenticates as its GitHub App or not at
 * all (Issue #5861). Every key and token here is synthetic and every request is
 * answered by a stub.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { checkGhAuth } from "../lib/gh_auth.ts";
import { isGhAuthMissingFailure } from "../lib/gh_credential_stage.ts";
import { mintRunScopedGhToken } from "../lib/gh_spawn.ts";
import { appOnlyGitEnv, gitCredentialEnv } from "../lib/git_timeout.ts";
import {
  APP_AUTH_REQUIRED_EVENT,
  getGitHubAppBotLogin,
  GitHubAppAuthRequiredError,
  resetTokenCache,
} from "../lib/github_app_auth.ts";
import {
  mintManagedCoordinatorToken,
  setManagedCredentialPolicy,
} from "../lib/managed_credential.ts";
import { loadConfig } from "../lib/config.ts";
import { validateGitHubAppConfig } from "../lib/config_validator.ts";
import {
  buildServiceAccountEnv,
  SSH_REFUSED_COMMAND,
} from "../lib/service_account_env.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import {
  APP_ID,
  captureError,
  INSTALLATION_ID,
  json,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const refuse = () => Promise.resolve(json(401, { message: "Bad credentials" }));

/** Runs `fn` with a security-event recorder. */
function recorder() {
  const events: string[] = [];
  return {
    events,
    logger: {
      security: (event: string, details: string) =>
        void events.push(`${event} ${details}`),
    },
  };
}

Deno.test("github_app_required - a refused mint throws instead of returning no token (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    setManagedCredentialPolicy(undefined);
    const { events, logger } = recorder();
    const env = envFrom({
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY_PATH: await keyFile(dir),
    });
    const error = await captureError(
      mintManagedCoordinatorToken(env, null, { fetchFn: refuse, logger }),
    );
    setManagedCredentialPolicy(undefined);
    assert(error instanceof GitHubAppAuthRequiredError);
    assertStringIncludes(error.message, "401");
    assertEquals(events.length, 1);
    assert(events[0]!.startsWith(APP_AUTH_REQUIRED_EVENT));
  });
});

Deno.test("github_app_required - a missing or partial App configuration is refused, not treated as unconfigured (Issue #5861)", async () => {
  const incomplete: Record<string, string>[] = [
    { GITHUB_APP_REQUIRED: "true" },
    { GITHUB_APP_REQUIRED: "true", GITHUB_APP_ID: APP_ID },
  ];
  for (const env of incomplete) {
    const error = await captureError(mintRunScopedGhToken(envFrom(env)));
    assert(error instanceof GitHubAppAuthRequiredError);
  }
  assertEquals(await mintRunScopedGhToken(emptyEnv), undefined);
});

Deno.test("github_app_required - the auth check fails rather than asking gh for another login (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    resetTokenCache();
    const runCommand = () => {
      throw new Error("gh auth status must not be consulted");
    };
    const unconfigured = await checkGhAuth({
      githubAppRequired: true,
      githubAppId: "",
      githubAppInstallationId: "",
      githubAppPrivateKeyPath: "",
      runCommand,
    });
    assertEquals(unconfigured.ok, false);
    const refused = await checkGhAuth({
      githubAppRequired: true,
      githubAppId: APP_ID,
      githubAppInstallationId: INSTALLATION_ID,
      githubAppPrivateKeyPath: await keyFile(dir),
      fetchFn: refuse,
      runCommand,
    });
    assertEquals(refused.ok, false);
  });
});

Deno.test("github_app_required - git calls that may reach a remote carry the App token (Issue #5861)", async () => {
  const mint = () => Promise.resolve<string | undefined>("ghs_synthetic");
  // Issue #6566: only `gh`, and so the App token, may answer.
  const appOnly = appOnlyGitEnv((name) => Deno.env.get(name));
  assertEquals(await gitCredentialEnv("push", { A: "1" }, mint), {
    A: "1",
    ...appOnly,
    GH_TOKEN: "ghs_synthetic",
  });
  assertEquals(await gitCredentialEnv("commit", undefined, mint), undefined);
  assertEquals(await gitCredentialEnv("fetch", { GH_TOKEN: "own" }, mint), {
    ...appOnly,
    GH_TOKEN: "own",
  });
  assertEquals(
    await gitCredentialEnv("push", undefined),
    undefined,
    "without the setting git keeps its existing login",
  );
  await captureError(
    gitCredentialEnv("push", undefined, () => Promise.resolve(undefined)),
  );
});

Deno.test("github_app_required - the login is the App's own bot account (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    const privateKeyPath = await keyFile(dir);
    const config = {
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath,
    };
    assertEquals(
      await getGitHubAppBotLogin(config, (url) => {
        assertEquals(String(url), "https://api.github.com/app");
        return Promise.resolve(json(200, { slug: "synthetic-worker" }));
      }),
      "synthetic-worker[bot]",
    );
    await captureError(getGitHubAppBotLogin(config, refuse));
  });
});

Deno.test(
  "github_app_required - with the setting, neither gh nor git is started when the App cannot authenticate (Issue #5861)",
  {
    ignore: Deno.build.os === "windows",
  },
  async () => {
    await withTempDir(async (dir) => {
      for (const tool of ["gh", "git"]) {
        await writeExecutableScript(
          `${dir}/${tool}`,
          `#!/bin/sh\ntouch "${dir}/${tool}.ran"\n`,
        );
      }
      const script = `${dir}/probe.ts`;
      const lib = new URL("../lib/", import.meta.url).href;
      await Deno.writeTextFile(
        script,
        `import { spawnGh } from "${lib}gh_spawn.ts";
import { runGitCommand } from "${lib}git_timeout.ts";
import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
applyServiceAccountEnv(JSON.parse(Deno.args[0]));
const gh = await spawnGh(["api", "rate_limit"]);
const git = await runGitCommand(["fetch", "origin"]);
console.log("RESULT" + JSON.stringify({ gh, gitOk: git.ok }));`,
      );
      const run = async (config: Record<string, unknown>) => {
        const output = await new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "-A",
            "--no-check",
            "--config",
            new URL("../deno.json", import.meta.url).pathname,
            script,
            JSON.stringify({ ghConfigDir: "", sshKeyPath: "", ...config }),
          ],
          env: {
            PATH: `${dir}:/usr/bin:/bin`,
            TMPDIR: dir,
            GITHUB_APP_ID: "",
            GITHUB_APP_INSTALLATION_ID: "",
            GITHUB_APP_PRIVATE_KEY_PATH: "",
            GITHUB_APP_REQUIRED: "",
            // Never the host's staged login, which a managed apply deletes.
            VIBE_IMAGE_AGENT_PROVIDERS: "",
            GH_CONFIG_DIR: `${dir}/no-gh`,
          },
          cwd: dir,
        }).output();
        const text = new TextDecoder().decode(output.stdout);
        const line = text.split("\n").find((l) => l.startsWith("RESULT"));
        assert(line, new TextDecoder().decode(output.stderr));
        return JSON.parse(line.slice("RESULT".length));
      };
      const ran = (tool: string) =>
        Deno.stat(`${dir}/${tool}.ran`).then(() => true, () => false);

      const refused = await run({
        requiredGithubApp: {
          appId: "",
          installationId: "",
          privateKeyPath: "",
          claimAssignee: "",
        },
      });
      assertEquals(refused.gh.success, false);
      assertStringIncludes(refused.gh.stderr, "github_app_required");
      assertEquals(
        isGhAuthMissingFailure(refused.gh),
        false,
        "a refusal must not trigger the re-stage of the shared login",
      );
      assertEquals(refused.gitOk, false);
      assertEquals([await ran("gh"), await ran("git")], [false, false]);

      const ambient = await run({});
      assertEquals([ambient.gh.success, ambient.gitOk], [true, true]);
      assertEquals([await ran("gh"), await ran("git")], [true, true]);
    });
  },
);

Deno.test("github_app_required - only the opt-in carries the App settings into the worker environment (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/config.json`;
    const load = async (file: Record<string, unknown>) => {
      await Deno.writeTextFile(path, JSON.stringify(file));
      return buildServiceAccountEnv(
        await loadConfig(path, { env: emptyEnv }),
        "/home/worker",
        emptyEnv,
        `${dir}/managed-gh`,
      );
    };
    const app = {
      github_app_id: APP_ID,
      github_app_installation_id: INSTALLATION_ID,
      github_app_private_key_path: "~/app.pem",
    };
    assertEquals(await load(app), {}, "existing hosts are unchanged");
    // Issue #6566: no ambient login, whether by gh or SSH.
    const closed = {
      GH_CONFIG_DIR: `${dir}/managed-gh`,
      GIT_SSH_COMMAND: SSH_REFUSED_COMMAND,
    };
    assertEquals(await load({ ...app, github_app_required: true }), {
      ...closed,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY_PATH: "/home/worker/app.pem",
      GITHUB_APP_REQUIRED: "true",
    });
    assertEquals(
      await load({ github_app_required: true }),
      {
        ...closed,
        GITHUB_APP_ID: "",
        GITHUB_APP_INSTALLATION_ID: "",
        GITHUB_APP_PRIVATE_KEY_PATH: "",
        GITHUB_APP_REQUIRED: "true",
      },
      "ambient App values must not fill in what the operator left out",
    );
  });
});

Deno.test("github_app_required - validation reports an incomplete App as an error (Issue #5861)", () => {
  assertEquals(
    validateGitHubAppConfig({
      github_app_required: true,
      github_app_id: APP_ID,
    }).errors.length,
    1,
  );
  assertEquals(validateGitHubAppConfig({ github_app_id: APP_ID }).errors, []);
});
