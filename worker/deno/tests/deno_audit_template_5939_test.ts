// Issue #5939: the Deno audit template. Its real rendered steps run under bash
// against real git repositories and this checkout's own advisory commands. The
// lockfiles used list no package, so no advisory service is asked.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  DENO_ADVISORY_TOOL_COMMIT,
  WORKFLOW_SPECS,
} from "../lib/workflow_definitions.ts";
import { git, gitOk } from "./support/git_repo_fixture.ts";

const CHECKOUT = new URL("../../..", import.meta.url).pathname
  .replace(/\/$/, "");
const EMPTY_LOCK = '{"version":"5"}\n';

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;
const spec = WORKFLOW_SPECS.find((s) => s.id === "deno-audit")!;
const jobs = (parse(spec.template) as Json).jobs as Record<string, Json>;

function script(job: string, name: string): string {
  const step = jobs[job]!.steps.find((s: Json) => s.name === name);
  assert(step, `no "${name}" step`);
  return step.run;
}

/**
 * A workspace as the checkout steps leave it: `candidate/` and `vibecoder/`.
 * `tool` replaces this checkout's `mod.ts` with a stand-in, and `ghCases` are
 * shell `case` arms the fake `gh` tries first.
 */
async function withWorkspace(
  candidate: Record<string, string>,
  run: (
    bash: (text: string, env?: Record<string, string>) => Promise<{
      code: number;
      text: string;
    }>,
    workspace: string,
  ) => Promise<void>,
  { tool, ghCases = "" }: { tool?: string; ghCases?: string } = {},
) {
  const tmp = await Deno.makeTempDir({ prefix: "deno-audit-5939-" });
  try {
    const origin = `${tmp}/origin`;
    await Deno.mkdir(origin);
    const g = (...args: string[]) => gitOk(args, origin);
    const write = async (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) {
        const file = `${origin}/${path}`;
        await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), {
          recursive: true,
        });
        await Deno.writeTextFile(file, text);
      }
      await g("add", ".");
    };
    await g("init", "--quiet", "-b", "main");
    await g("config", "user.email", "t@example.com");
    await g("config", "user.name", "T");
    await g("config", "commit.gpgsign", "false");
    await write({ "base.txt": "base\n" });
    await g("commit", "--quiet", "-m", "base");
    await g("checkout", "--quiet", "-b", "change");
    await write(candidate);
    await g("commit", "--quiet", "-m", "change");
    await g("checkout", "--quiet", "main");
    await g("merge", "--quiet", "--no-ff", "-m", "test merge", "change");

    const workspace = `${tmp}/workspace`;
    await Deno.mkdir(workspace);
    await gitOk([
      "clone",
      "--quiet",
      "--depth",
      "2",
      `file://${origin}`,
      "candidate",
    ], workspace);
    if (tool === undefined) {
      await Deno.symlink(CHECKOUT, `${workspace}/vibecoder`);
    } else {
      const dir = `${workspace}/vibecoder/worker/deno`;
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(`${dir}/deno.json`, "{}\n");
      await Deno.writeTextFile(`${dir}/deno.lock`, EMPTY_LOCK);
      await Deno.writeTextFile(`${dir}/mod.ts`, tool);
    }
    await Deno.mkdir(`${tmp}/bin`);
    await writeExecutableScript(
      `${tmp}/bin/gh`,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${tmp}/gh.log"
case "$1 $2" in
${ghCases}
  "repo view") echo '{"visibility":"PRIVATE"}' ;;
  "issue list") echo '[]' ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
    );
    await run(async (text, env = {}) => {
      const out = await new Deno.Command("bash", {
        args: ["-c", text],
        cwd: workspace,
        stdin: "null",
        env: {
          PATH: `${tmp}/bin:${Deno.env.get("PATH")}`,
          GITHUB_STEP_SUMMARY: `${tmp}/summary.md`,
          TMPDIR: tmp,
          ...env,
        },
      }).output();
      const decode = (b: Uint8Array) => new TextDecoder().decode(b);
      return { code: out.code, text: decode(out.stdout) + decode(out.stderr) };
    }, workspace);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

const BASE = script("audit", "Check out the base");
const AUDIT = script("audit", "Audit dependencies");

