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
  requiredCheckWait,
  requiredCheckWaits,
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
    entry(
      "Owner confirms the margin figure on the live IBKR account after deployment",
      "the live read is unavailable",
    ),
    // Reading an existing artefact is an observation, not a deliverable.
    entry(
      "Owner confirms the figure on the live dashboard after deployment",
      "external: unknown",
    ),
    // The normal post-release wait names nobody who owes the deploy.
    entry(
      "the margin figure",
      "external: unknown — the change has not been deployed to production yet",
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
    entry(
      "Owner confirms the margin figure on the live IBKR account after deployment",
      "ran out of time",
    ),
    entry(
      "An evidence-collection script reads the live account after deployment",
      "ran out of time",
    ),
    entry(
      "An evidence-collection script reads the live account after deployment",
      "external: unknown — the live account is unavailable",
    ),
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
    entry(
      "Retry orders after a rejection",
      "the existing tests do not demonstrate the broker reconnect path",
    ),
    entry(
      "Retry orders after a rejection",
      "the existing tests do not prove the broker reconnect path",
    ),
    entry(
      "Show the margin figure in the panel",
      "the broker adapter does not show the figure for closed sessions",
    ),
    entry(
      "Reconnect after a restart",
      "the client does not establish a broker session after a restart",
    ),
    // Something switched off is an activation gate, not a missing reading.
    ...[
      "the feature flag is still off in production, so no live observation is available",
      "external: unknown — the feature flag is still off in production",
      "external: unknown — the route remains disabled on the live account",
    ].map((reason) =>
      entry("The new order route is used for the IBKR account", reason)
    ),
    // A named person's release step is an owed operation.
    ...["", "external: unknown — "].map((prefix) =>
      entry(
        "The new version is serving customers",
        `${prefix}the operator has not released the build, so no live observation is available in production`,
      )
    ),
    // Doable work: unverified repository behaviour is not an unavailable read.
    entry(
      "Retry orders after a rejection",
      "the broker reconnect path has not been verified",
    ),
    entry(
      "Retry orders after a rejection",
      "the broker retry has not been confirmed",
    ),
    entry(
      "Retry orders after a rejection",
      "the reconnect logic has not been observed against the broker",
    ),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), false, text);
});

Deno.test("unknown 6334 - every wording of a gate or a named release step is owed", () => {
  const fills = "Live fills are observed on the real account";
  const cases = [
    entry(
      "Owner confirms the first live order on the real broker account after deployment",
      "external: enabling the order route on the live account is the owner's step",
    ),
    entry(
      fills,
      "external: unknown — activating the strategy on the live account is the owner's step",
    ),
    entry(
      "The new version is serving customers",
      "external: unknown — the operator must release the build to production",
    ),
    ...[
      "switching on the route is the owner's step",
      "turning on the route is the owner's step",
      "the go-live is the owner's step",
      "going live is the owner's step",
    ].flatMap((step) =>
      ["external: ", "external: unknown — "].map((prefix) =>
        entry(fills, `${prefix}${step} on the live account`)
      )
    ),
    ...[
      "must release",
      "must be released",
      "should publish",
      "has to be published",
      "have to ship",
      "needs to be shipped",
      "must enable",
      "should be enabled",
      "must roll out",
      "must be rolled out",
    ].map((step) =>
      entry(
        fills,
        `external: unknown — the operator ${step} the build in production`,
      )
    ),
    ...[
      "waiting on the operator to release",
      "the owner will publish",
      "it is for the maintainer to roll out",
    ].map((step) =>
      entry(fills, `external: unknown — ${step} the build in production`)
    ),
    ...[
      "release the build to the live account",
      "publishing the build to the live account is the owner's step",
      "ship the build to the live account",
      "roll out the build to the live account",
    ].map((step) => entry(fills, `external: ${step}`)),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), false, text);
});

