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

/** A workspace as the checkout steps leave it: `candidate/` and `vibecoder/`. */
async function withWorkspace(
  candidate: Record<string, string>,
  run: (
    bash: (text: string, env?: Record<string, string>) => Promise<{
      code: number;
      text: string;
    }>,
    workspace: string,
  ) => Promise<void>,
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
    await Deno.symlink(CHECKOUT, `${workspace}/vibecoder`);
    await Deno.mkdir(`${tmp}/bin`);
    await writeExecutableScript(
      `${tmp}/bin/gh`,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${tmp}/gh.log"
case "$1 $2" in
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
