/**
 * Production wiring for the Claude host-pool relaunch (Issue #5973).
 *
 * The pool's own tests inject `readPoolState` and `discover`, so they cannot
 * show that `run_core_production_deps.ts` and `review_round.ts` reach the
 * staged pool state at all. These drive the real production factories against
 * a synthetic staged credential directory: one held `provider.env` token and a
 * `pool-state.json` naming a second label. No network is touched and no live
 * secret is read. Removing the relaunch wiring from either factory turns the
 * matching test red.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assertEquals } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { CLAUDE_PROVIDER_ID } from "../lib/agent_provider.ts";
import { CREDENTIAL_DIR_ENV } from "../lib/credential_preflight.ts";
import {
  CLAUDE_POOL_STATE_FILE,
  type ClaudePoolState,
} from "../lib/claude_pool_state.ts";
import type { ClaudeTokenBudget } from "../lib/claude_token_budget.ts";
import { createReviewRoundDeps } from "../lib/review_round.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WORKER_USER = "worker-bot";

/** A known budget whose windows share one remaining fraction and reset. */
function budget(
  label: string,
  remainingFraction: number,
  resetAt: number,
): ClaudeTokenBudget {
  return {
    known: true,
    label,
    remainingFraction,
    resetAt,
    window: "five_hour",
    windows: [
      { window: "five_hour", remainingFraction, resetAt },
      { window: "seven_day", remainingFraction, resetAt },
    ],
  };
}

/**
 * Stage a synthetic credential directory: the held `provider` token and a
 * host pool state naming `provider-2` with `provider2`'s budget. The
 * directory is removed once `use` settles.
 */
async function withStagedHostPool<T>(
  provider2: ClaudeTokenBudget,
  use: (credentialDir: string) => Promise<T>,
): Promise<T> {
  const credentialDir = await Deno.makeTempDir();
  try {
    const subdir = `${credentialDir}/claude`;
    await Deno.mkdir(subdir);
    const envPath = `${subdir}/provider.env`;
    await Deno.writeTextFile(
      envPath,
      "CLAUDE_CODE_OAUTH_TOKEN=synthetic-held-token\n",
    );
    await Deno.chmod(envPath, 0o600);
    // Far-future resets: `provider` is spent, so its window is still closed.
    const resetAt = Date.now() + 7 * DAY;
    const poolState: ClaudePoolState = {
      version: 1,
      held: "provider",
      tokens: [
        { label: "provider", budget: budget("provider", 0, resetAt) },
        { label: "provider-2", budget: provider2 },
      ],
    };
    await Deno.writeTextFile(
      `${subdir}/${CLAUDE_POOL_STATE_FILE}`,
      JSON.stringify(poolState),
    );
    return await use(credentialDir);
  } finally {
    await Deno.remove(credentialDir, { recursive: true }).catch(() =>
      undefined
    );
  }
}

/** Build the real run-core deps over `credentialDir` and ask them to relaunch. */
async function productionRelaunchLabel(
  credentialDir: string,
): Promise<string | null> {
  const repoDir = await Deno.makeTempDir();
  const workDir = await Deno.makeTempDir();
  try {
    const { deps, cleanup } = await createProductionRunCoreDeps({
      repoDir,
      workDir,
      githubUser: WORKER_USER,
      logger: createLogger({ write: () => {} }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        agentProvider: CLAUDE_PROVIDER_ID,
      },
      env: (name: string) =>
        name === CREDENTIAL_DIR_ENV ? credentialDir : undefined,
    });
    try {
      return await deps.relaunchForPreferredCredential!();
    } finally {
      cleanup();
    }
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => undefined);
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
}

Deno.test("Issue #5973: the production run-core deps relaunch for another host pool label with budget, and not when every other label is spent", async () => {
  const resetAt = Date.now() + 7 * DAY;
  assertEquals(
    await withStagedHostPool(
      budget("provider-2", 0.8, resetAt),
      productionRelaunchLabel,
    ),
    "provider-2",
  );
  // Control: the same staging with provider-2 spent has nothing to relaunch to.
  assertEquals(
    await withStagedHostPool(
      budget("provider-2", 0, resetAt),
      productionRelaunchLabel,
    ),
    null,
  );
});

Deno.test("Issue #5973: the production review-round deps relaunch for another host pool label with budget, and not for one already tried", async () => {
  const resetAt = Date.now() + 7 * DAY;
  await withStagedHostPool(budget("provider-2", 0.8, resetAt), async (dir) => {
    const deps = createReviewRoundDeps(() => {}, {
      credentialDir: dir,
      env: {},
    });
    assertEquals(await deps.relaunchCredential!([]), "provider-2");
    assertEquals(await deps.relaunchCredential!(["provider-2"]), null);
  });
});
