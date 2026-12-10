// Issue #5717: the fleet npm-audit template's scheduled `track` job files,
// promotes and closes one tracking issue per advisory and package, so npm
// advisory exposure that a pull request passes as unchanged is always tracked.
// The tests need bash and jq on PATH, as CI provides. They run the real
// rendered "Track advisories" step under bash with a fake `npm` that mirrors
// the documented `npm audit` contract (exit 0 for no findings, 1 for findings,
// anything else a failure; it needs an existing lockfile, else `npm error code
// ENOLOCK` and a non-zero exit) and the stateful fake `gh` and harness shared
// with the Cargo tracking tests. The audit fixtures are verbatim npm 12.2.1
// output. Contract sources:
//   https://docs.npmjs.com/cli/v11/commands/npm-audit
//   https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-audit.md

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import type { Issue } from "./support/fake_gh_issues.ts";
import { TrackHarness, withHarness } from "./support/track_harness.ts";

const FIXTURES = new URL("./fixtures/npm_audit/", import.meta.url);
const fx = (name: string): string =>
  Deno.readTextFileSync(new URL(name, FIXTURES));

// deno-lint-ignore no-explicit-any
type Fixture = any;

// deno-lint-ignore no-explicit-any
type Step = Record<string, any>;

function doc() {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "npm-audit")!;
  // deno-lint-ignore no-explicit-any
  return parse(spec.template) as any;
}

function trackScript(): string {
  const step = (doc().jobs.track.steps as Step[]).find((s) =>
    s.name === "Track advisories"
  );
  assert(step, "Track advisories step must exist");
  return step.run as string;
}

interface Audit {
  json: string;
  exit: number;
  /** package-lock.json contents; null leaves the file out. */
  lock?: string | null;
  manifest?: boolean;
}

const MINIMIST: Audit = {
  json: fx("minimist.audit.json"),
  exit: 1,
  lock: fx("minimist.package-lock.json"),
};

/** The real minimist fixture with only its fixAvailable replaced. */
function withFix(fix: unknown, omit = false): Audit {
  const obj = JSON.parse(MINIMIST.json);
  if (omit) delete obj.vulnerabilities.minimist.fixAvailable;
  else obj.vulnerabilities.minimist.fixAvailable = fix;
  return { ...MINIMIST, json: JSON.stringify(obj) };
}

const FAKE_NPM = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
if [ ! -f package-lock.json ]; then
  echo "npm error code ENOLOCK" >&2
  echo "npm error audit This command requires an existing lockfile." >&2
  exit 1
fi
[ "$1" = "audit" ] && [ "$2" = "--json" ] && [ "$3" = "--package-lock-only" ] && [ "$4" = "--audit-level=low" ] || exit 99
cat "$dir/audit.json"
exit "$(cat "$dir/audit.exit")"
`;

class Env extends TrackHarness {
  static async createEnv(): Promise<Env> {
    const tmp = await TrackHarness.setup({
      prefix: "npm-track-5717-",
      script: trackScript(),
      tools: { npm: FAKE_NPM },
    });
    return new Env(tmp, trackScript());
  }

  run(a: Audit) {
    return this.runStep({
      "audit.json": a.json,
      "audit.exit": String(a.exit),
    }, {
      "package-lock.json": a.lock === null ? null : a.lock ?? MINIMIST.lock!,
      "package.json": a.manifest === false ? null : "{}",
    });
  }
}

function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  return withHarness(() => Env.createEnv(), fn);
}

const TITLE = "Dependency advisory GHSA-xvch-5gv4-984h in npm:minimist";
const marker = (state: string, first: string) =>
  `<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h" state="${state}" first-seen="${first}" recheck="" -->`;
const MARKER_START =
  '<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h" state="';

Deno.test({
  name:
    "Issue #5717: npm advisory with no fix is tracked once and deduplicated",
  fn: () =>
    withEnv(async (env) => {
      const noFix = withFix(false);
      const r = await env.run(noFix);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.title, TITLE);
      assertEquals(issue.state, "open");
      const lines = issue.body.split("\n");
      assertEquals(
        lines[0]!.replace(/first-seen="[^"]*"/, 'first-seen="X"'),
        marker("deferred", "X"),
      );
      assertEquals(lines.slice(1), [
        "- Advisory aliases: GHSA-xvch-5gv4-984h",
        "- Dependency: npm:minimist",
        "- Affected resolved versions: 1.2.5",
        "- Severity (npm audit): critical",
        "- Vulnerable range (npm audit): >=1.0.0 <1.2.6",
        "- Advisory: https://github.com/advisories/GHSA-xvch-5gv4-984h",
        "- Fix suitability: deferred: npm audit found no fix it can apply to the current tree; a patched release may still exist behind the version range of a parent package (a tracked risk; pull requests keep passing while exposure is unchanged)",
        lines[8]!,
        "- Next review: every scheduled run of this workflow",
        "- Remediation deadline: none defined by this workflow",
      ]);
      assert(lines[8]!.startsWith("- First seen: 20"));

      const again = await env.run(noFix);
      assertEquals(again.code, 0, again.stderr);
      assertEquals(await env.issues(), issues);
    }),
});

