/**
 * Tests for change-request quote extraction and staleness checking
 * (Issue #3244).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  type ChangeRequestFinding,
  extractQuotedSpans,
  findStaleQuotes,
  isPrSummaryPath,
  normaliseForQuoteMatch,
  parseChangeRequestFindings,
  summaryFilesNamedBy,
} from "../lib/change_request_quotes.ts";
import { measureGrowth } from "./support/growth.ts";

// ---------------------------------------------------------------------------
// isPrSummaryPath
// ---------------------------------------------------------------------------

Deno.test("isPrSummaryPath - matches a PR summary, rejects lookalikes", () => {
  assert(isPrSummaryPath("docs/archive/pr-summaries/pr-summary-7.md"));
  assert(!isPrSummaryPath("docs/archive/pr-summaries/pr-summary-7.txt"));
  assert(!isPrSummaryPath("docs/archive/pr-summaries/pr-summary-abc.md"));
  assert(!isPrSummaryPath("CODING-STANDARDS.md"));
});

// ---------------------------------------------------------------------------
// parseChangeRequestFindings
// ---------------------------------------------------------------------------

const SUMMARY_PATH = "docs/archive/pr-summaries/pr-summary-3232.md";
const STALE_QUOTE_SENTENCE =
  'so pinning "each" would be a vacuous pin per **A new test must go ' +
  "red without its change**";

/** Built in the exact `reviewBody` shape from `review_log.ts` (Issue #3244). */
const REVIEW_BODY = [
  `**\`${SUMMARY_PATH}:146\`**: Line 146 still says "${STALE_QUOTE_SENTENCE}".`,
  "",
  "**Fix:** Rewrite line 146 so it no longer claims the pin is vacuous.",
  "",
  '**`CODING-STANDARDS.md`**: The absolute-claim rule misses "every" and ' +
  '"all".',
  "",
  "This PR fixes the drift check gating issue so that review-fix pushes to " +
  "test and doc files get a model pass too.",
].join("\n");

Deno.test("parseChangeRequestFindings - strips a trailing :line, and excludes the Fix text and closing summary", () => {
  const findings = parseChangeRequestFindings(REVIEW_BODY);
  assertEquals(findings.length, 2);

  assertEquals(findings[0]!.file, SUMMARY_PATH);
  assert(findings[0]!.problem.includes(STALE_QUOTE_SENTENCE));
  assert(!findings[0]!.problem.includes("Rewrite line 146"));

  assertEquals(findings[1]!.file, "CODING-STANDARDS.md");
  assert(findings[1]!.problem.includes("absolute-claim rule"));
  assert(!findings[1]!.problem.includes("This PR fixes the drift check"));
});

Deno.test("parseChangeRequestFindings - an empty rest-of-line after the header, problem continues on the next line", () => {
  const body = [
    "**`CODING-STANDARDS.md`**:",
    "The absolute-claim rule is broken because it misses several documented " +
    "edge cases in this finding.",
    "",
    "**Fix:** tidy it up.",
  ].join("\n");
  const findings = parseChangeRequestFindings(body);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.file, "CODING-STANDARDS.md");
  assertEquals(
    findings[0]!.problem,
    "The absolute-claim rule is broken because it misses several " +
      "documented edge cases in this finding.",
  );
});

Deno.test("parseChangeRequestFindings - a **Fix:** line directly after the problem with no blank line stops the problem there", () => {
  const body = [
    "**`a.md`**: Problem starts here and keeps going for a while.",
    "**Fix:** Do the fix right now.",
  ].join("\n");
  const findings = parseChangeRequestFindings(body);
  assertEquals(findings.length, 1);
  assertEquals(
    findings[0]!.problem,
    "Problem starts here and keeps going for a while.",
  );
  assert(!findings[0]!.problem.includes("Do the fix"));
});

Deno.test("parseChangeRequestFindings - the next finding header directly after the problem with no blank line starts a new finding", () => {
  const body = [
    "**`a.md`**: Problem one text goes here for a while.",
    "**`b.md`**: Problem two text goes here as well.",
  ].join("\n");
  const findings = parseChangeRequestFindings(body);
  assertEquals(findings.length, 2);
  assertEquals(findings[0]!.file, "a.md");
  assertEquals(findings[0]!.problem, "Problem one text goes here for a while.");
  assertEquals(findings[1]!.file, "b.md");
  assertEquals(
    findings[1]!.problem,
    "Problem two text goes here as well.",
  );
});

