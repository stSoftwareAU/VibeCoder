// Issue #5717: the fleet npm-audit template's scheduled `track` job files,
// promotes and closes one tracking issue per advisory and package, so npm
// advisory exposure that a pull request passes as unchanged is always tracked.
// The tests need bash and jq on PATH, as CI provides. They run the real
// rendered "Track advisories" step under bash with a fake `npm` that mirrors
// the documented `npm audit` contract (exit 0 for no findings, 1 for findings,
// anything else a failure; it needs an existing lockfile, else `npm error code
// ENOLOCK` and a non-zero exit), a fake `curl` serving the npm registry's
// abbreviated metadata and the stateful fake `gh` (issues, and the
// `advisories/<id>` REST read) and harness shared with the Cargo tracking
// tests. The audit fixtures are verbatim npm 12.2.1 output; the advisory and
// registry records are synthetic, shaped as the documented responses. Contract
// sources:
//   https://docs.npmjs.com/cli/v11/commands/npm-audit
//   https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-audit.md
//   https://docs.github.com/en/rest/security-advisories/global-advisories
//   https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { type GhRunner, runAdvisoryTrack } from "../lib/advisory_track.ts";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  recheckFor,
} from "../lib/advisory_lifecycle.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import type { Issue } from "./support/fake_gh_issues.ts";
import { fakeOsv, osvVuln } from "./support/fake_osv.ts";
import {
  FAKE_DATE,
  SERVE_KEV,
  TrackHarness,
  withHarness,
} from "./support/track_harness.ts";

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

/** A `curl` that serves the registry's abbreviated metadata, as asked for. */
const FAKE_CURL = `#!/usr/bin/env bash
dir="$(dirname "$(dirname "$0")")"
url="\${@: -1}"
${SERVE_KEV}
case "$url" in https://registry.npmjs.org/*) ;; *) echo "curl: unexpected url" >&2; exit 1;; esac
case "$*" in *"Accept: application/vnd.npm.install-v1+json"*) ;; *) echo "curl: abbreviated metadata not requested" >&2; exit 1;; esac
file="$dir/registry/\${url#https://registry.npmjs.org/}"
[ -f "$file" ] || exit 22
cat "$file"
`;

/** One vulnerable-package entry of a GitHub global advisory. */
type Vuln = {
  ecosystem?: string;
  name: string;
  patched: string | null;
};

const MINIMIST_VULNS: Vuln[] = [
  { name: "minimist", patched: "0.2.4" },
  { name: "minimist", patched: "1.2.6" },
];
const MINIMIST_VERSIONS: [string, string?][] = [
  ["1.2.5"],
  ["1.2.6"],
  ["1.2.8"],
];

class Env extends TrackHarness {
  static async createEnv(): Promise<Env> {
    const tmp = await TrackHarness.setup({
      prefix: "npm-track-5717-",
      script: trackScript(),
      dirs: ["advisories", "registry"],
      tools: { npm: FAKE_NPM, curl: FAKE_CURL, date: FAKE_DATE },
    });
    const env = new Env(tmp, trackScript());
    // Pin the scan day so repeated runs never straddle midnight UTC.
    await env.scanDay("2026-12-01");
    await env.advisory("GHSA-xvch-5gv4-984h", MINIMIST_VULNS);
    await env.publish("minimist", MINIMIST_VERSIONS);
    return env;
  }

  /** Serves a global advisory; no vulnerabilities removes it (a 404). */
  async advisory(
    id: string,
    vulns: Vuln[] | null,
    mutate: (record: Fixture) => void = () => {},
  ): Promise<void> {
    const file = `${this.tmp}/advisories/${id}.json`;
    if (!vulns) return await Deno.remove(file).catch(() => {});
    const record = {
      ghsa_id: id,
      cve_id: null,
      vulnerabilities: vulns.map((v) => ({
        package: { ecosystem: v.ecosystem ?? "npm", name: v.name },
        vulnerable_version_range: "< 99.0.0",
        first_patched_version: v.patched,
      })),
    };
    mutate(record);
    await Deno.writeTextFile(file, JSON.stringify(record));
  }

