/**
 * An approval gate costs no repair, and an approval re-runs it (Issue #5895).
 *
 * The passes below drive the babysitter's real `pass` and `fix` against a
 * synthetic GitHub.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { pass } from "../commands/fleet_pr_babysitter.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { redChecksBeyondHumanGates } from "../lib/human_gate_checks.ts";
import {
  type HumanGateReconcileOptions,
  reconcileHumanGate,
} from "../lib/human_gate_reconcile.ts";
import {
  basePr,
  harness,
  HEAD,
  REPO as HARNESS_REPO,
} from "./support/babysitter_harness.ts";

const REPO = "org/repo";
const FLEET = "fleet-babysitter[bot]";
const OWNER = "owner";
const FAILED_AT = "2026-12-13T07:00:00Z";
const APPROVED_AT = "2026-12-13T08:00:00Z";
const NEEDS = new Map([["gate", ["contract-change", "tests"]]]);

const check = (name: string, conclusion: string, over = {}) => ({
  name,
  status: "COMPLETED",
  conclusion,
  completedAt: FAILED_AT,
  detailsUrl: `https://github.com/${REPO}/actions/runs/70/job/${
    name === "contract-change" ? 71 : name === "gate" ? 72 : 73
  }`,
  ...over,
});
const GATED = [
  check("tests", "SUCCESS"),
  check("contract-change", "FAILURE"),
  check("gate", "FAILURE"),
];
const GREEN = [
  check("tests", "SUCCESS"),
  check("contract-change", "SUCCESS"),
  check("gate", "SUCCESS"),
];
const marker = {
  id: 5,
  user: { login: FLEET },
  body: `<!-- vibe-ci-human-gate check="contract-change" head="${HEAD}" -->`,
};
const approval = (over = {}) => ({
  // The approval names an earlier commit: the gate counts it all the same.
  commit_id: "c".repeat(40),
  state: "APPROVED",
  submitted_at: APPROVED_AT,
  user: { login: OWNER },
  ...over,
});
const labelled = (login: string) => ({
  event: "labeled",
  label: { name: "needs-human" },
  actor: { login },
});

interface World {
  checks: Record<string, unknown>[];
  comments: Record<string, unknown>[];
  reviews: Record<string, unknown>[];
  events: Record<string, unknown>[];
  /** Job logs by job id. */
  logs: Record<string, string>;
  labels: string[];
}

function world(over: Partial<World> = {}) {
  const state: World = {
    checks: GATED,
    comments: [marker],
    reviews: [],
    events: [labelled(FLEET)],
    logs: {},
    labels: ["needs-human"],
    ...over,
  };
  const writes: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    const joined = args.join(" ");
    if (joined.includes("POST") || joined.includes("DELETE")) {
      writes.push(joined);
      return Promise.resolve("{}");
    }
    const path = args[1] ?? "";
    const list = path.endsWith("/comments")
      ? state.comments
      : path.endsWith("/reviews")
      ? state.reviews
      : path.endsWith("/events")
      ? state.events
      : null;
    if (list) return Promise.resolve(JSON.stringify([list]));
    return Promise.reject(new Error(`unexpected gh: ${joined}`));
  };
  const lines: string[] = [];
  const options = (): HumanGateReconcileOptions => ({
    repo: REPO,
    pr: {
      number: 1,
      headRefOid: HEAD,
      statusCheckRollup: state.checks,
      labels: state.labels.map((name) => ({ name })),
    },
    fleetAuthors: [FLEET],
    jobNeeds: NEEDS,
    gh,
    needsHumanLabel: "needs-human",
    otherHoldMarkers: ["<!-- other-hold"],
    actionsLogFn: (o) => {
      const excerpt = state.logs[o.checkRunId];
      return Promise.resolve(
        excerpt === undefined
          ? { kind: "error" as const, error: "HTTP 502" }
          : {
            kind: "excerpt" as const,
            providerId: "github-actions" as const,
            jobId: Number(o.checkRunId),
            excerpt,
          },
      );
    },
    log: (line) => lines.push(line),
  });
  return { state, writes, lines, options };
}

const RERUN = `api -X POST repos/${REPO}/actions/runs/70/rerun-failed-jobs`;
const RELEASE = `api -X DELETE repos/${REPO}/issues/1/labels/needs-human`;

Deno.test("an owner approval re-runs the gate once, and the green gate lifts the fleet's hold (Issue #5895)", async () => {
  const w = world();
  assertEquals(await reconcileHumanGate(w.options()), "waiting");
  assertEquals(w.writes, [], "no approval, nothing to do");

  w.state.reviews = [approval()];
  assertEquals(await reconcileHumanGate(w.options()), "rerun");
  assertEquals(w.writes, [RERUN]);
  assertStringIncludes(w.lines.at(-1)!, "next action:");

  // The re-run is going, then ends red without a newer approval: no storm.
  w.state.checks = GATED.map((c) =>
    c.name === "tests" ? c : { ...c, status: "IN_PROGRESS", conclusion: "" }
  );
  assertEquals(await reconcileHumanGate(w.options()), "waiting");
  w.state.checks = GATED.map((c) => ({
    ...c,
    completedAt: "2026-12-13T09:00:00Z",
  }));
  assertEquals(await reconcileHumanGate(w.options()), "waiting");
  assertEquals(w.writes, [RERUN]);

  w.state.checks = GREEN;
  assertEquals(await reconcileHumanGate(w.options()), "released");
  assertEquals(w.writes, [RERUN, RELEASE]);
});

