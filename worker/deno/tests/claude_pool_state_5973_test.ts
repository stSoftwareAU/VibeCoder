/**
 * The host's non-secret Claude pool state, staged beside a container's one
 * pool token (Issue #5973): the container judges the whole pool from it and
 * names another label to relaunch for, without ever holding that token.
 *
 * Synthetic credentials only.
 */
import { assertEquals } from "@std/assert";
import {
  CLAUDE_POOL_STATE_FILE,
  type ClaudePoolState,
  readClaudePoolState,
  relaunchLabelWithBudget,
} from "../lib/claude_pool_state.ts";
import { createClaudeCredentialPool } from "../lib/claude_credential_pool.ts";
import {
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";
import type { ClaudeTokenBudget } from "../lib/claude_token_budget.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  REVIEW_ROUND_RELAUNCH_EXIT,
  type ReviewRoundDeps,
} from "../lib/review_round.ts";
import { runReviewRoundCommand } from "../commands/review_round.ts";

const NOW = 1_765_000_000_000;
const HOUR = 3_600_000;

function known(
  label: string,
  fiveHour: number,
  sevenDay: number,
): ClaudeTokenBudget {
  return {
    known: true,
    label,
    remainingFraction: Math.min(fiveHour, sevenDay),
    resetAt: NOW + HOUR,
    window: fiveHour <= sevenDay ? "five_hour" : "seven_day",
    windows: [
      { window: "five_hour", remainingFraction: fiveHour, resetAt: NOW + HOUR },
      {
        window: "seven_day",
        remainingFraction: sevenDay,
        resetAt: NOW + 72 * HOUR,
      },
    ],
  };
}

function state(
  tokens: ClaudePoolState["tokens"],
  held = "provider",
): ClaudePoolState {
  return { version: 1, held, tokens };
}

/** Write `text` as the staged pool state and read it back through the seam. */
async function readStateText(text: string): Promise<ClaudePoolState | null> {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/${CLAUDE_POOL_STATE_FILE}`, text);
    return await readClaudePoolState(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("Issue #5973: the pool state parses labels and budgets and nothing else", async () => {
  const good = state([
    { label: "provider", budget: known("provider", 0, 0.5) },
    { label: "provider-2", budget: null },
  ]);
  assertEquals(await readStateText(JSON.stringify(good)), good);
  // Free text from an unknown budget is not carried across.
  const unknown = await readStateText(JSON.stringify(state([{
    label: "provider",
    budget: {
      known: false,
      label: "provider",
      reason: "timeout",
      detail: "anything",
    },
  }])));
  assertEquals(unknown?.tokens[0]?.budget, {
    known: false,
    label: "provider",
    reason: "timeout",
  });
});

Deno.test("Issue #5973: a pool state file carrying an old observedAtMs key still parses, with the key dropped", async () => {
  const good = state([
    { label: "provider", budget: known("provider", 0, 0.5) },
    { label: "provider-2", budget: null },
  ]);
  const legacy = await readStateText(
    JSON.stringify({ ...good, observedAtMs: NOW }),
  );
  assertEquals(legacy, good);
  assertEquals("observedAtMs" in (legacy ?? {}), false);
});

Deno.test("Issue #5973: the pool state rejects unsafe labels and malformed shapes", async () => {
  const raw = (tokens: unknown[], held = "provider") => ({
    version: 1,
    held,
    tokens,
  });
  const bad: unknown[] = [
    "not json",
    {},
    { ...raw([{ label: "provider", budget: null }]), version: 2 },
    raw([{ label: "../provider", budget: null }], "../provider"),
    raw([{ label: "a".repeat(65), budget: null }], "a".repeat(65)),
    raw([{ label: "provider", budget: null }, {
      label: "provider",
      budget: null,
    }]),
    raw([{ label: "provider-2", budget: null }]), // held not in the pool
    raw([{
      label: "provider",
      budget: { ...known("provider", 0.5, 0.5), label: "provider-2" },
    }]),
    raw([{
      label: "provider",
      budget: { ...known("provider", 0.5, 0.5), remainingFraction: 7 },
    }]),
    raw([{
      label: "provider",
      budget: {
        known: false,
        label: "provider",
        reason: "a-secret-shaped-value",
      },
    }]),
  ];
  for (const value of bad) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    assertEquals(await readStateText(text), null, text);
  }
});

Deno.test("Issue #5973: relaunchLabelWithBudget names an unheld label with budget on every window, never a spent or unmeasured one", () => {
  const pool = state([
    { label: "provider", budget: known("provider", 0, 0.4) },
    { label: "provider-2", budget: known("provider-2", 0.6, 0) },
    { label: "provider-3", budget: null },
    { label: "provider-4", budget: known("provider-4", 0.2, 0.3) },
  ]);
  assertEquals(relaunchLabelWithBudget(pool, { now: NOW }), "provider-4");
  assertEquals(
    relaunchLabelWithBudget(pool, { now: NOW, exclude: ["provider-4"] }),
    null,
  );
  // A spent window whose reset has passed has reopened.
  assertEquals(
    relaunchLabelWithBudget(pool, { now: NOW + 73 * HOUR }),
    "provider-2",
  );
});

async function stagedClaudeDir(
  poolState: ClaudePoolState | null,
): Promise<string> {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/claude`);
  await Deno.writeTextFile(
    `${dir}/claude/provider.env`,
    "CLAUDE_CODE_OAUTH_TOKEN=synthetic-held-token\n",
  );
  if (poolState !== null) {
    await Deno.writeTextFile(
      `${dir}/claude/${CLAUDE_POOL_STATE_FILE}`,
      JSON.stringify(poolState),
    );
  }
  return dir;
}