Deno.test("deno-audit template: the base is the merge's first parent, and every nested lockfile is scanned but the tool's own is not (Issue #5939)", async () => {
  await withWorkspace({
    "deno.json": "{}\n",
    "deno.lock": EMPTY_LOCK,
    "tools/x/deno.lock": EMPTY_LOCK,
  }, async (bash, workspace) => {
    const base = await bash(BASE);
    assertEquals(base.code, 0, base.text);
    assertEquals(
      (await gitOk(["rev-parse", "HEAD"], `${workspace}/base`)).trim(),
      (await gitOk(["rev-parse", "HEAD^1"], `${workspace}/candidate`)).trim(),
    );
    const audit = await bash(AUDIT);
    assertEquals(audit.code, 0, audit.text);
    assertStringIncludes(audit.text, "tools/x/deno.lock");
    assert(!audit.text.includes("container/deno-seed"), audit.text);
  });
});

Deno.test("deno-audit template: a repository with no lockfile, a broken one, or a commit that is not a merge fails (Issue #5939)", async () => {
  await withWorkspace({ "deno.json": "{}\n" }, async (bash, workspace) => {
    assertEquals((await bash(BASE)).code, 0);
    const none = await bash(AUDIT);
    assert(none.code !== 0);
    assertStringIncludes(none.text, "no deno.lock");

    await git(["checkout", "--quiet", "HEAD^1"], `${workspace}/candidate`);
    const plain = await bash(BASE);
    assert(plain.code !== 0);
    assertStringIncludes(plain.text, "not a merge commit");
  });
  await withWorkspace({ "deno.lock": "{" }, async (bash) => {
    assertEquals((await bash(BASE)).code, 0);
    assert((await bash(AUDIT)).code !== 0);
  });
});

Deno.test("deno-audit template: the scheduled run tracks through this repository's commands (Issue #5939)", async () => {
  await withWorkspace({
    "deno.json": "{}\n",
    "deno.lock": EMPTY_LOCK,
    "tools/x/deno.lock": EMPTY_LOCK,
  }, async (bash) => {
    const track = await bash(script("track", "Track advisories"), {
      GH_TOKEN: "x",
      REPO: "example/repo",
    });
    assertEquals(track.code, 0, track.text);
    assertStringIncludes(track.text, "no tracking issue changes needed");
    assertStringIncludes(
      track.text,
      "scanned 2 lockfiles: deno.lock, tools/x/deno.lock",
    );
  });
});

// The checkout's own advisory-track knows trackers, so it would pass without
// the wrapper. This stand-in lists issues as the pinned command does.
const LISTING_TOOL = `
const gh = async (...args: string[]) => {
  const out = await new Deno.Command("gh", { args }).output();
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  if (!out.success) {
    console.error("gh exited " + out.code + ": " + text(out.stderr));
    Deno.exit(1);
  }
  return text(out.stdout);
};
const issues = JSON.parse(await gh("issue", "list", "--repo", "example/repo",
  "--state", "open", "--json", "number,body,author", "--limit", "1000"));
console.log("received " + JSON.stringify(issues.map((i) => i.number)));
console.log(await gh("issue", "close", "7", "--comment", "two  words, $HOME 'q'"));
`;
const LIST_FILE_CASE = `  "issue list") cat issues.json ;;
  "issue close") printf '[%s]' "$@" ;;`;
const TRACK_ENV = { GH_TOKEN: "x", REPO: "example/repo" };
const TRACK = script("track", "Track advisories");

/** Older-format bodies: no marker has a `tracker` field. */
const NPM_AUDIT_BODY =
  `<!-- vibe-advisory-track key="npm:minimist" aliases="GHSA-xvch-5gv4-984h,CVE-2021-44906" state="actionable" first-seen="2026-12-14" recheck="" -->
- Advisory aliases: GHSA-xvch-5gv4-984h, CVE-2021-44906
- Dependency: npm:minimist
- Affected resolved versions: 1.2.5
- Severity: critical
- Fix suitability: suitable: minimist@1.2.6
- Fix availability date: 2026-12-14 (the first scan that found a suitable fix)
- First seen: 2026-12-14
- Next review: every scheduled run of this workflow
- Remediation deadline: none defined by this workflow`;
const CARGO_AUDIT_BODY =
  `<!-- vibe-advisory-track key="crates.io:time" aliases="RUSTSEC-2020-0071,CVE-2020-26235" state="deferred" first-seen="2026-12-14" recheck="2026-12-21T00:00:00Z" -->
- Advisory aliases: RUSTSEC-2020-0071, CVE-2020-26235
- Dependency: crates.io:time
- Affected resolved versions: 0.1.45
- Fix suitability: deferred: no patched release is semver-compatible (a tracked risk; pull requests keep passing while exposure is unchanged)
- Fix availability date: none (no suitable fixed version is verified yet)
- First seen: 2026-12-14`;
const ADVISORY_TRACK_BODY =
  `<!-- vibe-advisory-track key="npm:lodash" aliases="GHSA-35jh-r3h4-6jhm,CVE-2021-23337" state="actionable" first-seen="2026-12-14T06:00:00.000Z" recheck="" -->
- Advisory aliases: GHSA-35jh-r3h4-6jhm, CVE-2021-23337
- Dependency: npm:lodash
- Affected resolved versions: 4.17.20
- Severity: high
- First seen: 2026-12-14T06:00:00.000Z
- Verified fixed version: 4.17.21
- Fix available since: 2021-02-20T15:42:16.891Z
- Next review: next scan`;

