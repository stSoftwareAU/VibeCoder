/**
 * The workflow audit's secret advice and the fleet review's secret-read fix
 * agree: following either one is not blocked by the other (Issue #6213).
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { scanSecretExposure } from "../lib/fleet_review_secret_scan.ts";
import { redactGhBodyText } from "../lib/gh_body_redaction.ts";
import { scanSecretExfiltration } from "../lib/secret_exfiltration_scanner.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";
import { getRegisteredChecks } from "../lib/workflow_best_practices.ts";
import {
  parseFableReview,
  reviewBody,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";

const PATH = ".github/workflows/bump.yml";
const ON_COMMAND = '`TOOL_NAME="$ROW_NAME" git …`';

const HEAD_LINES = [
  "name: Bump",
  "on: push",
  "jobs:",
  "  bump:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - name: Push",
];
const BASE_ENV = "          GH_PAT: ${{ secrets.ACTIONS_PUSH }}";
const RENAMED_ENV = "          GH_TOKEN: ${{ secrets.ACTIONS_PUSH }}";
const PIPEFAIL = "          set -euo pipefail";
const BASE_RUN = [
  `          AUTH="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_PAT" | base64 -w0)"`,
  '          git -c http.https://github.com/.extraheader="$AUTH" push origin',
];
const RENAMED_RUN =
  "          git -c credential.helper='!gh auth git-credential' push origin";
const KEPT_RUN =
  `          GH_TOKEN="$GH_PAT" git -c credential.helper='!gh auth git-credential' push origin`;

type Row = { context: string } | { removed: string } | { added: string };

/** A one-hunk diff of the workflow, starting at line 1. */
function diffOf(rows: Row[]): string {
  const oldCount = rows.filter((r) => !("added" in r)).length;
  const newCount = rows.filter((r) => !("removed" in r)).length;
  const body = rows.map((r) =>
    "added" in r
      ? `+${r.added}`
      : "removed" in r
      ? `-${r.removed}`
      : ` ${r.context}`
  );
  return [
    `diff --git a/${PATH} b/${PATH}`,
    "index 1111111..2222222 100644",
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...body,
    "",
  ].join("\n");
}

const context = (lines: string[]): Row[] => lines.map((l) => ({ context: l }));

const RENAMED_DIFF = diffOf([
  ...context([...HEAD_LINES, "        env:"]),
  { removed: BASE_ENV },
  { added: RENAMED_ENV },
  ...context(["        run: |", PIPEFAIL]),
  ...BASE_RUN.map((l): Row => ({ removed: l })),
  { added: RENAMED_RUN },
]);

const KEPT_DIFF = diffOf([
  ...context([
    ...HEAD_LINES,
    "        env:",
    BASE_ENV,
    "        run: |",
    PIPEFAIL,
  ]),
  ...BASE_RUN.map((l): Row => ({ removed: l })),
  { added: KEPT_RUN },
]);

function workflow(runLines: string[]): WorkflowFile {
  const rawText = [
    ...HEAD_LINES,
    "        env:",
    BASE_ENV,
    "        run: |",
    PIPEFAIL,
    ...runLines,
    "",
  ].join("\n");
  return { path: PATH, rawText, parsed: parseYaml(rawText), kind: "workflow" };
}

Deno.test("a renamed env row is blocked, and the posted fix names the way through", () => {
  const findings = scanSecretExposure(RENAMED_DIFF, "main").findings;
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.line, 9);
  assertStringIncludes(
    findings[0]!.problem,
    "Secret read added to a workflow: reads the stored secret `ACTIONS_PUSH`",
  );

  const review = parseFableReview(JSON.stringify({
    summary: "Blocked.",
    findings,
    testChanges: "none",
    testChangeNotes: [],
    unrelatedIssues: [],
    checklist: [],
  }));
  const body = reviewBody("changes_requested", review, []);
  const fix = body.split("\n").find((l) => l.startsWith("**Fix:**")) ?? "";
  assertStringIncludes(fix, "restore that row unchanged");
  assertStringIncludes(fix, ON_COMMAND);
  assertStringIncludes(fix, "`GITHUB_TOKEN`");
  assertStringIncludes(fix, "approving the new secret out of band");
  assert(!fix.includes("REDACTED"), fix);
});

Deno.test("keeping the env row and renaming on the command passes both scans", () => {
  assertEquals(scanSecretExposure(KEPT_DIFF, "main").findings, []);
  assertEquals(scanSecretExfiltration([workflow([KEPT_RUN])]), []);
  // Positive control: the base step is what the audit flags.
  assertEquals(
    scanSecretExfiltration([workflow(BASE_RUN)]).flatMap((f) =>
      f.items.map((i) => i.kind)
    ),
    ["encoded-secret-output"],
  );
});

Deno.test("a new secret read in a step that read none is still blocked", () => {
  const diff = diffOf([
    ...context(HEAD_LINES),
    { added: "        env:" },
    { added: RENAMED_ENV },
    ...context(["        run: git push origin"]),
  ]);
  const findings = scanSecretExposure(diff, "main").findings;
  assertEquals(findings.length, 1);
  assertStringIncludes(findings[0]!.problem, "Secret read added");
});

Deno.test("the audit's advice keeps the env row, as the fleet review's fix does", () => {
  const [finding] = scanSecretExfiltration([workflow(BASE_RUN)]);
  const advice = redactGhBodyText(finding!.suggestedFix);
  for (
    const expected of [
      "Keep the `env:` row that already gives the step its secret unchanged",
      ON_COMMAND,
      "never print or transform",
      "A renamed or new row is blocked",
      "Upload only specific build-output paths",
      "Rotate any secret",
    ]
  ) {
    assertStringIncludes(advice, expected);
  }
  assert(!advice.includes("step-level"), advice);
  assert(!advice.includes("REDACTED"), advice);
});

/** A new workflow whose new job opens PRs with the template's `token:` line. */
const NEW_JOB_PR_TOKEN =
  "          token: ${{ secrets.ACTIONS_PUSH || secrets.GITHUB_TOKEN }}";
const NEW_JOB_LINES = [
  "name: Update",
  "on: schedule",
  "jobs:",
  "  update:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: peter-evans/create-pull-request@v7",
  "        with:",
  NEW_JOB_PR_TOKEN,
];

Deno.test("a secret read in a new job is still blocked, and the fix says only the owner can clear it (Issue #6296)", () => {
  const diff = diffOf(NEW_JOB_LINES.map((l): Row => ({ added: l })));
  const findings = scanSecretExposure(diff, "main").findings;
  assertEquals(findings.length, 1);
  assertStringIncludes(findings[0]!.problem, "Secret read added");
  const fix = findings[0]!.fix;
  assertStringIncludes(fix, "its own `GITHUB_TOKEN`");
  assertStringIncludes(fix, "only the owner can clear this");
  assertStringIncludes(fix, "which job needs the secret and why");
  assertStringIncludes(fix, "no push clears this");
});

Deno.test("the pr-creator-token advice says a new ACTIONS_PUSH row waits on the owner's approval (Issue #6296)", () => {
  const check = getRegisteredChecks().find((c) => c.id === "pr-creator-token");
  const rawContent = [
    ...NEW_JOB_LINES.slice(0, -1),
    "          token: ${{ secrets.GITHUB_TOKEN }}",
    "",
  ].join("\n");
  const finding = check!.detect({
    filename: "update.yml",
    rawContent,
    parsed: parseYaml(rawContent),
  });
  assert(finding !== null);
  assertStringIncludes(finding.suggestedFix, "until the owner approves it");
  assertStringIncludes(finding.suggestedFix, "no push clears that finding");
});
