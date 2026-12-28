/**
 * Issue #5785: the milestone resolution gate runs CI's warm-up step before
 * the unit suite, as the pre-push gate does since Issue #5897.
 *
 * The fake runner keeps a cache per directory. A warm-up task fills it, and
 * the unit suite fails the way a no-network suite does on a cold cache until
 * it is filled. So each passing case has a cold control: the same tree
 * without the warm-up step in CI fails.
 *
 * Uses Australian English throughout.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  readCiUnitTestWarmups,
  type ResolutionTask,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import type { MergeGateFn } from "../lib/milestone_merge_gate.ts";
import { makeAgentReachableTempDir } from "./support/gate_child_env.ts";

const passingTypeCheck: MergeGateFn = () =>
  Promise.resolve({
    status: "passed" as const,
    detail: "deno task check passed",
    output: "",
  });

/** What a unit suite with no network prints on a cold module cache. */
const COLD_CACHE =
  'error: JSR package manifest for "@scope/bundle" failed to load: Requires net access';

/** A host with no route to the module host (Issue #4422's shape). */
const UNREACHABLE_URL = "https://jsr.io/@scope/bundle/meta.json";
const UNREACHABLE_OUTPUT = [
  `Download ${UNREACHABLE_URL}`,
  `error: Import '${UNREACHABLE_URL}' failed`,
  `    0: error sending request for url (${UNREACHABLE_URL}): client error (Connect): unsuccessful tunnel`,
].join("\n");

/** A pull_request workflow that warms in `dir` before the unit suite. */
function workflow(warmIf?: string, dir = ".", jobIf?: string): string {
  const where = dir === "." ? "" : `\n        working-directory: ${dir}`;
  return [
    "on: [push, pull_request]",
    "jobs:",
    "  unit:",
    "    runs-on: ubuntu-latest",
    ...(jobIf === undefined ? [] : [`    if: ${jobIf}`]),
    "    steps:",
    "      - run: deno task warm" + where +
    (warmIf === undefined ? "" : `\n        if: ${warmIf}`),
    "      - run: deno task test:unit" + where,
    "",
  ].join("\n");
}

const TASKS = {
  check: "deno check",
  warm: "deno run -A warm.ts",
  "test:unit": "deno test",
};