Deno.test({
  name:
    "Issue #5717: a deferred npm issue is promoted once when a semver-compatible fix appears",
  fn: () =>
    withEnv(async (env) => {
      await env.run(withFix(false));
      const [before] = await env.issues();
      const r = await env.run(MINIMIST);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.number, before!.number);
      assertEquals(issue.state, "open");
      assertStringIncludes(issue.body, `${MARKER_START}actionable"`);
      assertStringIncludes(
        issue.body,
        "- Fix suitability: npm audit reports a compatible fix, updating minimist to 1.2.8; this workflow checks neither the age of the release nor whether the advisory names it as the fix; the repair adopts straight away a non-yanked release that the advisory names as its fix, verified through quarantine_exemption.ts (Issue #5878), and selects any other moved version only outside the minimum dependency age of the repository, so the issue stays open until a fresh scan of the default branch no longer reports it",
      );
      assertEquals(issue.comments.length, 1);
      assertStringIncludes(
        issue.comments[0]!,
        "npm audit now reports a fix for this advisory. Adopt straight away a non-yanked release that the advisory names as its fix, verified through quarantine_exemption.ts (Issue #5878); select any other version only outside the repository's minimum dependency age, and confirm it is compatible and not deprecated.",
      );
      assertEquals(
        issue.body.includes("not held back by the minimum dependency age"),
        false,
      );

      const again = await env.run(MINIMIST);
      assertEquals(again.code, 0, again.stderr);
      assertEquals((await env.issues())[0]!.comments.length, 1);
    }),
});

Deno.test({
  name:
    "Issue #5717: fixAvailable true is actionable and a semver-major fix is deferred",
  fn: async () => {
    await withEnv(async (env) => {
      assertEquals((await env.run(withFix(true))).code, 0);
      const [issue] = await env.issues();
      assertStringIncludes(issue!.body, `${MARKER_START}actionable"`);
      assertStringIncludes(
        issue!.body,
        "- Fix suitability: npm audit reports a compatible fix (npm audit fix); this workflow checks neither the age of the release nor whether the advisory names it as the fix; the repair adopts straight away a non-yanked release that the advisory names as its fix, verified through quarantine_exemption.ts (Issue #5878), and selects any other moved version only outside the minimum dependency age of the repository, so the issue stays open until a fresh scan of the default branch no longer reports it",
      );
    });
    await withEnv(async (env) => {
      const major = withFix({
        name: "minimist",
        version: "2.0.0",
        isSemVerMajor: true,
      });
      assertEquals((await env.run(major)).code, 0);
      const [issue] = await env.issues();
      assertStringIncludes(issue!.body, `${MARKER_START}deferred"`);
      assertStringIncludes(
        issue!.body,
        "- Fix suitability: deferred: the only fix npm audit reports, updating minimist to 2.0.0, is a semver-major update, so it is not a compatible fix (a tracked risk; pull requests keep passing while exposure is unchanged)",
      );
    });
  },
});

Deno.test({
  name:
    "Issue #5717: an unreadable npm fix is unknown, fails the run and leaves an existing issue as it is",
  fn: async () => {
    for (const bad of [withFix(null, true), withFix("yes")]) {
      await withEnv(async (env) => {
        const r = await env.run(bad);
        assertEquals(r.code, 1);
        const [issue] = await env.issues();
        assertStringIncludes(issue!.body, `${MARKER_START}unknown"`);
        assertStringIncludes(
          issue!.body,
          "- Fix suitability: unknown: npm audit gave no readable fix availability; the scheduled run fails until this is determined",
        );
      });
    }
    await withEnv(async (env) => {
      await env.run(withFix(false));
      const before = await env.issues();
      const r = await env.run(withFix("yes"));
      assertEquals(r.code, 1);
      assertEquals(await env.issues(), before);
    });
  },
});

Deno.test({
  name:
    "Issue #5717: several npm advisories get one issue per advisory and package",
  fn: () =>
    withEnv(async (env) => {
      const r = await env.run({
        json: fx("lodash_minimist.audit.json"),
        exit: 1,
        lock: fx("lodash_minimist.package-lock.json"),
      });
      assertEquals(r.code, 0, r.stderr);
      const titles = (await env.issues()).map((i) => i.title).sort();
      assertEquals(titles, [
        "Dependency advisory GHSA-29mw-wpgm-hmr9 in npm:lodash",
        "Dependency advisory GHSA-35jh-r3h4-6jhm in npm:lodash",
        "Dependency advisory GHSA-r5fr-rjxr-66jc in npm:lodash",
        "Dependency advisory GHSA-xvch-5gv4-984h in npm:minimist",
        "Dependency advisory GHSA-xxjr-mmjv-4gpg in npm:lodash",
      ]);
      const lodash = (await env.issues()).find((i) =>
        i.title.includes("GHSA-35jh-r3h4-6jhm")
      )!;
      assertStringIncludes(
        lodash.body,
        "- Affected resolved versions: 4.17.20",
      );
      assertStringIncludes(lodash.body, "- Severity (npm audit): high");
    }),
});

