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

/** A `[[package]]` entry; `registry` adds a crates.io `source` line. */
const pkg = (
  name: string,
  version: string,
  deps: string[] = [],
  registry = false,
) =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\n` +
  (registry
    ? `source = "registry+https://github.com/rust-lang/crates.io-index"\n`
    : "") +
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

const REG = "registry+https://github.com/rust-lang/crates.io-index";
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
      args: ["-c", `${fn}\nlock_dependents "$1" smallvec 1.6.0`, "_", tmp],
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
 * `cargoExposure`'s dependency edges for smallvec 1.6.0, with the source the
 * template leaves out (SIMPLE-ON-PURPOSE) dropped from each token.
 */
function ownerEdges(lock: string): string[] {
  const tokens = parseCargoLockInventory(lock).exposureByPackage.get(
    "smallvec@1.6.0",
  )!;
  const bare = (t: string) => t.replace(/ \(.*\)$/, "");
  return [
    ...new Set(
      tokens.map((t) => JSON.parse(t) as [string, string, string])
        .filter((t) => t[0] === "dependencies")
        .map((t) => `${bare(t[1])} -> ${bare(t[2])}`),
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
