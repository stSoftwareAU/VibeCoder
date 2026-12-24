/**
 * The git self-repairs write git's global configuration only inside the
 * container image, never the operator's own `~/.gitconfig` on a host.
 *
 * Each case runs the real `runGitCommand` and the real `git` in a child
 * process whose HOME is a temporary directory, so `git config --global`
 * writes exactly where it would for an operator and never on this host.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { CONTAINER_IMAGE_STAMP_ENV } from "../lib/container_stamp.ts";
import {
  DEFAULT_CREDENTIAL_DIR_SUFFIX,
  GH_CREDENTIAL_SUBDIR,
  GH_HOSTS_FILE,
} from "../lib/credential_preflight.ts";

/** An operator's own configuration: SSH remotes, and no usable identity. */
const OPERATOR_CONFIG = "[user]\n\tuseConfigOnly = true\n";

interface Outcome {
  /** Exit code `runGitCommand` reported. */
  code: number;
  stderr: string;
  /** `~/.gitconfig` once the call has finished. */
  config: string;
}

/** Run one git call with `home` as HOME and `stamp` as the image stamp. */
async function runGitAs(
  stamp: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<Outcome> {
  const dir = await Deno.makeTempDir({ prefix: "git_host_config_" });
  try {
    const home = `${dir}/home`;
    const repo = `${dir}/repo`;
    const mount =
      `${home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}/${GH_CREDENTIAL_SUBDIR}`;
    await Deno.mkdir(mount, { recursive: true });
    await Deno.mkdir(repo);
    await Deno.mkdir(`${dir}/tmp`);
    await Deno.writeTextFile(
      `${mount}/${GH_HOSTS_FILE}`,
      "github.com:\n    user: FixtureBot\n    oauth_token: not-a-token\n",
    );
    await Deno.writeTextFile(`${home}/.gitconfig`, OPERATOR_CONFIG);
    const env = {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: `${dir}/tmp`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${dir}/deno`,
      GIT_CONFIG_NOSYSTEM: "1",
      VIBE_AUDIT_DISABLED: "true",
      [CONTAINER_IMAGE_STAMP_ENV]: stamp,
    };
    const init = await new Deno.Command("git", {
      args: ["init", "--quiet", repo],
      env,
      clearEnv: true,
    }).output();
    assert(init.success, new TextDecoder().decode(init.stderr));

    const script = `${dir}/probe.ts`;
    const lib = new URL("../lib/git_timeout.ts", import.meta.url).href;
    await Deno.writeTextFile(
      script,
      `import { runGitCommand } from "${lib}";
const result = await runGitCommand(JSON.parse(Deno.args[0]), {
  cwd: Deno.args[1],
});
if (!result.ok) throw result.error;
console.log("RESULT" + JSON.stringify(result.value));`,
    );
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--no-check",
        "--config",
        new URL("../deno.json", import.meta.url).pathname,
        script,
        JSON.stringify(args),
        repo,
      ],
      env: { ...env, ...extraEnv },
      clearEnv: true,
      cwd: dir,
    }).output();
    const line = new TextDecoder().decode(output.stdout).split("\n")
      .find((l) => l.startsWith("RESULT"));
    assert(line, new TextDecoder().decode(output.stderr));
    const { code, stderr } = JSON.parse(line.slice("RESULT".length));
    const config = await Deno.readTextFile(`${home}/.gitconfig`);
    return { code, stderr, config };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const COMMIT = ["commit", "--allow-empty", "-m", "probe"];
const DUBIOUS = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };

Deno.test("git auth repair - a host run leaves the operator's ~/.gitconfig alone and reports git's own failure", async () => {
  const host = await runGitAs("", COMMIT);
  assertEquals(host.config, OPERATOR_CONFIG);
  assert(host.code !== 0, "the caller must see the failure");
  assertStringIncludes(host.stderr, "Please tell me who you are");
});

Deno.test("git auth repair - a container run still rebuilds the staged config and heals the call", async () => {
  const container = await runGitAs("claude", COMMIT);
  assertEquals(container.code, 0, container.stderr);
  assertStringIncludes(container.config, "insteadOf = git@github.com:");
  assertStringIncludes(container.config, "name = FixtureBot");
});

Deno.test("safe.directory repair - a host run leaves the operator's ~/.gitconfig alone and reports git's own failure", async () => {
  const host = await runGitAs("", ["status"], DUBIOUS);
  assertEquals(host.config, OPERATOR_CONFIG);
  assert(host.code !== 0, "the caller must see the failure");
  assertStringIncludes(host.stderr, "dubious ownership");
});

Deno.test("safe.directory repair - a container run still restores the line and heals the call", async () => {
  const container = await runGitAs("claude", ["status"], DUBIOUS);
  assertEquals(container.code, 0, container.stderr);
  assertStringIncludes(container.config, "directory = *");
});
