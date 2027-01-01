/**
 * Tests for the launch-time new-release notice (Issues #690, #6369, part of
 * #674).
 *
 * A frozen host pinned behind the newest release gets exactly one line at
 * launch naming both versions and the command that installs the new one.
 * Everything else — a dynamic host, a host already on the newest release, a
 * commit-SHA pin, a repository with no releases at all — says nothing, and a
 * failed check is a fail-loud result the launcher degrades to a warning
 * rather than an exception that would abort a launch.
 *
 * Since Issue #6369 the notice is the host Rust program's
 * (`vibecoder release-notice`), and `mod.ts release-notice` asks it. Every
 * case here asks the real program about a checkout whose `git` and `gh` are
 * stand-ins (tests/support/release_program.ts): no network. A `gh` the
 * program's own one-minute bound stops is covered beside the program, in
 * container/vibecoder/src/release_notice.rs.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { printReleaseNotice } from "../commands/release_notice.ts";
import {
  UPGRADE_COMMAND_NAME,
  UPGRADE_INVOCATION,
} from "../lib/upgrade_command.ts";
import { createDefaultRegistry } from "../mod.ts";
import {
  type FakeGh,
  releaseCheckout,
  releaseList,
} from "./support/release_program.ts";
import { releaseNoticeLine } from "./support/release_notice_line.ts";

/** A frozen host's configuration, pinned to `ref`. */
function frozen(ref: string): Record<string, unknown> {
  return {
    update_mode: "frozen",
    pinned_ref: ref,
    pinned_tool_versions: { claude: "2.0.76", gh: "2.62.0", deno: "2.5.4" },
  };
}

/**
 * Ask the program about a checkout holding `config`, whose `gh` does `gh`,
 * with `mintAppToken` standing in for the App token mint.
 */
async function notice(
  config: Record<string, unknown> | string | null,
  gh?: FakeGh,
  mintAppToken: () => Promise<string | undefined> = () =>
    Promise.resolve(undefined),
) {
  const checkout = await releaseCheckout({ config, gh });
  try {
    const result = await printReleaseNotice(
      { "base-dir": checkout.dir },
      { binary: checkout.binary, env: checkout.env, mintAppToken },
    );
    return { result, ghCalls: await checkout.ghCalls(), dir: checkout.dir };
  } finally {
    await checkout.cleanup();
  }
}

Deno.test("release notice - a frozen host behind the newest release is told, in the documented wording", async () => {
  const { result, ghCalls } = await notice(frozen("1.0.4"), {
    stdout: releaseList(["1.0.3", "1.0.5", "1.0.4"]),
  });

  assertEquals(result.success, true, result.message);
  assertEquals(
    result.message,
    "A new release of Vibe Coder is available: 1.0.4 → 1.0.5. " +
      "Run ./run.sh upgrade to install it.",
  );
  assertEquals(result.data?.notify, true);
  // It asked about the checkout's own repository.
  assertEquals(ghCalls, [[
    "release",
    "list",
    "--repo",
    "org/repo",
    "--limit",
    "100",
    "--json",
    "tagName,isDraft,isPrerelease",
  ]]);
});

Deno.test("release notice - a frozen host already on the newest release says nothing", async () => {
  const { result } = await notice(frozen("1.0.5"), {
    stdout: releaseList(["1.0.4", "1.0.5"]),
  });

  assertEquals(result.success, true, result.message);
  // Empty stdout is what keeps the launcher silent: it prints and logs the
  // captured output only when there is some.
  assertEquals(result.message, "");
  assertEquals(result.data?.notify, false);
});

Deno.test("release notice - a dynamic host says nothing, and does not even look", async () => {
  for (const config of [{ update_mode: "dynamic" }, null]) {
    // Answering `gh` at all would be a fault: a dynamic host, or a checkout
    // with no .config.json, must not even look.
    const { result, ghCalls } = await notice(config, {
      stderr: "a dynamic host must not check releases",
      exit: 1,
    });
    assertEquals(result.success, true, result.message);
    assertEquals(result.message, "");
    assertEquals(ghCalls, []);
  }
});

Deno.test("release notice - a commit-SHA pin says nothing: it cannot be ordered against a tag", async () => {
  const { result } = await notice(
    frozen("3f7a1c9d2b4e5f6a7b8c9d0e1f2a3b4c5d6e7f80"),
    { stdout: releaseList(["1.0.5"]) },
  );

  assertEquals(result.success, true, result.message);
  assertEquals(result.message, "");
});

Deno.test("release notice - a repository with no releases says nothing", async () => {
  const { result } = await notice(frozen("1.0.4"), { stdout: "[]" });

  assertEquals(result.success, true, result.message);
  assertEquals(result.message, "");
});

Deno.test("release notice - a pre-release newer than the pin is not a release to notify about", async () => {
  const { result } = await notice(frozen("1.0.5"), {
    stdout: releaseList(["1.0.5", "1.0.6-rc1", "latest"]),
  });

  assertEquals(result.success, true, result.message);
  assertEquals(result.message, "");
});

Deno.test("release notice - a failed release check is a fail-loud error, never a silent pass", async () => {
  const { result } = await notice(frozen("1.0.4"), {
    stderr: "could not resolve host: api.github.com",
    exit: 1,
  });

  assertEquals(result.success, false);
  assertEquals(
    result.message,
    "gh release list failed with exit code 1: could not resolve host: " +
      "api.github.com",
  );
});

