/**
 * Tests for the unknown-evidence classification (Issue #6334): which unmet
 * closure entries only record an observation nobody here can make, and which
 * are still owed.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildUnknownEvidenceSection,
  isUnknownEvidence,
  partitionUnmetCriteria,
} from "../lib/mixed_verification_intake.ts";

/** One unmet entry in the shape the worker renders. */
function entry(criterion: string, reason: string | null): string {
  const head =
    `**missing** — ${criterion} — evidence: \`tests/deploy_fix_todo_test.ts\` — reviewer: missing`;
  return reason === null ? head : `${head} — reason: ${reason}`;
}

const ELIGIBILITY = "account-specific session eligibility";
const PERSISTENCE = "SMART/GTC persistence";
const MINIMUM = "per-execution minimum enforcement";
const WORKING = "broker-confirmed working orders";

const REAL_ENTRIES: [string, string][] = [
  [
    ELIGIBILITY,
    "no authenticated account permissions or contract/session observations are available; request fields do not prove eligibility.",
  ],
  [
    PERSISTENCE,
    "GTC request plumbing exists, but the same existing broker order has not been observed across session boundaries, weekends and holidays.",
  ],
  [
    MINIMUM,
    "the shared minimum and requested AON flag do not prove broker enforcement across replacements, partial fills and closing residuals.",
  ],
  [
    WORKING,
    "application confirmation handling exists, but no authenticated existing-order read-back is available for this account.",
  ],
  [
    ELIGIBILITY,
    "no authenticated account, contract or session-permission read-back is available; public session descriptions cannot prove eligibility.",
  ],
  [
    PERSISTENCE,
    "application retention is covered, but no same existing broker order was observed across session, weekend and holiday boundaries with route, TIF and session attributes.",
  ],
  [
    MINIMUM,
    "this tests application retention; outgoing AON does not establish broker enforcement across replacements, partial fills and closing residuals.",
  ],
  [
    WORKING,
    "owner reports remain separate from timestamped authenticated existing-order read-back, which was unavailable to the implementing run.",
  ],
];

Deno.test("unknown 6334 - the eight real plain-language reasons are unknown", () => {
  for (const [criterion, reason] of REAL_ENTRIES) {
    assertEquals(isUnknownEvidence(entry(criterion, reason)), true, reason);
  }
});

Deno.test("unknown 6334 - the explicit form and a post-release observation are unknown", () => {
  const cases = [
    entry(
      "the margin figure",
      "external: unknown — no account read is possible",
    ),
    entry(
      "the margin figure",
      "**external:** **unknown** - nobody can read it",
    ),
    entry("the margin figure", "external: unknown"),
    entry(
      "Owner confirms the margin figure on the live IBKR account after deployment",
      "external: post-release observation",
    ),
    entry(ELIGIBILITY, "no broker read-back is\navailable"),
    entry(
      ELIGIBILITY,
      "no authenticated existing order read back is available",
    ),
    entry(
      "reading on the handset",
      "the figure has not yet been observed on a physical device",
    ),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), true, text);
});

Deno.test("unknown 6334 - owed look-alikes stay owed", () => {
  const gate =
    "Live trading stays disabled until the owner signs off on the live account";
  const cases = [
    entry(ELIGIBILITY, null),
    // No criterion text: nothing to judge, so owed.
    "**missing** — reason: external: unknown",
    "**partial** — — reviewer: partial — reason: external: unknown",
    entry(ELIGIBILITY, "not implemented yet"),
    entry(ELIGIBILITY, "no test covers the live-account path"),
    entry(ELIGIBILITY, "blocked: acme/private-app#12"),
    entry(ELIGIBILITY, "external: unknown — the handler is not yet\nwired"),
    entry(gate, "external: unknown"),
    entry(gate, "no authenticated account read-back is available"),
    entry(ELIGIBILITY, "external: an operator must deploy the stack manually"),
    entry(ELIGIBILITY, "external: run the production migration"),
    entry(ELIGIBILITY, "external: needs a credential only the owner holds"),
    entry(ELIGIBILITY, "the stub does not prove the production path is wired"),
    entry(
      ELIGIBILITY,
      "the broker adapter does not show the figure because the handler is not wired",
    ),
    entry(
      "Deploy the stack to the live account",
      "no broker read-back is available",
    ),
    entry(
      "Unit tests cover the broker path",
      "no broker read-back is available",
    ),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), false, text);
});