Deno.test("unknown 6334 - a verb split from its particle is still a gate or release step", () => {
  const order =
    "Owner confirms the first live order on the real broker account after deployment";
  const fills = "Live fills are observed on the real account";
  const cases = [
    entry(
      order,
      "external: turning the order route on for the live account is the owner's step",
    ),
    entry(
      order,
      "external: the operator must turn the order route on for the live account",
    ),
    ...[
      "the operator must turn the order route on in production",
      "the owner has to switch the strategy on for the live account",
      "the operator has not turned the route on for the live account",
      "the owner must sign the order route off for the live account",
      "signing off the route is the owner's step",
      "approving the route is the owner's step",
      "authorising the route is the owner's step",
      "the operator must roll the build out to production",
      "the operator has not rolled the build out to production",
      "waiting on the operator to roll the build out in production",
    ].map((step) => entry(fills, `external: unknown — ${step}`)),
    entry(fills, "external: roll the build out to the live account"),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), false, text);
});

const ORDER =
  "Owner confirms the first live order on the real broker account after deployment";
const FILLS = "Live fills are observed on the real account";

Deno.test("unknown 6334 - a stated step is owed whatever its verb", () => {
  const cases = [
    ...[
      "setting the live order flag to true on the live account is the owner's step",
      "the operator must set the live order flag to true in production",
      "starting the strategy on the live account is the owner's step",
      "the owner must arm the strategy on the live account",
      "the operator must restart the service in production",
    ].map((step) => entry(ORDER, `external: ${step}`)),
    ...[
      "the owner must set the live order flag to true on the live account",
      "the operator must promote the build to production",
      "the owner restarts the service in production",
      "the maintainer needs to flip the flag in production",
      "the operator has not restarted the service in production",
      "the strategy must be armed on the live account",
      "the owner must check the flag and set it on the live account",
      "the owner reads the flag, then arms the strategy",
    ].map((step) => entry(FILLS, `external: unknown — ${step}`)),
    // No role named: a live context alone is not an observation.
    entry(ORDER, "external: restart the service in production"),
    entry(ORDER, "starting the strategy on the live account is outstanding"),
    entry(ORDER, "external: read the flag and arm it on the live account"),
  ];
  for (const text of cases) assertEquals(isUnknownEvidence(text), false, text);
});

Deno.test("unknown 6334 - a step that only observes stays unknown", () => {
  const cases = [
    "external: post-release observation",
    "external: the operator checks the live account in production after the release",
    "external: the owner reads the margin figure on the live IBKR account after the release",
    "external: read the margin figure on the live account",
    "external: unknown — the owner must read the figure on the live account",
    "external: unknown — the operator has not yet observed a live fill",
    "external: unknown — the figure must be read on the live account",
  ];
  for (const reason of cases) {
    assertEquals(isUnknownEvidence(entry(ORDER, reason)), true, reason);
  }
});

Deno.test("unknown 6334 - a particle in a later clause does not join the verb", () => {
  const text = entry(
    "the margin figure",
    "external: unknown — the lamp may turn green; on that handset nobody can read it",
  );
  assertEquals(isUnknownEvidence(text), true, text);
});

