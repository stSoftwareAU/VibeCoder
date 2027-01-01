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

/**
 * Answer as `gh pr list` does: closed PRs unless `--state open`, only the
 * `--json` fields asked for, and no more than `--limit` rows.
 */
function fakeGh(open: unknown[], closed: unknown[] = []) {
  return (args: string[]): Promise<string> => {
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    const rows = args.includes("--state") && flag("--state") === "open"
      ? open
      : [...open, ...closed];
    const fields = flag("--json").split(",");
    return Promise.resolve(JSON.stringify(
      rows.slice(0, Number(flag("--limit"))).map((row) =>
        Object.fromEntries(
          Object.entries(row as object).filter(([k]) => fields.includes(k)),
        )
      ),
    ));
  };
}

function run(gh: (args: string[]) => Promise<string>, log: string[] = []) {
  return openFleetPrPaths("owner/repo", gh, {
    fleetAuthors: ["fleet"],
    log: (m) => log.push(m),
  });
}

const read = (stdout: string) => run(() => Promise.resolve(stdout));

Deno.test("openFleetPrPaths - maps each path to the lowest open fleet PR", async () => {
  const result = await run(fakeGh([
    pr(9, ["a.yml", "b.yml"]),
    pr(4, ["a.yml"]),
    pr(1, ["c.yml"], { login: "outsider" }),
    pr(2, ["d.yml"], { isCrossRepository: true }),
  ], [pr(3, ["b.yml", "closed.yml"])]));
  assertEquals([...result].sort(), [["a.yml", 4], ["b.yml", 9]]);
});

Deno.test("openFleetPrPaths - logs when a fleet PR's file list may be cut short", async () => {
  const log: string[] = [];
  const paths = Array.from({ length: 100 }, (_, i) => `f${i}`);
  await run(fakeGh([pr(7, paths)]), log);
  assertEquals(log.filter((m) => m.includes("#7")).length, 1);
  assertEquals(log[0]!.includes("may be incomplete"), true);
});

Deno.test("openFleetPrPaths - unreadable output throws with the cause", async () => {
  await assertRejects(() => read("not json"), Error, "malformed JSON");
  await assertRejects(() => read("{}"), Error, "array");
  for (
    const field of ["number", "author", "files", "isCrossRepository"] as const
  ) {
    const row: Record<string, unknown> = pr(1, ["a.yml"]);
    delete row[field];
    await assertRejects(
      () => read(JSON.stringify([row])),
      Error,
      "without number, author, files and isCrossRepository",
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

Deno.test("openFleetPrPaths - a full list may be incomplete: it throws", async () => {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, i) => pr(i + 1, [`f${i}`]));
  await assertRejects(
    () => run(fakeGh(rows(1001))),
    Error,
    "1000 or more open pull requests, so the list may be incomplete",
  );
  assertEquals((await run(fakeGh(rows(999)))).size, 999);
});