  /**
   * Publishes a package's versions in the abbreviated metadata, each with an
   * optional deprecation message; no versions removes the package.
   */
  async publish(
    name: string,
    versions: [string, string?][] | null,
  ): Promise<void> {
    const file = `${this.tmp}/registry/${name.replaceAll("/", "%2F")}`;
    if (!versions) return await Deno.remove(file).catch(() => {});
    await Deno.writeTextFile(
      file,
      JSON.stringify({
        name,
        versions: Object.fromEntries(versions.map(([v, deprecated]) => [v, {
          name,
          version: v,
          ...(deprecated === undefined ? {} : { deprecated }),
        }])),
      }),
    );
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
const marker = (state: string, first: string, recheck: string) =>
  `<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h" state="${state}" first-seen="${first}" recheck="${recheck}" tracker="npm-audit" -->`;
const MARKER_START =
  '<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h" state="';

Deno.test({
  name:
    "Issue #5717: npm advisory with no fix is tracked once and deduplicated",
  fn: () =>
    withEnv(async (env) => {
      await env.scanDay("2026-12-01");
      const noFix = withFix(false);
      const r = await env.run(noFix);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.title, TITLE);
      assertEquals(issue.state, "open");
      const lines = issue.body.split("\n");
      // A deferred advisory is rechecked one week after the scan day.
      const first = "2026-12-01";
      const recheck = "2026-12-08T00:00:00Z";
      assertEquals(lines[0], marker("deferred", first, recheck));
      assertEquals(lines.slice(1), [
        "- Advisory aliases: GHSA-xvch-5gv4-984h",
        "- Dependency: npm:minimist",
        "- Affected resolved versions: 1.2.5",
        "- Severity (npm audit): critical",
        "- Vulnerable range (npm audit): >=1.0.0 <1.2.6",
        "- Advisory: https://github.com/advisories/GHSA-xvch-5gv4-984h",
        "- CVE id: none assigned in the GitHub advisory database",
        "- Exposure: node_modules/minimist in package-lock.json",
        "- Active exploitation: unknown (the advisory has no CVE id to look up)",
        "- Handling: internal vulnerability record. Do not copy it to a public repository",
        "- Fix suitability: deferred: npm audit found no fix it can apply to the current tree; a patched release may still exist behind the version range of a parent package (a tracked risk; pull requests keep passing while exposure is unchanged)",
        "- Fix availability date: none (no suitable fixed version is verified yet)",
        `- First seen: ${first}`,
        `- Next review: ${recheck} (every scheduled run still rechecks the fix and promotes this issue as soon as one is suitable)`,
        "- Remediation deadline: none defined by this workflow",
      ]);
      const again = await env.run(noFix);
      assertEquals(again.code, 0, again.stderr);
      assertEquals(await env.issues(), issues);
    }),
});

Deno.test({
  name: "Issue #5717: a deferred npm issue's review date matches recheckFor",
  fn: () =>
    withEnv(async (env) => {
      await env.scanDay("2026-12-01");
      const r = await env.run(withFix(false));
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
      const lines = issue.body.split("\n");
      assertEquals(lines[0], marker("deferred", "2026-12-01", owner));
      assertStringIncludes(lines.join("\n"), `\n- Next review: ${owner} (`);
    }),
});

Deno.test({
  name:
    "Issue #5717: a later deferred scan moves the npm review date on the same issue",
  fn: () =>
    withEnv(async (env) => {
      await env.scanDay("2026-12-01");
      assertEquals((await env.run(withFix(false))).code, 0);
      const [first] = await env.issues() as [Issue];
      assertEquals(
        first.body.split("\n")[0],
        marker("deferred", "2026-12-01", "2026-12-08T00:00:00Z"),
      );
      await env.scanDay("2026-12-03");
      const r = await env.run(withFix(false));
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      assertEquals(issues[0]!.number, first.number);
      const lines = issues[0]!.body.split("\n");
      // First seen stays on the first scan day; the review date moves on.
      assertEquals(
        lines[0],
        marker("deferred", "2026-12-01", "2026-12-10T00:00:00Z"),
      );
      assert(lines.includes("- First seen: 2026-12-01"), lines.join("\n"));
      assert(
        lines.some((l) =>
          l.startsWith("- Next review: 2026-12-10T00:00:00Z (")
        ),
        lines.join("\n"),
      );
    }),
});

Deno.test({
  name:
    "Issue #5717: promotion records the npm fix availability date and later scans keep it",
  fn: () =>
    withEnv(async (env) => {
      const line = (issue: Issue) =>
        issue.body.split("\n").find((l) =>
          l.startsWith("- Fix availability date: ")
        );
      await env.scanDay("2026-12-01");
      assertEquals((await env.run(withFix(false))).code, 0);
      const [deferred] = await env.issues() as [Issue];
      assertEquals(
        line(deferred),
        "- Fix availability date: none (no suitable fixed version is verified yet)",
      );
      await env.scanDay("2026-12-03");
      const r = await env.run(MINIMIST);
      assertEquals(r.code, 0, r.stderr);
      const [promoted] = await env.issues() as [Issue];
      assertEquals(promoted.number, deferred.number);
      assertEquals(
        line(promoted),
        "- Fix availability date: 2026-12-03 (the first scan that found a suitable fix)",
      );
      // A later scan that still finds the fix keeps the date and the issue.
      await env.scanDay("2026-12-10");
      const later = await env.run(MINIMIST);
      assertEquals(later.code, 0, later.stderr);
      assertEquals(await env.issues(), [promoted]);
    }),
});

Deno.test({
  name:
    "Issue #5717: an actionable npm issue filed before the fix availability line gets its next scan day",
  fn: () =>
    withEnv(async (env) => {
      await env.scanDay("2026-12-01");
      assertEquals((await env.run(MINIMIST)).code, 0);
      const [current] = await env.issues() as [Issue];
      // Rewrite the stored issue in the old shape: no fix availability line.
      const oldBody = current.body.split("\n").filter((l) =>
        !l.startsWith("- Fix availability date: ")
      ).join("\n");
      assert(oldBody !== current.body);
      const file = `${env.tmp}/state.json`;
      const state = JSON.parse(await Deno.readTextFile(file));
      state.issues[0].body = oldBody;
      await Deno.writeTextFile(file, JSON.stringify(state));
      await env.scanDay("2026-12-07");
      const r = await env.run(MINIMIST);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      assertEquals(issues[0]!.number, current.number);
      assertEquals(issues[0]!.comments, []);
      assertStringIncludes(
        issues[0]!.body,
        "\n- Fix availability date: 2026-12-07 (the first scan that found a suitable fix)\n",
      );
    }),
});

Deno.test({
  name:
    "Issue #5717: a new actionable npm issue records its scan day as the fix availability date",
  fn: () =>
    withEnv(async (env) => {
      await env.scanDay("2026-12-05");
      const r = await env.run(MINIMIST);
      assertEquals(r.code, 0, r.stderr);
      const [issue] = await env.issues() as [Issue];
      assertStringIncludes(
        issue.body,
        "\n- Fix availability date: 2026-12-05 (the first scan that found a suitable fix)\n",
      );
    }),
});

Deno.test({
  name:
    "Issue #5717: a deferred npm issue is promoted once when a semver-compatible fix appears",
  fn: () =>
    withEnv(async (env) => {
      await env.run(withFix(false));
      const [before] = await env.issues();
      const beforeMarker = before!.body.split("\n")[0]!;
      assertEquals(beforeMarker.includes(' recheck="" '), false);
      assertStringIncludes(beforeMarker, 'recheck="2026-12-08T00:00:00Z"');
      const r = await env.run(MINIMIST);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.number, before!.number);
      assertEquals(issue.state, "open");
      assertStringIncludes(issue.body, `${MARKER_START}actionable"`);
      assertStringIncludes(
        issue.body.split("\n")[0]!,
        ' recheck="" tracker="npm-audit" -->',
      );
      assertStringIncludes(
        issue.body,
        "- Next review: every scheduled run of this workflow",
      );
      assertStringIncludes(
        issue.body,
        "- Fix suitability: suitable: npm audit reports a compatible fix, updating minimist to 1.2.8; 1.2.6 is a patched version the advisory names, published, not deprecated and semver-compatible with every affected resolved version, so the repair adopts it straight away without waiting for the minimum dependency age (Issue #5878); the issue stays open until a fresh scan of the default branch no longer reports it",
      );
      assertEquals(issue.comments.length, 1);
      assertStringIncludes(
        issue.comments[0]!,
        "npm audit now reports a fix for this advisory, and a patched version the advisory names is published and not deprecated. Adopt straight away a non-yanked release that the advisory names as its fix, verified through quarantine_exemption.ts (Issue #5878), and confirm it is compatible.",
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
        "- Fix suitability: suitable: npm audit reports a compatible fix (npm audit fix); 1.2.6 is a patched version the advisory names, published, not deprecated and semver-compatible with every affected resolved version, so the repair adopts it straight away without waiting for the minimum dependency age (Issue #5878); the issue stays open until a fresh scan of the default branch no longer reports it",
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
      for (
        const id of [
          "GHSA-29mw-wpgm-hmr9",
          "GHSA-35jh-r3h4-6jhm",
          "GHSA-r5fr-rjxr-66jc",
          "GHSA-xxjr-mmjv-4gpg",
        ]
      ) await env.advisory(id, [{ name: "lodash", patched: "4.17.21" }]);
      await env.publish("lodash", [["4.17.20"], ["4.17.21"], ["4.18.1"]]);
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

/** The one issue's state marker value, and how many comments it has. */
async function stateOf(env: Env): Promise<[string, number]> {
  const [issue] = await env.issues();
  const m = issue!.body.match(/ state="([^"]*)" /);
  return [m![1]!, issue!.comments.length];
}

Deno.test({
  name:
    "Issue #5717: a fix that moves only a parent no advisory names stays deferred with no promotion",
  fn: async () => {
    const parent = withFix({
      name: "bar",
      version: "2.0.1",
      isSemVerMajor: false,
    });
    await withEnv(async (env) => {
      // Positive control: the same advisory and registry promote a fix that
      // moves the vulnerable package itself.
      assertEquals((await env.run(MINIMIST)).code, 0);
      assertEquals(await stateOf(env), ["actionable", 0]);
    });
    await withEnv(async (env) => {
      assertEquals((await env.run(withFix(false))).code, 0);
      assertEquals((await env.run(parent)).code, 0);
      assertEquals(await stateOf(env), ["deferred", 0]);
      const [issue] = await env.issues();
      assertStringIncludes(
        issue!.body,
        "- Fix suitability: deferred: npm audit reports a compatible fix, updating bar to 2.0.1, a release that no advisory names and whose age this workflow cannot judge, so it is not adopted until npm audit reports a fix that moves minimist itself (a tracked risk; pull requests keep passing while exposure is unchanged)",
      );
    });
  },
});

/** The minimist fixture with fixAvailable true and the given effects. */
function withTrueAndEffects(effects: unknown, omit = false): Audit {
  const obj = JSON.parse(MINIMIST.json);
  obj.vulnerabilities.minimist.fixAvailable = true;
  if (omit) delete obj.vulnerabilities.minimist.effects;
  else obj.vulnerabilities.minimist.effects = effects;
  return { ...MINIMIST, json: JSON.stringify(obj) };
}

Deno.test({
  name:
    "Issue #5717: fixAvailable true with installed dependents in effects stays deferred, and unreadable effects is unknown",
  fn: async () => {
    await withEnv(async (env) => {
      // Positive control: true with an empty effects list is promoted.
      assertEquals((await env.run(withTrueAndEffects([]))).code, 0);
      assertEquals(await stateOf(env), ["actionable", 0]);
    });
    await withEnv(async (env) => {
      assertEquals((await env.run(withTrueAndEffects(["bar"]))).code, 0);
      assertEquals(await stateOf(env), ["deferred", 0]);
      const [issue] = await env.issues();
      assertStringIncludes(
        issue!.body,
        "- Fix suitability: deferred: npm audit reports a compatible fix (npm audit fix) that moves only a parent of the vulnerable package, which the installed parent can reach only vulnerable versions of, a release that no advisory names and whose age this workflow cannot judge, so it is not adopted until npm audit reports a fix that moves minimist itself",
      );
    });
    for (
      const bad of [withTrueAndEffects(null, true), withTrueAndEffects("bar")]
    ) {
      await withEnv(async (env) => {
        assertEquals((await env.run(bad)).code, 1);
        assertEquals(await stateOf(env), ["unknown", 0]);
      });
    }
  },
});

Deno.test({
  name:
    "Issue #5900: a fix npm names for the package itself stays deferred while a parent also pins it, and unreadable effects is unknown",
  fn: async () => {
    const withEffects = (effects: unknown): Audit => {
      const obj = JSON.parse(MINIMIST.json);
      obj.vulnerabilities.minimist.fixAvailable = {
        name: "minimist",
        version: "1.2.8",
        isSemVerMajor: false,
      };
      obj.vulnerabilities.minimist.effects = effects;
      return { ...MINIMIST, json: JSON.stringify(obj) };
    };
    await withEnv(async (env) => {
      // Positive control: with nothing else pinning it, the fix is adopted.
      assertEquals((await env.run(withEffects([]))).code, 0);
      assertEquals(await stateOf(env), ["actionable", 0]);
    });
    await withEnv(async (env) => {
      assertEquals((await env.run(withFix(false))).code, 0);
      assertEquals((await env.run(withEffects(["bar"]))).code, 0);
      assertEquals(await stateOf(env), ["deferred", 0]);
      const [issue] = await env.issues();
      assertStringIncludes(issue!.body, "moves only a parent");
    });
    await withEnv(async (env) => {
      assertEquals((await env.run(withEffects("bar"))).code, 1);
      assertEquals(await stateOf(env), ["unknown", 0]);
    });
  },
});

Deno.test({
  name:
    "Issue #5717: a patched version that is not published, is deprecated or is incompatible is deferred",
  fn: async () => {
    const cases: [string, (env: Env) => Promise<void>, string][] = [
      [
        "not published",
        (env) => env.publish("minimist", [["1.2.5"], ["1.2.8"]]),
        "no published, non-deprecated patched version the advisory names is semver-compatible",
      ],
      [
        "deprecated",
        (env) =>
          env.publish("minimist", [["1.2.5"], ["1.2.6", "do not use"], [
            "1.2.8",
          ]]),
        "no published, non-deprecated patched version the advisory names is semver-compatible",
      ],
      [
        "another major",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", [{
            name: "minimist",
            patched: "2.0.0",
          }]).then(() => env.publish("minimist", [["1.2.5"], ["2.0.0"]])),
        "no published, non-deprecated patched version the advisory names is semver-compatible",
      ],
      [
        "no patched version",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", [{
            name: "minimist",
            patched: null,
          }]),
        "but the advisory names no patched version, so there is no fix to adopt yet",
      ],
    ];
    for (const [label, arrange, note] of cases) {
      await withEnv(async (env) => {
        await arrange(env);
        const r = await env.run(MINIMIST);
        assertEquals(r.code, 0, `${label}: ${r.stderr}`);
        assertEquals(await stateOf(env), ["deferred", 0], label);
        assertStringIncludes((await env.issues())[0]!.body, note);
      });
    }
  },
});