Deno.test({
  name:
    "Issue #5717: a resolved npm advisory is closed and a duplicate is closed into the oldest",
  fn: () =>
    withEnv(async (env) => {
      await env.run(withFix(false));
      const dup = await env.seed((await env.issues())[0]!.body);
      assertEquals(dup, 2);
      assertEquals((await env.run(withFix(false))).code, 0);
      let issues = await env.issues();
      assertEquals(issues.map((i) => [i.number, i.state]), [[1, "open"], [
        2,
        "closed",
      ]]);
      assertEquals(issues[1]!.comments, ["Duplicate of #1."]);

      const clean = {
        json: fx("clean.audit.json"),
        exit: 0,
        lock: fx("clean.package-lock.json"),
      };
      assertEquals((await env.run(clean)).code, 0);
      issues = await env.issues();
      assertEquals(issues.map((i) => i.state), ["closed", "closed"]);
      assertEquals(issues[0]!.comments, [
        "The advisory is no longer reported for this lockfile.",
      ]);
    }),
});

Deno.test({
  name:
    "Issue #5717: a failed or unreadable npm scan, or a missing lockfile, changes no issue",
  fn: async () => {
    const cases: [string, Audit, string][] = [
      ["exit 2", { ...MINIMIST, exit: 2 }, "could not scan package-lock.json"],
      [
        "registry error",
        { ...MINIMIST, json: fx("registry_error.json"), exit: 1 },
        "gave no readable result",
      ],
      [
        "no lockfile",
        { ...MINIMIST, lock: null },
        "package-lock.json is missing",
      ],
      [
        "no manifest",
        { ...MINIMIST, manifest: false },
        "package.json is missing",
      ],
    ];
    for (const [label, audit, message] of cases) {
      await withEnv(async (env) => {
        // Positive control: a good run first creates the issue.
        assertEquals((await env.run(withFix(false))).code, 0, label);
        const before = await env.issues();
        assertEquals(before.length, 1);
        const r = await env.run(audit);
        assertEquals(r.code, 1, label);
        assertStringIncludes(r.stderr, message);
        assertStringIncludes(r.stderr, "no tracking issue was changed");
        assertEquals(await env.issues(), before, label);
      });
    }
  },
});

Deno.test({
  name: "Issue #5717: an unsafe npm value fails and changes no issue",
  fn: async () => {
    for (const name of ["min`touch x`", "min\nimist", "Min"]) {
      await withEnv(async (env) => {
        const obj = JSON.parse(MINIMIST.json);
        obj.vulnerabilities.minimist.via[0].name = name;
        const r = await env.run({ ...MINIMIST, json: JSON.stringify(obj) });
        assertEquals(r.code, 1, JSON.stringify(name));
        assertStringIncludes(
          r.stderr,
          "an npm audit value is not safe to write into an issue",
        );
        assertEquals(await env.issues(), []);
      });
    }
    // Each bad value is the only change to the valid fixture, which the
    // positive control (first case) shows is accepted.
    await withEnv(async (env) => {
      assertEquals((await env.run(MINIMIST)).code, 0);
    });
    const cases: [string, (o: Fixture, lock: Fixture) => void][] = [
      ["range", (o) => o.vulnerabilities.minimist.via[0].range = "<1.2.6`x`"],
      [
        "ghsa id",
        (o) =>
          o.vulnerabilities.minimist.via[0].url =
            "https://github.com/advisories/GHSA-xvch-5gv4-984h-extra",
      ],
      [
        "version",
        (_, lock) =>
          lock.packages["node_modules/minimist"].version = "1.2.5`x`",
      ],
      [
        "severity",
        (o) => o.vulnerabilities.minimist.via[0].severity = "urgent",
      ],
    ];
    for (const [label, mutate] of cases) {
      await withEnv(async (env) => {
        const obj = JSON.parse(MINIMIST.json);
        const lock = JSON.parse(MINIMIST.lock!);
        mutate(obj, lock);
        const r = await env.run({
          ...MINIMIST,
          json: JSON.stringify(obj),
          lock: JSON.stringify(lock),
        });
        assertEquals(r.code, 1, label);
        assertStringIncludes(
          r.stderr,
          "an npm audit value is not safe to write into an issue",
        );
        assertEquals(await env.issues(), [], label);
      });
    }
  },
});

Deno.test("Issue #5717: only the scheduled npm track job can write issues", () => {
  const d = doc();
  assertEquals(d.permissions, { contents: "read" });
  assertEquals(d.jobs.audit.permissions, undefined);
  assertEquals(d.jobs.track.if, "github.event_name == 'schedule'");
  assertEquals(d.jobs.track.permissions, { contents: "read", issues: "write" });
});