Deno.test("release notice - an App-required host asks gh with the App token it minted, never the ambient login (Issue #5861)", async () => {
  const config = { ...frozen("1.0.4"), github_app_required: true };
  const gh = { stdout: releaseList(["1.0.5", "1.0.4"]) };

  const minted = await notice(config, gh, () => Promise.resolve("ghs_minted"));
  assertEquals(minted.result.success, true, minted.result.message);
  assertEquals(minted.result.data?.notify, true);

  // No App token: gh is never started, and the reason names the setting.
  const none = await notice(config, gh);
  assertEquals(none.result.success, false);
  assertStringIncludes(none.result.message, "github_app_required is set");
  assertEquals(none.ghCalls, []);

  // A mint that fails is the reason, as spawnGh's refusal was.
  const failed = await notice(
    config,
    gh,
    () => Promise.reject(new Error("GitHub App authentication is required")),
  );
  assertEquals(failed.result.success, false);
  assertStringIncludes(
    failed.result.message,
    "GitHub App authentication is required",
  );
  assertEquals(failed.ghCalls, []);
});

Deno.test("release notice - a dynamic App-required host says nothing even when the mint fails, as before the port", async () => {
  const { result, ghCalls } = await notice(
    { update_mode: "dynamic", github_app_required: true },
    { stdout: releaseList(["1.0.5"]) },
    () => Promise.reject(new Error("Requires net access to api.github.com")),
  );
  assertEquals(result.success, true, result.message);
  assertEquals(result.message, "");
  assertEquals(ghCalls, []);
});

Deno.test("release notice - the notice names the upgrade command, and cannot drift from it", () => {
  // One source of truth for the command's name: the notice is built from it,
  // and the command Issue #691 registers is named from the same constant.
  assertEquals(UPGRADE_INVOCATION, `./run.sh ${UPGRADE_COMMAND_NAME}`);
  assertStringIncludes(
    releaseNoticeLine("1.0.4", "1.0.5"),
    `Run ${UPGRADE_INVOCATION} to install it.`,
  );

  // Any upgrade command in the registry must be the one the notice names —
  // a second spelling would leave the operator with a command that does not
  // exist.
  const registry = createDefaultRegistry();
  const upgradeCommands = registry.list().filter((name) =>
    name.includes("upgrade")
  );
  for (const name of upgradeCommands) {
    assertEquals(
      name,
      UPGRADE_COMMAND_NAME,
      `the notice names "${UPGRADE_COMMAND_NAME}" but the registry carries ` +
        `"${name}" — keep worker/deno/lib/upgrade_command.ts in step`,
    );
  }
});

Deno.test("release-notice command - a malformed .config.json fails loud rather than guessing", async () => {
  const { result, dir } = await notice("{ not json", {
    stdout: releaseList(["1.0.5"]),
  });

  assertEquals(result.success, false);
  assertEquals(
    result.message,
    `${dir}/.config.json contains invalid JSON, so update_mode cannot be ` +
      `resolved — refusing to update ${dir} on a guess`,
  );
});

Deno.test("release-notice command - requires --base-dir", async () => {
  const result = await printReleaseNotice({});

  assertEquals(result.success, false);
  assertEquals(
    result.message,
    "release-notice requires --base-dir <checkout>",
  );
});

Deno.test("release-notice command - mod.ts release-notice, started as the old launchers started it, prints the program's answer", async () => {
  // Before Issue #6369 run.sh and run.ps1 ran `deno run --allow-env
  // --allow-read --allow-run mod.ts release-notice --base-dir <checkout>`; a
  // supervisor that started then still may. Its stdout and exit status are
  // the program's answer.
  const checkout = await releaseCheckout({
    config: frozen("1.0.4"),
    gh: { stdout: releaseList(["1.0.5"]) },
  });
  // mod.ts loads a worker configuration before any command, as the old
  // launchers' checkout supplied one.
  const workerConfig = `${checkout.ghDir}/worker.json`;
  await Deno.writeTextFile(
    workerConfig,
    JSON.stringify({ repos: ["org/repo"], service_accounts: ["testbot"] }),
  );
  try {
    const run = async () => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--frozen",
          `--lock=${new URL("../deno.lock", import.meta.url).pathname}`,
          "--allow-env",
          "--allow-read",
          "--allow-run",
          new URL("../mod.ts", import.meta.url).pathname,
          "release-notice",
          "--base-dir",
          checkout.dir,
        ],
        cwd: checkout.ghDir,
        clearEnv: true,
        env: {
          PATH: `${checkout.env("PATH")}:${
            checkout.binary.slice(0, checkout.binary.lastIndexOf("/"))
          }`,
          HOME: checkout.env("HOME") ?? "",
          CONFIG_FILE: workerConfig,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: output.code,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
      };
    };
    const told = await run();
    assertEquals(told.code, 0, told.stderr);
    assertEquals(told.stdout, `${releaseNoticeLine("1.0.4", "1.0.5")}\n`);

    await Deno.writeTextFile(
      `${checkout.ghDir}/gh.stderr`,
      "HTTP 503: Service Unavailable",
    );
    await Deno.writeTextFile(`${checkout.ghDir}/gh.exit`, "1");
    const refused = await run();
    assertEquals(refused.code, 1);
    assert(
      refused.stdout.includes(
        "gh release list failed with exit code 1: HTTP 503",
      ),
      `the reason is printed: ${refused.stdout} ${refused.stderr}`,
    );
  } finally {
    await checkout.cleanup();
  }
});
