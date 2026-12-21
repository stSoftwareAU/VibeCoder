/** Synthetic mount-boundary checks; no live credentials or runtime required. */
import { assertEquals, assertRejects } from "@std/assert";
import { fileURLToPath } from "node:url";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import { assertProviderMountIsolation } from "../lib/provider_launch_mounts.ts";
import { providerCredentialStageRoot } from "../lib/provider_credential_stage.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(
  /[\\/]+$/,
  "",
);

Deno.test("Issue #5973: all bind mounts are checked for enclosing pools, traversal and symlink aliases", async () => {
  const home = await Deno.makeTempDir({ prefix: "provider-mount-5973-" });
  try {
    const credentialDir = `${home}/enclosing/credentials`;
    await Deno.mkdir(`${credentialDir}/gh`, { recursive: true });
    await Deno.mkdir(`${credentialDir}/claude`);
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider.env`,
      "CLAUDE_CODE_OAUTH_TOKEN=synthetic-selected\n",
      { mode: 0o600 },
    );
    await Deno.writeTextFile(
      `${home}/config.json`,
      JSON.stringify({ agent_provider: "claude", agent_providers: ["claude"] }),
    );
    const values: Record<string, string> = {
      HOME: home,
      CONFIG_PATH: `${home}/config.json`,
      VIBE_CREDENTIAL_DIR: credentialDir,
      WORK_DIR: `${home}/work`,
    };
    const options = {
      env: (name: string) => values[name],
      probe: (candidate: { executable: string }) =>
        Promise.resolve({
          available: true,
          path: `/usr/bin/${candidate.executable}`,
        }),
    };
    // Use the real host selection and staging path on all supported runtimes.
    for (
      const [platform, runtime] of [["linux", "docker"], ["linux", "podman"], [
        "darwin",
        "container",
      ]] as const
    ) {
      const plan = await buildLaunchPlanForCommand(
        repoRoot,
        `runtime-${runtime}`,
        {
          ...options,
          platform,
          probe: (candidate) =>
            Promise.resolve({
              available: candidate.executable === runtime,
              path: `/usr/bin/${candidate.executable}`,
            }),
          selectProviderToken: (tokens) => tokens[0] ?? null,
        },
      );
      const selected = plan.mounts.find((m) =>
        m.target.endsWith("/credentials/claude")
      )!;
      assertEquals(
        await Deno.readTextFile(`${selected.source}/provider.env`),
        "CLAUDE_CODE_OAUTH_TOKEN=synthetic-selected\n",
      );
      const input = {
        credentialDir,
        stageRoot: providerCredentialStageRoot(home),
        providerSources: { claude: selected.source },
      };
      for (
        const source of [
          home,
          `${home}/missing/../enclosing/credentials`,
          input.stageRoot,
        ]
      ) {
        for (const readOnly of [false, true]) {
          await assertRejects(
            () =>
              assertProviderMountIsolation({
                ...plan,
                mounts: [...plan.mounts, {
                  source,
                  target: "/extra",
                  readOnly,
                }],
              }, input),
            Error,
            "an enclosing or alternate mount exposes provider credentials or another launch",
          );
        }
      }
      for (const source of [`${credentialDir}/claude`, `${home}/not-staged`]) {
        await assertRejects(
          () =>
            assertProviderMountIsolation({
              ...plan,
              mounts: plan.mounts.map((m) =>
                m === selected ? { ...m, source } : m
              ),
            }, { ...input, providerSources: { claude: source } }),
          Error,
          "provider isolation requires a dedicated staged source outside the credential pool",
        );
      }
      await assertProviderMountIsolation(plan, input);
      if (Deno.build.os !== "windows") {
        const alias = `${home}/alias-${runtime}`;
        await Deno.symlink(credentialDir, alias);
        await assertRejects(
          () =>
            assertProviderMountIsolation({
              ...plan,
              mounts: [...plan.mounts, {
                source: `${home}/missing/../alias-${runtime}`,
                target: "/extra",
                readOnly: true,
              }],
            }, input),
          Error,
          "an enclosing or alternate mount exposes provider credentials or another launch",
        );
      }
    }
    // A configured enclosing writable log mount must fail at the production boundary.
    await Deno.writeTextFile(
      `${home}/config.json`,
      JSON.stringify({
        agent_provider: "claude",
        log_dir: `${home}/enclosing`,
      }),
    );
    await assertRejects(
      () =>
        buildLaunchPlanForCommand(repoRoot, "unsafe-logs", {
          ...options,
          selectProviderToken: (tokens) => tokens[0] ?? null,
        }),
      Error,
      "an enclosing or alternate mount exposes provider credentials or another launch",
    );
    await assertRejects(
      () => Deno.stat(`${providerCredentialStageRoot(home)}/unsafe-logs`),
      Deno.errors.NotFound,
    );
    await Deno.writeTextFile(
      `${home}/config.json`,
      JSON.stringify({ agent_provider: "claude" }),
    );
    if (Deno.build.os !== "windows") {
      await Deno.remove(`${credentialDir}/gh`);
      await Deno.symlink(credentialDir, `${credentialDir}/gh`);
      await assertRejects(
        () =>
          buildLaunchPlanForCommand(repoRoot, "unsafe-gh", {
            ...options,
            selectProviderToken: (tokens) => tokens[0] ?? null,
          }),
        Error,
        "GitHub credential mount aliases another directory",
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
