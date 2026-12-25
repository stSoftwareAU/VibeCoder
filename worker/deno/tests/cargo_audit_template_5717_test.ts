// Issue #5717: the fleet cargo-audit template passes unchanged advisory
// exposure as existing exposure and fails new exposure (a new advisory, crate
// version, dependent or dependency path to an affected crate) or an unreadable scan.
// The tests need bash and jq on PATH, as CI provides. They run the real rendered "Audit dependencies" step under bash
// with a fake `cargo` that mirrors the observed cargo-audit 0.22.2 contract.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  recheckFor,
  renderTrackingIssueBody,
} from "../lib/advisory_lifecycle.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import type { Issue } from "./support/fake_gh_issues.ts";
import {
  FAKE_DATE,
  SERVE_KEV,
  TrackHarness,
  withHarness,
} from "./support/track_harness.ts";
import { parseCargoLockInventory } from "../lib/cargo_lock_inventory.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const FIXTURES = new URL("./fixtures/cargo_audit/", import.meta.url);
const VULNERABLE = Deno.readTextFileSync(
  new URL("vulnerable_smallvec.json", FIXTURES),
);
const CLEAN = Deno.readTextFileSync(new URL("clean.json", FIXTURES));

// deno-lint-ignore no-explicit-any
type Step = Record<string, any>;

function auditSteps(): Step[] {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "cargo-audit")!;
  // deno-lint-ignore no-explicit-any
  const doc = parse(spec.template) as any;
  return doc.jobs.audit.steps as Step[];
}

function auditScript(): string {
  const step = auditSteps().find((s) => s.name === "Audit dependencies");
  assert(step, "Audit dependencies step must exist");
  return step.run as string;
}

const FAKE_CARGO = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
if [ "\${2:-}" = "--json" ] && [ "\${3:-}" = "--file" ]; then
  lock="$4"
  if [ ! -e "$lock" ]; then
    echo "error: not found: Couldn't load $lock" >&2
    exit 2
  fi
  if [ -f "$lock.json" ]; then cat "$lock.json"; fi
  exit "$(cat "$lock.exit")"
fi
exit "$(cat "$dir/schedule.exit")"
`;

interface Lock {
  json?: string;
  exit: number;
  /** Cargo.lock contents; defaults to {@link APP_LOCK}. */
  lock?: string;
}

const REG = "registry+https://github.com/rust-lang/crates.io-index";

/**
 * A `[[package]]` entry; `registry` true adds the default crates.io `source`
 * line, and a string adds that source.
 */
const pkg = (
  name: string,
  version: string,
  deps: string[] = [],
  registry: boolean | string = false,
) =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\n` +
  (registry === false
    ? ""
    : `source = "${registry === true ? REG : registry}"\n`) +
  (deps.length
    ? `dependencies = [\n${deps.map((d) => ` "${d}",\n`).join("")}]\n`
    : "") +
  "\n";

/** `app` depends on both affected crates directly. */
const APP_LOCK = "version = 4\n\n" +
  pkg("app", "0.1.0", ["demo-crate", "smallvec"]) +
  pkg("demo-crate", "0.1.0", [], true) + pkg("smallvec", "1.6.0", [], true);

/** As {@link APP_LOCK}, plus a new crate that also reaches smallvec 1.6.0. */
const NEW_DEPENDENT_LOCK = "version = 4\n\n" +
  pkg("app", "0.1.0", ["demo-crate", "newdep", "smallvec"]) +
  pkg("demo-crate", "0.1.0", [], true) +
  pkg("newdep", "0.2.0", [
    "smallvec 1.6.0 (registry+https://github.com/rust-lang/crates.io-index)",
  ], true) +
  pkg("smallvec", "1.6.0", [], true);
interface Scenario {
  event?: string;
  candidate?: Lock | null;
  base?: Lock | null;
  scheduleExit?: number;
}
interface Result {
  code: number;
  stdout: string;
  stderr: string;
  summary: string;
}

