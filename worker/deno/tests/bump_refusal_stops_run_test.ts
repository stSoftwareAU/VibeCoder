/**
 * A dependency refresh that cannot be rolled back stops the run (PR #5858
 * review). Driven through `workOnIssue`, so the orchestrator's handling of the
 * bump phase result is what is asserted, not only `runBumpDeps` rejecting.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { workOnIssue } from "../lib/issue_worker.ts";
import type { IssueContext } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { DEPENDENCY_SELECTION_GATE_MARKER } from "../lib/failure_diagnosis.ts";

function makeContext(): IssueContext {
  return {
    repo: "org/repo",
    issueNumber: 5858,
    issueTitle: "Fix login bug",
    issueBody: "Fix the bug in `src/auth/login.ts:45` where the handler fails",
    issueLabels: [],
    issueComments: "",
    githubUser: "testbot",
    config: buildDefaultWorkerConfig(),
  };
}

/** A repo directory holding a `bump-deps.sh` that records that it ran. */
async function withBumpRepo(
  script: string,
  run: (dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "bump-stop-" });
  try {
    await Deno.writeTextFile(
      `${dir}/bump-deps.sh`,
      `#!/bin/bash\ntouch ran.marker\n${script}\n`,
    );
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/**
 * Canned git: before the script runs every call is benign and the tree looks
 * committed; after it, `rev-parse HEAD` and the inventories answer per case.
 */
function stubGit(
  dir: string,
  afterScript: (args: string[]) => { code: number; stdout: string } | null,
) {
  return (args: string[]) => {
    let ran = false;
    try {
      Deno.statSync(`${dir}/ran.marker`);
      ran = true;
    } catch {
      // not run yet
    }
    const special = ran ? afterScript(args) : null;
    if (special) {
      return Promise.resolve({
        ok: true as const,
        value: { ...special, stderr: special.code === 0 ? "" : "refused" },
      });
    }
    return Promise.resolve({
      ok: true as const,
      value: {
        code: 0,
        stdout: args[0] === "log"
          ? "abc123 Fix login"
          : args[0] === "rev-parse" && args[1] === "HEAD"
          ? "aaa111\n"
          : "",
        stderr: "",
      },
    });
  };
}

Deno.test({
  name:
    "workOnIssue - a bump script that commits its own changes stops the run before the quality gate",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withBumpRepo("exit 0", async (dir) => {
      const deps = createMockDeps({
        git: {
          setupRepo: () => Promise.resolve({ ok: true, value: dir }),
          runGitCommand: stubGit(
            dir,
            (args) =>
              args[0] === "rev-parse" && args[1] === "HEAD"
                ? { code: 0, stdout: "bbb222\n" }
                : null,
          ) as never,
        },
        pr: {
          findExistingPrForIssue: () =>
            Promise.resolve({ ok: false, error: new Error("No PR found") }),
        },
      });

      const result = await workOnIssue(makeContext(), deps);

      assertEquals(result.success, false);
      assertEquals(result.phase, "bump_deps");
      assertEquals(result.category, "dependency_selection");
      assertStringIncludes(
        result.reason ?? "",
        DEPENDENCY_SELECTION_GATE_MARKER,
      );
      assertStringIncludes(result.reason ?? "", "automatic rollback refused");
      assertEquals(result.timings["quality_gate"], undefined);
      assertEquals(result.timings["completion"], undefined);
    });
  },
});

Deno.test({
  name:
    "workOnIssue - a failed dependency rollback stops the run before the quality gate",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withBumpRepo("exit 1", async (dir) => {
      const deps = createMockDeps({
        git: {
          setupRepo: () => Promise.resolve({ ok: true, value: dir }),
          runGitCommand: stubGit(dir, (args) => {
            if (args[0] === "rev-parse" && args[1] === "HEAD") {
              return { code: 0, stdout: "aaa111\n" };
            }
            if (args.includes("--name-only") && args[0] === "diff") {
              return { code: 0, stdout: "deno.json\0" };
            }
            if (args[0] === "ls-files" && !args.includes("--others")) {
              return { code: 0, stdout: "deno.json\0" };
            }
            // The rollback itself fails.
            if (args.includes("restore")) return { code: 1, stdout: "" };
            return null;
          }) as never,
        },
        pr: {
          findExistingPrForIssue: () =>
            Promise.resolve({ ok: false, error: new Error("No PR found") }),
        },
      });

      const result = await workOnIssue(makeContext(), deps);

      assertEquals(result.success, false);
      assertEquals(result.phase, "bump_deps");
      assertEquals(result.category, "dependency_selection");
      assertStringIncludes(result.reason ?? "", "Dependency rollback failed");
      assertEquals(result.timings["quality_gate"], undefined);
    });
  },
});
