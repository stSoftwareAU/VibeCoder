import { assertEquals } from "@std/assert";
import {
  pass,
  recordBabysitterDeployment,
} from "../commands/fleet_pr_babysitter.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { capturingWarningsAsync } from "./support/warnings.ts";
import {
  type PrDiscoveryEvent,
  readPrDiscoveryEvents,
} from "../lib/pr_discovery_events.ts";

// PR discovery events journalled by the real `pass` (Issue #4658).
const PASS_LOGIN = "fleet-babysitter[bot]";
// A free-form VIBE_HOST_ID; reportHostId maps it to "lab-box--".
const PASS_HOST = "lab box/ü";

function passFixturePr(
  number: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    state: "OPEN",
    mergedAt: null,
    number,
    title: `PR ${number}`,
    author: { login: PASS_LOGIN },
    headRefName: `branch-${number}`,
    headRefOid: `head-${number}`,
    baseRefName: "main",
    isCrossRepository: false,
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    statusCheckRollup: [],
    labels: [],
    autoMergeRequest: null,
    ...overrides,
  };
}

/**
 * Drive the real `pass` against a fake `gh` that answers `pr list` and
 * `pr view` from fixtures. Inject paths and a repair to keep the test isolated.
 * Returns the discovery ledger the pass wrote.
 */