async function writeLock(dir: string, lock: Lock | null | undefined) {
  if (!lock) return;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/Cargo.lock`, lock.lock ?? APP_LOCK);
  if (lock.json !== undefined) {
    await Deno.writeTextFile(`${dir}/Cargo.lock.json`, lock.json);
  }
  await Deno.writeTextFile(`${dir}/Cargo.lock.exit`, String(lock.exit));
}

async function run(s: Scenario): Promise<Result> {
  const tmp = await Deno.makeTempDir({ prefix: "cargo-audit-5717-" });
  try {
    const work = `${tmp}/work`;
    await Deno.mkdir(`${tmp}/bin`);
    await writeExecutableScript(`${tmp}/bin/cargo`, FAKE_CARGO);
    await Deno.writeTextFile(
      `${tmp}/schedule.exit`,
      String(s.scheduleExit ?? 0),
    );
    await Deno.mkdir(work);
    await writeLock(work, s.candidate);
    if (!s.candidate) {
      // What real `cargo audit` needs to generate a lockfile.
      await Deno.writeTextFile(
        `${work}/Cargo.toml`,
        '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      );
    }
    await writeLock(`${work}/base`, s.base);
    const out = await new Deno.Command("bash", {
      args: ["-c", auditScript()],
      cwd: work,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: {
        EVENT_NAME: s.event ?? "pull_request",
        GITHUB_STEP_SUMMARY: `${tmp}/summary.md`,
        PATH: `${tmp}/bin:${Deno.env.get("PATH") ?? ""}`,
      },
    }).output();
    const read = async (p: string) => {
      try {
        return await Deno.readTextFile(p);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return "";
        throw error;
      }
    };
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
      summary: await read(`${tmp}/summary.md`),
    };
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

const vulnerable: Lock = { json: VULNERABLE, exit: 1 };
const clean: Lock = { json: CLEAN, exit: 0 };

function withExtraAdvisory(): Lock {
  const obj = JSON.parse(VULNERABLE);
  const extra = structuredClone(obj.vulnerabilities.list[0]);
  extra.advisory.id = "RUSTSEC-2099-0001";
  extra.package.name = "demo-crate";
  extra.package.version = "0.1.0";
  obj.vulnerabilities.list.push(extra);
  obj.vulnerabilities.count = 2;
  return { json: JSON.stringify(obj), exit: 1 };
}

const UNCHANGED =
  "Advisory already on the base branch at the same crate version and dependency path (existing exposure, not a clean scan):";
const NEW = "New or changed exposure";
const SMALLVEC = "RUSTSEC-2021-0003 smallvec@1.6.0";

Deno.test({
  name:
    "Issue #5717: unchanged exposure on the base passes as existing exposure",
  fn: async () => {
    const r = await run({ candidate: vulnerable, base: vulnerable });
    assertEquals(r.code, 0, r.stderr);
    assertStringIncludes(r.summary, UNCHANGED);
    assertStringIncludes(r.summary, `- ${SMALLVEC}`);
    assert(!r.summary.includes(NEW));
  },
});

Deno.test({
  name: "Issue #5717: exposure the clean base lacks fails the pull request",
  fn: async () => {
    const r = await run({ candidate: vulnerable, base: clean });
    assertEquals(r.code, 1);
    assertStringIncludes(r.stdout, SMALLVEC);
    assertStringIncludes(r.stdout + r.stderr, "::error::");
    assertStringIncludes(
      r.summary,
      `${NEW} in this pull request:\n- ${SMALLVEC}`,
    );
    assert(!r.summary.includes(UNCHANGED));
  },
});

Deno.test({
  name: "Issue #5717: increased exposure fails and names only the new advisory",
  fn: async () => {
    const r = await run({ candidate: withExtraAdvisory(), base: vulnerable });
    assertEquals(r.code, 1);
    const afterError = r.stdout.slice(r.stdout.indexOf("::error::"));
    assertStringIncludes(afterError, "RUSTSEC-2099-0001 demo-crate@0.1.0");
    assert(!afterError.includes("smallvec"), afterError);
    assertStringIncludes(r.summary, `${UNCHANGED}`);
    assertStringIncludes(r.summary, `- ${SMALLVEC}`);
    assertStringIncludes(r.summary, "- RUSTSEC-2099-0001 demo-crate@0.1.0");
  },
});

Deno.test({
  name: "Issue #5717: a pull request adding the lockfile is judged in full",
  fn: async () => {
    const r = await run({ candidate: vulnerable, base: null });
    assertEquals(r.code, 1);
    assertStringIncludes(r.stdout, SMALLVEC);
    assertStringIncludes(r.summary, NEW);
  },
});

Deno.test({
  name: "Issue #5717: a candidate scan error fails closed",
  fn: async () => {
    const r = await run({ candidate: { exit: 2 }, base: vulnerable });
    assertEquals(r.code, 1);
    assertStringIncludes(r.stderr, "could not scan Cargo.lock (exit 2)");
  },
});

Deno.test({
  name: "Issue #5717: a base scan error fails closed",
  fn: async () => {
    const r = await run({ candidate: clean, base: { exit: 2 } });
    assertEquals(r.code, 1);
    assertStringIncludes(r.stderr, "could not scan base/Cargo.lock (exit 2)");
  },
});

Deno.test({
  name: "Issue #5717: an unreadable or inconsistent result fails closed",
  fn: async () => {
    const empty = await run({
      candidate: { json: "{}", exit: 1 },
      base: clean,
    });
    assertEquals(empty.code, 1);
    assertStringIncludes(
      empty.stderr,
      "gave no readable result for Cargo.lock",
    );
    const inconsistent = await run({
      candidate: { json: CLEAN, exit: 1 },
      base: clean,
    });
    assertEquals(inconsistent.code, 1);
    assertStringIncludes(
      inconsistent.stderr,
      "gave no readable result for Cargo.lock (exit 1)",
    );
    const noVersion = JSON.parse(VULNERABLE);
    delete noVersion.vulnerabilities.list[0].package.version;
    const partial = await run({
      candidate: { json: JSON.stringify(noVersion), exit: 1 },
      base: clean,
    });
    assertEquals(partial.code, 1);
    assertStringIncludes(
      partial.stderr,
      "gave no readable result for Cargo.lock (exit 1)",
    );
    const control = await run({ candidate: clean, base: clean });
    assertEquals(control.code, 0, control.stderr);
  },
});

Deno.test({
  name: "Issue #5717: remediating the base exposure passes",
  fn: async () => {
    const r = await run({ candidate: clean, base: vulnerable });
    assertEquals(r.code, 0, r.stderr);
    assert(!r.summary.includes(NEW));
    assertStringIncludes(r.summary, "No advisories in Cargo.lock.");
  },
});

Deno.test({
  name: "Issue #5717: a clean base and candidate pass with a clean summary",
  fn: async () => {
    const r = await run({ candidate: clean, base: clean });
    assertEquals(r.code, 0, r.stderr);
    assertStringIncludes(r.summary, "No advisories in Cargo.lock.");
    assert(!r.summary.includes(UNCHANGED));
  },
});

Deno.test({
  name: "Issue #5717: a scheduled run reports every advisory via plain audit",
  fn: async () => {
    // The pull-request path would pass this case, so exit 1 proves the
    // scheduled run took the plain path.
    const failing = await run({
      event: "schedule",
      candidate: vulnerable,
      base: vulnerable,
      scheduleExit: 1,
    });
    assertEquals(failing.code, 1);
    const passing = await run({
      event: "schedule",
      candidate: clean,
      scheduleExit: 0,
    });
    assertEquals(passing.code, 0, passing.stderr);
  },
});

Deno.test({
  name: "Issue #5717: a repository with no Cargo.lock keeps plain audit",
  fn: async () => {
    const failing = await run({
      candidate: null,
      base: vulnerable,
      scheduleExit: 1,
    });
    assertEquals(failing.code, 1);
    const passing = await run({
      candidate: null,
      base: vulnerable,
      scheduleExit: 0,
    });
    assertEquals(passing.code, 0, passing.stderr);
  },
});

Deno.test({
  name:
    "Issue #5717: a new dependent of an affected crate fails as increased exposure",
  fn: async () => {
    const r = await run({
      candidate: { ...vulnerable, lock: NEW_DEPENDENT_LOCK },
      base: vulnerable,
    });
    assertEquals(r.code, 1);
    const afterError = r.stdout.slice(r.stdout.indexOf("::error::"));
    assertStringIncludes(
      afterError,
      `${SMALLVEC} via newdep@0.2.0 -> smallvec@1.6.0`,
    );
    assertStringIncludes(afterError, `${SMALLVEC} via app -> newdep@0.2.0`);
    assert(!afterError.includes("via app -> smallvec"), afterError);
    assertStringIncludes(r.summary, `- ${SMALLVEC} via app -> smallvec@1.6.0`);
  },
});

Deno.test({
  name: "Issue #5717: bumping the repository's own crate version passes",
  fn: async () => {
    const r = await run({
      candidate: { ...vulnerable, lock: APP_LOCK.replace("0.1.0", "0.2.0") },
      base: vulnerable,
    });
    assertEquals(r.code, 0, r.stderr);
    assert(!r.summary.includes(NEW));
    assertStringIncludes(
      r.summary,
      `- ${SMALLVEC} via app -> smallvec@1.6.0\n`,
    );
  },
});

Deno.test({
  name: "Issue #5717: dropping a dependent of an affected crate passes",
  fn: async () => {
    const r = await run({
      candidate: vulnerable,
      base: { ...vulnerable, lock: NEW_DEPENDENT_LOCK },
    });
    assertEquals(r.code, 0, r.stderr);
    assert(!r.summary.includes(NEW));
  },
});

Deno.test({
  name: "Issue #5717: an unreadable dependency graph fails closed",
  fn: async () => {
    const missing = await run({
      candidate: {
        ...vulnerable,
        lock: "version = 4\n\n" + pkg("app", "0.1.0"),
      },
      base: vulnerable,
    });
    assertEquals(missing.code, 1);
    assertStringIncludes(
      missing.stderr,
      "could not read the dependents of smallvec@1.6.0 from Cargo.lock",
    );
    const dangling = await run({
      candidate: vulnerable,
      base: {
        ...vulnerable,
        lock: "version = 4\n\n" + pkg("app", "0.1.0", ["ghost 9.9.9"]) +
          pkg("smallvec", "1.6.0"),
      },
    });
    assertEquals(dangling.code, 1);
    assertStringIncludes(
      dangling.stderr,
      "could not read the dependents of smallvec@1.6.0 from base/Cargo.lock",
    );
  },
});

const MID_LOCK = (extra = "", appDeps = ["mid"]) =>
  "version = 4\n\n" + pkg("app", "0.1.0", appDeps) +
  pkg("mid", "2.0.0", ["smallvec 1.6.0 (" + REG + ")"], true) +
  pkg("smallvec", "1.6.0", [], true) + extra;

Deno.test({
  name: "Issue #5717: a new dependent reaching the crate transitively fails",
  fn: async () => {
    const base = { ...vulnerable, lock: MID_LOCK() };
    const same = await run({ candidate: base, base });
    assertEquals(same.code, 0, same.stderr);
    assertStringIncludes(same.summary, UNCHANGED);
    assertStringIncludes(
      same.summary,
      `- ${SMALLVEC} via mid@2.0.0 -> smallvec@1.6.0\n`,
    );
    assertStringIncludes(same.summary, `- ${SMALLVEC} via app -> mid@2.0.0\n`);
    assert(!same.summary.includes(NEW));
    const candidate = {
      ...vulnerable,
      lock: MID_LOCK(
        pkg("newtop", "0.3.0", ["mid 2.0.0"], true),
        ["mid", "newtop"],
      ),
    };
    const r = await run({ candidate, base });
    assertEquals(r.code, 1);
    const afterError = r.stdout.slice(r.stdout.indexOf("::error::"));
    assertStringIncludes(
      afterError,
      `${SMALLVEC} via newtop@0.3.0 -> mid@2.0.0`,
    );
    assertStringIncludes(r.summary, `${NEW} in this pull request:`);
  },
});

Deno.test({
  name:
    "Issue #5717: a new path from a package that already reaches the crate fails",
  fn: async () => {
    const base = { ...vulnerable, lock: MID_LOCK() };
    const candidate = {
      ...vulnerable,
      lock: MID_LOCK("", ["mid", "smallvec"]),
    };
    const r = await run({ candidate, base });
    assertEquals(r.code, 1);
    const afterError = r.stdout.slice(r.stdout.indexOf("::error::"));
    assertStringIncludes(afterError, `${SMALLVEC} via app -> smallvec@1.6.0`);
    assert(!afterError.includes("via app -> mid@2.0.0"), afterError);
    assert(!afterError.includes("via mid@2.0.0 -> smallvec"), afterError);
    assertStringIncludes(r.summary, UNCHANGED);
    assertStringIncludes(r.summary, `- ${SMALLVEC} via app -> mid@2.0.0\n`);
    assertStringIncludes(
      r.summary,
      `- ${SMALLVEC} via mid@2.0.0 -> smallvec@1.6.0\n`,
    );
  },
});

Deno.test({
  name: "Issue #5717: an ambiguous bare-name dependency fails closed",
  fn: async () => {
    const lock = "version = 4\n\n" +
      pkg("app", "0.1.0", ["smallvec", "dup"]) +
      pkg("dup", "1.0.0", [], true) + pkg("dup", "2.0.0", [], true) +
      pkg("smallvec", "1.6.0", [], true);
    const r = await run({
      candidate: { ...vulnerable, lock },
      base: vulnerable,
    });
    assert(r.code !== 0);
    assertStringIncludes(
      r.stderr,
      "could not read the dependents of smallvec@1.6.0 from Cargo.lock",
    );
  },
});

Deno.test({
  name: "Issue #5717: an affected crate nothing depends on is keyed via none",
  fn: async () => {
    const lock = "version = 4\n\n" + pkg("smallvec", "1.6.0", [], true);
    const r = await run({
      candidate: { ...vulnerable, lock },
      base: clean,
    });
    assertEquals(r.code, 1);
    assertStringIncludes(r.stdout, `${SMALLVEC} via none`);
    assertStringIncludes(r.summary, `- ${SMALLVEC} via none`);
  },
});

Deno.test("Issue #5717: the audit step receives the event name", () => {
  const step = auditSteps().find((s) => s.name === "Audit dependencies");
  assertEquals(step?.env?.EVENT_NAME, "${{ github.event_name }}");
});

/** Runs the template's `lock_dependents` alone on lockfile text. */
async function templateEdges(lock: string): Promise<string[]> {
  const script = auditScript();
  const fn = script.slice(
    script.indexOf("lock_dependents() {"),
    script.indexOf("audit_keys() {"),
  );
  const tmp = await Deno.makeTempFile({ prefix: "cargo-lock-5717-" });
  try {
    await Deno.writeTextFile(tmp, lock);
    const out = await new Deno.Command("bash", {
      args: [
        "-c",
        `${fn}\nlock_dependents "$1" smallvec 1.6.0 "${REG}"`,
        "_",
        tmp,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    return [...new Set(new TextDecoder().decode(out.stdout).split("\n"))]
      .filter((l) => l !== "").sort();
  } finally {
    await Deno.remove(tmp);
  }
}

/**
 * `cargoExposure`'s dependency edges for smallvec 1.6.0. The template prints
 * the default crates.io index source as nothing; every other source stays.
 */
function ownerEdges(lock: string): string[] {
  const tokens = parseCargoLockInventory(lock).exposureByPackage.get(
    "smallvec@1.6.0",
  )!;
  const abbreviated = (t: string) => t.replace(` (${REG})`, "");
  return [
    ...new Set(
      tokens.map((t) => JSON.parse(t) as [string, string, string])
        .filter((t) => t[0] === "dependencies")
        .map((t) => `${abbreviated(t[1])} -> ${abbreviated(t[2])}`),
    ),
  ].sort();
}

Deno.test({
  name:
    "Issue #5717: the template's dependency edges match advisory-qualify's cargoExposure",
  fn: async () => {
    const locks = [
      APP_LOCK,
      NEW_DEPENDENT_LOCK,
      MID_LOCK(),
      MID_LOCK("", ["mid", "smallvec"]),
      MID_LOCK(pkg("newtop", "0.3.0", ["mid 2.0.0"], true), ["mid", "newtop"]),
      "version = 4\n\n" + pkg("smallvec", "1.6.0", [], true),
    ];
    for (const lock of locks) {
      assertEquals(await templateEdges(lock), ownerEdges(lock), lock);
    }
  },
});

const GIT = "git+https://github.com/example/mid?rev=aaaa";
/** `app -> mid -> smallvec`, with `mid` from a git source at the given commit. */
const GIT_MID_LOCK = (commit: string, source = `${GIT}#${commit}`) =>
  "version = 4\n\n" + pkg("app", "0.1.0", ["mid"]) +
  pkg("mid", "2.0.0", [`smallvec 1.6.0 (${REG})`], source) +
  pkg("smallvec", "1.6.0", [], true);

Deno.test({
  name:
    "Issue #5717: a dependent whose git revision changes is new exposure, as in cargoExposure",
  fn: async () => {
    const base = { ...vulnerable, lock: GIT_MID_LOCK("1111111") };
    const same = await run({ candidate: base, base });
    assertEquals(same.code, 0, same.stderr);
    assertStringIncludes(same.summary, UNCHANGED);
    assertStringIncludes(
      same.summary,
      `- ${SMALLVEC} via mid@2.0.0 (${GIT}#1111111) -> smallvec@1.6.0\n`,
    );
    const candidate = { ...vulnerable, lock: GIT_MID_LOCK("2222222") };
    const r = await run({ candidate, base });
    assertEquals(r.code, 1);
    const afterError = r.stdout.slice(r.stdout.indexOf("::error::"));
    assertStringIncludes(
      afterError,
      `${SMALLVEC} via mid@2.0.0 (${GIT}#2222222) -> smallvec@1.6.0`,
    );
    assertStringIncludes(
      afterError,
      `${SMALLVEC} via app -> mid@2.0.0 (${GIT}#2222222)`,
    );
    // The owner sees the same change: its exposure tokens differ too.
    const tokens = (lock: string) =>
      parseCargoLockInventory(lock).exposureByPackage.get("smallvec@1.6.0")!;
    assert(
      tokens(GIT_MID_LOCK("1111111")).join() !==
        tokens(GIT_MID_LOCK("2222222")).join(),
    );
  },
});

Deno.test({
  name:
    "Issue #5717: a dependent moved between sources at one version is new exposure",
  fn: async () => {
    const base = { ...vulnerable, lock: GIT_MID_LOCK("1111111") };
    const candidate = {
      ...vulnerable,
      lock: GIT_MID_LOCK("1111111", REG),
    };
    const r = await run({ candidate, base });
    assertEquals(r.code, 1);
    assertStringIncludes(
      r.stdout.slice(r.stdout.indexOf("::error::")),
      `${SMALLVEC} via mid@2.0.0 -> smallvec@1.6.0`,
    );
    const control = await run({ candidate: base, base });
    assertEquals(control.code, 0, control.stderr);
  },
});

Deno.test({
  name:
    "Issue #5717: the template's edges match cargoExposure for non-default sources",
  fn: async () => {
    for (const lock of [GIT_MID_LOCK("1111111"), GIT_MID_LOCK("2222222")]) {
      assertEquals(await templateEdges(lock), ownerEdges(lock), lock);
    }
    assert(
      (await templateEdges(GIT_MID_LOCK("1111111"))).join() !==
        (await templateEdges(GIT_MID_LOCK("2222222"))).join(),
    );
  },
});

Deno.test({
  name: "Issue #5717: an ambiguous or repeated package identity fails closed",
  fn: async () => {
    const SPARSE = "sparse+https://index.crates.io/";
    const control = "version = 4\n\n" +
      pkg("app", "0.1.0", [`smallvec 1.6.0 (${REG})`]) +
      pkg("smallvec", "1.6.0", [], true) + pkg("smallvec", "1.6.0", [], SPARSE);
    const ok = await run({
      candidate: { ...vulnerable, lock: control },
      base: clean,
    });
    // A qualified reference picks the crates.io package: it is only the
    // finding that is new.
    assertEquals(ok.code, 1);
    assertStringIncludes(ok.stdout, `${SMALLVEC} via app -> smallvec@1.6.0`);
    const ambiguous = control.replace(` (${REG})`, "");
    const r = await run({
      candidate: { ...vulnerable, lock: ambiguous },
      base: vulnerable,
    });
    assertEquals(r.code, 1);
    assertStringIncludes(
      r.stderr,
      "could not read the dependents of smallvec@1.6.0 from Cargo.lock",
    );
    const repeated = "version = 4\n\n" + pkg("smallvec", "1.6.0", [], true) +
      pkg("smallvec", "1.6.0", [], true);
    const dup = await run({
      candidate: { ...vulnerable, lock: repeated },
      base: clean,
    });
    assertEquals(dup.code, 1);
    assertStringIncludes(
      dup.stderr,
      "could not read the dependents of smallvec@1.6.0 from Cargo.lock",
    );
  },
});

Deno.test({
  name:
    "Issue #5717: a finding from a source the lockfile lacks fails closed and names the source",
  fn: async () => {
    const obj = JSON.parse(VULNERABLE);
    obj.vulnerabilities.list[0].package.source =
      "sparse+https://index.crates.io/";
    const r = await run({
      candidate: { json: JSON.stringify(obj), exit: 1 },
      base: clean,
    });
    assertEquals(r.code, 1);
    assertStringIncludes(
      r.stderr,
      "could not read the dependents of smallvec@1.6.0 (sparse+https://index.crates.io/) from Cargo.lock",
    );
  },
});

// ---------------------------------------------------------------------------
// The tracking job (Issue #5717)
// ---------------------------------------------------------------------------

function trackScript(): string {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "cargo-audit")!;
  // deno-lint-ignore no-explicit-any
  const doc = parse(spec.template) as any;
  const step = (doc.jobs.track.steps as Step[]).find((s) =>
    s.name === "Track advisories"
  );
  assert(step, "Track advisories step must exist");
  return step.run as string;
}

