// Issue #5939: every deno.lock in a checkout is qualified, nested ones
// included, and the exploited catalogue is only trusted when read in full.
// Real temporary trees, a fake OSV and no network.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assertRejects, assertThrows } from "@std/assert";
import {
  fetchKnownExploitedCves,
  KEV_CATALOGUE_URL,
  parseKevCatalogue,
} from "../lib/advisory_exploitation.ts";
import {
  findDenoInventory,
  readDirEntries,
  runAdvisoryQualifyTree,
} from "../lib/advisory_inventories.ts";
import { advisoryQualifyCommand } from "../commands/advisory_qualify.ts";
import type { WorkerConfig } from "../types.ts";

const GHSA = "GHSA-7p2c-4hm3-jw9x";
const NOW = new Date("2026-12-03T00:00:00.000Z");
const CONFIG = JSON.stringify({ minimumDependencyAge: "P1D" });
const lock = (npm: string[]): string =>
  JSON.stringify({
    version: "5",
    npm: Object.fromEntries(npm.map((k) => [k, {}])),
  });

/** OSV that knows one advisory, in lodash 4.17.20, with no fix. */
const osvFetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/querybatch")) {
    const { queries } = JSON.parse(String(init?.body)) as {
      queries: { package: { name: string } }[];
    };
    return Promise.resolve(Response.json({
      results: queries.map((q) =>
        q.package.name === "lodash" ? { vulns: [{ id: GHSA }] } : {}
      ),
    }));
  }
  if (url.endsWith("/query")) return Promise.resolve(Response.json({}));
  if (url.endsWith(`/vulns/${GHSA}`)) {
    return Promise.resolve(Response.json({
      id: GHSA,
      affected: [{
        package: { ecosystem: "npm", name: "lodash" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
      }],
    }));
  }
  return Promise.reject(new Error(`unexpected URL ${url}`));
}) as typeof fetch;

type Tree = Record<string, string>;

async function write(root: string, tree: Tree): Promise<void> {
  await Deno.mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(tree)) {
    const at = path.lastIndexOf("/");
    if (at > 0) {
      await Deno.mkdir(`${root}/${path.slice(0, at)}`, { recursive: true });
    }
    await Deno.writeTextFile(`${root}/${path}`, text);
  }
}

