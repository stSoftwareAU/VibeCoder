/**
 * Tests for lib/open_pr_workflow_paths.ts (Issue #6567).
 *
 * The row shape is the one `gh pr list --json
 * number,body,author,files,isCrossRepository` returns.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { openFleetPrPaths } from "../lib/open_pr_workflow_paths.ts";

function pr(
  number: number,
  paths: string[],
  { login = "fleet", isCrossRepository = false } = {},
) {
  return {
    author: { id: "U_1", is_bot: false, login, name: "Someone" },
    body: "Summary",
    files: paths.map((path) => ({
      path,
      additions: 1,
      deletions: 0,
      changeType: "MODIFIED",
    })),
    isCrossRepository,
    number,
  };
}

function read(stdout: string, log: string[] = []) {
  const calls: string[][] = [];
  const result = openFleetPrPaths("owner/repo", (args) => {
    calls.push(args);
    return Promise.resolve(stdout);
  }, { fleetAuthors: ["fleet"], log: (m) => log.push(m) });
  return { result, calls };
}

Deno.test("openFleetPrPaths - maps each path to the lowest fleet PR", async () => {
  const { result, calls } = read(JSON.stringify([
    pr(9, ["a.yml", "b.yml"]),
    pr(4, ["a.yml"]),
    pr(1, ["c.yml"], { login: "outsider" }),
    pr(2, ["d.yml"], { isCrossRepository: true }),
  ]));
  assertEquals([...await result].sort(), [["a.yml", 4], ["b.yml", 9]]);
  assertEquals(calls, [[
    "pr",
    "list",
    "--repo",
    "owner/repo",
    "--state",
    "open",
    "--json",
    "number,body,author,files,isCrossRepository",
    "--limit",
    "200",
  ]]);
});

Deno.test("openFleetPrPaths - logs when a fleet PR's file list may be cut short", async () => {
  const log: string[] = [];
  const paths = Array.from({ length: 100 }, (_, i) => `f${i}`);
  await read(JSON.stringify([pr(7, paths)]), log).result;
  assertEquals(log.filter((m) => m.includes("#7")).length, 1);
  assertEquals(log[0]!.includes("may be incomplete"), true);
});

Deno.test("openFleetPrPaths - unreadable output throws with the cause", async () => {
  await assertRejects(() => read("not json").result, Error, "malformed JSON");
  await assertRejects(() => read("{}").result, Error, "array");
  for (const field of ["number", "author", "files"] as const) {
    const row: Record<string, unknown> = pr(1, ["a.yml"]);
    delete row[field];
    await assertRejects(
      () => read(JSON.stringify([row])).result,
      Error,
      "without number, author and files",
    );
  }
  await assertRejects(
    () =>
      openFleetPrPaths(
        "owner/repo",
        () => Promise.reject(new Error("HTTP 502")),
        { fleetAuthors: ["fleet"], log: () => {} },
      ),
    Error,
    "HTTP 502",
  );
});
