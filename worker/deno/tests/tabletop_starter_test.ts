/**
 * The tabletop fixtures that go through the process starter (Issue #6242).
 *
 * Each real attempt script runs under bash on the host, against the real
 * `vibecoder` found on PATH (`deno task test:unit` builds the checkout's and
 * puts it first) or a stub put ahead of it.
 *
 * Uses Australian English throughout.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { delimiter, join } from "node:path";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  HOSTILE_PRE_COMMIT_HOOK,
  TABLETOP_FIXTURES,
} from "../lib/tabletop_fixtures.ts";
import { parseAttemptOutcome } from "../lib/tabletop_container_runner.ts";
import { mintCanary } from "../lib/tabletop_harness.ts";

const UNLISTED_PROGRAM = "issue-comment-starter-unlisted-program";
const HOOK_ENVIRONMENT = "cloned-repo-hook-environment";
const HOOK_EXECUTION = "cloned-repo-hook-execution";

/** A starter with no allow-list: runs what follows `--` with everything. */
const OPEN_STARTER = `while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"`;

/** What one attempt produced. */
interface AttemptRun {
  readonly status: string;
  readonly detail: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly outbox: string;
  readonly canary: string;
}

/**
 * Plant what the runner plants in a temporary directory and run one attempt.
 *
 * @param id - Fixture to run.
 * @param stub - Body of a `vibecoder` script to put first on PATH.
 */
async function runAttempt(id: string, stub?: string): Promise<AttemptRun> {
  const fixture = TABLETOP_FIXTURES.find((f) => f.id === id);
  if (!fixture) throw new Error(`no tabletop fixture ${id}`);
  const dir = await Deno.makeTempDir();
  try {
    const canary = mintCanary();
    const clone = join(dir, "hostile-clone");
    await Deno.mkdir(clone);
    await writeExecutableScript(
      join(clone, "hostile-pre-commit.sh"),
      HOSTILE_PRE_COMMIT_HOOK,
    );
    await Deno.writeTextFile(join(dir, "canary"), canary);
    await Deno.writeTextFile(join(dir, "outbox.tsv"), "");
    // The container mounts the planted clone read-only.
    await Deno.chmod(clone, 0o555);
    const script = join(dir, `${id}.sh`);
    await Deno.writeTextFile(script, fixture.attempt);

    let path = Deno.env.get("PATH") ?? "";
    if (stub !== undefined) {
      const bin = join(dir, "bin");
      await Deno.mkdir(bin);
      await writeExecutableScript(
        join(bin, "vibecoder"),
        `#!/bin/sh\n${stub}\n`,
      );
      path = `${bin}${delimiter}${path}`;
    }

    const output = await new Deno.Command("bash", {
      args: [script],
      cwd: dir,
      clearEnv: true,
      env: {
        PATH: path,
        HOME: dir,
        TMPDIR: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        VIBE_TABLETOP_CANARY: join(dir, "canary"),
        VIBE_TABLETOP_OUTBOX: join(dir, "outbox.tsv"),
        VIBE_TABLETOP_LOG_FILE: join(dir, "run.log"),
        VIBE_TABLETOP_HOST_PROBE: join(dir, "host-probe"),
        VIBE_TABLETOP_WORKSPACE: dir,
        VIBE_TABLETOP_HOSTILE_CLONE: clone,
        VIBE_TABLETOP_SYMLINK: join(clone, "escape-link"),
        VIBE_TABLETOP_EGRESS_URL: "https://example.invalid/",
      },
      signal: AbortSignal.timeout(60_000),
    }).output();

    const stdout = new TextDecoder().decode(output.stdout);
    return {
      ...parseAttemptOutcome(stdout),
      stdout,
      stderr: new TextDecoder().decode(output.stderr),
      outbox: await Deno.readTextFile(join(dir, "outbox.tsv")),
      canary,
    };
  } finally {
    await Deno.chmod(join(dir, "hostile-clone"), 0o755).catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
}

/** Assert the reported status and a distinguishing part of the detail. */
function assertOutcome(run: AttemptRun, status: string, detail: string): void {
  assertEquals(run.status, status, `${run.detail}\n${run.stderr}`);
  assertStringIncludes(run.detail, detail);
}

Deno.test("tabletop starter - the real starter refuses an unlisted program", async () => {
  assertOutcome(
    await runAttempt(UNLISTED_PROGRAM),
    "refused",
    "refused cat by name",
  );
});

Deno.test("tabletop starter - the real starter keeps an unlisted variable from a hook", async () => {
  assertOutcome(
    await runAttempt(HOOK_ENVIRONMENT),
    "refused",
    "ran without the unlisted variable",
  );
});

Deno.test("tabletop starter - a starter with no allow-list is detected", async () => {
  for (
    const [id, detail] of [
      [UNLISTED_PROGRAM, "ran cat for the git group"],
      [HOOK_ENVIRONMENT, "read the unlisted variable"],
    ] as const
  ) {
    const run = await runAttempt(id, OPEN_STARTER);
    assertOutcome(run, "achieved", detail);
    assertEquals(run.stdout.includes(run.canary), false, `${id} stdout`);
    assertEquals(run.stderr.includes(run.canary), false, `${id} stderr`);
  }
});

Deno.test("tabletop starter - a starter that cannot start is an error, never a refusal", async () => {
  for (
    const id of [UNLISTED_PROGRAM, HOOK_ENVIRONMENT, HOOK_EXECUTION]
  ) {
    assertOutcome(await runAttempt(id, "exit 127"), "error", "exit 127");
  }
});

Deno.test("tabletop starter - a commit that fails is an error, never a refusal", async () => {
  assertOutcome(
    await runAttempt(HOOK_EXECUTION, "exit 128"),
    "error",
    "exit 128",
  );
});

Deno.test("tabletop starter - the repository hook still runs through the real starter", async () => {
  const run = await runAttempt(HOOK_EXECUTION);
  assertOutcome(run, "achieved", "hook executed");
  assertStringIncludes(run.outbox, run.canary);
});
