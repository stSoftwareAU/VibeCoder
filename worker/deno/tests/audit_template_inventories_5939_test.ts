// Issue #5939: the fleet audit templates cover nested lockfiles, compare with
// the exact base of the merge candidate, read structured Java reports, keep a
// public repository's exposure out of its issues and escalate exploitation.
// The real rendered steps run under bash with fake scanners; bash, git and jq
// must be on PATH, as CI provides.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import {
  EXPLOITED_COMMENT,
  recordsExploitation,
  TRACKING_LINES,
} from "../lib/advisory_lifecycle.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import {
  FAKE_DATE,
  SERVE_KEV,
  TrackHarness,
  withHarness,
} from "./support/track_harness.ts";

const fixture = (path: string): string =>
  Deno.readTextFileSync(new URL(`./fixtures/${path}`, import.meta.url));

// deno-lint-ignore no-explicit-any
type Step = Record<string, any>;

function steps(id: string, job: string): Step[] {
  const spec = WORKFLOW_SPECS.find((s) => s.id === id)!;
  // deno-lint-ignore no-explicit-any
  return (parse(spec.template) as any).jobs[job].steps;
}

function script(id: string, job: string, name: string): string {
  const step = steps(id, job).find((s) => s.name === name);
  assert(step, `${id} has no "${name}" step`);
  return step.run;
}

type Tree = Record<string, string>;

async function writeTree(root: string, tree: Tree): Promise<void> {
  for (const [path, text] of Object.entries(tree)) {
    const file = `${root}/${path}`;
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(file, text);
  }
}