// ---------------------------------------------------------------------------
// extractQuotedSpans
// ---------------------------------------------------------------------------

Deno.test("extractQuotedSpans - the VibeCoder#3236 problem text, literally", () => {
  const text =
    'Line 146 still says "so pinning \\"each\\" would be a vacuous pin per ' +
    "**A new test must go red without its change**\". The Summary's round-1 " +
    "paragraph still says the drift test's phrase lists pin \"no … is " +
    'missed" and "X, Y and Z are the …" "(not \\"each\\", which ' +
    "`drift-pins-on-base` showed was already present on base in all three " +
    'sections)".';

  const spans = extractQuotedSpans(text);

  assert(
    spans.includes(
      'so pinning "each" would be a vacuous pin per **A new test must go ' +
        "red without its change**",
    ),
  );
  assert(
    spans.includes(
      '(not "each", which `drift-pins-on-base` showed was already present ' +
        "on base in all three sections)",
    ),
  );
  // The short ellipsis-split fragments never clear the 4-word floor.
  assert(!spans.some((s) => s === "no" || s === "is missed"));
});

Deno.test("extractQuotedSpans - curly double quotes", () => {
  const spans = extractQuotedSpans(
    "The doc says “the baseline timings are recorded here for review” and " +
      "nothing else.",
  );
  assertEquals(spans, ["the baseline timings are recorded here for review"]);
});

Deno.test("extractQuotedSpans - straight single quotes containing an apostrophe", () => {
  const spans = extractQuotedSpans(
    "It says 'the PR's own change rule is broken here' in the text.",
  );
  assertEquals(spans, ["the PR's own change rule is broken here"]);
});

Deno.test("extractQuotedSpans - curly single quotes containing an apostrophe", () => {
  const spans = extractQuotedSpans(
    "It says ‘the PR’s own change rule is broken here’ in the text.",
  );
  assertEquals(spans, ["the PR’s own change rule is broken here"]);
});

Deno.test("extractQuotedSpans - an ellipsis-truncated quote yields the fragment before the ellipsis", () => {
  const spans = extractQuotedSpans(
    'It says "gives the reasoning: the baseline timings, the per-minute ' +
      'rates, the break-even wall clock…" here.',
  );
  assertEquals(spans, [
    "gives the reasoning: the baseline timings, the per-minute rates, " +
    "the break-even wall clock",
  ]);
});

Deno.test("extractQuotedSpans - a plain apostrophe is never mistaken for a quote opener", () => {
  const spans = extractQuotedSpans(
    "the PR's summary isn't wrong at all here",
  );
  assertEquals(spans, []);
});

Deno.test("extractQuotedSpans - a 3-word quote never clears the 4-word floor", () => {
  const spans = extractQuotedSpans('"just three words" is here');
  assertEquals(spans, []);
});

Deno.test("extractQuotedSpans - a quote whose opener and closer are on different lines yields nothing", () => {
  const spans = extractQuotedSpans(
    'this opens "across a line\nand closes here" nope',
  );
  assertEquals(spans, []);
});

Deno.test('extractQuotedSpans - an escaped \\" outside a span opens one, closed by a bare quote', () => {
  const spans = extractQuotedSpans(
    'pin \\"the lists pin every phrase here" now',
  );
  assertEquals(spans, ["the lists pin every phrase here"]);
});

Deno.test("extractQuotedSpans - a nested “ inside a curly-double span is kept literally", () => {
  const spans = extractQuotedSpans(
    "“the editor noted “temporary” fixes should not ship” end.",
  );
  assertEquals(spans, ["the editor noted “temporary"]);
});

Deno.test("extractQuotedSpans - a single-quote opener at the very start of the text", () => {
  const spans = extractQuotedSpans(
    "'this opening quote starts the text right here' and more.",
  );
  assertEquals(spans, ["this opening quote starts the text right here"]);
});