Deno.test({
  name:
    "Issue #5717: an advisory or registry lookup that cannot answer is unknown, fails the run and leaves an existing issue as it is",
  fn: async () => {
    const cases: [string, (env: Env) => Promise<void>, string][] = [
      [
        "advisory 404",
        (env) => env.advisory("GHSA-xvch-5gv4-984h", null),
        "the GitHub advisory database did not answer, so the advisory's aliases and fix cannot be verified",
      ],
      [
        "advisory without first_patched_version",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", MINIMIST_VULNS, (r) => {
            for (const v of r.vulnerabilities) delete v.first_patched_version;
          }),
        "the GitHub advisory database did not answer, so the advisory's aliases and fix cannot be verified",
      ],
      [
        "advisory for another id",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", MINIMIST_VULNS, (r) => {
            r.ghsa_id = "GHSA-aaaa-bbbb-cccc";
          }),
        "the GitHub advisory database did not answer, so the advisory's aliases and fix cannot be verified",
      ],
      [
        "advisory lists another ecosystem only",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", [{
            ecosystem: "pip",
            name: "minimist",
            patched: "1.2.6",
          }]),
        "the advisory lists no npm package named minimist",
      ],
      [
        "unreadable patched version",
        (env) =>
          env.advisory("GHSA-xvch-5gv4-984h", [{
            name: "minimist",
            patched: "1.2.6-beta.1",
          }]),
        "a patched version or an affected version is not one this workflow can read",
      ],
      [
        "registry 404",
        (env) => env.publish("minimist", null),
        "the npm registry did not answer, so no fix can be verified",
      ],
    ];
    for (const [label, arrange, note] of cases) {
      await withEnv(async (env) => {
        await arrange(env);
        const r = await env.run(MINIMIST);
        assertEquals(r.code, 1, label);
        assertStringIncludes(
          r.stderr,
          "::error::the fix or aliases of an advisory could not be determined; its tracking issue was not promoted or closed",
        );
        assertEquals(await stateOf(env), ["unknown", 0], label);
        assertStringIncludes((await env.issues())[0]!.body, note);
      });
      await withEnv(async (env) => {
        assertEquals((await env.run(withFix(false))).code, 0);
        const before = await env.issues();
        await arrange(env);
        assertEquals((await env.run(MINIMIST)).code, 1, label);
        assertEquals(await env.issues(), before, label);
      });
    }
  },
});