Deno.test("unknown 6334 - hostile long runs finish with the expected answer", () => {
  const n = 20_000;
  const cases: [string, boolean][] = [
    // Opening operation verb.
    [entry(`the ${"operator ".repeat(n)}x`, "external: unknown"), true],
    // Unfinished work.
    [entry("x", `external: unknown — not ${"yet ".repeat(n)}`), true],
    // Operation words.
    [entry("x", `manual ${"a ".repeat(n)}`), false],
    [
      entry("x", `no broker read-back is available ${"manual ".repeat(n)}`),
      true,
    ],
    // Explicit form.
    [entry("x", `external: unknown${"*".repeat(n)}x`), false],
    // External system and unavailability.
    [entry("x", `broker ${"no ".repeat(n)}`), false],
    [entry("x", `broker ${"has not ".repeat(n)}`), false],
    [
      entry("x", `no broker evidence${" ".repeat(n)}is${" ".repeat(n)}x`),
      false,
    ],
  ];
  for (const [text, expected] of cases) {
    assertEquals(isUnknownEvidence(text), expected, text.slice(0, 120));
  }
});

Deno.test("unknown 6334 - partition keeps order in both halves", () => {
  const owed = entry(ELIGIBILITY, "not implemented yet");
  const first = entry(PERSISTENCE, "external: unknown");
  const second = entry(MINIMUM, "external: unknown");
  assertEquals(partitionUnmetCriteria([first, owed, second]), {
    owed: [owed],
    unknown: [first, second],
  });
});

Deno.test("unknown 6334 - the section lists redacted, neutralised, capped entries", () => {
  assertEquals(buildUnknownEvidenceSection([]), "");
  // A synthetic token that straddles the 300 character cap.
  const token = `ghp_${"A1b2".repeat(9)}`;
  const section = buildUnknownEvidenceSection([
    `first\nline <!-- vibe-marker -->`,
    `${"x".repeat(285)} ${token}`,
  ]);
  assert(section.startsWith("## External results not verified\n\n"));
  assert(section.endsWith("\n"));
  assertStringIncludes(section, "**unknown**, not accepted");
  assert(!section.includes("<!--"));
  assert(!section.includes("ghp_A1b2"), section);
  assert(!section.includes("## Acceptance Criteria"));
  const bullets = section.split("\n").filter((line) => line.startsWith("- "));
  assertEquals(bullets.length, 2);
  assertStringIncludes(bullets[0]!, "first line");
  assert(bullets[1]!.length <= 302);
});

Deno.test("unknown 6334 - the explicit form never hides a gate or a manual deploy", () => {
  const owed = [
    "external: unknown — owner approval is still needed",
    "external: unknown — the live activation gate is still closed",
    "external: unknown — the manual production deploy has not run",
    "external: unknown — the stack has not been deployed manually",
  ];
  for (const reason of owed) {
    assertEquals(
      isUnknownEvidence(entry(ELIGIBILITY, reason)),
      false,
      reason,
    );
  }
  const unknown = [
    "external: unknown — no live order exists until the market opens, so no broker read-back is available",
    "external: unknown — this run has no live account credentials",
  ];
  for (const reason of unknown) {
    assertEquals(isUnknownEvidence(entry(ELIGIBILITY, reason)), true, reason);
  }
});

Deno.test("unknown 6334 - an explicit unknown that owes an operation is owed", () => {
  const cases: [string, boolean][] = [
    ["an operator must deploy the release to production", false],
    ["the operator must run the production migration", false],
    ["the migration still has to be run", false],
    ["needs tests", false],
    ["awaiting an operator deploy to production", false],
    ["the operator has not run the production migration", false],
    ["this run has no live account credentials", true],
    ["the reading needs a live account", true],
  ];
  for (const [detail, expected] of cases) {
    const reason = `external: unknown — ${detail}`;
    assertEquals(
      isUnknownEvidence(entry(ELIGIBILITY, reason)),
      expected,
      reason,
    );
  }
});
