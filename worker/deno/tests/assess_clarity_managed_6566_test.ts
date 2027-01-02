/**
 * `assess-with-claude` launches its agent on a managed host without a target
 * repository (Issue #6566). A child process, so the managed environment and
 * the fake `claude` on PATH stay out of this one.
 */

import { assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { withTempDir } from "./support/agent_run_credential_fixtures.ts";
import { denoCacheEnv } from "./support/deno_cache_env.ts";

Deno.test({
  name: "managed: the clarity command launches its agent (Issue #6566)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/claude`,
        `#!/bin/bash\n: > "${dir}/ran.marker"\n` +
          `printf '{"type":"result","result":"CLEAR"}\\n'\n`,
      );
      const root = new URL("../", import.meta.url).href;
      const marker = JSON.stringify(`${dir}/ran.marker`);
      const script = `
import { assessClarityCommand } from "${root}commands/assess_clarity.ts";
import { buildDefaultWorkerConfig } from "${root}lib/config_defaults.ts";
const result = await assessClarityCommand.execute({
  operation: "assess-with-claude", title: "t", body: "b", labels: [],
  cwd: ${JSON.stringify(dir)},
}, buildDefaultWorkerConfig());
console.log("RESULT " + result.message + " " +
  await Deno.stat(${marker}).then(() => "ran", () => "not-run"));
Deno.exit(0);`;
      await Deno.writeTextFile(`${dir}/probe.ts`, script);
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "--config",
          new URL("../deno.json", import.meta.url).pathname,
          `${dir}/probe.ts`,
        ],
        clearEnv: true,
        env: {
          ...denoCacheEnv(),
          PATH: `${dir}:/usr/bin:/bin`,
          HOME: dir,
          TMPDIR: dir,
          GH_CONFIG_DIR: `${dir}/no-gh`,
          GITHUB_APP_REQUIRED: "true",
        },
        stdin: "null",
      }).output();
      const text = new TextDecoder().decode(output.stdout) +
        new TextDecoder().decode(output.stderr);
      assertStringIncludes(text, "RESULT CLEAR ran");
    });
  },
});
