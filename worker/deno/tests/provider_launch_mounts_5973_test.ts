/** Synthetic filesystem boundary checks, without process or runtime probes. */
import { assertEquals, assertRejects } from "@std/assert";
import {
  buildContainerLaunchPlan,
  containerTargetPaths,
} from "../lib/container_launch.ts";
import { resolveAgentProvider } from "../lib/agent_provider.ts";
import { assertProviderMountIsolation } from "../lib/provider_launch_mounts.ts";
import { launchInputs } from "./support/container_launch_fixture.ts";

Deno.test("Issue #5973: all bind mounts are checked for enclosing pools, traversal and symlink aliases", async () => {
  const home = await Deno.makeTempDir({ prefix: "provider-mount-5973-" });
  try {
    const credentialDir = `${home}/credentials`;
    const stageRoot = `${home}/stage`;
    const selectedSource = `${stageRoot}/own/claude`;
    for (
      const path of [
        `${credentialDir}/gh`,
        `${credentialDir}/claude`,
        selectedSource,
      ]
    ) await Deno.mkdir(path, { recursive: true });
    await Deno.writeTextFile(
      `${selectedSource}/provider.env`,
      "CLAUDE_CODE_OAUTH_TOKEN=synthetic-selected\n",
    );
    const fixture = launchInputs(credentialDir);
    const plan = buildContainerLaunchPlan({
      ...fixture,
      hostPaths: {
        ...fixture.hostPaths,
        homeDir: home,
        baseDir: `${home}/checkout`,
        workDir: `${home}/work`,
        logDir: `${home}/logs`,
        configFile: `${home}/checkout/config.json`,
        configStageDir: `${home}/config`,
      },
      agentProviders: [resolveAgentProvider("claude")],
      providerCredentialSources: { claude: selectedSource },
    });
    const selected = plan.mounts.find((m) =>
      m.target.endsWith("/credentials/claude")
    )!;
    const input = {
      credentialDir,
      stageRoot,
      providerSources: { claude: selectedSource },
      credentialTargetRoot: containerTargetPaths(fixture.manifest).credentials,
    };
    for (const readOnly of [false, true]) {
      await assertRejects(
        () =>
          assertProviderMountIsolation({
            ...plan,
            mounts: [...plan.mounts, {
              ...selected,
              target: "/alternate-provider",
              readOnly,
            }],
          }, input),
        Error,
        "provider source is exposed at an alternate target",
      );
    }
    for (const source of [home, `${home}/missing/../credentials`, stageRoot]) {
      for (const readOnly of [false, true]) {
        await assertRejects(
          () =>
            assertProviderMountIsolation({
              ...plan,
              mounts: [...plan.mounts, { source, target: "/extra", readOnly }],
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
    if (Deno.build.os !== "windows") {
      const alias = `${home}/alias`;
      await Deno.symlink(credentialDir, alias);
      await assertRejects(
        () =>
          assertProviderMountIsolation({
            ...plan,
            mounts: [...plan.mounts, {
              source: `${home}/missing/../alias`,
              target: "/extra",
              readOnly: true,
            }],
          }, input),
        Error,
        "an enclosing or alternate mount exposes provider credentials or another launch",
      );
      await Deno.remove(`${credentialDir}/gh`);
      await Deno.symlink(credentialDir, `${credentialDir}/gh`);
      await assertRejects(
        () => assertProviderMountIsolation(plan, input),
        Error,
        "GitHub credential mount aliases another directory",
      );
      await Deno.remove(`${credentialDir}/gh`);
      await Deno.mkdir(`${credentialDir}/gh`);
      const dangling = `${home}/dangling`;
      await Deno.symlink(`${home}/missing-target`, dangling);
      await assertRejects(
        () =>
          assertProviderMountIsolation({
            ...plan,
            mounts: [...plan.mounts, {
              source: dangling,
              target: "/extra",
              readOnly: true,
            }],
          }, input),
        Error,
        "cannot canonicalise a dangling path alias",
      );
      await Deno.mkdir(`${home}/missing-target`);
      await assertProviderMountIsolation({
        ...plan,
        mounts: [...plan.mounts, {
          source: dangling,
          target: "/extra",
          readOnly: true,
        }],
      }, input);
    }
    await assertProviderMountIsolation(plan, input);
    assertEquals(
      await Deno.readTextFile(`${selectedSource}/provider.env`),
      "CLAUDE_CODE_OAUTH_TOKEN=synthetic-selected\n",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