/** A `curl` that serves the crates.io sparse index from the index directory. */
const FAKE_CURL = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
url="\${@: -1}"
${SERVE_KEV}
case "$url" in https://index.crates.io/*) ;; *) echo "curl: unexpected url" >&2; exit 1;; esac
file="$dir/index/\${url#https://index.crates.io/}"
[ -f "$file" ] || exit 22
cat "$file"
`;

/** One repository, its issues and its crates.io index, across runs. */
class TrackEnv extends TrackHarness {
  static async createEnv(): Promise<TrackEnv> {
    const tmp = await TrackHarness.setup({
      prefix: "cargo-track-5717-",
      script: trackScript(),
      dirs: ["index"],
      tools: {
        curl: FAKE_CURL,
        date: FAKE_DATE,
        cargo:
          `#!/usr/bin/env bash\ncat "$(dirname "$(dirname "$0")")/audit.json"\nexit "$(cat "$(dirname "$(dirname "$0")")/audit.exit")"\n`,
      },
    });
    const env = new TrackEnv(tmp, trackScript());
    // Pin the scan day so repeated runs never straddle midnight UTC.
    await env.scanDay("2026-12-01");
    return env;
  }

  /** Publishes a crate's versions in the sparse index; none removes the crate. */
  async publish(
    path: string,
    versions?: [string, boolean][],
  ): Promise<void> {
    const file = `${this.tmp}/index/${path}`;
    if (!versions) {
      await Deno.remove(file).catch(() => {});
      return;
    }
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(
      file,
      versions.map(([vers, yanked]) =>
        JSON.stringify({ name: "smallvec", vers, yanked })
      ).join("\n") + "\n",
    );
  }

  /** Runs the real rendered track step against the current state. */
  run(audit: { json?: string; exit: number }) {
    return this.runStep({
      "audit.json": audit.json ?? "",
      "audit.exit": String(audit.exit),
    });
  }
}