async function runPassWithFakeGh(options: {
  execute: boolean;
  list: Record<string, unknown>[];
  view?: Record<string, unknown>;
  repoFilter?: string;
  prFilter?: number;
}): Promise<PrDiscoveryEvent[]> {
  const root = await Deno.makeTempDir();
  try {
    const config = {
      ...buildDefaultWorkerConfig(),
      fleetPrAuthors: [PASS_LOGIN],
      serviceAccounts: [],
      repoConfig: {},
    };
    await pass(
      options.execute,
      PASS_LOGIN,
      {} as unknown as Parameters<typeof pass>[2],
      config as unknown as Parameters<typeof pass>[3],
      `${root}/.config.json`,
      ["org/repo"],
      options.repoFilter,
      options.prFilter,
      {
        gh: (args) =>
          Promise.resolve(JSON.stringify(
            args[0] === "pr" && args[1] === "list"
              ? options.list
              : args[0] === "pr" && args[1] === "view"
              ? options.view ?? {}
              : [],
          )),
        tempDir: root,
        stateDir: `${root}/state`,
        hostId: PASS_HOST,
        repair: () => Promise.resolve(),
        // Never the host's own free disk.
        mayAddRepair: () => Promise.resolve(true),
      },
    );
    return await readPrDiscoveryEvents(
      `${root}/state/pr-discovery-events.jsonl`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("babysitter pass journals discovered, eligible and processed transitions on a live run", async () => {
  const events = await runPassWithFakeGh({
    execute: true,
    list: [
      passFixturePr(11, {
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      }),
      passFixturePr(12),
    ],
  });
  assertEquals(
    events.map((row) => [row.event, row.prNumber, row.hostId]),
    [
      ["discovered", 11, "lab-box--"],
      ["discovered", 12, "lab-box--"],
      ["eligible", 11, "lab-box--"],
      ["processed", 11, "lab-box--"],
    ],
  );
});

Deno.test("babysitter pass repairs Dependabot's conflicts and failed CI, not a human's or a fork's (Issue #6641)", async () => {
  const conflict = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
  const dependabot = { author: { login: "app/dependabot" } };
  const events = await runPassWithFakeGh({
    execute: true,
    list: [
      passFixturePr(21, { ...dependabot, ...conflict }),
      passFixturePr(22, {
        ...dependabot,
        statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }],
      }),
      passFixturePr(23, { author: { login: "human" }, ...conflict }),
      passFixturePr(24, {
        ...dependabot,
        ...conflict,
        isCrossRepository: true,
      }),
      passFixturePr(25, dependabot),
    ],
  });
  assertEquals(
    events.filter((row) => row.event === "processed")
      .map((row) => row.prNumber).sort(),
    [21, 22],
  );
});

Deno.test("babysitter pass journals discovered and eligible but not processed on a dry run", async () => {
  const events = await runPassWithFakeGh({
    execute: false,
    list: [passFixturePr(11, { mergeable: "CONFLICTING" })],
  });
  assertEquals(
    events.map((row) => [row.event, row.prNumber]),
    [["discovered", 11], ["eligible", 11]],
  );
});

Deno.test("babysitter pass with a single-PR filter journals only the eligible transition", async () => {
  const events = await runPassWithFakeGh({
    execute: false,
    list: [],
    view: passFixturePr(11, { mergeable: "CONFLICTING" }),
    repoFilter: "org/repo",
    prFilter: 11,
  });
  assertEquals(
    events.map((row) => [row.event, row.prNumber]),
    [["eligible", 11]],
  );
});

Deno.test("a discovery write failure does not stop a repair", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(
      `${root}/pr-discovery-events.jsonl.${
        new Date().toISOString().slice(0, 10)
      }`,
    );
    let repaired = false;
    const warnings = await capturingWarningsAsync(async () => {
      await pass(
        true,
        PASS_LOGIN,
        {} as unknown as Parameters<typeof pass>[2],
        {
          ...buildDefaultWorkerConfig(),
          fleetPrAuthors: [PASS_LOGIN],
          serviceAccounts: [],
          repoConfig: {},
        } as unknown as Parameters<typeof pass>[3],
        `${root}/config.json`,
        ["org/repo"],
        "org/repo",
        11,
        {
          gh: () =>
            Promise.resolve(
              JSON.stringify(passFixturePr(11, { mergeable: "CONFLICTING" })),
            ),
          tempDir: root,
          stateDir: root,
          hostId: PASS_HOST,
          repair: () => {
            repaired = true;
            return Promise.resolve();
          },
        },
      );
    });
    assertEquals(repaired, true);
    assertEquals(
      warnings.some((warning) =>
        warning.includes("discovery event not recorded")
      ),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pass recovers temporary clones under /tmp when TMPDIR is set but empty", async () => {
  const root = await Deno.makeTempDir();
  try {
    const roots: string[] = [];
    await pass(
      false,
      PASS_LOGIN,
      {} as unknown as Parameters<typeof pass>[2],
      {
        ...buildDefaultWorkerConfig(),
        fleetPrAuthors: [PASS_LOGIN],
        serviceAccounts: [],
        repoConfig: {},
      } as unknown as Parameters<typeof pass>[3],
      `${root}/config.json`,
      ["org/repo"],
      undefined,
      undefined,
      {
        gh: () => Promise.resolve("[]"),
        stateDir: `${root}/state`,
        hostId: PASS_HOST,
        env: (name) => name === "TMPDIR" ? "" : undefined,
        recoverClones: (dir) => {
          roots.push(dir);
          return Promise.resolve();
        },
      },
    );
    assertEquals(roots, ["/tmp"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pass journals the policy fingerprint, and a changed policy writes a fresh same-day row", async () => {
  const root = await Deno.makeTempDir();
  try {
    const run = (config: ReturnType<typeof buildDefaultWorkerConfig>) =>
      pass(
        false,
        PASS_LOGIN,
        {} as unknown as Parameters<typeof pass>[2],
        {
          ...config,
          fleetPrAuthors: [PASS_LOGIN],
          serviceAccounts: [],
          repoConfig: {},
        } as unknown as Parameters<typeof pass>[3],
        `${root}/config.json`,
        ["org/repo"],
        undefined,
        undefined,
        {
          gh: () => Promise.resolve(JSON.stringify([passFixturePr(11)])),
          tempDir: root,
          stateDir: `${root}/state`,
          hostId: PASS_HOST,
        },
      );
    const base = buildDefaultWorkerConfig();
    await run(base);
    await run(base);
    // Any non-default tier changes the policy; Sonnet is the default since
    // Issue #5081, so the change is to Haiku.
    await run({ ...base, issueSubAgentTier: "haiku" });
    const rows = await readPrDiscoveryEvents(
      `${root}/state/pr-discovery-events.jsonl`,
    );
    assertEquals(rows.length, 2);
    assertEquals(
      rows.every((r) => /^[0-9a-f]{64}$/.test(r.policyFingerprint!)),
      true,
    );
    assertEquals(
      rows[0]!.policyFingerprint !== rows[1]!.policyFingerprint,
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("babysitter heartbeat maps a free-form VIBE_HOST_ID to a valid host id", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await recordBabysitterDeployment(
      dir,
      buildDefaultWorkerConfig(),
      "abcdef0123456789",
      "2026-11-02T00:00:00.000Z",
      PASS_HOST,
    );
    const heartbeat = JSON.parse(
      await Deno.readTextFile(`${dir}/deployment-health.json`),
    );
    assertEquals(heartbeat.hostId, "lab-box--");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