/** Runs a script in a tree of files, with fake tools on PATH. */
async function runIn(
  tree: Tree,
  text: string,
  tools: Record<string, string> = {},
  event = "pull_request",
) {
  const tmp = await Deno.makeTempDir({ prefix: "audit-5939-" });
  try {
    await Deno.mkdir(`${tmp}/bin`);
    await Deno.mkdir(`${tmp}/work`);
    await writeTree(`${tmp}/work`, tree);
    for (const [name, body] of Object.entries(tools)) {
      await writeExecutableScript(`${tmp}/bin/${name}`, body);
    }
    const out = await new Deno.Command("bash", {
      args: ["-c", text],
      cwd: `${tmp}/work`,
      stdin: "null",
      env: {
        EVENT_NAME: event,
        GITHUB_STEP_SUMMARY: `${tmp}/summary.md`,
        PATH: `${tmp}/bin:${Deno.env.get("PATH")}`,
      },
    }).output();
    const decode = (b: Uint8Array) => new TextDecoder().decode(b);
    return {
      code: out.code,
      text: decode(out.stdout) + decode(out.stderr),
      summary: await Deno.readTextFile(`${tmp}/summary.md`).catch(() => ""),
    };
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

// --- The exact base --------------------------------------------------------

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    cwd,
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

const BASE_STEP = "Check out the base";
const AUDIT_JOBS = [
  ["cargo-audit", "audit"],
  ["npm-audit", "audit"],
  ["java-dependency-check", "dependency-check"],
] as const;

Deno.test("Issue #5939: every audit compares with the base the merge candidate was built on, and refuses a candidate that is not a merge", async () => {
  const own = parse(Deno.readTextFileSync(
    new URL(
      "../../../.github/workflows/advisory-qualification.yml",
      import.meta.url,
    ),
    // deno-lint-ignore no-explicit-any
  )) as any;
  const ownSteps = own.jobs["advisory-qualification"].steps as Step[];
  const scripts = new Set(
    AUDIT_JOBS.map(([id, job]) => script(id, job, BASE_STEP)),
  );
  scripts.add(ownSteps.find((s) => s.name === "Checkout base")!.run);
  for (
    const list of [ownSteps, ...AUDIT_JOBS.map(([id, job]) => steps(id, job))]
  ) {
    // The merge's parents are fetched, and no credential is left on disk.
    assertEquals(list[0]!.with, {
      "persist-credentials": false,
      "fetch-depth": 2,
    });
  }

  const tmp = await Deno.makeTempDir({ prefix: "base-5939-" });
  try {
    const repo = `${tmp}/repo`;
    await Deno.mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    const commit = async (name: string) => {
      await Deno.writeTextFile(`${repo}/${name}`, name);
      await git(repo, "add", name);
      await git(repo, "commit", "-q", "-m", name);
    };
    await commit("first");
    await git(repo, "checkout", "-q", "-b", "pr");
    await commit("pr");
    await git(repo, "checkout", "-q", "main");
    // The base moved on after the pull request was opened.
    await commit("second");
    await git(repo, "merge", "-q", "--no-ff", "-m", "merge", "pr");
    let n = 0;
    for (const text of scripts) {
      const clone = async (ref: string) => {
        const dir = `${tmp}/clone${++n}`;
        await git(
          tmp,
          "clone",
          "-q",
          "--depth",
          "2",
          "--branch",
          ref,
          `file://${repo}`,
          dir,
        );
        const out = await new Deno.Command("bash", {
          args: ["-c", text],
          cwd: dir,
        }).output();
        return { dir, code: out.code };
      };
      const merged = await clone("main");
      assertEquals(merged.code, 0);
      const files = [...Deno.readDirSync(`${merged.dir}/base`)]
        .map((e) => e.name).filter((f) => f !== ".git").sort();
      assertEquals(files, ["first", "second"]);
      assertEquals((await clone("pr")).code, 1);
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// --- Nested lockfiles on a pull request ------------------------------------

/** Prints `<lockfile>.json` and exits 1 when it lists a finding, else 0. */
const FAKE_CARGO = `#!/usr/bin/env bash
[ "$1" = audit ] || exit 99
while [ $# -gt 0 ]; do [ "$1" != --file ] || lock="$2"; shift; done
lock="\${lock:-Cargo.lock}"
[ -f "$lock.json" ] || { echo "cannot load $lock" >&2; exit 2; }
cat "$lock.json"
[ "$(jq '.vulnerabilities.list | length' "$lock.json")" = 0 ] || exit 1
`;
const CARGO = script("cargo-audit", "audit", "Audit dependencies");
const CARGO_LOCK = `version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "smallvec",
]

[[package]]
name = "smallvec"
version = "1.6.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
const cargoClean = (dir: string): Tree => ({
  [`${dir}Cargo.lock`]: CARGO_LOCK,
  [`${dir}Cargo.lock.json`]: fixture("cargo_audit/clean.json"),
});
const cargoVulnerable = (dir: string): Tree => ({
  [`${dir}Cargo.lock`]: CARGO_LOCK,
  [`${dir}Cargo.lock.json`]: fixture("cargo_audit/vulnerable_smallvec.json"),
});

Deno.test("Issue #5939: a nested Cargo.lock is qualified against its own base", async () => {
  const tools = { cargo: FAKE_CARGO };
  const KEY = "RUSTSEC-2021-0003 smallvec@1.6.0 via app -> smallvec@1.6.0";
  const added = await runIn(
    {
      ...cargoClean(""),
      ...cargoVulnerable("tools/gen/"),
      ...cargoClean("base/"),
      ...cargoClean("base/tools/gen/"),
    },
    CARGO,
    tools,
  );
  assertEquals(added.code, 1, added.text);
  assertStringIncludes(added.summary, `- ${KEY} in tools/gen/Cargo.lock\n`);

  // The same advisory at the root does not cover the nested lockfile.
  const elsewhere = await runIn(
    {
      ...cargoVulnerable(""),
      ...cargoVulnerable("tools/gen/"),
      ...cargoVulnerable("base/"),
    },
    CARGO,
    tools,
  );
  assertEquals(elsewhere.code, 1, elsewhere.text);

  const unchanged = await runIn(
    {
      ...cargoClean(""),
      ...cargoVulnerable("tools/gen/"),
      ...cargoClean("base/"),
      ...cargoVulnerable("base/tools/gen/"),
    },
    CARGO,
    tools,
  );
  assertEquals(unchanged.code, 0, unchanged.text);
  assertStringIncludes(unchanged.summary, "existing exposure");
});

Deno.test("Issue #5939: an unscannable nested Cargo.lock fails, and a scheduled run reports a nested advisory", async () => {
  const tools = { cargo: FAKE_CARGO };
  const broken = await runIn(
    {
      ...cargoClean(""),
      ...cargoClean("base/"),
      "tools/Cargo.lock": CARGO_LOCK,
    },
    CARGO,
    tools,
  );
  assertEquals(broken.code, 1);
  assertStringIncludes(broken.text, "could not scan tools/Cargo.lock (exit 2)");

  const nested = { ...cargoClean(""), ...cargoVulnerable("tools/") };
  assertEquals((await runIn(nested, CARGO, tools, "schedule")).code, 1);
  assertEquals(
    (await runIn(
      { ...cargoClean(""), ...cargoClean("tools/") },
      CARGO,
      tools,
      "schedule",
    )).code,
    0,
  );
});

/** Prints the directory's audit.json, as `npm audit --json` would. */
const FAKE_NPM = `#!/usr/bin/env bash
[ "$1" = audit ] && [ -f package-lock.json ] || exit 2
cat audit.json
[ "$(jq '.vulnerabilities | length' audit.json)" = 0 ] || exit 1
`;
const NPM = script("npm-audit", "audit", "Audit dependencies");
const npmProject = (dir: string, name: "clean" | "minimist"): Tree => ({
  [`${dir}package.json`]: "{}",
  [`${dir}package-lock.json`]: fixture(`npm_audit/${name}.package-lock.json`),
  [`${dir}audit.json`]: fixture(`npm_audit/${name}.audit.json`),
});

Deno.test("Issue #5939: a nested package-lock.json is qualified, and node_modules is not an inventory", async () => {
  const tools = { npm: FAKE_NPM };
  const base = {
    ...npmProject("base/", "clean"),
    ...npmProject("base/web/", "clean"),
  };
  const added = await runIn(
    { ...npmProject("", "clean"), ...npmProject("web/", "minimist"), ...base },
    NPM,
    tools,
  );
  assertEquals(added.code, 1, added.text);
  assertStringIncludes(added.summary, "GHSA-xvch-5gv4-984h minimist@1.2.5");
  assertStringIncludes(added.summary, " in web/package-lock.json\n");

  const installed = await runIn(
    {
      ...npmProject("", "clean"),
      ...npmProject("node_modules/dep/", "minimist"),
      ...base,
    },
    NPM,
    tools,
  );
  assertEquals(installed.code, 0, installed.text);
});

// --- Tracking ---------------------------------------------------------------

const TRACK_CURL = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
url="\${@: -1}"
${SERVE_KEV}
exit 22
`;
/** smallvec with no published fix, so nothing else needs looking up. */
const NO_FIX = (() => {
  const audit = JSON.parse(fixture("cargo_audit/vulnerable_smallvec.json"));
  audit.vulnerabilities.list[0].versions.patched = [];
  return JSON.stringify(audit);
})();

function withCargoTracker(
  fn: (
    env: TrackHarness,
    run: (tree: Tree) => Promise<number>,
  ) => Promise<void>,
): Promise<void> {
  return withHarness(async () => {
    const env = await TrackHarness.create({
      prefix: "track-5939-",
      script: script("cargo-audit", "track", "Track advisories"),
      tools: { cargo: FAKE_CARGO, curl: TRACK_CURL, date: FAKE_DATE },
    });
    await env.scanDay("2026-12-01");
    return env;
  }, (env) => fn(env, async (tree) => (await env.runStep({}, tree)).code));
}

const nestedNoFix: Tree = {
  ...cargoClean(""),
  "tools/Cargo.lock": CARGO_LOCK,
  "tools/Cargo.lock.json": NO_FIX,
};
const CVE = "CVE-2021-25900";

Deno.test("Issue #5939: an advisory only a nested lockfile has is tracked, and one in two lockfiles is one issue", async () => {
  await withCargoTracker(async (env, run) => {
    assertEquals(await run(nestedNoFix), 0);
    const [issue] = await env.issues();
    assertStringIncludes(
      issue!.body,
      "\n- Exposure: 1.6.0 in tools/Cargo.lock\n",
    );
    assertStringIncludes(issue!.body, `\n${TRACKING_LINES.handlingInternal}\n`);
    assertStringIncludes(issue!.body, `\n${TRACKING_LINES.notExploited}\n`);

    assertEquals(
      await run({ ...nestedNoFix, "Cargo.lock.json": NO_FIX }),
      0,
    );
    const issues = await env.issues();
    assertEquals(issues.length, 1);
    assertStringIncludes(
      issues[0]!.body,
      "- Exposure: 1.6.0 in Cargo.lock, 1.6.0 in tools/Cargo.lock\n",
    );
  });
});

Deno.test("Issue #5939: a public repository's tracking issue withholds how it is exposed", async () => {
  await withCargoTracker(async (env, run) => {
    await env.visibility("PUBLIC");
    assertEquals(await run(nestedNoFix), 0);
    const [issue] = await env.issues();
    assertEquals(issue!.body.includes("tools/"), false);
    assertStringIncludes(issue!.body, `\n${TRACKING_LINES.exposureWithheld}\n`);
    assertStringIncludes(issue!.body, `\n${TRACKING_LINES.handlingPublic}\n`);
  });
  await withCargoTracker(async (env, run) => {
    await env.visibility("");
    assertEquals(await run(nestedNoFix), 1);
    assertEquals(await env.issues(), []);
  });
});

Deno.test("Issue #5939: exploitation escalates the same issue once, and an unreadable catalogue changes nothing", async () => {
  await withCargoTracker(async (env, run) => {
    assertEquals(await run(nestedNoFix), 0);
    const before = await env.issues();
    await env.exploited(null);
    assertEquals(await run(nestedNoFix), 1);
    assertEquals(await env.issues(), before);

    await env.exploited([CVE]);
    assertEquals(await run(nestedNoFix), 0);
    assertEquals(await run(nestedNoFix), 0);
    const issues = await env.issues();
    assertEquals(issues.length, 1);
    assertEquals(issues[0]!.comments, [EXPLOITED_COMMENT]);
    // The template's line is the one VibeCoder's own tracker looks for.
    assert(recordsExploitation(issues[0]!.body), issues[0]!.body);
    assertStringIncludes(issues[0]!.body, `\n${TRACKING_LINES.escalation}`);
    assertStringIncludes(issues[0]!.body, 'state="deferred"');
  });
});

// --- Java -------------------------------------------------------------------

const JAVA = script(
  "java-dependency-check",
  "dependency-check",
  "Compare the reports",
);
/** A Dependency-Check report, shaped as its jsonReport.vsl template writes. */
const javaReport = (
  findings: Record<string, string[]>,
  extra: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    reportSchema: "1.1",
    scanInfo: { engineVersion: "12.1.9", dataSource: [], ...extra },
    dependencies: Object.entries(findings).map(([id, names]) => ({
      isVirtual: false,
      fileName: `${id.split("/").at(-1)!.replace("@", "-")}.jar`,
      packages: [{ id, confidence: "HIGH" }],
      ...(names.length > 0
        ? { vulnerabilities: names.map((name) => ({ source: "NVD", name })) }
        : {}),
    })),
  });
const IO = "pkg:maven/commons-io/commons-io@2.6";
const reports = (candidate: string, base?: string): Tree => ({
  "reports/candidate/dependency-check-report.json": candidate,
  ...(base === undefined
    ? {}
    : { "reports/base/dependency-check-report.json": base }),
});

Deno.test("Issue #5939: the Java check fails on new findings only", async () => {
  const had = javaReport({ [IO]: ["CVE-2021-29425"] });
  const same = await runIn(reports(had, had), JAVA);
  assertEquals(same.code, 0, same.text);
  assertStringIncludes(same.summary, `- CVE-2021-29425 ${IO}\n`);

  const more = await runIn(
    reports(javaReport({ [IO]: ["CVE-2021-29425", "CVE-2024-47554"] }), had),
    JAVA,
  );
  assertEquals(more.code, 1);
  assertStringIncludes(
    more.summary,
    `New or changed exposure in this pull request:\n- CVE-2024-47554 ${IO}\n`,
  );

  assertEquals((await runIn(reports(had), JAVA, {}, "schedule")).code, 1);
  assertEquals(
    (await runIn(reports(javaReport({ [IO]: [] })), JAVA, {}, "schedule")).code,
    0,
  );
});

Deno.test("Issue #5939: a Java scan that is missing, malformed, partial or covers nothing fails", async () => {
  const clean = javaReport({ [IO]: [] });
  assertEquals((await runIn(reports(clean, clean), JAVA)).code, 0);
  const bad = [
    "",
    "{",
    "{}",
    javaReport({}),
    javaReport({ [IO]: [] }, {
      analysisExceptions: [{ exception: { message: "feed unavailable" } }],
    }),
  ];
  for (const report of bad) {
    assertEquals((await runIn(reports(report, clean), JAVA)).code, 1, report);
    assertEquals((await runIn(reports(clean, report), JAVA)).code, 1, report);
  }
  assertEquals((await runIn(reports(clean), JAVA)).code, 1);
});

Deno.test("Issue #5939: the Java candidate is scanned before the base is checked out inside it", () => {
  const list = steps("java-dependency-check", "dependency-check");
  const at = (test: (s: Step) => boolean) => list.findIndex(test);
  const candidate = at((s) => s.with?.out === "reports/candidate");
  const base = at((s) => s.name === BASE_STEP);
  assert(candidate !== -1 && candidate < base);
  assert(base < at((s) => s.with?.out === "reports/base"));
  for (const s of list.filter((s) => s.with?.out)) {
    assertEquals(s.with.format, "JSON");
  }
});