const CVE_ALIASES_MARKER =
  '<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h,CVE-2021-44906" state="';

Deno.test({
  name: "Issue #5717: an npm advisory's CVE id is recorded as an alias",
  fn: () =>
    withEnv(async (env) => {
      await env.advisory(
        "GHSA-xvch-5gv4-984h",
        MINIMIST_VULNS,
        (r) => r.cve_id = "CVE-2021-44906",
      );
      const r = await env.run(withFix(false));
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertStringIncludes(issue.body.split("\n")[0]!, CVE_ALIASES_MARKER);
      assertStringIncludes(
        issue.body,
        "- Advisory aliases: GHSA-xvch-5gv4-984h, CVE-2021-44906",
      );
      assertStringIncludes(issue.body, "- CVE id: CVE-2021-44906");
    }),
});

Deno.test({
  name:
    "Issue #5717: an existing GHSA-only npm issue is updated in place when the CVE id appears",
  fn: () =>
    withEnv(async (env) => {
      const noFix = withFix(false);
      assertEquals((await env.run(noFix)).code, 0);
      const [before] = await env.issues();
      assertStringIncludes(
        before!.body.split("\n")[0]!,
        'aliases="GHSA-xvch-5gv4-984h" state="',
      );

      await env.advisory(
        "GHSA-xvch-5gv4-984h",
        MINIMIST_VULNS,
        (r) => r.cve_id = "CVE-2021-44906",
      );
      const r = await env.run(noFix);
      assertEquals(r.code, 0, r.stderr);
      const issues = await env.issues();
      assertEquals(issues.length, 1);
      const [issue] = issues as [Issue];
      assertEquals(issue.number, before!.number);
      assertEquals(issue.state, "open");
      assertStringIncludes(issue.body.split("\n")[0]!, CVE_ALIASES_MARKER);
      assertStringIncludes(issue.body, "- CVE id: CVE-2021-44906");
      assertEquals(issue.comments, []);

      const again = await env.run(noFix);
      assertEquals(again.code, 0, again.stderr);
      assertEquals(await env.issues(), issues);
    }),
});

