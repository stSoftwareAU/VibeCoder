/**
 * The gate an automatic conflict resolution must pass (Issue #1559).
 *
 * A resolution the worker made itself is verified the way a human's would be:
 * the merged tree must pass the repository's own Issue #974 type check, its
 * manifest check and its unit suite. A tree nothing could verify is not a
 * verified tree, so the gate reports `skipped` and the sync refuses to push
 * on it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  RESOLUTION_GATE_BUDGET_MS,
  type ResolutionTask,
  resolutionTasksFor,
  spawnTask,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import type { runRepositoryCommand } from "../lib/untrusted_gate_spawn.ts";
import type {
  MergeGateFn,
  MergeGateOutcome,
} from "../lib/milestone_merge_gate.ts";
import {
  assertOnlyAllowlistedNames,
  makeAgentReachableTempDir,
  NAMES_PROBE,
  runGateInChild,
} from "./support/gate_child_env.ts";

const passingTypeCheck: MergeGateFn = () =>
  Promise.resolve({
    status: "passed" as const,
    detail: "deno task check passed",
    output: "",
  });

async function tree(tasks: Record<string, unknown>): Promise<string> {
  // A checkout the dropped `agent` account can use (Issue #4733).
  const dir = await makeAgentReachableTempDir("issue-1559-gate-");
  await Deno.writeTextFile(
    `${dir}/deno.json`,
    JSON.stringify({ tasks }, null, 2),
  );
  return dir;
}

/** Run the gate over a temporary tree and clean it up afterwards. */
async function gate(
  tasks: Record<string, unknown>,
  runner: (task: ResolutionTask) => Promise<{ code: number; output: string }>,
  options: {
    typeCheck?: MergeGateFn;
    clock?: () => number;
    manifest?: boolean;
  } = {},
): Promise<{ outcome: MergeGateOutcome; dir: string }> {
  const dir = options.manifest === false
    ? await Deno.makeTempDir({ prefix: "issue-1559-gate-" })
    : await tree(tasks);
  try {
    return {
      outcome: await verifyResolvedTree(
        dir,
        runner,
        options.typeCheck ?? passingTypeCheck,
        options.clock,
      ),
      dir,
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("resolutionTasksFor - the manifest check and one unit suite, most specific first", () => {
  assertEquals(
    resolutionTasksFor(["check", "check:manifests", "test:unit", "test"]),
    ["check:manifests", "test:unit"],
    "the type check is the Issue #974 gate's, not this one's, and `test` yields to `test:unit`",
  );
  assertEquals(resolutionTasksFor(["check", "test"]), ["test"]);
  assertEquals(resolutionTasksFor(["lint", "fmt"]), []);
});

Deno.test("verifyResolvedTree - runs the repo's type check, manifest check and unit suite", async () => {
  const ran: string[] = [];
  const { outcome } = await gate(
    {
      check: "deno check",
      "check:manifests": "deno run check_manifests.ts",
      "test:unit": "deno run unit_test_runner.ts",
      lint: "deno lint",
    },
    (task) => {
      ran.push(task.task);
      return Promise.resolve({ code: 0, output: "" });
    },
  );

  assertEquals(outcome.status, "passed");
  assertEquals(ran, ["check:manifests", "test:unit"]);
  assertStringIncludes(outcome.detail, "deno task check passed");
  assertStringIncludes(outcome.detail, "check:manifests");
});

Deno.test("verifyResolvedTree - an fmt-only root runs the nested Deno project's own tasks there and nothing at the root (Issue #5749)", async () => {
  const dir = await makeAgentReachableTempDir("issue-5749-gate-");
  try {
    await Deno.writeTextFile(
      `${dir}/deno.jsonc`,
      JSON.stringify({ fmt: { lineWidth: 80 } }),
    );
    await Deno.mkdir(`${dir}/web`);
    await Deno.writeTextFile(
      `${dir}/web/deno.json`,
      JSON.stringify({ tasks: { check: "deno check", test: "deno test" } }),
    );
    const outcome = await verifyResolvedTree(
      dir,
      (task) =>
        Promise.resolve(
          task.dir === dir
            ? { code: 1, output: "unexpected root suite" }
            : { code: 0, output: "" },
        ),
      passingTypeCheck,
    );
    assertEquals(outcome.status, "passed");
    const broken = await verifyResolvedTree(
      dir,
      (task) =>
        Promise.resolve(
          task.dir === `${dir}/web` && task.task === "test"
            ? { code: 1, output: "nested suite failed" }
            : { code: 0, output: "" },
        ),
      passingTypeCheck,
    );
    assertEquals(broken.status, "failed");
    assertStringIncludes(broken.output, "nested suite failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - falls back to the 'test' task when there is no unit task", async () => {
  const ran: string[] = [];
  const { outcome } = await gate(
    { check: "deno check", test: "deno test" },
    (task) => {
      ran.push(task.task);
      return Promise.resolve({ code: 0, output: "" });
    },
  );

  assertEquals(outcome.status, "passed");
  assertEquals(ran, ["test"]);
});

Deno.test("verifyResolvedTree - object-form unit tasks run without quality.sh (Issue #4811)", async () => {
  for (const code of [0, 1]) {
    const ran: string[] = [];
    const { outcome } = await gate(
      {
        test: { command: "deno test", description: "unit suite" },
      },
      (task) => {
        ran.push(task.task);
        return Promise.resolve({
          code,
          output: code === 0 ? "unit suite passed" : "unit suite failed",
        });
      },
    );
    assertEquals(ran, ["test"]);
    assertEquals(outcome.status, code === 0 ? "passed" : "failed");
  }
});

Deno.test("verifyResolvedTree - object-form test:unit keeps precedence over object-form test (Issue #4811)", async () => {
  const ran: string[] = [];
  const { outcome } = await gate(
    {
      "test:unit": { command: "deno test unit", description: "unit" },
      test: { command: "deno test all", description: "all" },
    },
    (task) => {
      ran.push(task.task);
      return Promise.resolve({ code: 0, output: "" });
    },
  );
  assertEquals(outcome.status, "passed");
  assertEquals(ran, ["test:unit"]);
});

Deno.test("verifyResolvedTree - a failing task fails the gate and carries its output", async () => {
  const { outcome } = await gate(
    { check: "deno check", "test:unit": "deno test" },
    (task) =>
      Promise.resolve(
        task.task === "test:unit"
          ? { code: 1, output: "FAILED tests/spawn_test.ts" }
          : { code: 0, output: "" },
      ),
  );

  assertEquals(outcome.status, "failed");
  assertStringIncludes(outcome.detail, "test:unit");
  assertStringIncludes(outcome.output, "FAILED tests/spawn_test.ts");
});

Deno.test("verifyResolvedTree - a failing Issue #974 type check fails the gate before anything else runs", async () => {
  const ran: string[] = [];
  const { outcome } = await gate(
    { check: "deno check", "test:unit": "deno test" },
    (task) => {
      ran.push(task.task);
      return Promise.resolve({ code: 0, output: "" });
    },
    {
      typeCheck: () =>
        Promise.resolve({
          status: "failed" as const,
          detail: "deno task check failed (exit 1)",
          output: "TS2304",
        }),
    },
  );

  assertEquals(outcome.status, "failed");
  assertEquals(ran, [], "nothing runs on a tree that does not compile");
  assertStringIncludes(outcome.output, "TS2304");
});

Deno.test("verifyResolvedTree - a tree the type check skipped is skipped, never passed", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 0, output: "" }),
    {
      typeCheck: () =>
        Promise.resolve({
          status: "skipped" as const,
          detail: "no deno.json(c) — the merged tree was not type-checked",
          output: "",
        }),
    },
  );

  assertEquals(outcome.status, "skipped");
  assertStringIncludes(outcome.detail, "Issue #974");
});

Deno.test("verifyResolvedTree - a tree with no unit suite is skipped: nothing ran the cases", async () => {
  const { outcome } = await gate(
    { check: "deno check", lint: "deno lint" },
    () => Promise.resolve({ code: 0, output: "" }),
  );

  assertEquals(
    outcome.status,
    "skipped",
    "a type check alone does not show a dropped implementation",
  );
  assertStringIncludes(outcome.detail, "test:unit");
});

Deno.test("verifyResolvedTree - a task that cannot be run fails rather than passing", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => {
      throw new Error("deno is not on PATH");
    },
  );

  assertEquals(outcome.status, "failed");
  assertStringIncludes(outcome.output, "deno is not on PATH");
});