Deno.test("extractQuotedSpans - a single quote mid-word never opens a span", () => {
  const spans = extractQuotedSpans(
    "we don't think this closes the span here' after all.",
  );
  assertEquals(spans, []);
});

Deno.test("extractQuotedSpans - a duplicated span is returned once", () => {
  const spans = extractQuotedSpans(
    '"the same long quoted sentence appears twice here" and then later ' +
      '"the same long quoted sentence appears twice here" again.',
  );
  assertEquals(spans, ["the same long quoted sentence appears twice here"]);
});

// ---------------------------------------------------------------------------
// normaliseForQuoteMatch
// ---------------------------------------------------------------------------

Deno.test("normaliseForQuoteMatch - a line-wrapped, bold/backtick, curly-quoted sentence still matches its plain form", () => {
  const wrapped =
    "**Subjectless** entries are\n“ignored”, per `checkRule`'s contract.";
  const plain = 'subjectless entries are "ignored", per checkrule\'s contract.';
  assertEquals(normaliseForQuoteMatch(wrapped), normaliseForQuoteMatch(plain));
});

// ---------------------------------------------------------------------------
// findStaleQuotes / summaryFilesNamedBy
// ---------------------------------------------------------------------------

const STILL_PRESENT_SUMMARY = `## Summary

Closes #3236.

${STALE_QUOTE_SENTENCE}.

## Test Plan

- Added a test.
`;

const REWRITTEN_SUMMARY = `## Summary

Closes #3236.

Pinning is no longer vacuous because every section now requires its own entry.

## Test Plan

- Added a test.
`;

const ROUND_2_SUMMARY = `## Summary

Closes #3236.

${STALE_QUOTE_SENTENCE}.

PR-feedback round 2: the pin is no longer vacuous — see the updated test.

## Test Plan

- Added a test.
`;

function finding(file: string, problem: string): ChangeRequestFinding {
  return { file, problem };
}

/** `STALE_QUOTE_SENTENCE` with its own embedded quotes escaped, as a model
 * reply quoting it inside a bigger quoted span would write it. Backslashes
 * are escaped first so the result is a well-formed escaped string (CodeQL
 * js/incomplete-sanitization); the fixture holds none, so the text is the
 * same. */
const ESCAPED_STALE_QUOTE_SENTENCE = STALE_QUOTE_SENTENCE
  .replace(/\\/g, "\\\\")
  .replace(/"/g, '\\"');

Deno.test("findStaleQuotes - the quoted sentence still present is reported stale", () => {
  const findings = [
    finding(
      SUMMARY_PATH,
      `Line 146 still says "${ESCAPED_STALE_QUOTE_SENTENCE}".`,
    ),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, STILL_PRESENT_SUMMARY]]),
  );
  assertEquals(unchecked, []);
  assertEquals(stale.length, 1);
  assertEquals(stale[0]!.file, SUMMARY_PATH);
  assertEquals(stale[0]!.quote, STALE_QUOTE_SENTENCE);
});

Deno.test("findStaleQuotes - a rewritten summary reports no stale quotes", () => {
  const findings = [
    finding(
      SUMMARY_PATH,
      `Line 146 still says "${ESCAPED_STALE_QUOTE_SENTENCE}".`,
    ),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, REWRITTEN_SUMMARY]]),
  );
  assertEquals(stale, []);
  assertEquals(unchecked, []);
});

Deno.test("findStaleQuotes - the VibeCoder#3236 shape (old sentence kept, round-2 correction appended below) is still stale", () => {
  const findings = [
    finding(
      SUMMARY_PATH,
      `Line 146 still says "${ESCAPED_STALE_QUOTE_SENTENCE}".`,
    ),
  ];
  const { stale } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, ROUND_2_SUMMARY]]),
  );
  assertEquals(stale.length, 1);
});

Deno.test("findStaleQuotes - a finding on a non-summary file is ignored", () => {
  const findings = [
    finding("CODING-STANDARDS.md", `Still says "${STALE_QUOTE_SENTENCE}".`),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, STILL_PRESENT_SUMMARY]]),
  );
  assertEquals(stale, []);
  assertEquals(unchecked, []);
});

