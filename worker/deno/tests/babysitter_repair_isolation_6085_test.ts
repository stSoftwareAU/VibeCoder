/**
 * Issue #6085: a babysitter repair container starts its agent inside the
 * private provider boundary (Issue #5973).
 *
 * The repair is driven by the arguments and environment of the real launch
 * plan, which names no work directory. The namespace itself is Linux only.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type BabysitterRepairDeps,
  productionBabysitterRepairDeps,
  runBabysitterRepair,
} from "../commands/babysitter_repair.ts";
import { probeAgentCredentialMask } from "../lib/agent_credential_mask.ts";
import { resolveAgentProvider } from "../lib/agent_provider.ts";
import {
  type RunClaudeOptions,
  runClaudeWithTimeout,
} from "../lib/claude_runner.ts";
import { buildContainerLaunchPlan } from "../lib/container_launch.ts";
import {
  BABYSITTER_CLONE_MOUNT,
  BABYSITTER_SCRATCH_MOUNT,
  buildBabysitterRunArgs,
} from "../lib/fleet_babysitter_container.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import { PROVIDER_CREDENTIAL_STAGE_SUFFIX } from "../lib/provider_credential_stage.ts";
import { prepareProviderInvocation } from "../lib/provider_invocation.ts";
import { parseArgs } from "../mod.ts";
import type { WorkerConfig } from "../types.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import {
  descriptorFor,
  launchInputs,
} from "./support/container_launch_fixture.ts";

const TOKEN = "synthetic-selected-claude";

/** What the launch gives the container, with its mounts mapped to temp paths. */
async function repairLaunch() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "babysitter-isolation-6085-" }),
  );
  for (const name of ["clone", "scratch", "home"]) {
    await Deno.mkdir(`${dir}/${name}`);
  }
  await Deno.writeTextFile(`${dir}/scratch/prompt.md`, "harmless repair");
  const plan = buildContainerLaunchPlan({
    ...launchInputs(`${dir}/credentials`),
    descriptor: descriptorFor("apple-container"),
    providerCredentialSources: {
      claude: `${dir}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/run/claude`,
    },
  });
  const args = buildBabysitterRunArgs(plan, {
    clone: `${dir}/clone`,
    scratch: `${dir}/scratch`,
    workspaceSnapshot: `${dir}/workspace`,
  });
  const environment: Record<string, string> = {
    // The image's own environment, then the launch's.
    HOME: `${dir}/home`,
    PATH: "/usr/bin:/bin",
    VIBE_IMAGE_AGENT_PROVIDERS: "claude,codex,gemini,deepseek",
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
  };
  args.forEach((arg, index) => {
    const [, name, value] = /^([A-Z_]+)=(.*)$/.exec(args[index + 1] ?? "") ??
      [];
    if (arg === "--env" && name && name !== "HOME" && name !== "PATH") {
      environment[name] = value!;
    }
  });
  const { args: flags } = parseArgs(
    args.slice(args.indexOf(plan.image) + 1).map((arg) =>
      arg.replace(BABYSITTER_CLONE_MOUNT, `${dir}/clone`)
        .replace(BABYSITTER_SCRATCH_MOUNT, `${dir}/scratch`)
    ),
  );
  return {
    dir,
    environment,
    flags,
    repair: (runClaude: BabysitterRepairDeps["runClaude"]) =>
      runBabysitterRepair(
        flags,
        {
          workDir: `${dir}/home/auto-issue-work`,
          enabledAgentProviders: ["claude"],
        } as unknown as WorkerConfig,
        {
          ...productionBabysitterRepairDeps,
          exportSubscriptionCredentials: () => Promise.resolve([]),
          chooseProvider: () =>
            Promise.resolve({ providerId: "claude", overflow: false, env: {} }),
          runClaude,
          log: () => {},
        },
      ),
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

const finished = {
  ok: true as const,
  value: { exitCode: 0, output: "done", stderr: "", timedOut: false },
};

Deno.test("Issue #6085: the real repair launch inputs reach a private, removed agent state root", async () => {
  if (Deno.build.os === "windows") return; // POSIX container paths.
  const launch = await repairLaunch();
  try {
    assertEquals(launch.environment.WORK_DIR, undefined);
    const parents: string[] = [];
    const run = async (options: RunClaudeOptions) => {
      const provider = resolveAgentProvider(
        options.agentProvider as string,
      );
      const childEnv = provider.buildChildEnv(launch.environment);
      const env = (name: string) => launch.environment[name];
      // As runClaudeWithTimeout calls it in the container.
      const invocation = await prepareProviderInvocation({
        provider,
        childEnv,
        env,
        workDir: options.workDir ?? env("WORK_DIR") ?? "",
        cwd: options.cwd!,
      });
      const config = childEnv.CLAUDE_CONFIG_DIR!;
      const root = config.split("/").slice(0, -2).join("/");
      parents.push(root.slice(0, root.lastIndexOf("/")));
      assertEquals(invocation.rootMask.root, root);
      assertEquals((await Deno.stat(root)).mode! & 0o777, 0o700);
      assert(!config.startsWith(`${options.cwd}/`));
      await invocation.started();
      await invocation.finish();
      return finished;
    };
    for (let i = 0; i < 2; i++) {
      const result = await launch.repair(run);
      assertEquals(result.success, true, result.message);
    }
    assertEquals(new Set(parents).size, 2);
    // Removed after a run that throws, too.
    const failed = await launch.repair(async (options) => {
      parents.push(options.workDir!.slice(0, -"/work".length));
      await Promise.reject(new Error("spawn failed"));
      return finished;
    });
    assertEquals(failed.success, false);
    assertEquals(parents.length, 3);
    for (const parent of parents) {
      await assertRejects(() => Deno.stat(parent), Deno.errors.NotFound);
    }
  } finally {
    await launch.cleanup();
  }
});

Deno.test("Issue #6085: the repair's agent runs in the proved boundary, and is refused without it", async (t) => {
  const probe = Deno.build.os === "linux"
    ? await probeAgentCredentialMask([], resolveOwnUid(), "unshare", [])
    : { ok: false as const, reason: "Linux namespaces are required" };
  if (!probe.ok) {
    console.warn(`NOT CHECKED: babysitter repair namespace: ${probe.reason}`);
  }
  await t.step({
    name: "real runner",
    ignore: !probe.ok,
    async fn() {
      const launch = await repairLaunch();
      const pool = `${launch.dir}/home/.vibe-coder/credentials`;
      await Deno.mkdir(pool, { recursive: true });
      await Deno.writeTextFile(`${pool}/unselected`, "synthetic-unselected");
      launch.environment.VIBE_CREDENTIAL_DIR = pool;
      try {
        await withAgentStub(
          `test "$CLAUDE_CODE_OAUTH_TOKEN" = ${TOKEN} && test -w "$CLAUDE_CONFIG_DIR" && test ! -r "${pool}/unselected" && touch "${launch.dir}/clone/started" && printf '{"type":"result","result":"harmless"}\\n'`,
          async (stub) => {
            const run = (unshareBinary?: string) =>
              launch.repair((options) =>
                runClaudeWithTimeout({
                  ...options,
                  agentBinaryPath: stub.path,
                  parentEnv: launch.environment,
                  env: (name) => launch.environment[name],
                  unshareBinary,
                })
              );
            const refused = await run("/usr/bin/false");
            assertEquals(refused.success, false);
            assert(refused.message.includes("PROVIDER_ISOLATION_UNAVAILABLE"));
            await assertRejects(
              () => Deno.stat(`${launch.dir}/clone/started`),
              Deno.errors.NotFound,
            );
            const result = await run();
            assertEquals(result.success, true, result.message);
            assertEquals(
              await Deno.readTextFile(
                `${launch.dir}/clone/.babysitter-response`,
              ),
              "harmless",
            );
          },
        );
      } finally {
        await launch.cleanup();
      }
    },
  });
});
