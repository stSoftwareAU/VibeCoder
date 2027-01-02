/**
 * The repair resume's Claude run is credentialled for the offenders' own
 * repository (Issue #6566).
 *
 * Drives the production `resumeFailureDetectionRepairs` slot, with `gh` stubbed
 * at the spawn boundary and a Claude that refuses any other repository.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildDefaultWorkerConfig,
  FAILURE_DETECTION_REPAIR_LABEL,
} from "../lib/config_defaults.ts";
import { validateFailureDetectionCriteria } from "../lib/failure_detection_gate.ts";
import {
  _resetGhSpawnRunner,
  _setGhSpawnRunner,
  type GhSpawnResult,
} from "../lib/gh_spawn.ts";
import { createDefaultDeps } from "../lib/issue_worker_wiring.ts";
import { createLogger } from "../lib/logger.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";

/** One labelled parent per repository, each with one offending sub-issue. */
const TARGETS = [
  { repo: "o/first", parent: 100, sub: 101 },
  { repo: "p/second", parent: 200, sub: 201 },
];

const ok = (stdout: string): GhSpawnResult => ({
  code: 0,
  success: true,
  stdout,
  stderr: "",
});

for (const { repo, parent, sub } of TARGETS) {
  Deno.test(`repair resume: ${repo}'s offender is repaired by a run for ${repo} (Issue #6566)`, async () => {
    const workDir = await Deno.makeTempDir({ prefix: "repair-resume-" });
    let body = "## Summary\nAdd the widget.";
    _setGhSpawnRunner((args) => {
      const [noun, verb] = args;
      if (noun === "issue" && verb === "list") {
        return Promise.resolve(ok(JSON.stringify([{
          number: parent,
          title: "Plan",
          labels: [{ name: FAILURE_DETECTION_REPAIR_LABEL }],
        }])));
      }
      if (noun === "api" && (args[1] ?? "").includes("/sub_issues")) {
        return Promise.resolve(ok(JSON.stringify([{ number: sub }])));
      }
      if (noun === "issue" && verb === "view") {
        return Promise.resolve(
          ok(JSON.stringify({ number: sub, title: "Widget", body })),
        );
      }
      if (noun === "issue" && verb === "edit" && args.includes("--body")) {
        body = args[args.indexOf("--body") + 1]!;
      }
      return Promise.resolve(ok(""));
    });
    try {
      const config = {
        ...buildDefaultWorkerConfig({ repos: [repo] }),
        workDir,
      };
      const logger = createLogger({ write: () => {} });
      const workerDeps = createDefaultDeps({ logger });
      const { deps, cleanup } = await createProductionRunCoreDeps({
        repoDir: workDir,
        workDir,
        githubUser: "worker-bot",
        logger,
        config,
        workerDeps: {
          ...workerDeps,
          claude: {
            ...workerDeps.claude,
            runClaudeWithRetry: (options) =>
              Promise.resolve(
                options.repo === repo
                  ? {
                    ok: true,
                    value: {
                      output:
                        "## Failure Detection\n\n`widget_test.ts` fails on regression.",
                      timedOut: false,
                    },
                  } as Awaited<
                    ReturnType<typeof workerDeps.claude.runClaudeWithRetry>
                  >
                  : {
                    ok: false,
                    error: new Error(`no credential for ${options.repo}`),
                  },
              ),
          },
        },
      });
      try {
        const result = await deps.resumeFailureDetectionRepairs!();
        assert(result.ok);
        assertEquals(result.value.processed, true);
      } finally {
        cleanup();
      }
      assertStringIncludes(body, "widget_test.ts");
      assertEquals(
        validateFailureDetectionCriteria([{
          number: sub,
          title: "Widget",
          body,
        }]),
        [],
      );
    } finally {
      _resetGhSpawnRunner();
      await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
    }
  });
}