/** Qualifies `candidate` against `base`; `published` is every version's date. */
async function qualify(
  base: Tree,
  candidate: Tree,
  published = "2020-01-01T00:00:00.000Z",
) {
  const dir = await Deno.makeTempDir({ prefix: "inventories-5939-" });
  try {
    await write(`${dir}/base`, base);
    await write(`${dir}/candidate`, candidate);
    const result = await runAdvisoryQualifyTree({
      baseRoot: `${dir}/base`,
      candidateRoot: `${dir}/candidate`,
      summaryFile: `${dir}/summary.md`,
    }, {
      readDir: readDirEntries,
      readTextFile: (p) => Deno.readTextFile(p),
      appendTextFile: (p, t) => Deno.writeTextFile(p, t, { append: true }),
      osv: {
        fetch: osvFetch,
        fetchTimeData: () =>
          Promise.resolve({ "1.0.0": published, "4.17.20": published }),
        fetchCrateVersions: () => Promise.reject(new Error("not used")),
        now: NOW,
      },
      fetchCrateIndex: () => Promise.reject(new Error("not used")),
    });
    const summary = await Deno.readTextFile(`${dir}/summary.md`).catch(() =>
      ""
    );
    return { ...result, summary };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const ROOT: Tree = { "deno.json": CONFIG, "deno.lock": lock(["a@1.0.0"]) };

Deno.test("a nested lockfile that gains exposure fails though the root is clean (Issue #5939)", async () => {
  const base = {
    ...ROOT,
    "tools/gen/deno.json": CONFIG,
    "tools/gen/deno.lock": lock([]),
  };
  const r = await qualify(base, {
    ...base,
    "tools/gen/deno.lock": lock(["lodash@4.17.20"]),
  });
  assertEquals(r.success, false);
  assertStringIncludes(r.message, "new or increased exposure for npm:lodash");
  assertStringIncludes(r.summary, "(tools/gen/deno.lock)");
  assertStringIncludes(r.summary, "(deno.lock)");
});

Deno.test("exposure every inventory already had on the base passes (Issue #5939)", async () => {
  const tree = {
    ...ROOT,
    "tools/deno.jsonc":
      `{ // held back a day\n "minimumDependencyAge": "P1D" }`,
    "tools/deno.lock": lock(["lodash@4.17.20"]),
  };
  const r = await qualify(tree, tree);
  assertEquals(r.success, true, r.message);
  assertStringIncludes(r.message, "tracked risk (passes, not a clean scan)");
});

Deno.test("a lockfile the base lacks is all new exposure, held to the canonical age not its own (Issue #5939)", async () => {
  const vulnerable = await qualify(ROOT, {
    ...ROOT,
    "new/deno.json": CONFIG,
    "new/deno.lock": lock(["lodash@4.17.20"]),
  });
  assertEquals(vulnerable.success, false);

  // The candidate says no minimum age; the package is one hour old.
  const lax = {
    ...ROOT,
    "new/deno.json": JSON.stringify({ minimumDependencyAge: 0 }),
    "new/deno.lock": lock(["b@1.0.0"]),
  };
  assertEquals(
    (await qualify(ROOT, lax, "2026-12-02T23:00:00.000Z")).success,
    false,
  );
  const old = await qualify(ROOT, lax);
  assertEquals(old.success, true, old.message);
});

Deno.test("a removed lockfile passes and is named; no lockfile at all fails (Issue #5939)", async () => {
  const removed = await qualify(
    { ...ROOT, "tools/deno.lock": lock(["lodash@4.17.20"]) },
    ROOT,
  );
  assertEquals(removed.success, true, removed.message);
  assertStringIncludes(
    removed.message,
    "tools/deno.lock\nremoved by this change",
  );

  const none = await qualify(ROOT, { "deno.json": CONFIG });
  assertEquals(none.success, false);
  assertStringIncludes(none.message, "no deno.lock");
});

Deno.test("the command refuses one root without the other, or a single-lock flag beside them (Issue #5939)", async () => {
  for (
    const args of [
      { "base-root": "base" },
      { "candidate-root": "." },
      { "base-root": "base", "candidate-root": ".", "config": "deno.json" },
    ]
  ) {
    const r = await advisoryQualifyCommand.execute(
      args,
      {} as unknown as WorkerConfig,
    );
    assertEquals(r.success, false);
    assertStringIncludes(r.message!, "--base-root and --candidate-root");
  }
});

Deno.test("VibeCoder's own qualification matrix and tracker cover every deno.lock in the repository (Issue #5939)", async () => {
  const repo = new URL("../../../", import.meta.url).pathname.replace(
    /\/$/,
    "",
  );
  // Only committed files: a local checkout may hold untracked worktrees.
  const out = await new Deno.Command("git", {
    args: ["-C", repo, "ls-files", "--", "*deno.lock"],
  }).output();
  const committed = new TextDecoder().decode(out.stdout).trim().split("\n")
    .filter((p) => p.split("/").at(-1) === "deno.lock").sort();
  const read = (name: string) =>
    Deno.readTextFile(`${repo}/.github/workflows/${name}`);
  const matrix = /inventory: \[([^\]]+)\]/.exec(
    await read("advisory-qualification.yml"),
  )![1]!.split(",").map((d) => `${d.trim()}/deno.lock`).sort();
  const tracked = /--locks (\S+)/.exec(await read("dependency-audit.yml"))![1]!
    .split(",").sort();
  assertEquals(matrix, committed);
  assertEquals(tracked, committed);
});

Deno.test("the inventory skips .git, node_modules and symbolic links (Issue #5939)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "inventories-5939-" });
  try {
    await write(dir, {
      "a/deno.lock": "{}",
      ".git/deno.lock": "{}",
      "node_modules/x/deno.lock": "{}",
    });
    await Deno.symlink(dir, `${dir}/loop`);
    const found = await findDenoInventory(dir, readDirEntries);
    assertEquals(found.locks, ["a/deno.lock"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const kev = (count: number, ...ids: unknown[]) =>
  JSON.stringify({ count, vulnerabilities: ids.map((cveID) => ({ cveID })) });

Deno.test("the exploited catalogue is refused unless complete (Issue #5939)", async () => {
  assertEquals(
    parseKevCatalogue(kev(2, "CVE-2026-1111", "cve-2025-22222")),
    new Set(["CVE-2026-1111", "CVE-2025-22222"]),
  );
  for (
    const bad of [
      "{}",
      "not json",
      kev(0),
      kev(3, "CVE-2026-1111"),
      kev(1, "nonsense"),
      kev(1, 7),
    ]
  ) assertThrows(() => parseKevCatalogue(bad), Error, undefined, bad);

  const asked: string[] = [];
  const answering = (r: Response) =>
    ((url: string | URL | Request) => {
      asked.push(String(url));
      return Promise.resolve(r);
    }) as typeof fetch;
  const set = await fetchKnownExploitedCves(
    answering(new Response(kev(1, "CVE-2026-1111"))),
  );
  assert(set.has("CVE-2026-1111"));
  assertEquals(asked, [KEV_CATALOGUE_URL]);
  await assertRejects(
    () => fetchKnownExploitedCves(answering(new Response("", { status: 404 }))),
    Error,
    "HTTP 404",
  );
});
