/**
 * Every source-scanning gate reads the code after a slash-star that is inside
 * a line comment, a string or a template (Issue #6153). Each gate is driven
 * through its own entry point.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assertEquals } from "@std/assert";
import { altersAuthorityOnRecovery } from "../lib/capability_coverage_scan.ts";
import { scanContentForMissingRedaction } from "../lib/console_redaction_entrypoint_check.ts";
import { scanContentForGhSpawn } from "../lib/gh_spawn_chokepoint_check.ts";
import { scanContentForGitRefArgv } from "../lib/git_ref_argv_check.ts";
import { scanContentForGitSpawn } from "../lib/git_spawn_chokepoint_check.ts";
import { scanContentForHomeWorkDir } from "../lib/home_workdir_check.ts";
import { scanContentForInteractiveLogin } from "../lib/interactive_login_scanner.ts";
import { scanContentForUnguardedCreateLabels } from "../lib/issue_create_label_check.ts";
import { scanContentForDirectNeedsHuman } from "../lib/needs_human_direct_label_check.ts";
import { scanContentForRedactInversion } from "../lib/redact_truncate_order_check.ts";
import { scanContentForSpawnTimeout } from "../lib/spawn_timeout_check.ts";
import { scanContentForSharedTmpPath } from "../lib/tmp_state_dir_check.ts";

const FILE = "worker/deno/lib/example.ts";
type Scan = (
  content: string,
  file: string,
) => { line: number }[] | Promise<{ line: number }[]>;

/** Each gate with code it refuses; the breach is on the last line. */
const GATES: [string, Scan, string][] = [
  [
    "git ref argv",
    scanContentForGitRefArgv,
    'await runGitCommand(["push", "origin", headRefName], opts);',
  ],
  [
    "home work dir",
    scanContentForHomeWorkDir,
    "const workDir = `${home}/auto-issue-work`;",
  ],
  [
    "interactive login",
    scanContentForInteractiveLogin,
    'await spawnGh(["auth", "login"]);',
  ],
  [
    "issue create labels",
    scanContentForUnguardedCreateLabels,
    'await gh(["issue", "create", "--label", label]);',
  ],
  [
    "direct needs-human",
    scanContentForDirectNeedsHuman,
    'await client.addLabel(repo, 1, "needs-human");',
  ],
  [
    "entry point redaction",
    scanContentForMissingRedaction,
    "if (import.meta.main) { await main(); }",
  ],
  [
    "gh spawn",
    scanContentForGhSpawn,
    'new Deno.Command("gh", { args: ["pr", "list"] });',
  ],
  [
    "git spawn",
    scanContentForGitSpawn,
    'new Deno.Command("git", { args: ["status"] });',
  ],
  [
    "spawn timeout",
    scanContentForSpawnTimeout,
    'new Deno.Command("ls", { args: [] });',
  ],
  [
    "redact order",
    scanContentForRedactInversion,
    "return redactSecrets(truncateLogTail(log, max));",
  ],
  [
    "shared tmp path",
    scanContentForSharedTmpPath,
    "const dir = `/tmp/vibe-state`;",
  ],
];

const OPENERS = [
  "// every milestone/* branch",
  'const glob = "milestone/*";',
  "const glob = `milestone/*`;",
];

for (const [name, scan, breach] of GATES) {
  Deno.test(`${name}: a slash-star in a comment, string or template hides nothing (Issue #6153)`, async () => {
    for (const opener of OPENERS) {
      const source = `${opener}\n${breach}\n/** Later. */\n`;
      const found = await scan(source, FILE);
      assertEquals(found.map((v) => v.line), [2], opener);
    }
    // Control: a real block comment still hides its text.
    assertEquals(await scan(`/*\n${breach}\n*/\n`, FILE), []);
  });
}

Deno.test("recovery authority: a slash-star in a comment, string or template hides nothing (Issue #6153)", () => {
  const breach = "function retry() { grantToken(widenScope()); }";
  assertEquals(altersAuthorityOnRecovery(breach), true, "control");
  for (const opener of OPENERS) {
    assertEquals(
      altersAuthorityOnRecovery(`${opener}\n${breach}\n/** Later. */\n`),
      true,
      opener,
    );
  }
  assertEquals(altersAuthorityOnRecovery(`/*\n${breach}\n*/\n`), false);
});
