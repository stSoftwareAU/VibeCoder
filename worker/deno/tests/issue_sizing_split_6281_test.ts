/**
 * Tests for splitting oversized issues that fail without timing out
 * (Issue #6281).
 *
 * #6046 and #6017 were each reclaimed 11 times. Two gaps let them churn: the
 * size signal read the clarity verdict, which returns `specific` before it
 * looks at size whenever an issue names a file, and only timeouts counted as
 * failed attempts, so a run refused by the pre-push or security-fix gate
 * sent the same full-size prompt round again.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  clarityRatesTooComplex,
  decideSelfHealFromThread,
  decideSelfHealRecovery,
  type SelfHealInput,
  WORK_FAILURE_CATEGORIES,
} from "../lib/self_heal_recovery.ts";
import { analyseIssueClarity } from "../commands/assess_clarity.ts";
import {
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";

const FP1 = "0123456789ab";
const FP2 = "ba9876543210";
const att = (text: string): ReleaseAttempt => ({ epoch: 0, host: "h", text });
const failed = (category: string, fp?: string) =>
  att(
    `no PR (\`${category}\`, phase \`completion\`)` + (fp ? ` work=${fp}` : ""),
  );
const timeout = (fp?: string) =>
  att("no PR (`timeout`, phase `execute`)" + (fp ? ` work=${fp}` : ""));

const base: SelfHealInput = {
  attempts: [],
  analysisOnly: false,
  longJobLabels: [],
  planningHandoffAvailable: true,
  oversizedByClarity: true,
  branchCriteria: null,
};
const decide = (over: Partial<SelfHealInput>) =>
  decideSelfHealRecovery({ ...base, ...over });

/** Shaped like #6046: inline code and several directories in one issue. */
const MULTI_CHANGE_BODY = [
  "## Required changes",
  "- Update `container/tools.json` and `container/Containerfile` pins.",
  "- Update `worker/deno/setup/screenshot.ts` and its installer.",
  "- Make `.github/workflows/container-build.yml` verify the binary.",
  "- Refresh `docs/security/` and `infra/templates/` guidance.",
].join("\n");
const SMALL_BODY = "Fix the typo in `README.md` heading.";

Deno.test("size signal: a multi-change issue that names files rates too_complex (Issue #6281)", () => {
  // Positive control: the clarity verdict stops at `specific` for this body,
  // which is why the size signal never fired before.
  assertEquals(
    analyseIssueClarity("Upgrade", MULTI_CHANGE_BODY, []).reason,
    "specific",
  );
  assert(clarityRatesTooComplex("Upgrade", MULTI_CHANGE_BODY, []));
  assert(!clarityRatesTooComplex("Typo", SMALL_BODY, []));
});

Deno.test("split: two work failures without progress on a sized issue decompose (Issue #6281)", () => {
  const d = decide({
    attempts: [failed("pre-push-gate"), failed("security-fix-gate")],
  });
  assertEquals(d.action, "decompose");
  const evidence = d.evidence.join(" ");
  assertStringIncludes(evidence, "2 consecutive failed attempts");
  assertStringIncludes(evidence, "`pre-push-gate`, `security-fix-gate`");
  assertStringIncludes(evidence, "`too_complex`");
});

Deno.test("split: a timeout then a work failure, with stalls between, decomposes (Issue #6281)", () => {
  // #6017's last streak: a timeout, host stalls, then the pre-push gate.
  const attempts = [
    timeout(FP1),
    att("no PR (`rate-limit`, phase `execute`)"),
    att(`no PR (\`host-disk\`, phase \`execute\`) work=${FP1}`),
    failed("pre-push-gate"),
  ];
  assertEquals(decide({ attempts }).action, "decompose");
  // The same thread read at claim time reaches the same verdict.
  const d = decideSelfHealFromThread({
    labels: ["work-on"],
    comments: [{
      body: `released\n${formatAttemptBlock({ total: 4, attempts })}`,
      author: { login: "vibe-bot" },
    }],
    fleetAuthors: ["vibe-bot"],
    analysisOnly: false,
    issueTitle: "Refresh every tool",
    issueBody: MULTI_CHANGE_BODY,
    branchCriteria: null,
  });
  assertEquals(d.action, "decompose");
});

Deno.test("split: a long-job label is a size signal too; without planning the scope narrows (Issue #6281)", () => {
  const attempts = [failed("criteria-unmet"), failed("criteria-unmet")];
  assertEquals(
    decide({ attempts, oversizedByClarity: false, longJobLabels: ["size/l"] })
      .action,
    "decompose",
  );
  assertEquals(
    decide({ attempts, planningHandoffAvailable: false }).action,
    "narrow-scope",
  );
});

Deno.test("no split: one failure, progress, no size signal, or a delivery between (Issue #6281)", () => {
  // One failure is not a pattern.
  assertEquals(
    decide({ attempts: [failed("pre-push-gate")] }).action,
    "proceed",
  );
  // The newest two changed the work.
  assertEquals(
    decide({
      attempts: [failed("pre-push-gate", FP1), failed("pre-push-gate", FP2)],
    }).action,
    "proceed",
  );
  // A small issue failing a gate twice is usually one flaky check.
  assertEquals(
    decide({
      attempts: [failed("pre-push-gate"), failed("pre-push-gate")],
      oversizedByClarity: false,
    }).action,
    "proceed",
  );
  // A delivered PR resets the streak.
  assertEquals(
    decide({
      attempts: [
        failed("pre-push-gate"),
        att("raised #12"),
        failed("pre-push-gate"),
      ],
    }).action,
    "proceed",
  );
  // Host and repository faults are not work failures.
  assert(!WORK_FAILURE_CATEGORIES.has("infrastructure-error"));
  assert(!WORK_FAILURE_CATEGORIES.has("repo-config"));
  assertEquals(
    decide({
      attempts: [failed("repo-config"), failed("workflow-gate")],
    }).action,
    "proceed",
  );
});

Deno.test("no split: an analysis-only issue or an all-met branch (Issue #6281)", () => {
  const attempts = [failed("pre-push-gate"), failed("pre-push-gate")];
  assertEquals(decide({ attempts, analysisOnly: true }).action, "proceed");
  const allMet = decide({
    attempts,
    branchCriteria: { assessed: 3, remaining: 0 },
  });
  assertEquals(allMet.action, "narrow-scope");
  assertEquals(allMet.closingOnly, true);
});
