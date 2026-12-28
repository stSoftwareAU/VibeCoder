/**
 * Issue #6250: a unit-test job that waits on an earlier job (`needs`) and says
 * so in its `if:` still gives its warm-up steps to the gates.
 *
 * The milestone gate read such a condition as unreadable, dropped the job, and
 * ran the no-network unit suite on a cold cache, so it refused every merge.
 *
 * Uses Australian English throughout.
 */

import { assertEquals } from "@std/assert";
import {
  runsOnPullRequest,
  scanWorkflowForUnitTestWarmups,
} from "../lib/ci_deno_warmup.ts";

const FILE = ".github/workflows/quality.yml";

/** A pull_request workflow whose unit-test job carries the given `if:` text. */
const workflow = (jobIf: string) =>
  `on:
  pull_request:
jobs:
  prepare:
    runs-on: ubuntu-latest
    steps:
      - run: ./prepare.sh
  unit-tests:
    runs-on: ubuntu-latest
    needs: prepare
    if: ${jobIf}
    steps:
      - run: deno task warm
      - run: deno task test:unit | tee unit.log
`;

Deno.test("scanWorkflowForUnitTestWarmups - a job that runs once its needed job is done keeps its warm-ups (Issue #6250)", () => {
  const folded = `>-
      always() &&
      needs.prepare.result != 'failure' &&
      needs.prepare.outputs.changed != 'true'`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, workflow(folded)), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
});

Deno.test("runsOnPullRequest - every part of an && condition must hold for a pull request (Issue #6250)", () => {
  for (
    const condition of [
      "always() && github.event_name == 'pull_request'",
      "${{ !cancelled() && needs.build.result == 'success' }}",
      "needs.build.result != 'cancelled' && needs.build.result != 'skipped'",
      "needs.prepare-tree.outputs.changed != 'true'",
      'needs.build.outputs.done != "yes"',
    ]
  ) {
    assertEquals(runsOnPullRequest(condition), true, condition);
  }
});

Deno.test("runsOnPullRequest - one part that is false or unreadable leaves the job out (Issue #6250)", () => {
  for (
    const condition of [
      "always() && github.event_name == 'push'",
      "always() && github.ref == 'refs/heads/main'",
      "always() && false",
      "always() &&",
      "needs.build.result == 'failure'",
      "needs.build.result != 'success'",
      "needs.meta.outputs.release == 'true'",
      "needs.build.outputs.name != ''",
      "always() && (needs.build.result == 'success' || github.ref == 'x')",
      "always() || needs.build.result == 'success'",
    ]
  ) {
    assertEquals(runsOnPullRequest(condition), false, condition);
  }
});