Deno.test("verifyResolvedTree - a verification that outruns its budget fails, it does not pass", async () => {
  // The clock jumps past the whole budget between the type check and the
  // first task, so no task can start.
  let calls = 0;
  const clock = () => (calls++ === 0 ? 0 : RESOLUTION_GATE_BUDGET_MS + 1);
  const ran: string[] = [];
  const { outcome } = await gate(
    { check: "deno check", "test:unit": "deno test" },
    (task) => {
      ran.push(task.task);
      return Promise.resolve({ code: 0, output: "" });
    },
    { clock },
  );

  assertEquals(outcome.status, "failed");
  assertEquals(ran, []);
  assertStringIncludes(outcome.detail, "budget");
});

Deno.test("verifyResolvedTree - each task is given only the budget that is left", async () => {
  const budgets: number[] = [];
  let ticks = 0;
  const clock = () => ticks++ * 1000;
  await gate(
    {
      check: "deno check",
      "check:manifests": "deno run check_manifests.ts",
      "test:unit": "deno test",
    },
    (task) => {
      budgets.push(task.timeoutMs);
      return Promise.resolve({ code: 0, output: "" });
    },
    { clock },
  );

  assertEquals(budgets.length, 2);
  assertEquals(
    budgets[1]! < budgets[0]!,
    true,
    "the second task gets what the first left",
  );
});

Deno.test("verifyResolvedTree - a type check that takes most of the budget does not reduce the budget of the tasks after it (Issue #4787)", async () => {
  // The type check consumes 800 s of the 900 s budget. The budget starts once
  // it passes, so the first task after it still gets the whole budget.
  let clockMs = 0;
  const clock = () => clockMs;
  const typeCheck: MergeGateFn = () => {
    clockMs += 800_000;
    return Promise.resolve({
      status: "passed" as const,
      detail: "deno task check passed",
      output: "",
    });
  };
  const budgets: number[] = [];
  const { outcome } = await gate(
    { check: "deno check", "test:unit": "deno test" },
    (task) => {
      budgets.push(task.timeoutMs);
      return Promise.resolve({ code: 0, output: "" });
    },
    { clock, typeCheck },
  );

  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(budgets, [RESOLUTION_GATE_BUDGET_MS]);
});

