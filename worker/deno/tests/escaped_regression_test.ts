/** Tests the escaped-regression block parser and classifier (Issue #5695). */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  classifyEscapedRegression,
  type EscapedRegressionRecord,
  EscapedRegressionRecordError,
  parseEscapedRegressionBlock,
  validateEscapedRegressionRecord,
} from "../lib/escaped_regression.ts";

const FENCE = "```";

const BASE: EscapedRegressionRecord = {
  repo: "org/repo",
  contractKey: "stale-claim",
  contract: "Closed issues are not claimed again",
  classification: "regression",
  scope: "confirmed",
  introducedBy: "org/repo#4100",
  attributionGap: null,
  detectedBy: "org/repo#5200",
  missed: {
    tests: "no test covered closed issues",
    review: "review checked the diff only",
    merge: "merge gate ran before the regression test",
  },
  pattern: "state-trust",
  prevention: "Cover closed issues in the claim regression test",
  confirmedAt: "2026-10-05",
};

/** A fix PR summary carrying one Escaped Regression block with `json` as its body. */
function summary(json: string): string {
  return [
    "# Fix PR summary",
    "",
    "## Escaped Regression",
    "",
    `${FENCE}json`,
    json,
    FENCE,
    "",
    "## Notes",
    "",
    "Done.",
    "",
  ].join("\n");
}

function withField(changes: Record<string, unknown>): Record<string, unknown> {
  return { ...BASE, ...changes };
}

/** The refusal raised for a value, or a failure if it is accepted. */
function refusal(value: unknown): EscapedRegressionRecordError {
  try {
    validateEscapedRegressionRecord(value);
  } catch (error) {
    assert(error instanceof EscapedRegressionRecordError);
    return error;
  }
  throw new Error("expected the record to be refused");
}

Deno.test("a valid escaped-regression block parses to its fields (Issue #5695)", () => {
  const parsed = parseEscapedRegressionBlock(
    summary(JSON.stringify(BASE, null, 2)),
  );
  assertEquals(parsed.kind, "record");
  assert(parsed.kind === "record");
  assertEquals(parsed.record.repo, "org/repo");
  assertEquals(parsed.record.contractKey, "stale-claim");
  assertEquals(parsed.record.classification, "regression");
  assertEquals(parsed.record.scope, "confirmed");
  assertEquals(parsed.record.introducedBy, "org/repo#4100");
  assertEquals(parsed.record.detectedBy, "org/repo#5200");
  assertEquals(parsed.record.pattern, "state-trust");
  assertEquals(parsed.record.confirmedAt, "2026-10-05");
  assertEquals(parsed.record, BASE);
});

Deno.test("a full ISO timestamp is accepted and kept as the original string (Issue #5695)", () => {
  const record = validateEscapedRegressionRecord(
    withField({ confirmedAt: "2026-10-05T09:30:00Z" }),
  );
  assertEquals(record.confirmedAt, "2026-10-05T09:30:00Z");
});

Deno.test("a summary without the heading has no escaped-regression block (Issue #5695)", () => {
  assertEquals(
    parseEscapedRegressionBlock("# Fix PR summary\n\nNo regression here.\n"),
    { kind: "absent" },
  );
});

Deno.test("a heading quoted inside a code fence is ignored (Issue #5695)", () => {
  const quoted = [
    "The format is:",
    "",
    `${FENCE}`,
    "## Escaped Regression",
    `${FENCE}`,
    "",
  ].join("\n");
  assertEquals(parseEscapedRegressionBlock(quoted), { kind: "absent" });
});

Deno.test("two escaped-regression blocks are refused (Issue #5695)", () => {
  const twice = summary(JSON.stringify(BASE)) +
    summary(JSON.stringify(BASE));
  assertEquals(parseEscapedRegressionBlock(twice), {
    kind: "invalid",
    reason: "more than one ## Escaped Regression block",
  });
});

Deno.test("a heading without a json fence is refused (Issue #5695)", () => {
  const missing = "## Escaped Regression\n\nSome prose instead.\n";
  const parsed = parseEscapedRegressionBlock(missing);
  assertEquals(parsed.kind, "invalid");
  assert(parsed.kind === "invalid");
  assert(parsed.reason.includes("```json"), parsed.reason);
  const directlyFollowed = "## Escaped Regression\n## Notes\n";
  const followed = parseEscapedRegressionBlock(directlyFollowed);
  assert(followed.kind === "invalid" && followed.reason.includes("```json"));
});

Deno.test("an unclosed json fence is refused (Issue #5695)", () => {
  const unclosed = [
    "## Escaped Regression",
    `${FENCE}json`,
    JSON.stringify(BASE),
    "",
  ].join("\n");
  const parsed = parseEscapedRegressionBlock(unclosed);
  assert(parsed.kind === "invalid" && parsed.reason.includes("not closed"));
  const beforeHeading = [
    "## Escaped Regression",
    `${FENCE}json`,
    JSON.stringify(BASE),
    "## Notes",
  ].join("\n");
  const cut = parseEscapedRegressionBlock(beforeHeading);
  assert(cut.kind === "invalid" && cut.reason.includes("not closed"));
});

