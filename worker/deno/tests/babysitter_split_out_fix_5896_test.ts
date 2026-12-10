/**
 * `fix()` takes the agent's split-out file out of the clone before the commit
 * and hands its requests to the finish (Issue #5896).
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { SPLIT_OUT_REQUESTS_FILE } from "../lib/babysitter_split_out.ts";
import { basePr, harness } from "./support/babysitter_harness.ts";

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

const FINDING =
  "**`quality.sh:20`**: The native check has not run.\n\n**Fix:** Run it.\n\nSummary.";

/** A review repair whose agent leaves `splitOut` in the clone. */
async function reviewRepair(splitOut: string) {
  const stateDir = await Deno.makeTempDir();
  try {
    const h = harness(stateDir);
    h.state.pr = basePr({
      reviewDecision: "CHANGES_REQUESTED",
      statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
    });
    h.state.reviewBody = FINDING;
    h.state.changes = true;
    h.state.agents.push({ splitOut });
    const present: boolean[] = [];
    const filed: { title: string; body: string }[][] = [];
    const warnings: string[] = [];
    h.deps.commit = (dir: string) => {
      h.state.committed = true;
      return exists(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`).then((there) => {
        present.push(there);
      });
    };
    h.deps.fileSplitOuts = (_repo, _pr, requests) => {
      filed.push([...requests]);
      return Promise.resolve([{ title: requests[0]!.title, issue: 4321 }]);
    };
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await h.attempt();
    } finally {
      console.warn = warn;
    }
    return { present, filed, warnings, pushed: h.state.pushed };
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
}

Deno.test("fix passes a valid split-out file to the finish and never commits it (Issue #5896)", async () => {
  const r = await reviewRepair(
    JSON.stringify([{ title: "Tidy the thing", body: "Found on the way." }]),
  );
  assertEquals(r.present, [false]);
  assertEquals(r.filed, [[{
    title: "Tidy the thing",
    body: "Found on the way.",
  }]]);
  assertEquals(r.pushed, 1);
});

Deno.test("fix never commits an oversized split-out file, and the repair carries on (Issue #5896)", async () => {
  const oversized = JSON.stringify([{
    title: "Big",
    body: "\n".repeat(70 * 1024),
  }]);
  const r = await reviewRepair(oversized);
  assertEquals(r.present, [false]);
  assertEquals(r.filed, []);
  assertEquals(r.pushed, 1);
  assertStringIncludes(r.warnings.join("\n"), "split-out requests ignored");
});
