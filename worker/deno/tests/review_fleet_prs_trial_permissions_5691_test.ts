/**
 * The reviewer's trial merge runs under the Deno permissions `run.sh` launches
 * `gate.ts` and `post.ts` with (Issue #5691): the trial spawns `git` and its
 * runner reads timeout and audit settings from the environment, so a launch
 * line that omits them makes every trial fail as "could not run", retried
 * for ever. The flags are read from `run.sh` itself, so the test exercises the
 * shipped invocation, with real git against a disposable origin.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { makeTrialOrigin } from "./support/review_trial_origin.ts";
import { NO_HOST_GIT_CONFIG } from "./support/no_host_git_config.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const RUN_SH = new URL(
  "../../../.claude/skills/review-fleet-prs/scripts/run.sh",
  import.meta.url,
).pathname;
const HARNESS = new URL(
  "./fixtures/review_trial_under_permissions.ts",
  import.meta.url,
).pathname;

/** One literal pattern per script, matching the `deno run` launch line. */
const LAUNCH_LINE: Record<"gate.ts" | "post.ts", RegExp> = {
  "gate.ts": /deno run((?:[\s\\]+--allow-[^\s\\]+)+)[\s\\]+gate\.ts/,
  "post.ts": /deno run((?:[\s\\]+--allow-[^\s\\]+)+)[\s\\]+post\.ts/,
};

/** The `--allow-*` flags `run.sh` passes to `deno run <script>`. */
function launchPermissions(
  runSh: string,
  script: "gate.ts" | "post.ts",
): string[] {
  const line = LAUNCH_LINE[script].exec(runSh);
  assert(line, `run.sh has no deno run line for ${script}`);
  return line[1]!.split(/[\s\\]+/).filter((flag) => flag !== "");
}

for (const script of ["gate.ts", "post.ts"] as const) {
  Deno.test(`the trial merge clears an independent branch and refuses a cross-file replay under the permissions run.sh gives ${script} (Issue #5691)`, async () => {
    const permissions = launchPermissions(
      await Deno.readTextFile(RUN_SH),
      script,
    );
    assert(
      permissions.some((flag) => flag.startsWith("--allow-run=")),
      permissions.join(" "),
    );
    const origin = await makeTrialOrigin("main", {
      feature: "feature",
      stale: "stale",
      conflict: "conflict",
    });
    const bin = await Deno.makeTempDir({ prefix: "trial-permissions-bin-" });
    try {
      // The real `gh repo clone`, answered from the disposable origin.
      // Strict as production calls it: `repo clone o/r <dir> -- --no-checkout --quiet`.
      await writeExecutableScript(
        `${bin}/gh`,
        `#!/bin/sh\n` +
          `if [ "$1 $2" != "repo clone" ]; then echo "unknown command \\"$1 $2\\" for \\"gh\\"" >&2; exit 1; fi\n` +
          `if [ "$3" != "o/r" ]; then echo "GraphQL: Could not resolve to a Repository with the name '$3'." >&2; exit 1; fi\n` +
          `if [ "$#" -ne 7 ] || [ "$5" != "--" ] || [ "$6" != "--no-checkout" ] || [ "$7" != "--quiet" ]; then echo "unknown arguments: $*" >&2; exit 1; fi\n` +
          `exec git clone --no-checkout --quiet "${origin.bare}" "$4"\n`,
      );
      const out = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          ...permissions,
          HARNESS,
          "main",
          `feature=${origin.tips.feature}`,
          `stale=${origin.tips.stale}`,
        ],
        env: {
          ...NO_HOST_GIT_CONFIG,
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          HOME: bin,
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stdout = new TextDecoder().decode(out.stdout);
      const stderr = new TextDecoder().decode(out.stderr);
      assert(out.success, stdout + stderr);
      const [feature, stale] = stdout.trim().split("\n").map((line) =>
        JSON.parse(line)
      );
      assertEquals(feature, { ok: true }, stderr);
      assertEquals(stale.ok, false);
      assertEquals(
        stale.retryable,
        undefined,
        "a refusal, not a trial that could not run",
      );
      assertStringIncludes(stale.detail, "Delivered-fix guard");
    } finally {
      await Deno.remove(bin, { recursive: true });
      await origin.dispose();
    }
  });
}