Deno.test("a json fence that is not valid JSON is refused (Issue #5695)", () => {
  assertEquals(
    parseEscapedRegressionBlock(summary("{ repo: org/repo ")),
    {
      kind: "invalid",
      reason: "the ## Escaped Regression JSON is not valid JSON",
    },
  );
});

Deno.test("a missing record key is refused, naming the key (Issue #5695)", () => {
  const { attributionGap: _omitted, ...withoutKey } = BASE;
  const error = refusal(withoutKey);
  assertEquals(
    error.message,
    "Escaped regression field attributionGap is invalid: is required",
  );
  const parsed = parseEscapedRegressionBlock(
    summary(JSON.stringify(withoutKey)),
  );
  assert(
    parsed.kind === "invalid" &&
      parsed.reason ===
        "Escaped regression field attributionGap is invalid: is required",
    parsed.kind === "invalid" ? parsed.reason : parsed.kind,
  );
});

Deno.test("a regression with no introducedBy and no attributionGap is refused (Issue #5695)", () => {
  const error = refusal(
    withField({ introducedBy: null, attributionGap: null }),
  );
  assert(
    error.message.includes(
      "field attributionGap is invalid: must name why the introducing change is unknown when a regression has no introducedBy",
    ),
    error.message,
  );
});

Deno.test("a regression with a null missed.review is accepted when another safeguard missed (Issue #5695)", () => {
  const record = validateEscapedRegressionRecord(
    withField({
      missed: { tests: "no test", review: null, merge: "merge gate" },
    }),
  );
  assertEquals(record.missed, {
    tests: "no test",
    review: null,
    merge: "merge gate",
  });
});

Deno.test("a regression with every missed safeguard null is refused, naming missed (Issue #5695)", () => {
  const error = refusal(
    withField({ missed: { tests: null, review: null, merge: null } }),
  );
  assert(
    error.message.includes(
      "field missed is invalid: must name at least one safeguard that missed the regression",
    ),
    error.message,
  );
});

Deno.test("an omitted missed key is refused, distinct from a wrong-type value (Issue #5695)", () => {
  const omitted = refusal(
    withField({ missed: { tests: "no test", merge: "merge gate" } }),
  );
  assertEquals(
    omitted.message,
    "Escaped regression field missed.review is invalid: is required",
  );
  const wrongType = refusal(
    withField({ missed: { tests: 1, review: null, merge: null } }),
  );
  assert(
    wrongType.message.includes(
      "field missed.tests is invalid: must be a non-empty string",
    ),
    wrongType.message,
  );
});

Deno.test("a pre-existing record with null missed values is accepted (Issue #5695)", () => {
  const record = validateEscapedRegressionRecord(withField({
    classification: "pre-existing",
    missed: { tests: null, review: null, merge: null },
  }));
  assertEquals(record.classification, "pre-existing");
  assertEquals(record.missed, { tests: null, review: null, merge: null });
});

Deno.test("an attributionGap alongside a named introducedBy is refused (Issue #5695)", () => {
  const error = refusal(
    withField({ attributionGap: "a reason that is not needed" }),
  );
  assertEquals(
    error.message,
    "Escaped regression field attributionGap is invalid: must be null when introducedBy is set",
  );
});

Deno.test("a malformed introducedBy ref is refused (Issue #5695)", () => {
  const error = refusal(withField({ introducedBy: "org/repo-4100" }));
  assert(
    error.message.includes("field introducedBy is invalid: must be null,"),
    error.message,
  );
});

Deno.test("a malformed detectedBy ref is refused (Issue #5695)", () => {
  const error = refusal(withField({ detectedBy: "org/repo" }));
  assert(
    error.message.includes(
      "field detectedBy is invalid: must be owner/name#<n>",
    ),
    error.message,
  );
});

Deno.test("a contractKey that is not a lower-case slug is refused (Issue #5695)", () => {
  const error = refusal(withField({ contractKey: "Stale_Claim" }));
  assert(
    error.message.includes(
      "field contractKey is invalid: must be a lower-case slug",
    ),
    error.message,
  );
});

Deno.test("an unknown extra key is refused, naming the key (Issue #5695)", () => {
  const error = refusal(withField({ extra: "not part of the format" }));
  assertEquals(
    error.message,
    "Escaped regression field extra is invalid: is not a recognised field",
  );
});

Deno.test("an unparseable confirmedAt is refused (Issue #5695)", () => {
  const error = refusal(withField({ confirmedAt: "2026-13-45" }));
  assert(
    error.message.includes(
      "field confirmedAt is invalid: must be an ISO date",
    ),
    error.message,
  );
});

Deno.test("an invalid classification is refused, listing the allowed values (Issue #5695)", () => {
  const error = refusal(withField({ classification: "maybe" }));
  assertEquals(
    error.message,
    "Escaped regression field classification is invalid: must be one of regression, pre-existing, authorised-behaviour",
  );
});

