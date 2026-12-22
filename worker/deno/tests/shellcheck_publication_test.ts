/**
 * Real publication entry points must enforce repository ShellCheck policy
 * (#4631). These drive the host's real ShellCheck, and take the CI version from the binary it finds.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  commitAndPushPending,
  REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
  resolveRepairPreFlightSpec,
} from "../lib/git_push.ts";
import { requireRealShellcheck } from "./support/shellcheck_support.ts";
import { denoCacheEnv } from "./support/deno_cache_env.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

const REAL_SHELLCHECK = await requireRealShellcheck();

const repoRoot = new URL("../../../", import.meta.url).pathname;
const config = `${repoRoot}worker/deno/deno.json`;
const cli = `${repoRoot}worker/deno/lib/pre_push_gate_cli.ts`;
const decoder = new TextDecoder();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    cwd,
    args: [
      ...NO_HOST_HOOKS_ARGS,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    env: {
      PATH: Deno.env.get("PATH") ?? "",
      HOME: cwd,
      ...NO_HOST_GIT_CONFIG,
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(out.success, decoder.decode(out.stderr));
  return decoder.decode(out.stdout).trim();
}

async function fixture(): Promise<{ root: string; dir: string }> {
  const root = await Deno.makeTempDir();
  await git(root, "init", "-q", "--bare", "-b", "main", `${root}/remote.git`);
  await git(root, "clone", "-q", `${root}/remote.git`, `${root}/repo`);
  const dir = `${root}/repo`;
  await git(dir, "config", "user.name", "Test");
  await git(dir, "config", "user.email", "test@example.invalid");
  await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/.github/workflows/check.yml`,
    `jobs:\n  lint:\n    env:\n      SHELLCHECK_VERSION: "${REAL_SHELLCHECK.version}"\n    steps:\n      - run: |\n          find . -name "*.sh" -type f -exec shellcheck -s sh {} +\n`,
  );
  await Deno.writeTextFile(`${dir}/script.sh`, '#!/bin/sh\necho "$1"\n');
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "baseline");
  await git(dir, "push", "-qu", "origin", "HEAD:main");
  await git(dir, "checkout", "-qb", "repair");
  await git(dir, "push", "-qu", "origin", "repair");
  return { root, dir };
}

async function child(
  source: string,
  cwd: string,
  path: string,
): Promise<{ ok: boolean; message?: string; blockerClass?: string }> {
  const cacheInfo = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
  }).output();
  const denoCache = JSON.parse(decoder.decode(cacheInfo.stdout)).denoDir;
  const script = `${cwd}/../probe.ts`;
  await Deno.writeTextFile(script, source);
  const out = await new Deno.Command(Deno.execPath(), {
    cwd,
    args: ["run", "--config", config, "--allow-all", script],
    env: {
      PATH: path,
      HOME: `${cwd}/..`,
      DENO_DIR: denoCache,
      GIT_CONFIG_COUNT: "0",
      VIBE_AUDIT_DISABLED: "1",
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(out.success, decoder.decode(out.stderr));
  const last = decoder.decode(out.stdout).trim().split("\n").at(-1)!;
  return JSON.parse(last);
}

Deno.test(
  "commitAndPushPending: merge resolution with a ShellCheck diagnostic is refused",
  async () => {
    const { root, dir } = await fixture();
    try {
      await Deno.writeTextFile(
        `${dir}/script.sh`,
        '#!/bin/sh\necho "repair $1"\n',
      );
      await git(dir, "add", "script.sh");
      await git(dir, "commit", "-qm", "repair side");
      await git(dir, "push", "-q", "origin", "repair");
      const remote = await git(dir, "rev-parse", "origin/repair");
      await git(dir, "checkout", "-q", "main");
      await Deno.writeTextFile(
        `${dir}/script.sh`,
        '#!/bin/sh\necho "main $1"\n',
      );
      await git(dir, "add", "script.sh");
      await git(dir, "commit", "-qm", "main side");
      await git(dir, "push", "-q", "origin", "main");
      await git(dir, "checkout", "-q", "repair");
      const merge = await new Deno.Command("git", {
        cwd: dir,
        args: [...NO_HOST_HOOKS_ARGS, "merge", "--no-commit", "main"],
        env: NO_HOST_GIT_CONFIG,
        stdout: "null",
        stderr: "null",
      }).output();
      assert(!merge.success);
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      await git(dir, "add", "script.sh");
      await git(dir, "commit", "-qm", "resolve merge");
      const result = await commitAndPushPending(
        "repair",
        "Fix #4631",
        { cwd: dir, env: NO_HOST_GIT_CONFIG },
        false,
        resolveRepairPreFlightSpec(undefined, "org/repo"),
      );
      assert(!result.ok);
      assertStringIncludes(result.error.message, "SC2086");
      assertEquals(
        await git(dir, "ls-remote", "origin", "refs/heads/repair"),
        `${remote}\trefs/heads/repair`,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "commitAndPushPending: a repair without pre-flight commands blocks a real ShellCheck diagnostic",
  async () => {
    const { root, dir } = await fixture();
    try {
      const remote = await git(dir, "rev-parse", "origin/repair");
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      const result = await commitAndPushPending(
        "repair",
        "Fix #4631",
        { cwd: dir, env: NO_HOST_GIT_CONFIG },
        false,
        resolveRepairPreFlightSpec(undefined, "org/repo"),
      );
      assertEquals(result.ok, false);
      if (!result.ok) assertStringIncludes(result.error.message, "SC2086");
      assertEquals(
        await git(dir, "ls-remote", "origin", "refs/heads/repair"),
        `${remote}\trefs/heads/repair`,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "commitAndPushPending: a repairChecksWithCiCargo repair blocks a real ShellCheck diagnostic",
  async () => {
    const { root, dir } = await fixture();
    try {
      const remote = await git(dir, "rev-parse", "origin/repair");
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      const result = await commitAndPushPending(
        "repair",
        "Fix #4631",
        { cwd: dir, env: NO_HOST_GIT_CONFIG },
        false,
        REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
      );
      assertEquals(result.ok, false);
      if (!result.ok) assertStringIncludes(result.error.message, "SC2086");
      assertEquals(
        await git(dir, "ls-remote", "origin", "refs/heads/repair"),
        `${remote}\trefs/heads/repair`,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

// Issue #5169 (#5151's ShellCheck incidents): the spec a spelling or
// merge-conflict repair resolves for a repo with no pre-flight commands runs
// the real ShellCheck policy, and a clean script is still pushed.
Deno.test(
  "commitAndPushPending: a spelling or merge-conflict repair blocks a real ShellCheck diagnostic and pushes a clean script (Issue #5169)",
  async () => {
    const { root, dir } = await fixture();
    try {
      const remote = await git(dir, "rev-parse", "origin/repair");
      const spec = resolveRepairPreFlightSpec(undefined, "org/repo");
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      const blocked = await commitAndPushPending(
        "repair",
        "Fix #5169",
        { cwd: dir, env: NO_HOST_GIT_CONFIG },
        false,
        spec,
      );
      assertEquals(blocked.ok, false);
      if (!blocked.ok) assertStringIncludes(blocked.error.message, "SC2086");
      assertEquals(
        await git(dir, "ls-remote", "origin", "refs/heads/repair"),
        `${remote}\trefs/heads/repair`,
      );

      // Valid-path control: the quoted script passes and is pushed.
      await Deno.writeTextFile(`${dir}/script.sh`, '#!/bin/sh\necho "$1"\n');
      const pushed = await commitAndPushPending(
        "repair",
        "Fix #5169",
        { cwd: dir, env: NO_HOST_GIT_CONFIG },
        false,
        spec,
      );
      assert(pushed.ok, pushed.ok ? "" : pushed.error.message);
      assertEquals(
        await git(dir, "rev-parse", "origin/repair"),
        await git(dir, "rev-parse", "HEAD"),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "commitAndPushPending: a WIP checkpoint with no spec still pushes a ShellCheck diagnostic",
  async () => {
    const { root, dir } = await fixture();
    try {
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      // The WIP checkpoint, timeout-preservation and hand-off call shape: no spec.
      const result = await commitAndPushPending("repair", "wip: checkpoint", {
        cwd: dir,
        env: NO_HOST_GIT_CONFIG,
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(result.value.finalUnpushedCount, 0);
      assertEquals(
        await git(dir, "rev-parse", "origin/repair"),
        await git(dir, "rev-parse", "HEAD"),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "commitAndPushPending: missing ShellCheck recovers and checks the repaired content",
  async () => {
    const { root, dir } = await fixture();
    try {
      const tools = `${root}/tools`;
      await Deno.mkdir(tools);
      const gitPath = decoder.decode(
        (await new Deno.Command("which", { args: ["git"], stdout: "piped" })
          .output()).stdout,
      ).trim();
      const shellcheckPath = decoder.decode(
        (await new Deno.Command("which", {
          args: ["shellcheck"],
          stdout: "piped",
        }).output()).stdout,
      ).trim();
      await Deno.symlink(gitPath, `${tools}/git`);
      const source =
        `import { commitAndPushPending, resolveRepairPreFlightSpec } from ${
          JSON.stringify(`${repoRoot}worker/deno/lib/git_push.ts`)
        };
   const result = await commitAndPushPending("repair", "Fix #4631", { cwd: Deno.cwd() }, false, resolveRepairPreFlightSpec(undefined, "org/repo"));
   console.log(JSON.stringify(result.ok ? {ok:true} : {ok:false, message:result.error.message}));`;
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      const missing = await child(source, dir, tools);
      assertEquals(missing.ok, false);
      assertStringIncludes(missing.message!, "could not be found");
      await Deno.symlink(shellcheckPath, `${tools}/shellcheck`);
      const diagnostic = await child(source, dir, tools);
      assertEquals(diagnostic.ok, false);
      assertStringIncludes(diagnostic.message!, "SC2086");
      await Deno.writeTextFile(
        `${dir}/script.sh`,
        '#!/bin/sh\necho "fixed: $1"\n',
      );
      const recovered = await child(source, dir, tools);
      assertEquals(recovered, { ok: true });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test("pre-push CLI: actual repository workflows pass with empty hook input under --no-config", async () => {
  const root = await Deno.makeTempDir();
  try {
    const spec = `${root}/spec.json`;
    await Deno.writeTextFile(
      spec,
      JSON.stringify({
        cwd: await Deno.realPath(repoRoot),
        preFlightCommands: [],
        preFlightByRepo: {},
      }),
    );
    const out = await new Deno.Command(Deno.execPath(), {
      cwd: repoRoot,
      args: [
        "run",
        "--no-config",
        "--no-lock",
        "--allow-read",
        "--allow-run",
        "--allow-env",
        cli,
        "--spec",
        spec,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: {
        ...denoCacheEnv(),
        PATH: Deno.env.get("PATH") ?? "",
        HOME: root,
        GIT_CONFIG_COUNT: "0",
      },
      clearEnv: true,
    }).output();
    assertEquals(out.code, 0, decoder.decode(out.stderr));
    assertStringIncludes(
      decoder.decode(out.stderr),
      "pre-push gate passed (0 changed-file checks",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  "pre-push CLI: ambient HOME, XDG and external ancestor configs cannot suppress repository diagnostics",
  async () => {
    const { root, dir } = await fixture();
    try {
      await Deno.writeTextFile(`${dir}/script.sh`, "#!/bin/sh\necho $1\n");
      await git(dir, "add", ".");
      await git(dir, "commit", "-qm", "diagnostic");
      await Deno.writeTextFile(`${root}/.shellcheckrc`, "disable=SC2086\n");
      await Deno.mkdir(`${root}/xdg`, { recursive: true });
      await Deno.writeTextFile(`${root}/xdg/shellcheckrc`, "disable=SC2086\n");
      const spec = `${root}/spec.json`;
      await Deno.writeTextFile(
        spec,
        JSON.stringify({
          cwd: await Deno.realPath(dir),
          preFlightCommands: [],
          preFlightByRepo: {},
        }),
      );
      const head = await git(dir, "rev-parse", "HEAD");
      const process = new Deno.Command(Deno.execPath(), {
        cwd: dir,
        args: [
          "run",
          "--no-config",
          "--no-lock",
          "--allow-all",
          cli,
          "--spec",
          spec,
        ],
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        clearEnv: true,
        env: {
          ...denoCacheEnv(),
          PATH: Deno.env.get("PATH") ?? "",
          HOME: root,
          XDG_CONFIG_HOME: `${root}/xdg`,
          GIT_CONFIG_COUNT: "0",
        },
      }).spawn();
      const writer = process.stdin.getWriter();
      await writer.write(
        new TextEncoder().encode(
          `refs/heads/repair ${head} refs/heads/repair ${"0".repeat(40)}\n`,
        ),
      );
      await writer.close();
      const out = await process.output();
      assertEquals(out.code, 1, decoder.decode(out.stderr));
      assertStringIncludes(decoder.decode(out.stderr), "SC2086");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