Deno.test("findStaleQuotes - a summary mapped to undefined is reported unchecked, not stale", () => {
  const findings = [
    finding(
      SUMMARY_PATH,
      `Line 146 still says "${ESCAPED_STALE_QUOTE_SENTENCE}".`,
    ),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, undefined]]),
  );
  assertEquals(stale, []);
  assertEquals(unchecked, [SUMMARY_PATH]);
});

Deno.test("findStaleQuotes - two findings naming the same unreadable summary report it once in unchecked", () => {
  const findings = [
    finding(SUMMARY_PATH, "a"),
    finding(SUMMARY_PATH, "b"),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, undefined]]),
  );
  assertEquals(stale, []);
  assertEquals(unchecked, [SUMMARY_PATH]);
});

Deno.test("findStaleQuotes - two findings quoting the same sentence in the same summary report it once", () => {
  const sentence = "the shared sentence that both findings quote right here";
  const summary = `## Summary\n\n${sentence}.\n`;
  const findings = [
    finding(SUMMARY_PATH, `Still says "${sentence}".`),
    finding(SUMMARY_PATH, `Also still says "${sentence}".`),
  ];
  const { stale, unchecked } = findStaleQuotes(
    findings,
    new Map([[SUMMARY_PATH, summary]]),
  );
  assertEquals(unchecked, []);
  assertEquals(stale.length, 1);
  assertEquals(stale[0]!.quote, sentence);
});

Deno.test("summaryFilesNamedBy - unique PR summary paths, first-seen order", () => {
  const findings = [
    finding(SUMMARY_PATH, "a"),
    finding("CODING-STANDARDS.md", "b"),
    finding(SUMMARY_PATH, "c"),
    finding("docs/archive/pr-summaries/pr-summary-1.md", "d"),
  ];
  assertEquals(summaryFilesNamedBy(findings), [
    SUMMARY_PATH,
    "docs/archive/pr-summaries/pr-summary-1.md",
  ]);
});

// ---------------------------------------------------------------------------
// Hostile inputs — one per scanning pattern, ratio assertions only.
// ---------------------------------------------------------------------------

Deno.test("extractQuotedSpans - an unclosed run of backslash-quote pairs stays linear", () => {
  const m = measureGrowth(
    (chars) => '"' + '\\"'.repeat(Math.floor(chars / 2)),
    (input) => extractQuotedSpans(input),
    { baseChars: 20_000 },
  );
  assert(!m.superLinear, `grew super-linearly: ${JSON.stringify(m)}`);
});

Deno.test("extractQuotedSpans - a long run of unclosed single-quote opener attempts stays linear", () => {
  const m = measureGrowth(
    (chars) => "\" 'a".repeat(Math.floor(chars / 4)),
    (input) => extractQuotedSpans(input),
    { baseChars: 20_000 },
  );
  assert(!m.superLinear, `grew super-linearly: ${JSON.stringify(m)}`);
});

Deno.test("parseChangeRequestFindings - an unterminated finding header stays linear", () => {
  const m = measureGrowth(
    (chars) => "**`" + "a".repeat(chars),
    (input) => parseChangeRequestFindings(input),
    { baseChars: 20_000 },
  );
  assert(!m.superLinear, `grew super-linearly: ${JSON.stringify(m)}`);
});

Deno.test("extractQuotedSpans - an unclosed run of curly double quote content stays linear", () => {
  const m = measureGrowth(
    (chars) => "“" + "a ".repeat(Math.floor(chars / 2)),
    (input) => extractQuotedSpans(input),
    { baseChars: 20_000 },
  );
  assert(!m.superLinear, `grew super-linearly: ${JSON.stringify(m)}`);
});

const GOVERNING_QUOTE =
  "A review from a fleet agent cannot hold a PR as an owner ruling";

