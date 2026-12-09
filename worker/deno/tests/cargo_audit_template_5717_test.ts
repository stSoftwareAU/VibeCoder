// Issue #5717: the fleet cargo-audit template passes unchanged advisory
// exposure as existing exposure and fails new exposure (a new advisory, crate
// version, dependent or dependency path to an affected crate) or an unreadable scan.
// The tests need bash and jq on PATH, as CI provides. They run the real rendered "Audit dependencies" step under bash
// with a fake `cargo` that mirrors the observed cargo-audit 0.22.2 contract.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { parseCargoLockInventory } from "../lib/cargo_lock_inventory.ts";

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
    await Deno.writeTextFile(`${tmp}/bin/cargo`, FAKE_CARGO);
    await Deno.chmod(`${tmp}/bin/cargo`, 0o755);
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

Deno.test("Issue #5717: the base lockfile comes from the base commit", () => {
  const step = auditSteps().find((s) => s.with?.path === "base");
  assert(step, "base checkout step must exist");
  assertEquals(step.if, "github.event_name == 'pull_request'");
  assertEquals(
    step.with.ref,
    "${{ github.event.pull_request.base.sha }}",
  );
  assertEquals(step.with["persist-credentials"], false);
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

/** A `gh` that serves `issue list` from issues.json and logs every write. */
const FAKE_GH = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
if [ "$1 $2" = "issue list" ]; then cat "$dir/issues.json"; exit 0; fi
{
  printf '%s %s' "$1" "$2"
  shift 2
  for a in "$@"; do printf ' [%s]' "$a"; done
  echo
  case " $* " in *" --body-file - "*) echo "BODY<<"; cat; echo; echo ">>BODY";; esac
} >> "$dir/gh.log"
`;

interface Tracked {
  number: number;
  body: string;
  login?: string;
}
interface TrackResult {
  code: number;
  stderr: string;
  log: string;
}

async function runTrack(
  audit: { json?: string; exit: number },
  tracked: Tracked[] = [],
): Promise<TrackResult> {
  const tmp = await Deno.makeTempDir({ prefix: "cargo-track-5717-" });
  try {
    await Deno.mkdir(`${tmp}/bin`);
    const fakeCargo = `#!/usr/bin/env bash\n` +
      (audit.json === undefined
        ? ""
        : `cat "$(dirname "$(dirname "$0")")/audit.json"\n`) +
      `exit ${audit.exit}\n`;
    await Deno.writeTextFile(`${tmp}/bin/cargo`, fakeCargo);
    await Deno.writeTextFile(`${tmp}/bin/gh`, FAKE_GH);
    await Deno.chmod(`${tmp}/bin/cargo`, 0o755);
    await Deno.chmod(`${tmp}/bin/gh`, 0o755);
    if (audit.json !== undefined) {
      await Deno.writeTextFile(`${tmp}/audit.json`, audit.json);
    }
    await Deno.writeTextFile(
      `${tmp}/issues.json`,
      JSON.stringify(
        tracked.map((t) => ({
          number: t.number,
          body: t.body,
          author: { login: t.login ?? "app/github-actions" },
        })),
      ),
    );
    const work = `${tmp}/work`;
    await Deno.mkdir(work);
    const out = await new Deno.Command("bash", {
      args: ["-c", trackScript()],
      cwd: work,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: {
        REPO: "example/repo",
        GH_TOKEN: "unused",
        PATH: `${tmp}/bin:${Deno.env.get("PATH") ?? ""}`,
      },
    }).output();
    let log = "";
    try {
      log = await Deno.readTextFile(`${tmp}/gh.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return {
      code: out.code,
      stderr: new TextDecoder().decode(out.stderr),
      log,
    };
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

/** The vulnerable fixture with its published patched versions replaced. */
function withPatched(patched: string[]): string {
  const obj = JSON.parse(VULNERABLE);
  obj.vulnerabilities.list[0].versions.patched = patched;
  return JSON.stringify(obj);
}

const TITLE = "[Dependency advisory RUSTSEC-2021-0003 in crates.io:smallvec]";
const MARKER_START =
  '<!-- vibe-advisory-track key="crates.io:smallvec" aliases="CVE-2021-25900,GHSA-43w2-9j62-hq99,RUSTSEC-2021-0003"';

/** The body `gh issue create` or `edit` was given, from the fake's log. */
function loggedBody(log: string): string {
  const m = /BODY<<\n([\s\S]*?)\n>>BODY/.exec(log);
  assert(m, `no body in log: ${log}`);
  return m[1]!;
}

Deno.test({
  name:
    "Issue #5717: unchanged exposure with no published fix is tracked by one new issue",
  fn: async () => {
    const r = await runTrack({ json: withPatched([]), exit: 1 });
    assertEquals(r.code, 0, r.stderr);
    assertEquals(r.log.match(/^issue create /gm)?.length, 1, r.log);
    assertStringIncludes(r.log, TITLE);
    assertStringIncludes(r.log, "[--repo] [example/repo]");
    const body = loggedBody(r.log);
    assertStringIncludes(body, `${MARKER_START} state="deferred"`);
    assertStringIncludes(
      body,
      "- Patched versions published (cargo audit): none",
    );
    assertStringIncludes(body, "- Affected resolved versions: 1.6.0");
    assertStringIncludes(body, "- Fix suitability: deferred");
  },
});

Deno.test({
  name:
    "Issue #5717: a repeated observation updates nothing and files no second issue",
  fn: async () => {
    const first = await runTrack({ json: withPatched([]), exit: 1 });
    const body = loggedBody(first.log);
    const again = await runTrack({ json: withPatched([]), exit: 1 }, [
      { number: 7, body },
    ]);
    assertEquals(again.code, 0, again.stderr);
    assertEquals(again.log, "");
  },
});

Deno.test({
  name:
    "Issue #5717: a published fix promotes the same issue to actionable once",
  fn: async () => {
    const deferred = loggedBody(
      (await runTrack({ json: withPatched([]), exit: 1 })).log,
    );
    const r = await runTrack({ json: VULNERABLE, exit: 1 }, [
      { number: 7, body: deferred },
    ]);
    assertEquals(r.code, 0, r.stderr);
    assert(!r.log.includes("issue create"), r.log);
    assertStringIncludes(r.log, "issue edit [7]");
    assertStringIncludes(r.log, "issue comment [7]");
    const body = loggedBody(r.log);
    assertStringIncludes(body, `${MARKER_START} state="actionable"`);
    assertStringIncludes(
      body,
      "- Patched versions published (cargo audit): >=0.6.14, <1.0.0; >=1.6.1",
    );
    const settled = await runTrack({ json: VULNERABLE, exit: 1 }, [
      { number: 7, body },
    ]);
    assertEquals(settled.log, "");
  },
});

Deno.test({
  name:
    "Issue #5717: duplicates close into the oldest issue and a fixed advisory closes",
  fn: async () => {
    const body = loggedBody(
      (await runTrack({ json: withPatched([]), exit: 1 })).log,
    );
    const dup = await runTrack({ json: withPatched([]), exit: 1 }, [
      { number: 9, body },
      { number: 4, body },
    ]);
    assertEquals(dup.code, 0, dup.stderr);
    assertStringIncludes(
      dup.log,
      "issue close [9] [--comment] [Duplicate of #4.] [--repo] [example/repo]",
    );
    assert(!dup.log.includes("issue close [4]"), dup.log);
    assert(!dup.log.includes("issue create"), dup.log);

    const other = body.replace(
      'key="crates.io:smallvec"',
      'key="npm:left-pad"',
    );
    const resolved = await runTrack({ json: CLEAN, exit: 0 }, [
      { number: 4, body },
      { number: 5, body: other },
      { number: 6, body, login: "someone-else" },
    ]);
    assertEquals(resolved.code, 0, resolved.stderr);
    assertStringIncludes(resolved.log, "issue close [4] ");
    // Another ecosystem's tracker and a foreign author's issue stay open.
    assert(!resolved.log.includes("issue close [5]"), resolved.log);
    assert(!resolved.log.includes("issue close [6]"), resolved.log);
  },
});

Deno.test({
  name:
    "Issue #5717: a marker from another author does not stand in for the tracker",
  fn: async () => {
    const body = loggedBody(
      (await runTrack({ json: withPatched([]), exit: 1 })).log,
    );
    const r = await runTrack({ json: withPatched([]), exit: 1 }, [
      { number: 6, body, login: "someone-else" },
    ]);
    assertEquals(r.code, 0, r.stderr);
    assertEquals(r.log.match(/^issue create /gm)?.length, 1, r.log);
  },
});

Deno.test({
  name: "Issue #5717: a failed or unreadable scan changes no tracking issue",
  fn: async () => {
    const body = loggedBody(
      (await runTrack({ json: withPatched([]), exit: 1 })).log,
    );
    const tracked = [{ number: 4, body }];
    const failed = await runTrack({ exit: 2 }, tracked);
    assertEquals(failed.code, 1);
    assertStringIncludes(failed.stderr, "could not scan the lockfile (exit 2)");
    assertEquals(failed.log, "");
    const unreadable = await runTrack({ json: "{}", exit: 1 }, tracked);
    assertEquals(unreadable.code, 1);
    assertStringIncludes(unreadable.stderr, "no readable result");
    assertEquals(unreadable.log, "");
    const obj = JSON.parse(VULNERABLE);
    obj.vulnerabilities.list[0].package.name = "bad crate!";
    const unsafe = await runTrack(
      { json: JSON.stringify(obj), exit: 1 },
      tracked,
    );
    assertEquals(unsafe.code, 1);
    assertStringIncludes(unsafe.stderr, "not safe to write into an issue");
    assertEquals(unsafe.log, "");
  },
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