Deno.test({
  name:
    "Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run",
  fn: async () => {
    await withEnv(async (env) => {
      // Positive control: the same run with the advisory served is deferred.
      const r = await env.run(withFix(false));
      assertEquals(r.code, 0, r.stderr);
      assertEquals(await stateOf(env), ["deferred", 0]);
    });
    await withEnv(async (env) => {
      await env.advisory("GHSA-xvch-5gv4-984h", null);
      const r = await env.run(withFix(false));
      assertEquals(r.code, 1);
      assertStringIncludes(
        r.stderr,
        "::warning::the GitHub advisory database gave no readable record of GHSA-xvch-5gv4-984h; its aliases and fix are unknown",
      );
      assertStringIncludes(
        r.stderr,
        "::error::the fix or aliases of an advisory could not be determined; its tracking issue was not promoted or closed",
      );
      assertEquals(await stateOf(env), ["unknown", 0]);
      const [issue] = await env.issues();
      assertStringIncludes(
        issue!.body,
        "- CVE id: unknown (the GitHub advisory database did not answer)",
      );
    });
  },
});

Deno.test({
  name:
    "Issue #5717: an unsafe or missing cve_id makes the advisory unreadable and unknown",
  fn: async () => {
    await withEnv(async (env) => {
      // Positive control: a valid CVE id is accepted.
      await env.advisory(
        "GHSA-xvch-5gv4-984h",
        MINIMIST_VULNS,
        (r) => r.cve_id = "CVE-2021-44906",
      );
      assertEquals((await env.run(withFix(false))).code, 0);
      assertEquals(await stateOf(env), ["deferred", 0]);
    });
    const cases: [string, (r: Fixture) => void][] = [
      ["unsafe cve_id", (r) => r.cve_id = 'CVE-2021-1" --> x'],
      ["cve_id not a string", (r) => r.cve_id = 44906],
      ["missing cve_id", (r) => delete r.cve_id],
    ];
    for (const [label, mutate] of cases) {
      await withEnv(async (env) => {
        await env.advisory("GHSA-xvch-5gv4-984h", MINIMIST_VULNS, mutate);
        const r = await env.run(withFix(false));
        assertEquals(r.code, 1, label);
        assertStringIncludes(
          r.stderr,
          "::warning::the GitHub advisory database gave no readable record of GHSA-xvch-5gv4-984h; its aliases and fix are unknown",
        );
        assertEquals(await stateOf(env), ["unknown", 0], label);
        const [issue] = await env.issues();
        assertEquals(issue!.body.includes("--> x"), false, label);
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

// Issue #6194: `advisory-track` and this template both key issues
// `npm:<package>`. The tests below run both real writers over one issue store.

const LODASH_GHSA = "GHSA-7p2c-4hm3-jw9x";
const MINIMIST_GHSA = "GHSA-xvch-5gv4-984h";
const CLEAN: Audit = {
  json: fx("clean.audit.json"),
  exit: 0,
  lock: fx("clean.package-lock.json"),
};

/** The harness's fake `gh`, as `advisory-track` calls it. */
function fakeGhRunner(env: Env): GhRunner {
  return async (args, stdin) => {
    // The fake only answers the template's `--jq` form of `repo view`.
    if (args[0] === "repo") {
      return { code: 0, stdout: '{"visibility":"PRIVATE"}', stderr: "" };
    }
    const child = new Deno.Command(`${env.tmp}/bin/gh`, {
      args,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    if (stdin !== undefined) {
      await writer.write(new TextEncoder().encode(stdin));
    }
    await writer.close();
    const out = await child.output();
    const text = new TextDecoder();
    return {
      code: out.code,
      stdout: text.decode(out.stdout),
      stderr: text.decode(out.stderr),
    };
  };
}

/** Runs `advisory-track` over a Deno lock holding `packages`. */
async function denoTrack(
  env: Env,
  packages: string[],
  now = "2026-12-01T00:00:00.000Z",
): Promise<void> {
  const files: Record<string, string> = {
    "deno.lock": JSON.stringify({
      version: "5",
      npm: Object.fromEntries(packages.map((k) => [k, {}])),
    }),
    "deno.json": JSON.stringify({ minimumDependencyAge: "P1D" }),
  };
  const r = await runAdvisoryTrack(
    { repo: "example/repo", locks: "deno.lock" },
    {
      readTextFile: (p) => Promise.resolve(files[p]!),
      osv: {
        fetch: fakeOsv({
          "lodash@4.17.20": [LODASH_GHSA],
          "minimist@1.2.5": [MINIMIST_GHSA],
        }, [
          osvVuln(LODASH_GHSA, "lodash"),
          osvVuln(MINIMIST_GHSA, "minimist"),
        ]),
        fetchTimeData: () => Promise.reject(new Error("registry down")),
        fetchCrateVersions: () => Promise.reject(new Error("crates.io down")),
        now: new Date(now),
      },
      gh: fakeGhRunner(env),
      readDir: (p) => Promise.reject(new Error(`ENOENT: ${p}`)),
      knownExploitedCves: () => Promise.resolve(new Set()),
      now: new Date(now),
    },
  );
  assert(r.success, r.message);
}

async function npmTrack(env: Env, audit: Audit): Promise<void> {
  const r = await env.run(audit);
  assertEquals(r.code, 0, r.stderr);
}

const LODASH = ["lodash@4.17.20"];
const MINIMIST_PKG = ["minimist@1.2.5"];
const LODASH_TITLE = `Dependency advisory ${LODASH_GHSA} in npm:lodash`;

/** Each issue's title and state, in the order filed. */
const states = async (env: Env) =>
  (await env.issues()).map((i) => [i.title, i.state]);

const trackerOf = (issue: Issue) =>
  / tracker="([^"]*)" -->$/.exec(issue.body.split("\n")[0]!)?.[1];

/**
 * Rewrites the stored markers into the form without a tracker, asserting that
 * `expected` of them carried one.
 */
async function stripTrackers(env: Env, expected: number): Promise<Issue[]> {
  const file = `${env.tmp}/state.json`;
  const state = JSON.parse(await Deno.readTextFile(file));
  let stripped = 0;
  for (const issue of state.issues as Issue[]) {
    const old = issue.body.replace(/^(.*?) tracker="[^"]*" -->/, "$1 -->");
    if (old !== issue.body) stripped++;
    issue.body = old;
  }
  assertEquals(stripped, expected);
  await Deno.writeTextFile(file, JSON.stringify(state));
  return state.issues;
}

Deno.test({
  name:
    "Issue #6194: each tracker leaves open the issue only the other finds, and closes its own",
  fn: async () => {
    await withEnv(async (env) => {
      const noFix = withFix(false);
      for (let round = 0; round < 2; round++) {
        await denoTrack(env, LODASH);
        await npmTrack(env, noFix);
      }
      assertEquals(await states(env), [
        [LODASH_TITLE, "open"],
        [TITLE, "open"],
      ]);
      assertEquals((await env.issues()).map((i) => i.comments), [[], []]);
      await denoTrack(env, []);
      assertEquals(await states(env), [
        [LODASH_TITLE, "closed"],
        [TITLE, "open"],
      ]);
      await npmTrack(env, CLEAN);
      assertEquals(await states(env), [
        [LODASH_TITLE, "closed"],
        [TITLE, "closed"],
      ]);
    });
    await withEnv(async (env) => {
      await npmTrack(env, withFix(false));
      await denoTrack(env, LODASH);
      await npmTrack(env, CLEAN);
      assertEquals(await states(env), [
        [TITLE, "closed"],
        [LODASH_TITLE, "open"],
      ]);
    });
  },
});

Deno.test({
  name:
    "Issue #6194: an advisory both trackers find has one stable issue per tracker",
  fn: async () => {
    for (const gone of ["advisory-track", "npm-audit"]) {
      await withEnv(async (env) => {
        const noFix = withFix(false);
        for (let round = 0; round < 2; round++) {
          await denoTrack(env, MINIMIST_PKG);
          await npmTrack(env, noFix);
        }
        const issues = await env.issues();
        assertEquals(issues.map((i) => [trackerOf(i), i.state, i.comments]), [
          ["advisory-track", "open", []],
          ["npm-audit", "open", []],
        ]);
        if (gone === "advisory-track") await denoTrack(env, []);
        else await npmTrack(env, CLEAN);
        assertEquals(
          (await env.issues()).map((i) => [trackerOf(i), i.state]),
          [
            ["advisory-track", gone === "advisory-track" ? "closed" : "open"],
            ["npm-audit", gone === "npm-audit" ? "closed" : "open"],
          ],
        );
      });
    }
  },
});

Deno.test({
  name:
    "Issue #6194: an issue filed before the marker named its tracker stays with its writer",
  fn: () =>
    withEnv(async (env) => {
      const noFix = withFix(false);
      await denoTrack(env, LODASH);
      await npmTrack(env, noFix);
      const later = "2026-12-03T00:00:00.000Z";
      await env.scanDay("2026-12-03");

      // The template leaves the other's issue alone and updates its own.
      let [lodash, minimist] = await stripTrackers(env, 2) as [Issue, Issue];
      await npmTrack(env, noFix);
      let issues = await env.issues();
      assertEquals(issues.length, 2);
      assertEquals(issues[0], lodash);
      assertEquals(issues[1]!.number, minimist.number);
      assertEquals(issues[1]!.state, "open");
      assertEquals(trackerOf(issues[1]!), "npm-audit");
      assertStringIncludes(issues[1]!.body, ' first-seen="2026-12-01" ');

      // And the same the other way round.
      [lodash, minimist] = await stripTrackers(env, 1) as [Issue, Issue];
      await denoTrack(env, LODASH, later);
      issues = await env.issues();
      assertEquals(issues.length, 2);
      assertEquals(issues[1], minimist);
      assertEquals(issues[0]!.number, lodash.number);
      assertEquals(issues[0]!.state, "open");
      assertEquals(trackerOf(issues[0]!), "advisory-track");
      assertStringIncludes(
        issues[0]!.body,
        ' first-seen="2026-12-01T00:00:00.000Z" ',
      );
    }),
});

Deno.test({
  name:
    "Issue #6194: an older-format issue whose advisory is gone is closed by its own tracker only",
  fn: async () => {
    for (const gone of ["advisory-track", "npm-audit"]) {
      await withEnv(async (env) => {
        await denoTrack(env, LODASH);
        await npmTrack(env, withFix(false));
        await stripTrackers(env, 2);
        if (gone === "advisory-track") await denoTrack(env, []);
        else await npmTrack(env, CLEAN);
        assertEquals(await states(env), [
          [LODASH_TITLE, gone === "advisory-track" ? "closed" : "open"],
          [TITLE, gone === "npm-audit" ? "closed" : "open"],
        ]);
      });
    }
  },
});