Deno.test("findStaleQuotes - criterion text alone is preserved across closure formats", () => {
  for (
    const status of [
      "**met**",
      "`partial`",
      "*missing*",
      "partially met",
      "not met",
    ]
  ) {
    for (const bullet of ["-", "*", "1.", "+ [x]"]) {
      const summary = `## Acceptance Criteria

${bullet} ${status} — A review from a
fleet agent cannot hold a PR as an owner ruling — evidence: test.ts — reason: fixed
`;
      assertEquals(
        findStaleQuotes([{
          file: SUMMARY_PATH,
          problem:
            `Criterion "${GOVERNING_QUOTE}" is marked met but is partial.`,
        }], new Map([[SUMMARY_PATH, summary]])),
        { stale: [], unchecked: [] },
      );
    }
  }
});

Deno.test("findStaleQuotes - criterion exemption keeps other occurrences and assessment fields checked", () => {
  const finding = {
    file: SUMMARY_PATH,
    problem: `The claim "${GOVERNING_QUOTE}" is false.`,
  };
  const criterion = `## Acceptance Criteria

- **met** — ${GOVERNING_QUOTE} — evidence: test.ts
`;
  for (
    const summary of [
      `${GOVERNING_QUOTE}

${criterion}`,
      `${criterion}
## Evidence

${GOVERNING_QUOTE}`,
      `## Acceptance Criteria

- **met** — evidence: ${GOVERNING_QUOTE}`,
      `## Acceptance Criteria

- **met** — Other criterion — evidence: ${GOVERNING_QUOTE}`,
      `## Acceptance Criteria

- **missing** — Other criterion — reason: ${GOVERNING_QUOTE}`,
      `## Acceptance Criteria

- **unrequested** — ${GOVERNING_QUOTE} — reason: scope change`,
      `## Test Plan

- **met** — ${GOVERNING_QUOTE} — evidence: test.ts`,
      `## Acceptance Criteria

- almost met — ${GOVERNING_QUOTE} — evidence: test.ts`,
    ]
  ) {
    assertEquals(
      findStaleQuotes([finding], new Map([[SUMMARY_PATH, summary]])).stale,
      [{ file: SUMMARY_PATH, quote: GOVERNING_QUOTE }],
    );
  }
  const quote = "met — governing contract stays true";
  assertEquals(
    findStaleQuotes(
      [{ file: SUMMARY_PATH, problem: `"${quote}" is wrong.` }],
      new Map([[
        SUMMARY_PATH,
        "## Acceptance Criteria\n\n- **met** — governing contract stays true — evidence: test.ts",
      ]]),
    ).stale,
    [{ file: SUMMARY_PATH, quote }],
  );
});

Deno.test("findStaleQuotes - normalised wrapped criteria retain nested evidence and boundary-spanning claims", () => {
  const quote = "governing contract stays true";
  for (const newline of ["\n", "\r\n"]) {
    const summary = [
      "## Acceptance Criteria",
      "",
      "- **partial** — **Governing** `contract`",
      "  stays TRUE",
      "  - evidence: governing contract stays true",
      "  - reason: still missing supporting tests",
    ].join(newline);
    const findings = [
      quote,
      "true - evidence: governing contract",
      "still missing supporting tests",
    ].map((text) => ({
      file: SUMMARY_PATH,
      problem: `"${text}" is unsupported.`,
    }));
    assertEquals(
      findStaleQuotes(findings, new Map([[SUMMARY_PATH, summary]])).stale.map((
        hit,
      ) => hit.quote),
      [
        quote,
        "true - evidence: governing contract",
        "still missing supporting tests",
      ],
    );
    const criterionOnly = summary.replace(
      "governing contract stays true",
      "tests/check.ts",
    );
    assertEquals(
      findStaleQuotes([findings[0]!], new Map([[SUMMARY_PATH, criterionOnly]])),
      { stale: [], unchecked: [] },
    );
  }
});

Deno.test("findStaleQuotes - a repeated status word in the subject does not exempt the status", () => {
  const summary =
    "## Acceptance Criteria\n\n- **met** — met — evidence: tests/check.ts";
  const quote = "met — met — evidence: tests/check.ts";
  assertEquals(
    findStaleQuotes(
      [{ file: SUMMARY_PATH, problem: `"${quote}" is false.` }],
      new Map([[SUMMARY_PATH, summary]]),
    ).stale,
    [{ file: SUMMARY_PATH, quote }],
  );
});