Deno.test("verifyResolvedTree - an unreadable tree fails rather than being skipped", async () => {
  const outcome = await verifyResolvedTree(
    "/nonexistent/issue-1559",
    () => Promise.resolve({ code: 0, output: "" }),
    passingTypeCheck,
  );

  assertEquals(outcome.status, "failed");
});

// ---------------------------------------------------------------------------
// Issue #2138 — a Cargo workspace is verified with cargo, not skipped
// ---------------------------------------------------------------------------

Deno.test("verifyResolvedTree - a Cargo tree runs cargo test --workspace as its unit suite (Issue #2138)", async () => {
  // NEAT-AI-Ockham: a Rust repo whose auto-resolved merge was refused every
  // cycle because the gate only knew `deno task`.
  const dir = await Deno.makeTempDir({ prefix: "issue-2138-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    await Deno.writeTextFile(`${dir}/Cargo.lock`, "# Cargo.lock\n");
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 0, output: "test result: ok" });
      },
      passingTypeCheck,
    );
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(seen.length, 1);
    assertEquals(seen[0]!.kind, "cargo");
    assertEquals(seen[0]!.args, ["test", "--workspace", "--locked"]);
    assertStringIncludes(outcome.detail, "cargo test --workspace --locked in");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a mixed tree does not start cargo when the disk budget skips it (Issue #4326)", async () => {
  // A Deno manifest makes the type check pass, so the resolution gate used to
  // plan `cargo test` for the Cargo.toml beside it and fill the ephemeral
  // target. The budget is re-read here; the type-check detail is not parsed.
  const dir = await Deno.makeTempDir({ prefix: "issue-4326-gate-" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({
        tasks: {
          "check:manifests": "deno run check_manifests.ts",
          "test:unit": "deno test",
        },
      }),
    );
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 0, output: "" });
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(true),
    );
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(
      seen.map((task) => task.kind),
      ["deno", "deno"],
      "Deno tasks still run",
    );
    assertEquals(
      seen.some((task) => task.kind === "cargo"),
      false,
      "a cargo task must not start",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - cargo as the only suite does not fall through to quality.sh when the budget skips cargo (Issue #4326)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4326-gate-" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { check: "deno check" } }),
    );
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    await Deno.writeTextFile(
      `${dir}/quality.sh`,
      "#!/bin/bash\ncargo test --workspace\n",
    );
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 0, output: "" });
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(true),
    );
    assertEquals(seen, [], "neither cargo nor quality.sh may start");
    assertEquals(outcome.status, "passed", outcome.detail);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a type check that left cargo to CI starts no cargo step, even when the disk budget is fine (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 0, output: "" });
      },
      () =>
        Promise.resolve({
          status: "passed" as const,
          detail:
            "cargo check --workspace --all-targets in /w passed; cargo builds wait for CI (Issue #4326)",
          output: "",
          cargoSkipped: true,
        }),
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(seen, [], "no cargo step may start");
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(outcome.cargoSkipped, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a cargo test that times out is left to CI, not failed (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 124, timedOut: true, output: "" });
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(seen.map((task) => task.kind), ["cargo"]);
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(outcome.cargoSkipped, true);
    assertStringIncludes(outcome.detail, "timed out");
    assertStringIncludes(outcome.detail, "left to CI (Issue #4786)");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - Deno runs before a cargo timeout exhausts the budget (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-mixed-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    await Deno.mkdir(`${dir}/web`);
    await Deno.writeTextFile(
      `${dir}/web/deno.json`,
      JSON.stringify({ tasks: { test: "deno test" } }),
    );
    let clock = 0;
    const seen: string[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task.kind);
        if (task.kind === "cargo") {
          clock += task.timeoutMs;
          return Promise.resolve({ code: 124, timedOut: true, output: "" });
        }
        return Promise.resolve({ code: 0, output: "" });
      },
      passingTypeCheck,
      () => clock,
      () => Promise.resolve(false),
    );
    assertEquals(seen, ["deno", "cargo"]);
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(outcome.cargoSkipped, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** The `cargo test` refusal of a host with no route to the crate registry (Issue #4786). */
const CARGO_REGISTRY_REFUSAL =
  "warning: spurious network error (1 try remaining): [6] Could not resolve hostname (Could not resolve host: index.crates.io)\n" +
  "error: failed to get `jiff` as a dependency of package `grq-policy v0.1.0`\n\n" +
  "Caused by:\n  unable to update registry `crates-io`\n\n" +
  "Caused by:\n  [6] Could not resolve hostname (Could not resolve host: index.crates.io)\n";

Deno.test("verifyResolvedTree - a cargo test that cannot reach its registry passes when the offline retry succeeds (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-registry-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve(
          seen.length === 1
            ? { code: 101, output: CARGO_REGISTRY_REFUSAL }
            : { code: 0, output: "" },
        );
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(seen.map((task) => task.args), [
      ["test", "--workspace"],
      ["test", "--offline", "--workspace"],
    ]);
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(outcome.cargoSkipped, undefined);
    assertStringIncludes(
      outcome.detail,
      "verified offline from the local cargo cache",
    );
    assertEquals(outcome.detail.includes("left to CI"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a cargo test that cannot reach its registry twice is left to CI, naming the first cause (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-registry-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve(
          seen.length === 1 ? { code: 101, output: CARGO_REGISTRY_REFUSAL } : {
            code: 101,
            output:
              "error: no matching package named `jiff` found\nlocation searched: crates.io index\nrequired by package `offline-probe v0.1.0 (/tmp/offline-probe)`\nnote: offline mode (via `--offline`) can sometimes cause surprising resolution failures\nhelp: if this error is too confusing you may wish to retry without `--offline`\n",
          },
        );
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(seen.length, 2);
    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(outcome.cargoSkipped, true);
    assertStringIncludes(
      outcome.detail,
      "could not reach its crate registry ([6] Could not resolve hostname (Could not resolve host: index.crates.io))",
    );
    assertEquals(outcome.detail.includes("--offline was specified"), false);
    assertStringIncludes(outcome.detail, "left to CI (Issue #4786)");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a cargo test failure without a registry gap is failed, and not retried (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-registry-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({
          code: 101,
          output: "test prune::bias ... FAILED\ntest result: FAILED. 1 failed",
        });
      },
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(seen.length, 1);
    assertEquals(outcome.status, "failed", outcome.detail);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - an offline retry compile error remains a failure (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-registry-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    let runs = 0;
    const outcome = await verifyResolvedTree(
      dir,
      () =>
        Promise.resolve(
          ++runs === 1
            ? { code: 101, output: CARGO_REGISTRY_REFUSAL }
            : { code: 101, output: "error[E0425]: cannot find value `x`" },
        ),
      passingTypeCheck,
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(runs, 2);
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.output ?? "", "cannot find value");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a registry gap with no budget left for the offline retry is not reached, not retried (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-registry-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    let clock = 0;
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        // The first attempt spends the whole remaining budget.
        clock += task.timeoutMs;
        return Promise.resolve({ code: 101, output: CARGO_REGISTRY_REFUSAL });
      },
      passingTypeCheck,
      () => clock,
      () => Promise.resolve(false),
    );
    assertEquals(seen.length, 1);
    assertEquals(outcome.status, "failed", outcome.detail);
    assertStringIncludes(outcome.detail, "was not reached within the");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a Deno task that times out is still failed (Issue #4786)", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 124, timedOut: true, output: "" }),
  );
  assertEquals(outcome.status, "failed", outcome.detail);
});

Deno.test("verifyResolvedTree - a Cargo tree whose tests fail is refused with the output (Issue #2138)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-2138-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const outcome = await verifyResolvedTree(
      dir,
      () =>
        Promise.resolve({
          code: 101,
          output: "test prune::bias ... FAILED\ntest result: FAILED. 1 failed",
        }),
      passingTypeCheck,
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "cargo test --workspace in");
    assertStringIncludes(outcome.output, "prune::bias");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// A host rustc older than the tree's rust-version is a toolchain gap, not an
// ordinary cargo test failure (Issue #3255)
// ---------------------------------------------------------------------------

Deno.test("verifyResolvedTree - a host rustc older than the tree's rust-version is named as a toolchain gap, not an ordinary failure (Issue #3255)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-3255-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const output =
      "error: rustc 1.98.0 is not supported by the following packages:\n" +
      "  neat_ai_discovery@0.74.279 requires rustc 1.99\n".repeat(40);
    const outcome = await verifyResolvedTree(
      dir,
      () => Promise.resolve({ code: 101, output }),
      passingTypeCheck,
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "rustc 1.98.0");
    assertStringIncludes(outcome.detail, "1.99");
    assertStringIncludes(outcome.detail, "container/tools.json");
    assertEquals(outcome.toolchainGap, {
      installed: "1.98.0",
      required: "1.99",
      packages: ["neat_ai_discovery@0.74.279"],
    });
    assertStringIncludes(
      outcome.output,
      "neat_ai_discovery@0.74.279 requires rustc 1.99 (×40)",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - an ordinary cargo test failure carries no toolchain gap (Issue #3255)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-3255-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const outcome = await verifyResolvedTree(
      dir,
      () =>
        Promise.resolve({
          code: 101,
          output: "test prune::bias ... FAILED\ntest result: FAILED. 1 failed",
        }),
      passingTypeCheck,
    );
    assertEquals(outcome.status, "failed");
    assertEquals(outcome.toolchainGap, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// A repository whose suite runs through `quality.sh` (Issue #2388)
//
// Live incident: a monitored repository's tests run through `./quality.sh`
// (`node --test …` then `deno test …`) and its `deno.json` names no test task.
// The gate reported `skipped`, the sync treated that as a refusal it does not
// charge to the branch, and every issue of the milestone was claimed and
// dropped once an hour — ~150 times in a day — over a conflict the worker had
// already resolved correctly.
// ---------------------------------------------------------------------------

/** A tree with a `deno.json` and, optionally, a `quality.sh` beside it. */
async function gateWithQualityScript(
  tasks: Record<string, string>,
  runner: (task: ResolutionTask) => Promise<{ code: number; output: string }>,
  withScript = true,
): Promise<MergeGateOutcome> {
  const dir = await tree(tasks);
  try {
    if (withScript) {
      await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
    }
    return await verifyResolvedTree(dir, runner, passingTypeCheck);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("verifyResolvedTree - no test task but a quality.sh: the script is the unit suite and the tree passes (Issue #2388)", async () => {
  const ran: ResolutionTask[] = [];
  const outcome = await gateWithQualityScript(
    { check: "deno check", lint: "deno lint" },
    (task) => {
      ran.push(task);
      return Promise.resolve({ code: 0, output: "" });
    },
  );

  assertEquals(outcome.status, "passed");
  assertEquals(ran.map((t) => t.kind), ["script"]);
  assertEquals(ran[0]?.args, ["quality.sh"]);
  assertStringIncludes(outcome.detail, "quality.sh");
});

Deno.test("verifyResolvedTree - a failing quality.sh refuses the resolution with its output (Issue #2388)", async () => {
  const outcome = await gateWithQualityScript(
    { check: "deno check" },
    () => Promise.resolve({ code: 1, output: "not ok 3 - dropped case" }),
  );

  assertEquals(outcome.status, "failed");
  assertStringIncludes(outcome.detail, "quality.sh");
  assertStringIncludes(outcome.output, "dropped case");
});

Deno.test("verifyResolvedTree - a repository with a test task runs the task, not quality.sh as well (Issue #2388)", async () => {
  const ran: ResolutionTask[] = [];
  const outcome = await gateWithQualityScript(
    { check: "deno check", test: "deno test" },
    (task) => {
      ran.push(task);
      return Promise.resolve({ code: 0, output: "" });
    },
  );

  assertEquals(outcome.status, "passed");
  assertEquals(ran.map((t) => t.kind), ["deno"]);
});

Deno.test("verifyResolvedTree - no test task and no quality.sh is still skipped (Issue #2388)", async () => {
  const outcome = await gateWithQualityScript(
    { check: "deno check" },
    () => Promise.resolve({ code: 0, output: "" }),
    false,
  );

  assertEquals(outcome.status, "skipped");
  assertStringIncludes(outcome.detail, "quality.sh");
});

Deno.test("verifyResolvedTree - quality.sh gets only the budget that is left; none left fails, never passes (Issue #2388)", async () => {
  const dir = await tree({ check: "deno check" });
  try {
    await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
    let ticks = 0;
    // The clock is read once for the deadline, then jumps past it.
    const clock = () => (ticks++ === 0 ? 0 : RESOLUTION_GATE_BUDGET_MS + 1);
    let called = false;
    const outcome = await verifyResolvedTree(
      dir,
      () => {
        called = true;
        return Promise.resolve({ code: 0, output: "" });
      },
      passingTypeCheck,
      clock,
    );
    assertEquals(outcome.status, "failed");
    assertEquals(called, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #4422 — a Deno task whose remote modules the host cannot fetch is left
// to the milestone PR's CI, not failed and not passed
// ---------------------------------------------------------------------------

const ESM_UNREACHABLE_URL =
  "https://esm.sh/react@19.2.8/es2022/jsx-runtime.mjs";

/** What `deno task test` prints on a host with no route to esm.sh. */
const ESM_UNREACHABLE_OUTPUT = [
  `Download ${ESM_UNREACHABLE_URL}`,
  `error: Import '${ESM_UNREACHABLE_URL}' failed`,
  `    0: error sending request for url (${ESM_UNREACHABLE_URL}): client error (Connect): unsuccessful tunnel`,
  "    1: client error (Connect)",
  "    2: unsuccessful tunnel",
  "    at https://esm.sh/react@19.2.8/jsx-runtime?target=es2022:2:15",
].join("\n");

/** What `deno task test` prints when esm.sh answers 404 — a real failure. */
const ESM_NOT_FOUND_OUTPUT = [
  "Download https://esm.sh/react@19.2.8/missing.mjs",
  "error: Import 'https://esm.sh/react@19.2.8/missing.mjs' failed, not found.",
  "    at file:///work/web/main_test.ts:1:1",
].join("\n");

Deno.test("verifyResolvedTree - a test task that cannot fetch its remote modules is left to CI, and quality.sh does not stand in for it (Issue #4422)", async () => {
  const dir = await tree({ check: "deno check", test: "deno test" });
  try {
    await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(dir, (task) => {
      seen.push(task);
      return Promise.resolve(
        task.kind === "script"
          ? { code: 0, output: "" }
          : { code: 1, output: ESM_UNREACHABLE_OUTPUT },
      );
    }, passingTypeCheck);

    assertEquals(outcome.status, "passed", outcome.detail);
    assertEquals(
      seen.map((task) => task.kind),
      ["deno"],
      "quality.sh must not run after the unit suite was left to CI",
    );
    assertStringIncludes(outcome.suiteLeftToCi ?? "", "deno task test");
    assertStringIncludes(outcome.suiteLeftToCi ?? "", "error sending request");
    assertStringIncludes(outcome.detail, "left to the milestone PR");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const ESC = String.fromCharCode(0x1b);

/** `deno task test` on a host with no DNS, with ANSI colour (Issue #4848). */
const NPM_UNREACHABLE_ANSI_OUTPUT = [
  `${ESC}[0m${ESC}[32mDownload${ESC}[0m https://registry.npmjs.org/playwright-core/-/playwright-core-1.60.0.tgz`,
  `${ESC}[0m${ESC}[1m${ESC}[31merror${ESC}[0m: Failed caching npm package 'playwright-core@1.60.0'`,
  "",
  "Caused by:",
  "    0: error sending request for url (https://registry.npmjs.org/playwright-core/-/playwright-core-1.60.0.tgz): client error (Connect): dns error: failed to lookup address information: Temporary failure in name resolution",
  "    1: client error (Connect)",
  "    2: dns error",
  "    3: failed to lookup address information: Temporary failure in name resolution",
].join("\n");

Deno.test("verifyResolvedTree - a test task whose npm packages the host cannot fetch is left to CI, as an Import failure is (Issue #4848)", async () => {
  const { outcome } = await gate(
    { check: "deno check", test: "deno test" },
    (task) =>
      Promise.resolve(
        task.task === "test"
          ? { code: 1, output: NPM_UNREACHABLE_ANSI_OUTPUT }
          : { code: 0, output: "" },
      ),
  );

  assertEquals(outcome.status, "passed", outcome.detail);
  assertStringIncludes(outcome.suiteLeftToCi ?? "", "deno task test");
  assertStringIncludes(outcome.suiteLeftToCi ?? "", "dns error");
  assertStringIncludes(outcome.detail, "left to the milestone PR");
});

Deno.test("verifyResolvedTree - a manifest check the host could not fetch is left to CI while the unit suite still runs (Issue #4422)", async () => {
  const seen: string[] = [];
  const { outcome } = await gate(
    {
      "check:manifests": "deno run check_manifests.ts",
      "test:unit": "deno test",
    },
    (task) => {
      seen.push(task.task);
      return Promise.resolve(
        task.task === "check:manifests"
          ? { code: 1, output: ESM_UNREACHABLE_OUTPUT }
          : { code: 0, output: "" },
      );
    },
  );

  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(seen, ["check:manifests", "test:unit"]);
  assertStringIncludes(
    outcome.suiteLeftToCi ?? "",
    "deno task check:manifests",
  );
  assertStringIncludes(outcome.detail, "deno task test:unit in");
});

Deno.test("verifyResolvedTree - a task that failed with a 404 import is a failure, with no CI carve-out (Issue #4422)", async () => {
  const { outcome } = await gate(
    { check: "deno check", test: "deno test" },
    (task) =>
      Promise.resolve(
        task.task === "test"
          ? { code: 1, output: ESM_NOT_FOUND_OUTPUT }
          : { code: 0, output: "" },
      ),
  );

  assertEquals(outcome.status, "failed");
  assertStringIncludes(outcome.detail, "failed (exit 1)");
  assertEquals(outcome.suiteLeftToCi, undefined);
});

Deno.test("verifyResolvedTree - a fetch failure in one project does not hide an ordinary failure in another (Issue #4422)", async () => {
  // No root manifest, so the two Deno projects are found side by side.
  const dir = await Deno.makeTempDir({ prefix: "issue-4422-gate-" });
  try {
    await Deno.mkdir(`${dir}/a`);
    await Deno.mkdir(`${dir}/b`);
    await Deno.writeTextFile(
      `${dir}/a/deno.json`,
      JSON.stringify({ tasks: { test: "deno test" } }),
    );
    await Deno.writeTextFile(
      `${dir}/b/deno.json`,
      JSON.stringify({ tasks: { "check:manifests": "deno run check.ts" } }),
    );
    const seen: string[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task.task);
        return Promise.resolve(
          task.task === "test"
            ? { code: 1, output: ESM_UNREACHABLE_OUTPUT }
            : { code: 1, output: "FAILED check_manifests" },
        );
      },
      passingTypeCheck,
    );

    assertEquals(outcome.status, "failed", outcome.detail);
    assertEquals(seen, ["test", "check:manifests"]);
    assertStringIncludes(outcome.detail, "deno task check:manifests");
    assertEquals(outcome.suiteLeftToCi, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a Cargo task with the same fetch text is a failure, not a gap (Issue #4422)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4422-gate-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const seen: ResolutionTask[] = [];
    const outcome = await verifyResolvedTree(
      dir,
      (task) => {
        seen.push(task);
        return Promise.resolve({ code: 1, output: ESM_UNREACHABLE_OUTPUT });
      },
      passingTypeCheck,
      undefined,
      () => Promise.resolve(false),
    );

    assertEquals(seen.map((task) => task.kind), ["cargo"]);
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "failed (exit 1)");
    assertEquals(outcome.suiteLeftToCi, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a type check that left a Deno check to CI carries checkLeftToCi onto the passed verdict (Issue #4441)", async () => {
  const left =
    "deno task check in /x could not fetch its remote modules (0: error sending request for url)";
  const leftTypeCheck: MergeGateFn = () =>
    Promise.resolve({
      status: "passed" as const,
      detail: "cargo check in /x passed",
      output: "",
      checkLeftToCi: left,
    });
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 0, output: "" }),
    { typeCheck: leftTypeCheck },
  );

  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(outcome.checkLeftToCi, left);
});

Deno.test("verifyResolvedTree - a type check with nothing left to CI carries no checkLeftToCi (Issue #4441)", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 0, output: "" }),
  );

  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(outcome.checkLeftToCi, undefined);
});
/** The probe module: the real spawnTask runs inside `verifyResolvedTree`. */
const RESOLUTION_PROBE = `import { verifyResolvedTree } from ${
  JSON.stringify(
    new URL("../lib/milestone_resolution_gate.ts", import.meta.url).href,
  )
};
const passingTypeCheck = () =>
  Promise.resolve({ status: "passed" as const, detail: "type check passed", output: "" });
// \`undefined\` selects the real spawnTask runner, not an injected one.
console.log("OUTCOME " + JSON.stringify(await verifyResolvedTree(Deno.args[0]!, undefined, passingTypeCheck)));
`;

Deno.test("verifyResolvedTree - the repository's own task sees only the allowlisted environment (Issue #4659)", async () => {
  const dir = await tree({ "test:unit": NAMES_PROBE });
  try {
    // The default runner, inside a child process that holds a parent credential.
    const outcome = await runGateInChild(RESOLUTION_PROBE, dir);
    assertEquals(outcome.status, "failed", outcome.detail);
    assertOnlyAllowlistedNames(outcome.output);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - the repository's own task is refused when its manifest is a symbolic link (Issue #4659)", async () => {
  const dir = await tree({ "test:unit": "true" });
  try {
    await Deno.rename(`${dir}/deno.json`, `${dir}/real.json`);
    await Deno.symlink(`${dir}/real.json`, `${dir}/deno.json`);
    const passingTypeCheck = () =>
      Promise.resolve({
        status: "passed" as const,
        detail: "type check passed",
        output: "",
      });
    // `undefined` selects the real spawnTask runner, not an injected one.
    const outcome = await verifyResolvedTree(
      dir,
      undefined,
      passingTypeCheck,
    );
    assertEquals(outcome.status, "failed", outcome.detail);
    assertStringIncludes(outcome.output, "is a symbolic link");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const unavailableTask of ["check:manifests", "test:unit"]) {
  Deno.test(`verifyResolvedTree - account access failure for ${unavailableTask} stays left to CI`, async () => {
    const { outcome } = await gate(
      {
        "check:manifests": "true",
        "test:unit": "true",
      },
      async (task) =>
        task.task === unavailableTask
          ? { code: 1, output: "probe 3", accountUnavailable: "probe 3" }
          : { code: 0, output: "" },
    );
    assertEquals(outcome.status, "passed");
    assertStringIncludes(outcome.suiteLeftToCi ?? "", "probe 3");
    assertStringIncludes(outcome.suiteLeftToCi ?? "", unavailableTask);
  });
}
Deno.test("verifyResolvedTree - script account access failure stays left to CI", async () => {
  const outcome = await gateWithQualityScript({}, async () => ({
    code: 1,
    output: "probe 1",
    accountUnavailable: "probe 1",
  }));
  assertEquals(outcome.status, "passed");
  assertStringIncludes(outcome.suiteLeftToCi ?? "", "probe 1");
  assertStringIncludes(outcome.suiteLeftToCi ?? "", "quality.sh");
});

/**
 * A fake command runner (Issue #4786): records the limit it was handed and
 * answers with the given reply, in the shape the real runner returns.
 */
function recordingTaskRun(
  limits: number[],
  reply: { code: number; stdout: string; stderr: string; timedOut: boolean },
): typeof runRepositoryCommand {
  return (_executable, _args, options) => {
    limits.push(options.timeoutMs);
    return Promise.resolve({
      ok: true as const,
      value: { success: reply.code === 0, ...reply },
    });
  };
}

Deno.test("spawnTask - a task that hits its limit comes back with timedOut set, and one that finishes does not (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-4786-spawn-task-" });
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname = "x"\n');
    const task: ResolutionTask = {
      dir,
      kind: "cargo",
      task: "test",
      args: ["test", "--workspace"],
      timeoutMs: 120_000,
    };

    const limits: number[] = [];
    const timedOut = await spawnTask(
      task,
      recordingTaskRun(limits, {
        code: 0,
        stdout: "",
        stderr: "",
        timedOut: true,
      }),
    );
    assertEquals(limits, [120_000]);
    assertEquals(timedOut.code, 124);
    // verifyResolvedTree leaves a cargo step to CI on this flag alone.
    assertEquals(timedOut.timedOut, true);
    assertStringIncludes(timedOut.output, "timed out after 120000ms");

    const finished = await spawnTask(
      task,
      recordingTaskRun([], {
        code: 101,
        stdout: "",
        stderr: "test result: FAILED",
        timedOut: false,
      }),
    );
    assertEquals(finished, { code: 101, output: "test result: FAILED" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a skipped type check cannot authorise an unverified resolution (Issue #4786)", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 0, output: "" }),
    {
      typeCheck: () =>
        Promise.resolve({
          status: "skipped" as const,
          detail: "cargo check could not reach its crate registry",
          output: "",
          cargoSkipped: true,
          landUnverified: true,
        }),
    },
  );

  assertEquals(outcome.status, "skipped");
  assertEquals(outcome.landUnverified, undefined);
  assertEquals(outcome.cargoSkipped, true);
});

Deno.test("verifyResolvedTree - an ordinary skipped type check carries no landUnverified marker (Issue #4786)", async () => {
  const { outcome } = await gate(
    { "test:unit": "deno test" },
    () => Promise.resolve({ code: 0, output: "" }),
    {
      typeCheck: () =>
        Promise.resolve({
          status: "skipped" as const,
          detail: "no deno.json(c) — the merged tree was not type-checked",
          output: "",
        }),
    },
  );

  assertEquals(outcome.landUnverified, undefined);
});

// ---------------------------------------------------------------------------
// A tree with no Deno or Cargo project, verified by its quality.sh (Issue #5731)
//
// A Node repository has a package.json and a committed quality.sh but no
// deno.json(c) or Cargo.toml. The production type check has nothing to check
// and reports `skipped`; the gate used to return that at once, so such a tree
// could never be verified even though its own quality.sh could verify it.
// These tests do not inject the type check, so the production default decides.
// ---------------------------------------------------------------------------

async function nodeTree(withQualityScript: boolean): Promise<string> {
  const dir = await makeAgentReachableTempDir("issue-5731-gate-");
  await Deno.writeTextFile(
    `${dir}/package.json`,
    '{"name":"web","scripts":{"test":"node scripts/run-jest.js"}}',
  );
  if (withQualityScript) {
    await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
  }
  return dir;
}

type NodeRunnerResult = {
  code: number;
  output: string;
  accountUnavailable?: string;
};

/** Answers by its input: only the repository's own quality.sh passes. */
function qualityScriptRunner(
  dir: string,
  calls: ResolutionTask[],
  quality: NodeRunnerResult = { code: 0, output: "" },
) {
  return (task: ResolutionTask): Promise<NodeRunnerResult> => {
    calls.push(task);
    if (
      task.kind === "script" && task.args[0] === "quality.sh" &&
      task.dir === dir
    ) {
      return Promise.resolve(quality);
    }
    return Promise.resolve({ code: 1, output: "unexpected task" });
  };
}

Deno.test("verifyResolvedTree - a Node tree with a quality.sh is verified by it alone (Issue #5731)", async () => {
  const dir = await nodeTree(true);
  const calls: ResolutionTask[] = [];
  try {
    const outcome = await verifyResolvedTree(
      dir,
      qualityScriptRunner(dir, calls),
    );
    assertEquals(outcome.status, "passed");
    assertEquals(calls.length, 1);
    assertEquals(calls[0]?.kind, "script");
    assertEquals(calls[0]?.args, ["quality.sh"]);
    assertStringIncludes(outcome.detail, "quality.sh");
    assertStringIncludes(outcome.detail, "no Issue #974 type check ran");
    assertEquals(outcome.detail.includes("deno task check"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a failing quality.sh on a Node tree refuses the resolution (Issue #5731)", async () => {
  const dir = await nodeTree(true);
  const calls: ResolutionTask[] = [];
  try {
    const outcome = await verifyResolvedTree(
      dir,
      qualityScriptRunner(dir, calls, {
        code: 1,
        output: "FAIL src/app.test.tsx",
      }),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "quality.sh");
    assertStringIncludes(outcome.output, "FAIL src/app.test.tsx");
    assertEquals(outcome.cause, "tree-check-failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a Node tree with no quality.sh stays skipped (Issue #5731)", async () => {
  const dir = await nodeTree(false);
  const calls: ResolutionTask[] = [];
  try {
    const outcome = await verifyResolvedTree(
      dir,
      qualityScriptRunner(dir, calls),
    );
    assertEquals(outcome.status, "skipped");
    assertEquals(calls.length, 0);
    assertStringIncludes(outcome.detail, "Issue #974");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a quality.sh left to CI on a Node tree is never passed (Issue #5731)", async () => {
  const dir = await nodeTree(true);
  const calls: ResolutionTask[] = [];
  try {
    const outcome = await verifyResolvedTree(
      dir,
      qualityScriptRunner(dir, calls, {
        code: 1,
        output: "",
        accountUnavailable: "gate account unavailable",
      }),
    );
    assertEquals(outcome.status, "skipped");
    assertStringIncludes(outcome.detail, "quality.sh");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - quality.sh does not stand in for a project whose type check was skipped (Issue #5731)", async () => {
  const dir = await tree({ check: "deno check" });
  await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
  const calls: ResolutionTask[] = [];
  try {
    const outcome = await verifyResolvedTree(
      dir,
      qualityScriptRunner(dir, calls),
      () =>
        Promise.resolve({
          status: "skipped" as const,
          detail: "cargo build skipped — left to CI",
          output: "",
          cargoSkipped: true,
        }),
    );
    assertEquals(outcome.status, "skipped");
    assertEquals(calls.length, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