/** A tree with a Deno project at `sub` ("." for the top) and an optional CI workflow. */
async function tree(ci: string | null, sub = "."): Promise<string> {
  const dir = await makeAgentReachableTempDir("issue-5785-gate-");
  const project = sub === "." ? dir : `${dir}/${sub}`;
  await Deno.mkdir(project, { recursive: true });
  await Deno.writeTextFile(
    `${project}/deno.json`,
    JSON.stringify({ tasks: TASKS }),
  );
  if (ci !== null) {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.github/workflows/ci.yml`, ci);
  }
  return dir;
}

/** A runner whose unit suite fails on a cold cache; `warm` fills it, or answers `warmAnswer`. */
function coldCache(warmAnswer?: { code: number; output: string }) {
  const warmed = new Set<string>();
  const seen: ResolutionTask[] = [];
  const runner = (task: ResolutionTask) => {
    seen.push(task);
    if (task.task === "warm") {
      if (warmAnswer !== undefined) return Promise.resolve(warmAnswer);
      warmed.add(task.dir);
      return Promise.resolve({ code: 0, output: "" });
    }
    if (task.task === "test:unit" && !warmed.has(task.dir)) {
      return Promise.resolve({ code: 1, output: COLD_CACHE });
    }
    return Promise.resolve({ code: 0, output: "" });
  };
  return { runner, seen };
}

async function verify(
  dir: string,
  runner: (task: ResolutionTask) => Promise<{ code: number; output: string }>,
) {
  try {
    return await verifyResolvedTree(dir, runner, passingTypeCheck);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("verifyResolvedTree - runs CI's warm-up before test:unit, so a cold cache passes (Issue #5785)", async () => {
  const fake = coldCache();
  const outcome = await verify(await tree(workflow()), fake.runner);
  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(fake.seen.map((t) => t.task), ["warm", "test:unit"]);
  assertEquals(fake.seen[0]?.warmup, true);
  assertStringIncludes(
    outcome.detail,
    "CI's warm-up before deno task test:unit",
  );
});

Deno.test("verifyResolvedTree - cold control: with no warm-up in CI the cold unit suite fails (Issue #5785)", async () => {
  const fake = coldCache();
  const outcome = await verify(await tree(null), fake.runner);
  assertEquals(outcome.status, "failed");
  assertEquals(fake.seen.map((t) => t.task), ["test:unit"]);
  assertStringIncludes(outcome.output, "JSR package manifest");
});

Deno.test("verifyResolvedTree - a push-only warm-up is not run for the gate, and the cold suite fails (Issue #5785)", async () => {
  const fake = coldCache();
  const outcome = await verify(
    await tree(workflow("github.event_name == 'push'")),
    fake.runner,
  );
  assertEquals(outcome.status, "failed");
  assertEquals(fake.seen.map((t) => t.task), ["test:unit"]);
});

Deno.test("verifyResolvedTree - a unit-test job that waits on an earlier job still warms the cache (Issue #6250)", async () => {
  const fake = coldCache();
  const outcome = await verify(
    await tree(
      workflow(
        undefined,
        ".",
        "always() && needs.prepare.result != 'failure' && " +
          "needs.prepare.outputs.changed != 'true'",
      ),
    ),
    fake.runner,
  );
  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(fake.seen.map((t) => t.task), ["warm", "test:unit"]);
});

Deno.test("verifyResolvedTree - a nested project gets the warm-up CI runs in its directory (Issue #5785)", async () => {
  const fake = coldCache();
  const outcome = await verify(
    await tree(workflow(undefined, "web"), "web"),
    fake.runner,
  );
  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(fake.seen.map((t) => t.task), ["warm", "test:unit"]);
  assertEquals(fake.seen[0]?.dir.endsWith("/web"), true);
});

Deno.test("verifyResolvedTree - a failing warm-up refuses the resolution and skips the suite (Issue #5785)", async () => {
  const fake = coldCache({ code: 1, output: "error: warm-up broke" });
  const outcome = await verify(await tree(workflow()), fake.runner);
  assertEquals(outcome.status, "failed");
  assertEquals(fake.seen.map((t) => t.task), ["warm"]);
  assertStringIncludes(outcome.detail, "CI's warm-up");
  assertStringIncludes(outcome.detail, "the unit suite was not checked");
  assertStringIncludes(outcome.output, "warm-up broke");
});

Deno.test("verifyResolvedTree - a warm-up with no route to its modules leaves the suite to CI (Issue #5785)", async () => {
  const fake = coldCache({ code: 1, output: UNREACHABLE_OUTPUT });
  const outcome = await verify(await tree(workflow()), fake.runner);
  assertEquals(outcome.status, "passed", outcome.detail);
  assertEquals(fake.seen.map((t) => t.task), ["warm"]);
  assertStringIncludes(
    outcome.suiteLeftToCi ?? "",
    "could not fetch its remote modules",
  );
  assertStringIncludes(outcome.suiteLeftToCi ?? "", "deno task test:unit in");
});

Deno.test("readCiUnitTestWarmups - reads regular workflow files only, and none without the directory (Issue #5785)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-5785-scan-" });
  try {
    assertEquals(await readCiUnitTestWarmups(dir), {
      warmups: {},
      notChecked: [],
    });
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(`${dir}/elsewhere.yml`, workflow());
    await Deno.symlink(
      `${dir}/elsewhere.yml`,
      `${dir}/.github/workflows/linked.yml`,
    );
    await Deno.writeTextFile(`${dir}/.github/workflows/notes.txt`, workflow());
    assertEquals((await readCiUnitTestWarmups(dir)).warmups, {});
    await Deno.writeTextFile(`${dir}/.github/workflows/ci.yaml`, workflow());
    assertEquals((await readCiUnitTestWarmups(dir)).warmups, { ".": ["warm"] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