Deno.test("findStaleQuotes - an empty closure section preserves normalised boundary claims", () => {
  const quote = "Acceptance Criteria ## Test Plan";
  const summary = "## Acceptance Criteria\n\n## Test Plan\n";
  assertEquals(
    findStaleQuotes(
      [{ file: SUMMARY_PATH, problem: `“${quote}” is wrong.` }],
      new Map([[SUMMARY_PATH, summary]]),
    ).stale,
    [{ file: SUMMARY_PATH, quote }],
  );
});

Deno.test("findStaleQuotes - field look-alikes remain criterion text under the closure grammar", () => {
  const quote = "true governing text remains here";
  for (
    const label of [
      "evi_dence:",
      "**evidence:**",
      "Xreason:",
      "reviewer-guide:",
      "evidence -",
    ]
  ) {
    const summary = `## Acceptance Criteria

- **met** — ${label} ${quote} — evidence: tests/check.ts`;
    const finding = {
      file: SUMMARY_PATH,
      problem: `“${quote}” is marked met but partial.`,
    };
    assertEquals(
      findStaleQuotes([finding], new Map([[SUMMARY_PATH, summary]])),
      { stale: [], unchecked: [] },
    );
    assertEquals(
      findStaleQuotes(
        [finding],
        new Map([[
          SUMMARY_PATH,
          summary + `

${quote}`,
        ]]),
      ).stale,
      [{ file: SUMMARY_PATH, quote }],
    );
  }
});

Deno.test("findStaleQuotes - companion criterion blocks exempt only their criterion text", () => {
  const finding = {
    file: SUMMARY_PATH,
    problem: `Criterion "${GOVERNING_QUOTE}" is marked met but is partial.`,
  };
  const lead = `## Acceptance Criteria

- **met** — Lead criterion — evidence: tests/lead_test.ts
`;
  for (const newline of ["\n", "\r\n"]) {
    const companion = `${lead}
## Acceptance Criteria for #7

- **met** — Another companion criterion — evidence: tests/seven_test.ts

## Acceptance Criteria for #8

- **met** — ${GOVERNING_QUOTE} — evidence: tests/rule_test.ts
`.replaceAll("\n", newline);
    assertEquals(
      findStaleQuotes([finding], new Map([[SUMMARY_PATH, companion]])),
      { stale: [], unchecked: [] },
    );
  }
  for (
    const summary of [
      `## Acceptance Criteria for #8

- **met** — Other criterion — evidence: ${GOVERNING_QUOTE}`,
      `## Acceptance Criteria for #8

- **missing** — Other criterion — reason: ${GOVERNING_QUOTE}`,
      `## Acceptance Criteria for #8

- **met** — ${GOVERNING_QUOTE} — evidence: tests/rule_test.ts

## Evidence

${GOVERNING_QUOTE}`,
    ]
  ) {
    assertEquals(
      findStaleQuotes([finding], new Map([[SUMMARY_PATH, summary]])).stale,
      [{ file: SUMMARY_PATH, quote: GOVERNING_QUOTE }],
    );
  }
});

Deno.test("findStaleQuotes - every parsed status spelling stays outside the criterion exemption", () => {
  const criterion = "governing contract stays true";
  for (
    const status of [
      "not_met",
      "**not_met**",
      "partially_met",
      "`partially_met`",
      "not-met",
      "`met`",
    ]
  ) {
    const summary =
      `## Acceptance Criteria\n\n- ${status} — ${criterion} — evidence: tests/rule.ts`;
    const withStatus = `${status} — ${criterion}`;
    assertEquals(
      findStaleQuotes(
        [{ file: SUMMARY_PATH, problem: `"${withStatus}" is wrong.` }],
        new Map([[SUMMARY_PATH, summary]]),
      ).stale,
      [{ file: SUMMARY_PATH, quote: withStatus }],
    );
    assertEquals(
      findStaleQuotes(
        [{ file: SUMMARY_PATH, problem: `"${criterion}" is wrong.` }],
        new Map([[SUMMARY_PATH, summary]]),
      ),
      { stale: [], unchecked: [] },
    );
  }
});