const listed = (number: number, body: string | null) => ({
  number,
  body,
  author: { login: "app/github-actions" },
});

Deno.test("deno-audit template: the pinned command is not shown older npm-audit and cargo-audit issues, and its other gh calls are unchanged (Issue #6194)", async () => {
  await withWorkspace({ "deno.lock": EMPTY_LOCK }, async (bash, workspace) => {
    await Deno.writeTextFile(
      `${workspace}/issues.json`,
      JSON.stringify([
        listed(1, NPM_AUDIT_BODY),
        listed(2, CARGO_AUDIT_BODY.replaceAll("\n", "\r\n")),
        listed(3, ADVISORY_TRACK_BODY),
        listed(4, "The page is blank.\n\nSee - Fix suitability: above."),
        listed(5, null),
        // Both writers' lines: advisory-track's own line decides.
        listed(6, `${ADVISORY_TRACK_BODY}\n- Fix suitability: a note`),
      ]),
    );
    const track = await bash(TRACK, TRACK_ENV);
    assertEquals(track.code, 0, track.text);
    assertStringIncludes(track.text, "received [3,4,5,6]\n");
    assertStringIncludes(
      track.text,
      "[issue][close][7][--comment][two  words, $HOME 'q']",
    );
  }, { tool: LISTING_TOOL, ghCases: LIST_FILE_CASE });
});

Deno.test("deno-audit template: a possibly truncated listing reaches the pinned command whole (Issue #6194)", async () => {
  await withWorkspace({ "deno.lock": EMPTY_LOCK }, async (bash, workspace) => {
    const numbers = Array.from({ length: 1000 }, (_, i) => i + 1);
    await Deno.writeTextFile(
      `${workspace}/issues.json`,
      JSON.stringify(numbers.map((n) => listed(n, NPM_AUDIT_BODY))),
    );
    const track = await bash(TRACK, TRACK_ENV);
    assertEquals(track.code, 0, track.text);
    assertStringIncludes(track.text, `received ${JSON.stringify(numbers)}\n`);
  }, { tool: LISTING_TOOL, ghCases: LIST_FILE_CASE });
});

Deno.test("deno-audit template: a failed issue listing still fails the run (Issue #6194)", async () => {
  await withWorkspace({ "deno.lock": EMPTY_LOCK }, async (bash) => {
    const track = await bash(TRACK, TRACK_ENV);
    assert(track.code !== 0, track.text);
    assertStringIncludes(track.text, "gh exited 4: HTTP 401");
  }, {
    tool: LISTING_TOOL,
    // Valid output before the failure must not make it look like a success.
    ghCases: `  "issue list") echo '[]'; echo "HTTP 401" >&2; exit 4 ;;`,
  });
});

Deno.test("deno-audit template: only the tracking job can write issues, a manual run tracks from the default branch only, and the tool is a pinned commit (Issues #5939, #6183)", () => {
  assertEquals((parse(spec.template) as Json).permissions, {
    contents: "read",
  });
  assertEquals(jobs.audit!.permissions, undefined);
  assertEquals(jobs.audit!.if, "github.event_name == 'pull_request'");
  assertEquals(jobs.track!.permissions, { contents: "read", issues: "write" });
  assertEquals(
    jobs.track!.if,
    "github.event_name == 'schedule' || " +
      "github.event_name == 'workflow_dispatch' && " +
      "github.ref_type == 'branch' && " +
      "github.ref_name == github.event.repository.default_branch",
  );
  const triggers = Object.keys((parse(spec.template) as Json).on).sort();
  assertEquals(triggers, ["pull_request", "schedule", "workflow_dispatch"]);
  assertEquals(triggers, [...spec.triggers].sort());
  assert(/^[0-9a-f]{40}$/.test(DENO_ADVISORY_TOOL_COMMIT));
  for (const job of Object.values(jobs)) {
    const tool = job.steps.find((s: Json) => s.with?.path === "vibecoder");
    assertEquals(tool.with.ref, DENO_ADVISORY_TOOL_COMMIT);
    for (const step of job.steps.filter((s: Json) => s.with?.path)) {
      assertEquals(step.with["persist-credentials"], false);
    }
  }
});
