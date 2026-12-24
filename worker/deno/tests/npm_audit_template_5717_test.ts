// Issue #5717: the fleet npm-audit template passes advisory exposure the base
// branch already has and fails exposure it lacks (a new advisory, package
// version, install location, scope, dependency path, or package npm reports as exposed through a
// vulnerable dependency), or an unreadable scan. The tests need bash and jq on
// PATH, as CI provides. They run the real rendered "Audit dependencies" step
// under bash with a fake `npm` that mirrors the contract of npm's documented
// `npm audit` command (https://docs.npmjs.com/cli/v10/commands/npm-audit): it
// takes `--json`, `--package-lock-only` and `--audit-level`, and exits non-zero
// when a vulnerability at or above the audit level is found. The fake honours
// only the two invocations the step makes.
//
// The `*.audit.json` fixtures under tests/fixtures/npm_audit are verbatim output
// of real `npm audit --json --package-lock-only` runs with npm 12.2.1.
// registry_error.json is the output of a run against an unreachable registry,
// which exited 1.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

const FIXTURES = new URL("./fixtures/npm_audit/", import.meta.url);

/** A fixture file's contents. */
function fx(name: string): string {
  return Deno.readTextFileSync(new URL(name, FIXTURES));
}

/**
 * One side of the comparison: the `npm audit --json --package-lock-only` output
 * the fake npm prints there, the directory's package-lock.json (null for none)
 * and the exit status npm gives the audit. The directory gets a package.json
 * unless `manifest` is false.
 */
interface Side {
  audit: string;
  lock: string | null;
  exit: number;
  manifest?: boolean;
}

const side = (audit: string, lock: string | null, exit: number): Side => ({
  audit,
  lock,
  exit,
});

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
}

interface Doc {
  permissions?: unknown;
  jobs: Record<
    string,
    { if?: string; permissions?: unknown; steps: Step[] }
  >;
}

function template(): Doc {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "npm-audit");
  assert(spec, "npm-audit spec must exist");
  return parse(spec.template) as Doc;
}

function auditSteps(): Step[] {
  const job = template().jobs.audit;
  assert(job, "audit job must exist");
  return job.steps;
}

function auditScript(): string {
  const step = auditSteps().find((s) => s.name === "Audit dependencies");
  assert(step?.run, "Audit dependencies step must exist");
  return step.run;
}

// The fake honours only the two invocations the step makes. The audit reads
// the audit.json and audit.exit beside the package-lock.json of the directory
// it runs in, and a directory with no lockfile gets npm's error JSON.
const FAKE_NPM = `#!/usr/bin/env bash
tmp="$(dirname "$(dirname "$0")")"
if [ "$*" = "audit --json --package-lock-only --audit-level=low" ]; then
  if [ ! -f ./package-lock.json ]; then
    echo '{"error":{"code":"ENOLOCK","summary":"This command requires an existing lockfile."}}'
    exit 1
  fi
  cat ./audit.json
  exit "$(cat ./audit.exit)"
fi
if [ "$*" = "audit --audit-level=high" ]; then
  echo "fake npm: audit --audit-level=high"
  exit "$(cat "$tmp/schedule.exit")"
fi
exit 2
`;

interface Scenario {
  event?: string;
  candidate?: Side;
  base?: Side | null;
  scheduleExit?: number;
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
  summary: string;
}