function withTrack(fn: (env: TrackEnv) => Promise<void>): Promise<void> {
  return withHarness(() => TrackEnv.createEnv(), fn);
}

const SMALLVEC_INDEX = "sm/al/smallvec";
/** smallvec 1.6.1 fixes the 1.6.0 in the fixture; 0.6.14 and 2.0.0 are not compatible. */
const PUBLISHED: [string, boolean][] = [
  ["0.6.14", false],
  ["1.6.0", false],
  ["1.6.1", false],
  ["1.13.2", false],
  ["2.0.0", false],
];

/** The vulnerable fixture with its published patched versions replaced. */
function withPatched(patched: string[] | undefined): string {
  const obj = JSON.parse(VULNERABLE);
  if (patched === undefined) {
    delete obj.vulnerabilities.list[0].versions.patched;
  } else obj.vulnerabilities.list[0].versions.patched = patched;
  return JSON.stringify(obj);
}

const TITLE = "Dependency advisory RUSTSEC-2021-0003 in crates.io:smallvec";
const MARKER_START =
  '<!-- vibe-advisory-track key="crates.io:smallvec" aliases="CVE-2021-25900,GHSA-43w2-9j62-hq99,RUSTSEC-2021-0003"';
const NO_FIX = withPatched([]);

Deno.test({
  name:
    "Issue #5717: unchanged exposure with no published fix is tracked by one new deferred issue",
  fn: () =>
    withTrack(async (env) => {
      const r = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.number, 1);
      assertEquals(issue.title, TITLE);
      assertEquals(issue.state, "open");
      assertStringIncludes(issue.body, `${MARKER_START} state="deferred"`);
      assertStringIncludes(
        issue.body,
        "- Patched versions published (cargo audit): none",
      );
      assertStringIncludes(issue.body, "- Affected resolved versions: 1.6.0");
      assertStringIncludes(issue.body, "- Fix suitability: deferred");
      assertEquals(issue.comments, []);
    }),
});