const THREE = state([
  { label: "provider", budget: known("provider", 0.1, 0.1) },
  { label: "provider-2", budget: known("provider-2", 0.8, 0.9) },
  { label: "provider-3", budget: known("provider-3", 0, 0.5) },
]);

Deno.test("Issue #5973: a pool over a staged one-token directory judges the whole host pool from its state", async () => {
  const dir = await stagedClaudeDir(THREE);
  try {
    assertEquals(
      (await readClaudePoolState(`${dir}/claude`))?.held,
      "provider",
    );
    const pool = createClaudeCredentialPool({
      dir,
      provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
      now: () => NOW,
      fetchFn: () => {
        throw new Error("no probe expected");
      },
    });
    // The held token's figures are fresh, so nothing is probed.
    pool.recordBudget("provider", known("provider", 0.1, 0.1), NOW);
    assertEquals(await pool.candidateCount(), 3);
    const budgets = await pool.readPoolBudgets(NOW);
    assertEquals(budgets?.map((budget) => budget.label), [
      "provider",
      "provider-2",
      "provider-3",
    ]);
    // Rotation inside the container still finds nothing to switch to...
    assertEquals(await pool.selectAvailable({ exclude: "provider" }), null);
    // ...so the host pool names the label to relaunch for.
    assertEquals(await pool.relaunchLabel(), "provider-2");
    assertEquals(
      await pool.relaunchLabel({ excludeLabels: ["provider-2"] }),
      null,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Issue #5973: without a pool state file the pool is what discovery finds, as before", async () => {
  const dir = await stagedClaudeDir(null);
  try {
    const pool = createClaudeCredentialPool({
      dir,
      provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
      now: () => NOW,
    });
    assertEquals(await pool.candidateCount(), 1);
    assertEquals(await pool.readPoolBudgets(NOW), null);
    assertEquals(await pool.relaunchLabel(), null);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Issue #5973: a failing injected pool-state read counts as no state", async () => {
  const pool = createClaudeCredentialPool({
    provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
    discover: () => Promise.resolve([]),
    readPoolState: () => Promise.reject(new Error("boom")),
  });
  assertEquals(await pool.candidateCount(), 0);
  assertEquals(await pool.relaunchLabel(), null);
});

Deno.test("Issue #5973: the review-round command relaunches once, and --relaunched takes the fallback chain instead", async () => {
  const base = await Deno.makeTempDir({ prefix: "pool_state_5973_" });
  try {
    const promptFile = `${base}/prompt.md`;
    await Deno.writeTextFile(promptFile, "review\n");
    const deps: ReviewRoundDeps = {
      exportStartCredential: () => Promise.resolve("provider"),
      switchCredential: () => Promise.resolve(null),
      relaunchCredential: () => Promise.resolve("provider-2"),
      exportFallbackCredential: () => Promise.resolve(null),
      exportCodexCredential: () => Promise.resolve(null),
      runClaude: () =>
        Promise.resolve({
          code: 1,
          output: "You've hit your usage limit · resets 1:50pm (UTC)",
        }),
      runCodex: () => Promise.resolve({ code: 1, output: "" }),
      log: () => {},
    };
    const config = buildDefaultWorkerConfig();
    const env = () => undefined;
    const first = await runReviewRoundCommand(
      { "prompt-file": promptFile },
      config,
      deps,
      env,
    );
    assertEquals(first.exitCode, REVIEW_ROUND_RELAUNCH_EXIT);
    const again = await runReviewRoundCommand(
      { "prompt-file": promptFile, relaunched: true },
      config,
      deps,
      env,
    );
    assertEquals(again.exitCode, 1);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