Deno.test("a gate the fleet never recorded is read from its log and recorded with the re-run (Issue #5895)", async () => {
  const w = world({
    comments: [],
    reviews: [approval()],
    logs: { "71": "vibe-human-gate: the owner approves the contract change" },
  });
  assertEquals(await reconcileHumanGate(w.options()), "rerun");
  assertEquals(w.writes.length, 2);
  assertStringIncludes(w.writes[0]!, "vibe-ci-human-gate");
  assertStringIncludes(w.writes[0]!, `head="${HEAD}"`);
  assertEquals(w.writes[1], RERUN);
});

for (
  const c of [
    {
      name: "a code failure beside the gate",
      over: {
        checks: [...GATED.slice(1), check("tests", "FAILURE")],
        logs: { "73": "assertion failed" },
      },
      expected: "not-gated",
    },
    {
      name: "an unreadable log",
      over: { comments: [] },
      expected: "not-gated",
    },
    {
      name: "a revoked approval",
      over: {
        reviews: [approval(), approval({ state: "DISMISSED" })],
      },
      expected: "waiting",
    },
    {
      name: "an approval from the fleet itself",
      over: { reviews: [approval({ user: { login: FLEET } })] },
      expected: "waiting",
    },
    {
      name: "checks still running",
      over: { checks: [...GATED, check("lint", "", { status: "QUEUED" })] },
      expected: "waiting",
    },
    {
      name: "a person's own hold on a green gate",
      over: { checks: GREEN, events: [labelled(FLEET), labelled(OWNER)] },
      expected: "waiting",
    },
    {
      name: "another fleet hold on a green gate",
      over: {
        checks: GREEN,
        comments: [marker, {
          id: 6,
          user: { login: FLEET },
          body: "<!-- other-hold head=x -->",
        }],
      },
      expected: "waiting",
    },
    {
      name: "a green PR with no gate on record",
      over: { checks: GREEN, comments: [] },
      expected: "not-gated",
    },
  ] as { name: string; over: Partial<World>; expected: string }[]
) {
  Deno.test(`${c.name} changes nothing (Issue #5895)`, async () => {
    const w = world({ reviews: [approval()], ...c.over });
    assertEquals(await reconcileHumanGate(w.options()), c.expected);
    assertEquals(w.writes, []);
  });
}

Deno.test("an aggregate is explained only when every red job it needs is (Issue #5895)", () => {
  const isGate = (name: string) => name === "contract-change";
  const needs = new Map([...NEEDS, ["done", ["gate"]]]);
  assertEquals(
    redChecksBeyondHumanGates(
      ["done", "gate", "contract-change"],
      isGate,
      needs,
    ),
    [],
  );
  assertEquals(
    redChecksBeyondHumanGates(
      ["gate", "contract-change", "tests"],
      isGate,
      needs,
    ),
    ["gate", "tests"],
  );
  assertEquals(
    redChecksBeyondHumanGates(["gate", "contract-change"], isGate, null),
    ["gate"],
    "an unknown graph explains no aggregate",
  );
});

for (const behind of [true, false]) {
  Deno.test(`the babysitter pass reconciles a held PR, then routes it by its own state, behind=${behind} (Issue #5895)`, async () => {
    const w = world({ reviews: [approval()] });
    const root = await Deno.makeTempDir();
    // `pass` reads the `needs:` graph from the host's clone of the repository.
    await Deno.mkdir(`${root}/repo/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/repo/.github/workflows/quality.yml`,
      "jobs:\n  tests: {}\n  contract-change: {}\n  gate:\n    needs: [tests, contract-change]\n",
    );
    let repairs = 0;
    const run = () =>
      pass(
        true,
        FLEET,
        {} as never,
        {
          ...buildDefaultWorkerConfig(),
          workDir: root,
          fleetPrAuthors: [FLEET],
          serviceAccounts: [],
          repoConfig: {},
        } as never,
        `${root}/.config.json`,
        [REPO],
        REPO,
        1,
        {
          gh: (args) =>
            args[0] === "pr" && args[1] === "view"
              ? Promise.resolve(JSON.stringify(basePr({
                author: { login: FLEET },
                labels: w.state.labels.map((name) => ({ name })),
                statusCheckRollup: w.state.checks,
                mergeStateStatus: behind ? "BEHIND" : "BLOCKED",
              })))
              : w.options().gh(args),
          tempDir: root,
          stateDir: `${root}/state`,
          repair: () => {
            repairs++;
            return Promise.resolve();
          },
        },
      );
    try {
      await run();
      assertEquals(w.writes, [RERUN]);
      w.state.checks = GREEN;
      await run();
      assertEquals(w.writes, [RERUN, RELEASE]);
      assertEquals(repairs, 0, "a held PR is never repaired");
      w.state.labels = [];
      await run();
      // Only a branch that is behind has work left; auto-merge does the rest.
      assertEquals(repairs, behind ? 1 : 0);
      assertEquals(w.writes.length, 2);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (const gated of [true, false]) {
  Deno.test(`fix() starts an agent for red CI only when it is not an approval gate, gated=${gated} (Issue #5895)`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const h = harness(await Deno.realPath(root));
      h.deps.classifyBaseFailure = () =>
        Promise.resolve({ kind: "repair", reason: "not on the base" });
      const seen: string[] = [];
      h.deps.findDeclaredGates = (options) => {
        seen.push(`${options.repo}#${options.pr.number}`);
        return Promise.resolve(
          gated ? [check("contract-change", "FAILURE")] : null,
        );
      };
      await h.attempt();
      assertEquals(seen, [`${HARNESS_REPO}#1`]);
      assertEquals(h.state.sessions, gated ? 0 : 1);
      assertEquals(h.state.journalled.length, gated ? 0 : 1);
      assert(h.state.escalations === 0);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}