Deno.test("an invalid scope is refused, listing the allowed values (Issue #5695)", () => {
  const error = refusal(withField({ scope: "public" }));
  assertEquals(
    error.message,
    "Escaped regression field scope is invalid: must be one of confirmed, owner-audit",
  );
});

Deno.test("a heading quoted inside a tilde fence is ignored (Issue #5695)", () => {
  const quoted = [
    "The format is:",
    "",
    "~~~",
    "## Escaped Regression",
    "~~~",
    "",
  ]
    .join("\n");
  assertEquals(parseEscapedRegressionBlock(quoted), { kind: "absent" });
});

Deno.test("a heading inside a four-backtick fence is ignored past a three-backtick line (Issue #5695)", () => {
  const quoted = ["````", "```", "## Escaped Regression", "````", ""].join(
    "\n",
  );
  assertEquals(parseEscapedRegressionBlock(quoted), { kind: "absent" });
});

Deno.test("classification distinguishes an attributed regression from an unknown one (Issue #5695)", () => {
  const evidenced = validateEscapedRegressionRecord(BASE);
  assertEquals(classifyEscapedRegression(evidenced), {
    kind: "escaped-regression",
    attribution: "evidenced",
  });
  const unknown = validateEscapedRegressionRecord(
    withField({
      introducedBy: null,
      attributionGap: "no commit in the window touched the claim path",
    }),
  );
  assertEquals(classifyEscapedRegression(unknown), {
    kind: "escaped-regression",
    attribution: "unknown",
  });
});

Deno.test("classification keeps pre-existing and authorised behaviour apart from regressions (Issue #5695)", () => {
  const preExisting = validateEscapedRegressionRecord(withField({
    classification: "pre-existing",
    missed: { tests: null, review: null, merge: null },
  })) as EscapedRegressionRecord;
  assertEquals(classifyEscapedRegression(preExisting), {
    kind: "pre-existing",
    attribution: "not-applicable",
  });
  const authorised = validateEscapedRegressionRecord(withField({
    classification: "authorised-behaviour",
    missed: { tests: null, review: null, merge: null },
  })) as EscapedRegressionRecord;
  assertEquals(classifyEscapedRegression(authorised), {
    kind: "authorised-behaviour",
    attribution: "not-applicable",
  });
});

Deno.test("a record that is not a JSON object is refused, naming the root (Issue #5695)", () => {
  assertThrows(
    () => validateEscapedRegressionRecord([BASE]),
    EscapedRegressionRecordError,
    "(root)",
  );
});

Deno.test("a missed value that is not an object is refused, naming missed (Issue #5695)", () => {
  for (const missed of ["none", null, ["tests"]]) {
    const error = refusal(withField({ missed }));
    assertEquals(
      error.message,
      "Escaped regression field missed is invalid: must be an object with tests, review and merge",
    );
  }
});

Deno.test("a missed object with an unknown key is refused, naming the key (Issue #5695)", () => {
  const error = refusal(
    withField({
      missed: { tests: "no test", review: null, merge: null, ci: "lint" },
    }),
  );
  assertEquals(
    error.message,
    "Escaped regression field missed.ci is invalid: is not a recognised field",
  );
});

Deno.test("a missed object with a key omitted is refused, naming the key (Issue #5695)", () => {
  const error = refusal(
    withField({ missed: { review: null, merge: "merge gate" } }),
  );
  assertEquals(
    error.message,
    "Escaped regression field missed.tests is invalid: is required",
  );
});

Deno.test("a contract of 500 characters is accepted and 501 is refused (Issue #5695)", () => {
  const atLimit = "c".repeat(500);
  assertEquals(
    validateEscapedRegressionRecord(withField({ contract: atLimit })).contract,
    atLimit,
  );
  const error = refusal(withField({ contract: "c".repeat(501) }));
  assertEquals(
    error.message,
    "Escaped regression field contract is invalid: must be at most 500 characters",
  );
});

Deno.test("a contractKey of 64 characters is accepted and 65 is refused (Issue #5695)", () => {
  const atLimit = "k".repeat(64);
  assertEquals(
    validateEscapedRegressionRecord(withField({ contractKey: atLimit }))
      .contractKey,
    atLimit,
  );
  const error = refusal(withField({ contractKey: "k".repeat(65) }));
  assertEquals(
    error.message,
    "Escaped regression field contractKey is invalid: must be a lower-case slug of at most 64 characters",
  );
});

Deno.test("a pattern that is not a slug is refused and a null pattern is accepted (Issue #5695)", () => {
  assertEquals(
    validateEscapedRegressionRecord(withField({ pattern: null })).pattern,
    null,
  );
  const error = refusal(withField({ pattern: "State Trust" }));
  assertEquals(
    error.message,
    "Escaped regression field pattern is invalid: must be a lower-case slug of at most 64 characters",
  );
});