async function writeSide(dir: string, s: Side) {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/audit.json`, s.audit);
  await Deno.writeTextFile(`${dir}/audit.exit`, String(s.exit));
  if (s.lock !== null) {
    await Deno.writeTextFile(`${dir}/package-lock.json`, s.lock);
  }
  if (s.manifest !== false) {
    await Deno.writeTextFile(`${dir}/package.json`, '{"name":"app"}\n');
  }
}

async function run(s: Scenario): Promise<Result> {
  const tmp = await Deno.makeTempDir({ prefix: "npm-audit-5717-" });
  try {
    const work = `${tmp}/work`;
    await Deno.mkdir(`${tmp}/bin`);
    await Deno.writeTextFile(`${tmp}/bin/npm`, FAKE_NPM);
    // Bash reads the fake rather than executing it: executing a file this
    // process has just written fails with "Text file busy" when a parallel
    // test forks while it is open for writing.
    await Deno.writeTextFile(
      `${tmp}/fake_npm.sh`,
      `npm() { bash "${tmp}/bin/npm" "$@"; }\n`,
    );
    await Deno.writeTextFile(
      `${tmp}/schedule.exit`,
      String(s.scheduleExit ?? 0),
    );
    await Deno.mkdir(work);
    if (s.candidate) await writeSide(work, s.candidate);
    if (s.base) await writeSide(`${work}/base`, s.base);
    const out = await new Deno.Command("bash", {
      args: ["-c", auditScript()],
      cwd: work,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: {
        EVENT_NAME: s.event ?? "pull_request",
        GITHUB_STEP_SUMMARY: `${tmp}/summary.md`,
        BASH_ENV: `${tmp}/fake_npm.sh`,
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

const UNCHANGED =
  "Advisory already on the base branch at the same package version, install location, scope and dependency path (existing exposure, not a clean scan):";
const NEW_HEADING = "New or changed exposure in this pull request:";
const BLOCKED =
  "::error::this pull request adds advisory exposure the base branch does not have:";
const MINIMIST_EXPOSURE =
  "GHSA-xvch-5gv4-984h minimist@1.2.5 at node_modules/minimist";
const LODASH_EXPOSURE =
  "GHSA-35jh-r3h4-6jhm lodash@4.17.20 at node_modules/lodash";
const OPTIMIST_VIA_EXPOSURE =
  "optimist@0.6.1 at node_modules/optimist via minimist";

const MINIMIST = side(
  fx("minimist.audit.json"),
  fx("minimist.package-lock.json"),
  1,
);
const LODASH_MINIMIST = side(
  fx("lodash_minimist.audit.json"),
  fx("lodash_minimist.package-lock.json"),
  1,
);
const OPTIMIST = side(
  fx("optimist.audit.json"),
  fx("optimist.package-lock.json"),
  1,
);
const CLEAN = side(
  fx("clean.audit.json"),
  fx("clean.package-lock.json"),
  0,
);

/**
 * The optimist audit as a base that predates the dependency. npm reports
 * optimist only because it depends on the vulnerable minimist, so removing its
 * own entry leaves the minimist exposure the base shares with the candidate and
 * drops only the optimist-via-minimist key. The step reads only
 * `vulnerabilities`, so the metadata counts are left as npm wrote them.
 */
function optimistWithoutOwnEntry(): string {
  const doc = JSON.parse(fx("optimist.audit.json"));
  delete doc.vulnerabilities.optimist;
  return JSON.stringify(doc);
}

/** The text after the first `::error::` line, where a new key is printed. */
function afterError(stdout: string): string {
  const at = stdout.indexOf("::error::");
  assert(at >= 0, `no ::error:: line in: ${stdout}`);
  return stdout.slice(at);
}

/** The summary lines under `heading`, up to the next heading or the end. */
function under(summary: string, heading: string): string {
  const start = summary.indexOf(heading);
  assert(start >= 0, `summary lacks: ${heading}`);
  const ends = [UNCHANGED, NEW_HEADING]
    .map((h) => summary.indexOf(h, start + heading.length))
    .filter((i) => i > start);
  const end = ends.length ? Math.min(...ends) : summary.length;
  return summary.slice(start, end);
}

Deno.test("unchanged exposure passes as existing exposure", async () => {
  const r = await run({ candidate: MINIMIST, base: MINIMIST });
  assertEquals(r.code, 0, r.stderr);
  assertStringIncludes(under(r.summary, UNCHANGED), MINIMIST_EXPOSURE);
  assert(!r.summary.includes(NEW_HEADING), r.summary);
  assert(!r.stdout.includes("::error::"), r.stdout);
});

Deno.test("advisory absent from a clean base fails as new exposure", async () => {
  const r = await run({ candidate: MINIMIST, base: CLEAN });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(r.stdout, BLOCKED);
  assertStringIncludes(afterError(r.stdout), MINIMIST_EXPOSURE);
  assertStringIncludes(under(r.summary, NEW_HEADING), MINIMIST_EXPOSURE);
  assert(!r.summary.includes(UNCHANGED), r.summary);
});

Deno.test("increased exposure fails naming only the new advisories", async () => {
  const r = await run({ candidate: LODASH_MINIMIST, base: MINIMIST });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(r.stdout, BLOCKED);
  const blocked = afterError(r.stdout);
  assertStringIncludes(blocked, LODASH_EXPOSURE);
  assert(!blocked.includes("minimist"), blocked);
  assertStringIncludes(under(r.summary, UNCHANGED), MINIMIST_EXPOSURE);
  assertStringIncludes(under(r.summary, NEW_HEADING), LODASH_EXPOSURE);
  assert(!under(r.summary, NEW_HEADING).includes("minimist"), r.summary);
});

Deno.test("reduced exposure passes", async () => {
  const r = await run({ candidate: MINIMIST, base: LODASH_MINIMIST });
  assertEquals(r.code, 0, r.stderr);
  assertStringIncludes(under(r.summary, UNCHANGED), MINIMIST_EXPOSURE);
  assert(!r.summary.includes(NEW_HEADING), r.summary);
  assert(!r.stdout.includes("::error::"), r.stdout);
});

Deno.test("new dependent through a vulnerable dependency fails", async () => {
  const base = side(
    optimistWithoutOwnEntry(),
    fx("optimist.package-lock.json"),
    1,
  );
  const r = await run({ candidate: OPTIMIST, base });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(afterError(r.stdout), OPTIMIST_VIA_EXPOSURE);
  assertStringIncludes(under(r.summary, NEW_HEADING), OPTIMIST_VIA_EXPOSURE);
  assertStringIncludes(
    under(r.summary, UNCHANGED),
    "minimist@0.0.10 at node_modules/minimist",
  );
});

Deno.test("a dependent at a new version of an affected package fails", async () => {
  // The advisory is already on the base, but the candidate installs minimist
  // 1.2.4 where the base has 1.2.5, so the exposure is new. npm's audit JSON
  // carries no installed version, so only the lockfile changes; the step reads
  // the version from it.
  const lock = JSON.parse(fx("minimist.package-lock.json"));
  lock.packages["node_modules/minimist"].version = "1.2.4";
  lock.packages[""].dependencies.minimist = "1.2.4";
  const candidate = side(fx("minimist.audit.json"), JSON.stringify(lock), 1);
  const r = await run({ candidate, base: MINIMIST });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(r.stdout, BLOCKED);
  const exposure =
    "GHSA-xvch-5gv4-984h minimist@1.2.4 at node_modules/minimist";
  assertStringIncludes(afterError(r.stdout), exposure);
  assertStringIncludes(under(r.summary, NEW_HEADING), exposure);
  assert(!under(r.summary, NEW_HEADING).includes("minimist@1.2.5"), r.summary);
});

Deno.test("same dependent on both sides passes as existing exposure", async () => {
  const r = await run({ candidate: OPTIMIST, base: OPTIMIST });
  assertEquals(r.code, 0, r.stderr);
  assertStringIncludes(under(r.summary, UNCHANGED), OPTIMIST_VIA_EXPOSURE);
  assert(!r.summary.includes(NEW_HEADING), r.summary);
});

Deno.test("no base lockfile judges the pull request in full", async () => {
  const r = await run({ candidate: MINIMIST, base: null });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(afterError(r.stdout), MINIMIST_EXPOSURE);
  assertStringIncludes(under(r.summary, NEW_HEADING), MINIMIST_EXPOSURE);
});

Deno.test("a registry error fails closed on the candidate and the base", async () => {
  const registryError = side(
    fx("registry_error.json"),
    fx("minimist.package-lock.json"),
    1,
  );
  const candidate = await run({ candidate: registryError });
  assertEquals(candidate.code, 1, candidate.stdout + candidate.stderr);
  assertStringIncludes(
    candidate.stderr,
    "::error::npm audit gave no readable result for ./package-lock.json (exit 1)",
  );
  assert(!candidate.stdout.includes(BLOCKED), candidate.stdout);

  const base = await run({ candidate: MINIMIST, base: registryError });
  assertEquals(base.code, 1, base.stdout + base.stderr);
  assertStringIncludes(
    base.stderr,
    "::error::npm audit gave no readable result for base/package-lock.json (exit 1)",
  );
});

Deno.test("an error with no vulnerabilities, or a failed scan, fails closed", async () => {
  const noFindings = await run({
    candidate: side(fx("clean.audit.json"), fx("clean.package-lock.json"), 1),
  });
  assertEquals(noFindings.code, 1, noFindings.stdout + noFindings.stderr);
  assertStringIncludes(
    noFindings.stderr,
    "::error::npm audit gave no readable result for ./package-lock.json (exit 1)",
  );

  const failedScan = await run({
    candidate: side(
      fx("minimist.audit.json"),
      fx("minimist.package-lock.json"),
      3,
    ),
  });
  assertEquals(failedScan.code, 1, failedScan.stdout + failedScan.stderr);
  assertStringIncludes(
    failedScan.stderr,
    "::error::npm audit could not scan ./package-lock.json (exit 3)",
  );
});

Deno.test("a finding whose node the lockfile lacks fails closed", async () => {
  const r = await run({
    candidate: side(
      fx("minimist.audit.json"),
      fx("clean.package-lock.json"),
      1,
    ),
  });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(
    r.stderr,
    "::error::could not read the package versions for the npm audit findings from ./package-lock.json",
  );
  assert(!r.stdout.includes(BLOCKED), r.stdout);

  // A lockfileVersion 1 lockfile has no packages map, so it fails the same way.
  const v1 = JSON.stringify({
    name: "app",
    version: "1.0.0",
    lockfileVersion: 1,
    requires: true,
    dependencies: { minimist: { version: "1.2.5" } },
  });
  const legacy = await run({
    candidate: side(fx("minimist.audit.json"), v1, 1),
  });
  assertEquals(legacy.code, 1, legacy.stdout + legacy.stderr);
  assertStringIncludes(
    legacy.stderr,
    "could not read the package versions for the npm audit findings from ./package-lock.json",
  );
});

Deno.test("a candidate without a package-lock.json fails", async () => {
  // Even a clean audit fails: npm errors on a missing lockfile, and the step
  // has no special case for it.
  const r = await run({ candidate: side(fx("clean.audit.json"), null, 0) });
  assert(r.code !== 0, "a candidate without a lockfile must not pass");
  assertStringIncludes(
    r.stderr,
    "::error::npm audit gave no readable result for ./package-lock.json (exit 1)",
  );
});

Deno.test("a finding with no node fails closed", async () => {
  // Derived from the minimist fixture: its only finding now lists no node, so
  // the filter would key nothing and the finding would pass silently.
  const doc = JSON.parse(fx("minimist.audit.json"));
  doc.vulnerabilities.minimist.nodes = [];
  const r = await run({
    candidate: side(JSON.stringify(doc), fx("minimist.package-lock.json"), 1),
  });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(
    r.stderr,
    "::error::npm audit gave no readable result for ./package-lock.json (exit 1)",
  );
  assert(!r.stdout.includes(BLOCKED), r.stdout);
});

/** The minimist fixture lockfile, edited by `edit` and rendered as a side. */
function minimistSide(edit: (lock: Lock) => void): Side {
  const lock = JSON.parse(fx("minimist.package-lock.json")) as Lock;
  edit(lock);
  return side(fx("minimist.audit.json"), JSON.stringify(lock), 1);
}

// Index-signature reads are `T | undefined` under noUncheckedIndexedAccess, so
// the edits see each package as a plain record.
type Pkg = Record<string, unknown>;
interface Lock {
  packages: Record<string, Pkg> & { "": Pkg; "node_modules/minimist": Pkg };
}

/** minimist moved from `dependencies` to `devDependencies`, as npm records it. */
const MINIMIST_DEV = minimistSide((lock) => {
  const root = lock.packages[""];
  root.devDependencies = root.dependencies;
  delete root.dependencies;
  lock.packages["node_modules/minimist"].dev = true;
});

Deno.test("promoting a vulnerable package from development to production fails", async () => {
  const r = await run({ candidate: MINIMIST, base: MINIMIST_DEV });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  const blocked = afterError(r.stdout);
  assertStringIncludes(blocked, `${MINIMIST_EXPOSURE} (prod) from (root)`);
  assert(!blocked.includes("(dev)"), blocked);
  assertStringIncludes(
    under(r.summary, UNCHANGED),
    `${MINIMIST_EXPOSURE} (dev) from (root)`,
  );

  // Controls: demoting to development is reduced exposure, and development on
  // both sides is unchanged.
  const demoted = await run({ candidate: MINIMIST_DEV, base: MINIMIST });
  assertEquals(demoted.code, 0, demoted.stdout + demoted.stderr);
  assert(!demoted.summary.includes(NEW_HEADING), demoted.summary);
  const same = await run({ candidate: MINIMIST_DEV, base: MINIMIST_DEV });
  assertEquals(same.code, 0, same.stdout + same.stderr);
  assert(!same.summary.includes(NEW_HEADING), same.summary);
});

Deno.test("a new dependent of an already-installed vulnerable package fails", async () => {
  const withDependent = minimistSide((lock) => {
    lock.packages["node_modules/consumer"] = {
      version: "1.0.0",
      dependencies: { minimist: "^1.2.5" },
    };
    lock.packages[""].dependencies = {
      ...(lock.packages[""].dependencies as object),
      consumer: "1.0.0",
    };
  });
  const added = await run({ candidate: withDependent, base: MINIMIST });
  assertEquals(added.code, 1, added.stdout + added.stderr);
  const blocked = afterError(added.stdout);
  assertStringIncludes(
    blocked,
    `${MINIMIST_EXPOSURE} (prod) from node_modules/consumer`,
  );
  assert(!blocked.includes("from (root)"), blocked);

  // Controls: the same graph on both sides is unchanged, and dropping the
  // dependent is reduced exposure.
  const same = await run({ candidate: withDependent, base: withDependent });
  assertEquals(same.code, 0, same.stdout + same.stderr);
  const dropped = await run({ candidate: MINIMIST, base: withDependent });
  assertEquals(dropped.code, 0, dropped.stdout + dropped.stderr);
  assert(!dropped.summary.includes(NEW_HEADING), dropped.summary);
});

/**
 * minimist is installed only through consumer (root -> consumer -> minimist);
 * `withFeature` adds a package above consumer (root -> feature -> consumer), so
 * minimist's immediate dependent and install location are unchanged.
 */
function throughConsumer(withFeature: boolean): Side {
  return minimistSide((lock) => {
    lock.packages["node_modules/consumer"] = {
      version: "1.0.0",
      dependencies: { minimist: "^1.2.5" },
    };
    lock.packages[""].dependencies = { consumer: "1.0.0" };
    if (withFeature) {
      lock.packages["node_modules/feature"] = {
        version: "1.0.0",
        dependencies: { consumer: "1.0.0" },
      };
      lock.packages[""].dependencies = {
        consumer: "1.0.0",
        feature: "1.0.0",
      };
    }
  });
}

Deno.test("a new path above an existing dependent of a vulnerable package fails", async () => {
  const added = await run({
    candidate: throughConsumer(true),
    base: throughConsumer(false),
  });
  assertEquals(added.code, 1, added.stdout + added.stderr);
  const blocked = afterError(added.stdout);
  assertStringIncludes(
    blocked,
    `${MINIMIST_EXPOSURE} (prod) from node_modules/feature`,
  );
  assert(!blocked.includes("from node_modules/consumer"), blocked);
  assert(!blocked.includes("from (root)"), blocked);
  assertStringIncludes(
    under(added.summary, UNCHANGED),
    `${MINIMIST_EXPOSURE} (prod) from node_modules/consumer`,
  );

  // Controls: the same graph on both sides is unchanged, and removing the
  // added path is reduced exposure.
  const same = await run({
    candidate: throughConsumer(true),
    base: throughConsumer(true),
  });
  assertEquals(same.code, 0, same.stdout + same.stderr);
  assert(!same.summary.includes(NEW_HEADING), same.summary);
  const removed = await run({
    candidate: throughConsumer(false),
    base: throughConsumer(true),
  });
  assertEquals(removed.code, 0, removed.stdout + removed.stderr);
  assert(!removed.summary.includes(NEW_HEADING), removed.summary);
});

Deno.test("a dependent that resolves to another copy of the package is not a path", async () => {
  // consumer nests its own minimist, so it does not reach the top-level copy.
  const nested = minimistSide((lock) => {
    lock.packages["node_modules/consumer"] = {
      version: "1.0.0",
      dependencies: { minimist: "^1.2.5" },
    };
    lock.packages["node_modules/consumer/node_modules/minimist"] = {
      version: "1.2.8",
    };
    lock.packages[""].dependencies = {
      ...(lock.packages[""].dependencies as object),
      consumer: "1.0.0",
    };
  });
  const r = await run({ candidate: nested, base: MINIMIST });
  assertEquals(r.code, 0, r.stdout + r.stderr);
});

Deno.test("a finding at a node no dependent reaches fails closed", async () => {
  const orphan = minimistSide((lock) => {
    delete lock.packages[""].dependencies;
  });
  const r = await run({ candidate: orphan, base: MINIMIST });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(
    r.stderr,
    "::error::could not read the package versions for the npm audit findings from ./package-lock.json",
  );
  assert(!r.stdout.includes(BLOCKED), r.stdout);
});

Deno.test("a finding with an empty via fails closed, a clean report passes", async () => {
  // Derived from the minimist fixture: its only finding now lists no advisory,
  // so the filter would key nothing and the report would read as clean.
  const doc = JSON.parse(fx("minimist.audit.json"));
  doc.vulnerabilities.minimist.via = [];
  const r = await run({
    candidate: side(JSON.stringify(doc), fx("minimist.package-lock.json"), 1),
    base: CLEAN,
  });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(
    r.stderr,
    "::error::npm audit gave no readable result for ./package-lock.json (exit 1)",
  );
  assert(!r.summary.includes("No advisories in package-lock.json."), r.summary);

  const clean = await run({ candidate: CLEAN, base: CLEAN });
  assertEquals(clean.code, 0, clean.stdout + clean.stderr);
  assertStringIncludes(clean.summary, "No advisories in package-lock.json.");
});

Deno.test("a base with a package-lock.json but no package.json fails closed", async () => {
  // Without its own package.json, npm would audit the enclosing project (the
  // candidate), so the base's exposure would be masked.
  const r = await run({
    candidate: MINIMIST,
    base: { ...MINIMIST, manifest: false },
  });
  assertEquals(r.code, 1, r.stdout + r.stderr);
  assertStringIncludes(
    r.stderr,
    "::error::base has package-lock.json but no package.json, so npm audit cannot scan it",
  );
  assert(!r.stdout.includes(BLOCKED), r.stdout);

  // Positive control: the same base with its package.json passes, as its
  // exposure is unchanged.
  const control = await run({ candidate: MINIMIST, base: MINIMIST });
  assertEquals(control.code, 0, control.stdout + control.stderr);
  assertStringIncludes(under(control.summary, UNCHANGED), MINIMIST_EXPOSURE);
});

Deno.test("a scheduled run is plain npm audit at high severity", async () => {
  const pass = await run({
    event: "schedule",
    candidate: MINIMIST,
    base: CLEAN,
    scheduleExit: 0,
  });
  assertEquals(pass.code, 0, pass.stdout + pass.stderr);
  assertStringIncludes(pass.stdout, "fake npm: audit --audit-level=high");
  assertEquals(pass.summary, "");

  const fail = await run({
    event: "schedule",
    candidate: MINIMIST,
    base: CLEAN,
    scheduleExit: 1,
  });
  assertEquals(fail.code, 1, fail.stdout + fail.stderr);
  assertStringIncludes(fail.stdout, "fake npm: audit --audit-level=high");
  assertEquals(fail.summary, "");
});

Deno.test("template checks out the base for pull requests and is read-only", () => {
  const doc = template();
  const base = auditSteps().find((s) => s.with?.path === "base");
  assert(base, "a checkout into path base must exist");
  assertEquals(base.if, "github.event_name == 'pull_request'");
  assertStringIncludes(base.uses ?? "", "actions/checkout@");
  assertEquals(base.with, {
    ref: "${{ github.event.pull_request.base.sha }}",
    path: "base",
    "persist-credentials": false,
  });
  assertEquals(doc.permissions, { contents: "read" });
  // Every job except the schedule-only track job stays read-only (Issue #5717).
  for (const [name, job] of Object.entries(doc.jobs)) {
    if (name === "track") continue;
    assertEquals(
      job.permissions ?? doc.permissions,
      { contents: "read" },
      name,
    );
  }
  assertEquals(doc.jobs.track!.if, "github.event_name == 'schedule'");
  assertEquals(doc.jobs.track!.permissions, {
    contents: "read",
    issues: "write",
  });
});

/** Names of jobs whose effective permissions grant any write scope. */
function writeScopedJobs(doc: Doc): string[] {
  const grantsWrite = (p: unknown): boolean =>
    p === "write-all" ||
    (typeof p === "object" && p !== null &&
      Object.values(p).some((v) => v === "write"));
  return Object.entries(doc.jobs)
    .filter(([, job]) => grantsWrite(job.permissions ?? doc.permissions))
    .map(([name]) => name);
}

Deno.test("track is the only job with a write scope", () => {
  const doc = template();
  assertEquals(writeScopedJobs(doc), ["track"]);

  const widened = structuredClone(doc);
  widened.jobs.extra = {
    permissions: { contents: "read", issues: "write" },
    steps: [],
  };
  assertEquals(writeScopedJobs(widened), ["track", "extra"]);
});
