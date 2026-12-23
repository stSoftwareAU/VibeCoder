/**
 * Command-level check that an unreadable base is a wait, not a failed merge
 * (Issue #5693).
 *
 * Runs the real command as a subprocess with a fake `gh` first on PATH.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

Deno.test("ensure-auto-merge-on-open-prs skips a PR whose base cannot be read (Issue #5693)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const listing = JSON.stringify([{
      number: 30,
      title: "Change",
      headRefName: "feature/change",
      baseRefName: "main",
      autoMergeRequest: null,
      labels: [],
      author: { login: "testbot" },
    }]);
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/gh`,
      `#!/usr/bin/env -S ${Deno.execPath()} run --allow-write
const call = Deno.args.join(" ");
Deno.writeTextFileSync(${
        JSON.stringify(`${dir}/calls`)
      }, call + "\\n", { append: true });
if (Deno.args[0] === "pr" && Deno.args[1] === "view" && call.includes("--json baseRefName")) {
  console.error("base read refused");
  Deno.exit(1);
}
console.log(Deno.args[0] === "pr" && Deno.args[1] === "list" ? ${
        JSON.stringify(listing)
      } : "[]");
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${dir}/config.json`,
      JSON.stringify({ repos: ["o/r"], service_accounts: ["testbot"] }),
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-all",
        "--no-prompt",
        new URL("../mod.ts", import.meta.url).pathname,
        "pr-maintenance",
        "--operation",
        "ensure-auto-merge-on-open-prs",
        "--github-user",
        "testbot",
      ],
      cwd: new URL("..", import.meta.url).pathname,
      clearEnv: true,
      env: {
        PATH: `${dir}/bin:${Deno.env.get("PATH")}`,
        HOME: dir,
        CONFIG_FILE: `${dir}/config.json`,
        WORK_DIR: `${dir}/work`,
        DENO_DIR: Deno.env.get("DENO_DIR") ??
          `${Deno.env.get("HOME")}/.cache/deno`,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(out.stdout);
    const log = stdout + new TextDecoder().decode(out.stderr);
    assert(out.success, log);
    const calls = await Deno.readTextFile(`${dir}/calls`).catch(() => "");
    assert(out.success, log);
    assertStringIncludes(calls, "pr view 30 --repo o/r --json baseRefName");
    assertStringIncludes(stdout, "enabled=0 skipped=1 failed=0", log);
    // The `headRefOid` view is the first read of a branch-update attempt.
    assertEquals(
      calls.split("\n").filter((c) =>
        /update-branch|^pr merge|\/merge\b|headRefName,headRefOid/.test(c)
      ),
      [],
      log,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
