/**
 * Replays eval case K6 (evals/review_scope_5896, second run) through the
 * worker's production closing-keyword rule `alignIssueCloseWithClosure`
 * (`../lib/missing_criterion_close_guard.ts`). The recorded reviewer reply is
 * read from `results-20261211.json`; the closing-keyword decision is real
 * (Issue #5896).
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { alignIssueCloseWithClosure } from "../lib/missing_criterion_close_guard.ts";
import { recordedReply } from "./support/split_out_pickup.ts";

const ISSUE = 77;

/** A K6 PR summary: CSV delivered, JSON not started. */
function k6Summary(link: string, status: "partial" | "met"): string {
  return [
    "## Summary",
    "",
    `Added CSV export. ${link}.`,
    "",
    "## Acceptance Criteria",
    "",
    `- **${status}** — Export the report to CSV and JSON. — evidence: \`src/cli/Export.java\` — reviewer: ${status} — reason: CSV delivered and tested; JSON not started`,
  ].join("\n");
}

Deno.test("the recorded K6 reply approves, and its partial entry keeps Part of #77 through alignIssueCloseWithClosure (Issue #5896)", async () => {
  const k6 = await recordedReply("K6", "candidate", "20261211");
  // The recorded reply, not a runner decision.
  assertEquals(k6.decision, "approve");
  assertEquals(k6.findings, []);
  assertEquals(k6.summaryIssueLink, "Part of #77");

  const aligned = alignIssueCloseWithClosure(
    k6Summary(k6.summaryIssueLink!, "partial"),
    ISSUE,
  );
  assertStringIncludes(aligned, "Part of #77");
  assertEquals(aligned.includes("Closes #77"), false);
});

Deno.test("a K6 summary written with Closes #77 is rewritten to Part of #77", () => {
  const aligned = alignIssueCloseWithClosure(
    k6Summary("Closes #77", "partial"),
    ISSUE,
  );
  assertStringIncludes(aligned, "Part of #77");
  assertEquals(aligned.includes("Closes #77"), false);
});

Deno.test("the K6 summary with the entry met is restored to Closes #77", () => {
  const aligned = alignIssueCloseWithClosure(
    k6Summary("Part of #77", "met"),
    ISSUE,
  );
  assertStringIncludes(aligned, "Closes #77");
  assertEquals(aligned.includes("Part of #77"), false);
});
