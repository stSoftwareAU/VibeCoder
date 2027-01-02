/**
 * Commands the launcher starts without write permission still run on a
 * `github_app_required` host, with no gh login (Issue #6566).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { withTempDir } from "./support/agent_run_credential_fixtures.ts";

const posixOnly = { ignore: Deno.build.os === "windows" };
const root = new URL("../", import.meta.url).pathname;

/** `deno run` with the launcher's flags: no --allow-write. */
async function runWithoutWrite(dir: string, args: string[]) {
  await Deno.writeTextFile(
    `${dir}/.config.json`,
    JSON.stringify({
      repos: ["example/repo"],
      service_accounts: ["bot-user"],
      github_app_required: true,
      github_app_id: "1",
      github_app_installation_id: "2",
      github_app_private_key_path: `${dir}/synthetic.pem`,
      github_app_claim_assignee: "bot-user",
    }),
  );
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--frozen",
      `--lock=${root}deno.lock`,
      `--config=${root}deno.json`,
      "--allow-env",
      "--allow-read",
      "--allow-run",
      ...args,
    ],
    clearEnv: true,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      CONFIG_FILE: `${dir}/.config.json`,
      CONFIG_PATH: `${dir}/.config.json`,
      DENO_DIR: Deno.env.get("DENO_DIR") ??
        `${Deno.env.get("HOME")}/.cache/deno`,
    },
    cwd: dir,
  }).output();
  const decoder = new TextDecoder();
  return {
    code: output.code,
    text: decoder.decode(output.stdout) + decoder.decode(output.stderr),
  };
}

Deno.test(
  "no write permission - mod.ts container-build-heal still runs (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const got = await runWithoutWrite(dir, [
        `${root}mod.ts`,
        "container-build-heal",
      ]);
      assert(!got.text.includes("Configuration error"), got.text);
      assert(!got.text.includes("[SECURITY]"), got.text);
      assertStringIncludes(got.text, "requires --runtime");
    });
  },
);

Deno.test(
  "no write permission - gh is left the unusable config directory (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await Deno.writeTextFile(
        `${dir}/probe.ts`,
        `import { applyServiceAccountEnv } from "${root}lib/service_account_env.ts";
applyServiceAccountEnv({
  requiredGithubApp: {
    appId: "1",
    installationId: "2",
    privateKeyPath: "",
    claimAssignee: "bot-user",
  },
});
console.log("RESULT" + Deno.env.get("GH_CONFIG_DIR"));`,
      );
      const got = await runWithoutWrite(dir, [`${dir}/probe.ts`]);
      assertEquals(got.code, 0, got.text);
      assertStringIncludes(got.text, "RESULT/dev/null/vibe-managed-gh");
    });
  },
);