Deno.test({
  name:
    "Issue #5717: a cargo tracking issue records the advisory's severity and source URL",
  fn: () =>
    withTrack(async (env) => {
      const r = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const [issue] = await env.issues() as [Issue];
      const id = JSON.parse(VULNERABLE).vulnerabilities.list[0].advisory.id;
      assertStringIncludes(
        issue.body,
        "\n- Severity (cargo audit CVSS vector): CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H\n",
      );
      assertStringIncludes(
        issue.body,
        `\n- Advisory: https://rustsec.org/advisories/${id}.html\n`,
      );
      // A missing or unexpected CVSS value is never written as a severity.
      for (const cvss of ["<b>critical</b>", null]) {
        const audit = JSON.parse(NO_FIX);
        audit.vulnerabilities.list[0].advisory.cvss = cvss;
        const odd = await env.run({ json: JSON.stringify(audit), exit: 1 });
        assertEquals(odd.code, 0, odd.stderr);
        const [again] = await env.issues() as [Issue];
        assertEquals(again.number, issue.number);
        assertStringIncludes(
          again.body,
          "\n- Severity (cargo audit CVSS vector): none given by the advisory\n",
        );
      }
    }),
});

Deno.test({
  name: "Issue #5717: a cargo advisory without a RustSec id links its OSV page",
  fn: () =>
    withTrack(async (env) => {
      const audit = JSON.parse(NO_FIX);
      audit.vulnerabilities.list[0].advisory.id = "GHSA-43w2-9j62-hq99";
      const r = await env.run({ json: JSON.stringify(audit), exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const [issue] = await env.issues() as [Issue];
      assertStringIncludes(
        issue.body,
        "\n- Advisory: https://osv.dev/vulnerability/GHSA-43w2-9j62-hq99\n",
      );
    }),
});

Deno.test({
  name:
    "Issue #5717: a repeated observation keeps the one issue unchanged and files no second",
  fn: () =>
    withTrack(async (env) => {
      await env.run({ json: NO_FIX, exit: 1 });
      const first = await env.issues();
      for (let i = 0; i < 3; i++) {
        const r = await env.run({ json: NO_FIX, exit: 1 });
        assertEquals(r.code, 0, r.stderr);
      }
      assertEquals(await env.issues(), first);
    }),
});

Deno.test({
  name:
    "Issue #5717: a verified compatible fix promotes the same issue to actionable once",
  fn: () =>
    withTrack(async (env) => {
      await env.run({ json: NO_FIX, exit: 1 });
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      const r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.number, 1);
      assertEquals(issue.state, "open");
      assertStringIncludes(issue.body, `${MARKER_START} state="actionable"`);
      assertStringIncludes(
        issue.body,
        "- Patched versions published (cargo audit): >=0.6.14, <1.0.0; >=1.6.1",
      );
      assertStringIncludes(
        issue.body,
        "- Fix suitability: suitable: 1.13.2 is published, not yanked and semver-compatible with every affected resolved version; an advisory-named fix is not held back by the minimum dependency age",
      );
      assertEquals(issue.comments.length, 1);
      assertEquals(issue.comments, [
        "A patched version is now published for this advisory. Confirm resolver compatibility and integrity, then adopt the verified non-yanked advisory fix without waiting for the minimum-age window.",
      ]);
      // A settled issue is neither edited nor commented on again.
      await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(await env.issues(), issues);
    }),
});

Deno.test({
  name:
    "Issue #5717: a fix that is yanked, incompatible or unpublished is not suitable",
  fn: () =>
    withTrack(async (env) => {
      const state = async () => {
        const [issue] = await env.issues();
        return /state="([a-z]+)"/.exec(issue!.body)![1];
      };
      // Only 1.6.1 is a compatible fix, and it is yanked: deferred.
      await env.publish(SMALLVEC_INDEX, [
        ["1.6.0", false],
        ["1.6.1", true],
        ["2.0.0", false],
      ]);
      let r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      assertEquals(await state(), "deferred");
      assertStringIncludes(
        (await env.issues())[0]!.body,
        "no published, non-yanked patched version is semver-compatible",
      );
      assertEquals((await env.issues())[0]!.comments, []);
      // 1.6.1 is released again: the same issue is promoted.
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      assertEquals(await state(), "actionable");
      assertEquals((await env.issues())[0]!.comments.length, 1);
      // Yanked afterwards, the 1.x fix is gone and the issue is deferred again.
      await env.publish(SMALLVEC_INDEX, [
        ["1.6.0", false],
        ["1.6.1", true],
        ["1.13.2", true],
        ["2.0.0", false],
      ]);
      r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      assertEquals(await state(), "deferred");
      assertEquals((await env.issues()).length, 1);
    }),
});

Deno.test({
  name: "Issue #5717: a fix only in an incompatible major version is deferred",
  fn: () =>
    withTrack(async (env) => {
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      // The advisory's only fix is the incompatible 2.x line.
      const r = await env.run({ json: withPatched([">=2.0.0"]), exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const [issue] = await env.issues();
      assertStringIncludes(issue!.body, 'state="deferred"');
      assertEquals(issue!.comments, []);
    }),
});

Deno.test({
  name:
    "Issue #5717: an unknown fix is tracked separately, fails the run and never promotes or edits an issue",
  fn: () =>
    withTrack(async (env) => {
      const unknown = async (
        json: string,
        message: string,
      ) => {
        const r = await env.run({ json, exit: 1 });
        assertEquals(r.code, 1, r.stderr);
        assertStringIncludes(r.stderr, message);
      };
      // No patched field at all is not a confirmed no-fix result.
      await unknown(withPatched(undefined), "could not be determined");
      let issues = await env.issues();
      assertEquals(issues.length, 1);
      assertStringIncludes(issues[0]!.body, 'state="unknown"');
      assertStringIncludes(
        issues[0]!.body,
        "- Patched versions published (cargo audit): unknown",
      );
      assertStringIncludes(issues[0]!.body, "- Fix suitability: unknown:");
      assert(!issues[0]!.body.includes('state="deferred"'));
      // A range this workflow cannot read, and an index that does not answer,
      // leave the existing issue alone and still fail.
      await unknown(withPatched(["~1.6.1"]), "could not be determined");
      await unknown(VULNERABLE, "could not be determined");
      assertEquals(await env.issues(), issues);
      // Once the fix can be verified the same issue is promoted.
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      const r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      issues = await env.issues();
      assertEquals(issues.length, 1);
      assertStringIncludes(issues[0]!.body, 'state="actionable"');
      assertEquals(issues[0]!.comments.length, 1);
      // An unreadable index does not downgrade or edit it afterwards.
      await env.publish(SMALLVEC_INDEX);
      await unknown(VULNERABLE, "could not be determined");
      assertEquals(await env.issues(), issues);
    }),
});

Deno.test({
  name: "Issue #5717: a deferred cargo issue's review date matches recheckFor",
  fn: () =>
    withTrack(async (env) => {
      await env.scanDay("2026-12-01");
      const r = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const [issue] = await env.issues() as [Issue];
      const owner = recheckFor(
        {
          kind: "no-suitable-fix",
          reason: "no-patch",
          candidate: null,
          candidatePublishedAt: null,
          eligibleAt: null,
        },
        new Date("2026-12-01T00:00:00Z"),
        DEFAULT_REVIEW_INTERVAL_HOURS,
      )!.replace(".000Z", "Z");
      assertEquals(owner, "2026-12-08T00:00:00Z");
      assertStringIncludes(
        issue.body.split("\n")[0]!,
        ` first-seen="2026-12-01" recheck="${owner}" tracker="cargo-audit" -->`,
      );
      assertStringIncludes(issue.body, `\n- Next review: ${owner} (`);
    }),
});

Deno.test({
  name:
    "Issue #5717: unsupported raw patched ranges cannot promote a deferred issue",
  fn: () =>
    withTrack(async (env) => {
      await env.scanDay("2026-12-01");
      const initial = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(initial.code, 0, initial.stderr);
      const deferred = await env.issues();
      assertStringIncludes(deferred[0]!.body, 'state="deferred"');
      const deferredMarker = deferred[0]!.body.split("\n")[0]!;
      assertStringIncludes(
        deferredMarker,
        ' first-seen="2026-12-01" recheck="2026-12-08T00:00:00Z" tracker="cargo-audit" -->',
      );
      const reviewDate = "2026-12-08T00:00:00Z";
      assertStringIncludes(
        deferred[0]!.body,
        `\n- Next review: ${reviewDate} (every scheduled run still rechecks the fix`,
      );
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      for (const range of ["!=1.6.1", "=1.6. 1", "> =1.6.1"]) {
        const r = await env.run({ json: withPatched([range]), exit: 1 });
        assertEquals(r.code, 1, r.stderr);
        assertStringIncludes(r.stderr, "could not be determined");
        assertEquals(await env.issues(), deferred);
      }
      const valid = await env.run({
        json: withPatched([" >= 1.6.1 "]),
        exit: 1,
      });
      assertEquals(valid.code, 0, valid.stderr);
      const promoted = await env.issues();
      assertEquals(promoted.length, 1);
      assertEquals(promoted[0]!.number, deferred[0]!.number);
      assertStringIncludes(promoted[0]!.body, 'state="actionable"');
      assertEquals(
        promoted[0]!.body.split("\n")[0]!.endsWith(
          ' recheck="" tracker="cargo-audit" -->',
        ),
        true,
      );
      assertStringIncludes(
        promoted[0]!.body,
        "- Next review: every scheduled run of this workflow",
      );
    }),
});

Deno.test({
  name:
    "Issue #5717: a promoted cargo issue records and keeps its fix availability date",
  fn: () =>
    withTrack(async (env) => {
      const line = (body: string) =>
        body.split("\n").find((l) => l.startsWith("- Fix availability date: "));
      await env.scanDay("2026-12-01");
      assertEquals((await env.run({ json: NO_FIX, exit: 1 })).code, 0);
      const [deferred] = await env.issues();
      assertEquals(
        line(deferred!.body),
        "- Fix availability date: none (no suitable fixed version is verified yet)",
      );
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      await env.scanDay("2026-12-02");
      const r = await env.run({ json: withPatched([">=1.6.1"]), exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      const promoted = await env.issues();
      assertEquals(promoted.length, 1);
      assertEquals(promoted[0]!.number, deferred!.number);
      assertEquals(
        line(promoted[0]!.body),
        "- Fix availability date: 2026-12-02 (the first scan that found a suitable fix)",
      );
      await env.scanDay("2026-12-09");
      const again = await env.run({ json: withPatched([">=1.6.1"]), exit: 1 });
      assertEquals(again.code, 0, again.stderr);
      assertEquals(await env.issues(), promoted);
    }),
});

Deno.test({
  name:
    "Issue #5717: duplicates close into the oldest issue and a fixed advisory closes",
  fn: () =>
    withTrack(async (env) => {
      await env.run({ json: NO_FIX, exit: 1 });
      const body = (await env.issues())[0]!.body;
      const dup = await env.seed(body);
      const r = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(r.code, 0, r.stderr);
      let issues = await env.issues();
      assertEquals(issues.length, 2);
      assertEquals(issues[0]!.state, "open");
      assertEquals(issues[0]!.comments, []);
      assertEquals(issues[1]!.number, dup);
      assertEquals(issues[1]!.state, "closed");
      assertEquals(issues[1]!.comments, ["Duplicate of #1."]);

      const other = await env.seed(
        body.replace('key="crates.io:smallvec"', 'key="npm:left-pad"'),
      );
      const foreign = await env.seed(body, "someone-else");
      const resolved = await env.run({ json: CLEAN, exit: 0 });
      assertEquals(resolved.code, 0, resolved.stderr);
      issues = await env.issues();
      const byNumber = (n: number) => issues.find((i) => i.number === n)!;
      assertEquals(byNumber(1).state, "closed");
      assertEquals(byNumber(1).comments, [
        "The advisory is no longer reported for this lockfile.",
      ]);
      // Another ecosystem's tracker and a foreign author's issue stay open.
      assertEquals(byNumber(other).state, "open");
      assertEquals(byNumber(foreign).state, "open");
    }),
});

Deno.test({
  name:
    "Issue #6194: the cargo tracker leaves advisory-track's crates.io issues open",
  fn: () =>
    withTrack(async (env) => {
      const named = renderTrackingIssueBody({
        group: {
          dependencyKey: "crates.io:left-pad",
          aliases: ["RUSTSEC-2099-0002"],
          resolvedVersions: ["1.0.0"],
          inventories: ["Cargo.lock"],
          severity: "high",
          sourceUrls: [],
          sources: ["osv"],
          knownExploited: false,
        },
        suitability: {
          kind: "no-suitable-fix",
          reason: "no-patch",
          candidate: null,
          candidatePublishedAt: null,
          eligibleAt: null,
        },
        state: "deferred",
        firstSeen: "2026-11-01T00:00:00.000Z",
        recheckAt: "2026-11-08T00:00:00.000Z",
        publicRepository: false,
      });
      const older = named.replace(' tracker="advisory-track" -->', " -->");
      assert(older !== named, "the tracker field must have been stripped");
      const unattributed = older.replace(
        "\n- Verified fixed version: none",
        "",
      );
      assert(unattributed !== older, "the writer line must have been removed");
      await env.seed(named);
      await env.seed(older);
      await env.seed(unattributed);
      const r = await env.run({ json: CLEAN, exit: 0 });
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.map((i) => i.state), ["open", "open", "closed"]);
      assertEquals([issues[0]!.body, issues[1]!.body], [named, older]);
    }),
});

Deno.test({
  name:
    "Issue #5717: a marker from another author does not stand in for the tracker",
  fn: () =>
    withTrack(async (env) => {
      await env.run({ json: NO_FIX, exit: 1 });
      const body = (await env.issues())[0]!.body;
      const fresh = await TrackEnv.createEnv();
      try {
        await fresh.seed(body, "someone-else");
        const r = await fresh.run({ json: NO_FIX, exit: 1 });
        assertEquals(r.code, 0, r.stderr);
        const issues = await fresh.issues();
        assertEquals(issues.length, 2);
        assertEquals(issues[0]!.author.login, "someone-else");
        assertEquals(issues[1]!.author.login, "app/github-actions");
        assertEquals(issues[1]!.state, "open");
      } finally {
        await fresh.dispose();
      }
    }),
});

Deno.test({
  name:
    "Issue #5717: a write GitHub rejects fails the tracking step and changes no issue",
  fn: () =>
    withTrack(async (env) => {
      await env.rejectWrites(true);
      let r = await env.run({ json: NO_FIX, exit: 1 });
      assertEquals(r.code, 1);
      assertStringIncludes(r.stderr, "writes are rejected");
      assertEquals(await env.issues(), []);
      await env.rejectWrites(false);
      await env.run({ json: NO_FIX, exit: 1 });
      const filed = await env.issues();
      await env.rejectWrites(true);
      await env.publish(SMALLVEC_INDEX, PUBLISHED);
      r = await env.run({ json: VULNERABLE, exit: 1 });
      assertEquals(r.code, 1);
      r = await env.run({ json: CLEAN, exit: 0 });
      assertEquals(r.code, 1);
      assertEquals(await env.issues(), filed);
    }),
});

Deno.test({
  name:
    "Issue #5717: the fake GitHub boundary rejects invocations the real CLI rejects",
  fn: () =>
    withTrack(async (env) => {
      const gh = async (...args: string[]) => {
        const out = await new Deno.Command(`${env.tmp}/bin/gh`, {
          args,
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        return out.code;
      };
      assertEquals(await gh("issue", "edit", "9", "--repo", "example/repo"), 1);
      assertEquals(
        await gh(
          "issue",
          "close",
          "9",
          "--comment",
          "x",
          "--repo",
          "example/repo",
        ),
        1,
      );
      assertEquals(
        await gh("issue", "create", "--title", "t", "--body", "b"),
        1,
      );
      assertEquals(
        await gh("issue", "frobnicate", "--repo", "example/repo"),
        1,
      );
      assertEquals(await env.issues(), []);
    }),
});

Deno.test({
  name: "Issue #5717: a failed or unreadable scan changes no tracking issue",
  fn: () =>
    withTrack(async (env) => {
      await env.run({ json: NO_FIX, exit: 1 });
      const filed = await env.issues();
      const failed = await env.run({ exit: 2 });
      assertEquals(failed.code, 1);
      assertStringIncludes(
        failed.stderr,
        "could not scan Cargo.lock (exit 2)",
      );
      const unreadable = await env.run({ json: "{}", exit: 1 });
      assertEquals(unreadable.code, 1);
      assertStringIncludes(unreadable.stderr, "no readable result");
      const obj = JSON.parse(VULNERABLE);
      obj.vulnerabilities.list[0].package.name = "bad crate!";
      const unsafe = await env.run({ json: JSON.stringify(obj), exit: 1 });
      assertEquals(unsafe.code, 1);
      assertStringIncludes(unsafe.stderr, "not safe to write into an issue");
      assertEquals(await env.issues(), filed);
    }),
});

Deno.test("Issue #5717: only the scheduled track job can write issues", () => {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "cargo-audit")!;
  // deno-lint-ignore no-explicit-any
  const doc = parse(spec.template) as any;
  assertEquals(doc.permissions, { contents: "read" });
  assertEquals(doc.jobs.audit.permissions, undefined);
  assertEquals(doc.jobs.track.if, "github.event_name == 'schedule'");
  assertEquals(doc.jobs.track.permissions, {
    contents: "read",
    issues: "write",
  });
});