Deno.test("unknown 6334 - a deliverable that names a live context is owed", () => {
  const subjects = [
    "Add a read-only diagnostic that verifies the margin on the live account",
    "Automated evidence collection reads the live account",
  ];
  const reasons = [
    "ran out of time",
    "external: unknown — no account read is possible",
    "no broker read-back is available",
  ];
  for (const subject of subjects) {
    for (const reason of reasons) {
      const text = entry(subject, reason);
      assertEquals(isUnknownEvidence(text), false, text);
    }
  }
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
    // Owed operation.
    [entry("x", `external: unknown — must deploy${"e".repeat(n)}x`), true],
    // A release step that opens the external action.
    [entry("x", `external: ${"*".repeat(n)}x`), false],
    // Something switched off.
    [entry("x", `external: unknown — is still ${"turned ".repeat(n)}x`), true],
    // "needs a".
    [
      entry("x", `no broker read-back is available, needs a${"n".repeat(n)}x`),
      true,
    ],
    // A verb split from its particle.
    [entry("x", `external: unknown — ${"turn a ".repeat(n)}`), true],
    [entry("x", `external: unknown — must roll ${"a ".repeat(n)}`), true],
    [entry("x", `external: roll ${"a".repeat(n)} out`), false],
    // Repository shortfall.
    [entry("x", `broker ${"tests ".repeat(n)}`), false],
    [entry("x", `broker establish ${"tests do ".repeat(n)}`), false],
    [entry("x", `broker ${"path has ".repeat(n)}`), false],
    // A named role, an observing step and a second step.
    [entry("x", `external: unknown — ${"owner must ".repeat(n)}`), false],
    [
      entry("x", `external: unknown — owner${" must".repeat(n)} read`),
      false,
    ],
    [entry("x", `external: unknown — ${"owner reads ".repeat(n)}`), true],
    [entry("x", `external: unknown — ${"must be ".repeat(n)}`), false],
    // Unverified, and refused administration.
    [entry("x", `broker ${"has not been ".repeat(n)}`), false],
    [entry("x", `external: unknown — ${"admin access ".repeat(n)}`), true],
    [entry("x", `external: unknown — repo admin${" ".repeat(n)}x`), true],
  ];
  for (const [text, expected] of cases) {
    assertEquals(isUnknownEvidence(text), expected, text.slice(0, 120));
  }
  // The trailing-field split, with no colon after the long whitespace run.
  assertEquals(
    requiredCheckWait(
      entry(CHECK, `${REFUSED[0]} evidence${" ".repeat(n)}x`),
    ),
    { check: "ci / build" },
  );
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
    "external: unknown — synthetic tests cannot prove broker enforcement",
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

const REFUSED = [
  "both ruleset PUT requests failed with HTTP 404; administration access is unavailable",
  "the ruleset write failed (HTTP 404)",
  "both ruleset writes failed with HTTP 403",
  "both ruleset PUT requests failed with 404; administration access is unavailable",
];
const CHECK = "`ci / build` must be a required check";

Deno.test("unknown 6334 - a refused write's own failure is not unfinished work", () => {
  for (const reason of REFUSED) {
    assertEquals(
      requiredCheckWait(entry(CHECK, reason)),
      { check: "ci / build" },
      reason,
    );
  }
});

Deno.test("unknown 6334 - real unfinished work beside a refusal stays doable", () => {
  for (
    const reason of [
      "the workflow test fails; both ruleset writes were refused",
      "the request handler test fails and the write was refused",
      "the update tests are failing and the request returned HTTP 403",
      "the workflow test failed; the ruleset write failed with HTTP 404",
      "tests failed with 404 cases left; administration access is unavailable",
    ]
  ) {
    assertEquals(requiredCheckWait(entry(CHECK, reason)), undefined, reason);
  }
});

Deno.test("unknown 6334 - a sibling is refused only for real unfinished work", () => {
  const direct = entry(CHECK, REFUSED[0]!);
  const sibling = (reason: string) =>
    requiredCheckWaits([direct, entry("Merges are gated", reason)])[1];
  assertEquals(
    sibling(
      "waits until the required check exists; the ruleset write failed with HTTP 404",
    ),
    {},
  );
  assertEquals(
    sibling("waits until the required check exists; the workflow test fails"),
    undefined,
  );
});

Deno.test("unknown 6334 - a check name may carry an ampersand or brackets", () => {
  assertEquals(
    requiredCheckWait(
      entry(
        "x is gated",
        "external: required check `Build & Test` — a repository administrator must configure it",
      ),
    ),
    { check: "Build & Test" },
  );
});

Deno.test("unknown 6334 - a refused admin write is not an unknown result", () => {
  const named = entry(
    "`Quality` must be a required status check",
    "the authenticated ruleset PUT returned HTTP 404; repository administration is unavailable",
  );
  assertEquals(isUnknownEvidence(named), false);
  assertEquals(requiredCheckWait(named), { check: "Quality" });
  const explicit =
    "external: unknown — repository administration is unavailable";
  for (
    const text of [
      entry("`Quality` must be a required status check", explicit),
      // No check is named: refused administration is still owed.
      entry("Merges are gated", explicit),
      entry("Merges are gated", "the broker account requires admin"),
    ]
  ) {
    assertEquals(isUnknownEvidence(text), false, text);
  }
});
