/**
 * Security-fix patch-verification gate (Issue #3540, gap G4).
 *
 * VibeCoder's scans are detect-only: a finding is filed as a `security`
 * -labelled issue and the fix rides the normal `work-on` PR. That PR has no
 * vulnerability-specific gate, so nothing guarantees a regression test
 * reproduces the flaw, nor that the original trigger is actually closed — the
 * static analogue of Anthropic `/patch`'s "PoC no longer fires / no bypass"
 * and Visa VVAH S11's adversarial validation panel.
 *
 * This module is the lightweight per-repo gate (Issue #3239 — no cross-repo
 * centralisation). It activates only when the PR closes a security finding
 * (the issue carries the `security` label, or the PR summary references a
 * `SEC-<hex>` finding id) and then requires machine-checked evidence plus one
 * self-reported statement:
 *
 * **Machine-checkable (the gate proper, Issue #3652)** — asserted against the
 * branch diff, which the agent cannot satisfy by writing prose:
 *
 *  1. the diff **adds or modifies a test file**; and
 *  2. a **test identifier named in the PR summary actually names a test
 *     declared** in the added lines of that test diff — matched on whole
 *     tokens of a test-declaration line, with generic tokens (`test`, `spec`,
 *     `case`, …) rejected outright, so neither the `test` inside `Deno.test`
 *     nor a name borrowed from an assertion body satisfies it (Issue #1279);
 *     and
 *  3. **the cited test discriminates the fix (Issue #3659)** — the worker, not
 *     the agent, executed the cited test twice in a disposable checkout: once
 *     against the base branch's versions of the changed non-test files (it must
 *     FAIL) and once at the head (it must PASS). Only a red → green record
 *     satisfies it; green → green, red → red and green → red all block, and a
 *     run the worker could not perform is `discrimination-not-checked`, never
 *     counted as the red run. This check is only due once items 1 and 2 hold,
 *     because it needs a test that exists and is named.
 *
 * The earlier prose requirement — a summary sentence linking the regression
 * test to a fail-before/pass-after result — was dropped in Issue #3659: the
 * executed record in item 3 replaces it, and a sentence written by the party
 * the evidence is about proved nothing the run did not.
 *
 * **Self-reported prose (a human-review aid)** — only the original-trigger-
 * closed statement remains. The summary is written by the same party the
 * evidence is about, and the finding body that steers it is untrusted input,
 * so it is treated as untrusted text here (bounded regexes over a capped
 * slice, never executed).
 *
 * Aligns with the "fail loud / never mask a fault as success" principle
 * (Issue #3234): a security-fix PR that cannot show the fault is genuinely
 * closed must not sail through as a clean success — including when the diff
 * evidence could not be collected at all.
 *
 * Pure functions, no I/O (the discrimination record is produced elsewhere and
 * passed in). Australian English throughout.
 */

import { codeFenceFor, scrubUntrustedText } from "./prompt_delimiter.ts";
import type {
  CitedSecurityTest,
  DiscriminationRun,
  SecurityFixDiscrimination,
} from "./security_fix_discrimination.ts";

/** Distinct evidence items the gate requires of a security-fix PR. */
export type SecurityFixEvidenceKind =
  | "trigger-closed"
  | "test-file-changed"
  | "test-identifier-in-diff"
  | "test-discriminates"
  | "discrimination-not-checked"
  | "diff-unavailable";

/**
 * Machine-checkable diff evidence for the PR branch, collected by
 * `security_fix_diff.ts` (`git diff` only — nothing is executed).
 */
export interface SecurityFixDiffEvidence {
  /** Paths changed by the branch (`git diff --name-only <base>...HEAD`). */
  changedFiles: string[];
  /** Diff body restricted to the changed test files. */
  testDiffText: string;
}

/** Outcome of evaluating the security-fix gate against a PR summary. */
export interface SecurityFixGateResult {
  /**
   * Whether this PR closes a security finding, i.e. whether the gate is
   * active. When `false`, the gate is a no-op and `ok` is always `true`.
   */
  isSecurityFix: boolean;
  /**
   * `true` when the gate is inactive, or active with every required evidence
   * item present. `false` only when active and at least one item is missing.
   */
  ok: boolean;
  /** Required evidence items that were not found (empty when `ok`). */
  missing: SecurityFixEvidenceKind[];
}

/** Input to {@link evaluateSecurityFixGate}. */
export interface SecurityFixGateInput {
  /** The PR summary / body content to inspect. Untrusted, agent-authored. */
  prSummaryContent: string;
  /** Comma-separated issue labels (e.g. `security,work-on`). */
  issueLabels: string;
  /**
   * Diff evidence for the PR branch, or `null` when it could not be collected.
   * Required — a caller must not be able to omit the machine-checkable half by
   * accident, and `null` blocks rather than silently passing (Issue #3652).
   */
  diff: SecurityFixDiffEvidence | null;
  /**
   * The worker-executed red → green record for the cited test (Issue #3659), or
   * `null` when the check was not run. `null` blocks whenever the check is due.
   */
  discrimination: SecurityFixDiscrimination | null;
}

/** Cap on untrusted text scanned by the gate's regexes (defence in depth). */
const MAX_SCAN_CHARS = 200_000;

/** Stable `SEC-<hex>` finding id, e.g. `SEC-a1b2c3d4e5f6` (Issue #1938). */
const FINDING_ID_PATTERN = /\bSEC-[0-9a-f]{6,}\b/i;

/**
 * Original trigger closed with no trivial bypass — the static analogue of
 * "a fresh find agent cannot bypass" / VVAH S11 adoption scoring.
 */
const TRIGGER_CLOSED =
  /\bno\s+(trivial\s+)?bypass\b|\b(cannot|can't|unable to|prevents?|blocks?|rejects?|neutralis\w+|mitigat\w+)\b[\s\S]{0,60}\bbypass\b|\boriginal\s+(trigger|attack|input|vector|payload|poc|exploit|request)\b|\btrigger\s+is\s+(now\s+)?closed\b|\bno longer\s+(fires|triggers|exploitable|vulnerable)\b|\bclose[sd]?\s+the\s+(original\s+)?(trigger|attack|vector|hole|vulnerability)\b/i;

/** Path shapes that count as a test file across this fleet's ecosystems. */
const TEST_PATH_PATTERNS: RegExp[] = [
  /(^|\/)tests?\//i, // tests/… or test/…
  /_test\.[a-z]+$/i, // foo_test.ts (Deno), foo_test.py
  /\.test\.[a-z]+$/i, // foo.test.ts (Jest/Vitest)
  /\.spec\.[a-z]+$/i, // foo.spec.ts (Cypress/Jasmine)
  /(^|\/)test_[^/]+\.[a-z]+$/i, // test_foo.py
  /\.bats$/i, // BATS suites
  /(^|\/)cypress\//i, // Cypress specs
  /Test\.java$/, // FooTest.java
];

/** Whether a repo-relative path is a test file. */
export function isTestFilePath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  return TEST_PATH_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Test identifiers cited in a PR summary. Bounded patterns only — the summary
 * is untrusted text.
 */
const TEST_IDENTIFIER_PATTERNS: RegExp[] = [
  // `tests/foo_test.ts::rejects_injection` — the documented citation form.
  /::\s*([A-Za-z0-9_][A-Za-z0-9_.\-]{2,120})/g,
  // `tests/foo.bats::"handles empty input"` — quoted names may hold spaces.
  /::\s*["'`]([^\n"'`]{3,160})["'`]/g,
  // An inline test declaration quoted in the summary.
  /\b(?:Deno\.test|@test|it|test)\s*\(?\s*["'`]([^"'`\n]{3,160})["'`]/g,
];

/**
 * The whole name after a `::` citation, up to the closing backtick or the end of
 * the line, so a spaced name (`foo_test.ts::sanitise - rejects traversal`) is
 * read in full rather than as its first word (PR #3921 review). No `\s*` before
 * the class: the capture is trimmed by {@link normalise}.
 */
const FULL_CITED_NAME_PATTERN = /::([^`\n]{3,200})/g;

/** Lowercase and collapse punctuation so `a_b` and `a b` compare equal. */
function normalise(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Minimum length of a normalised identifier (Issue #1279). Four characters
 * admitted every generic token in the fleet's test vocabulary.
 */
const MIN_IDENTIFIER_LENGTH = 6;

/**
 * Tokens that name no particular test (Issue #1279). An identifier built only
 * from these — `test`, `test_case`, `it should` — cites nothing checkable, so
 * it is dropped rather than matched against the diff.
 */
const GENERIC_IDENTIFIER_TOKENS = new Set([
  "test",
  "tests",
  "spec",
  "specs",
  "deno",
  "case",
  "cases",
  "it",
  "should",
  "todo",
]);

/** Whether a normalised candidate names a specific test rather than a shape. */
function isMeaningfulIdentifier(candidate: string): boolean {
  if (candidate.length < MIN_IDENTIFIER_LENGTH) return false;
  return candidate
    .split(" ")
    .some((token) => !GENERIC_IDENTIFIER_TOKENS.has(token));
}

/**
 * Extract the test identifiers a PR summary claims to have added, e.g. the
 * `rejects_injection` in ``tests/db_test.ts::rejects_injection``. Generic and
 * trivially short candidates are dropped — see {@link isMeaningfulIdentifier}.
 */
export function extractTestIdentifiers(content: string): string[] {
  const scanned = content.slice(0, MAX_SCAN_CHARS);
  const identifiers = new Set<string>();
  for (const pattern of TEST_IDENTIFIER_PATTERNS) {
    for (const match of scanned.matchAll(pattern)) {
      const candidate = normalise(match[1] ?? "");
      if (isMeaningfulIdentifier(candidate)) identifiers.add(candidate);
    }
  }
  return [...identifiers];
}

/**
 * The names a PR summary cites for the tests it says it added (PR #3921
 * review), as normalised whole names for an exact comparison with a declared
 * name — unlike {@link extractTestIdentifiers}, which the static gate matches
 * as a whole token inside a declaration line.
 *
 * `full` holds each `::` citation read to its closing backtick or end of line,
 * and each quoted or inline name. `tokens` holds the first word of a `::`
 * citation (`::rejects_injection`), for a name written in prose with no closing
 * backtick; it is the first word of a spaced name too, so the caller consults it
 * only when no full name matched a declaration.
 */
export function extractCitedTestNames(
  content: string,
): { full: Set<string>; tokens: Set<string> } {
  const scanned = content.slice(0, MAX_SCAN_CHARS);
  const collect = (patterns: RegExp[]): Set<string> => {
    const found = new Set<string>();
    for (const pattern of patterns) {
      for (const match of scanned.matchAll(pattern)) {
        const candidate = normalise(match[1] ?? "");
        if (isMeaningfulIdentifier(candidate)) found.add(candidate);
      }
    }
    return found;
  };
  const [token, ...quoted] = TEST_IDENTIFIER_PATTERNS;
  return {
    full: collect([FULL_CITED_NAME_PATTERN, ...quoted]),
    tokens: collect(token ? [token] : []),
  };
}

/**
 * Added (`+`) line bodies of a unified diff, excluding the `+++` file header.
 * The leading `+` is stripped so each entry is the source line as written.
 */
function addedLines(diffText: string): string[] {
  return diffText
    .slice(0, MAX_SCAN_CHARS)
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
}

/** Lines that declare a test across this fleet's ecosystems (Issue #1279). */
const TEST_DECLARATION_PATTERNS: RegExp[] = [
  /\bDeno\.test\s*\(/, // Deno.test("name", …) and the object form
  /^\s*name\s*:\s*["'`]/, // the `name:` field of Deno.test({ … })
  /(^|[^.\w])(it|test|specify)\s*(\.\s*[a-z]+\s*)?\(\s*["'`]/, // Jest/Mocha/Cypress
  /^\s*@test\b/i, // BATS: @test "name" {
  /\bdef\s+test_\w+\s*\(/, // pytest
  /^\s*func\s+Test\w*\s*\(/, // Go: func TestName(t *testing.T)
];

/**
 * Java-style annotation alone on a line — the test name is on the line that
 * follows it, so that next line counts as the declaration.
 */
const TEST_ANNOTATION_LINE =
  /^\s*@(Test|ParameterizedTest|RepeatedTest|TestTemplate)\s*(\(.*\))?\s*$/;

/**
 * Rust test attribute alone on a line — `#[test]`, `#[tokio::test(…)]`,
 * `#[rstest]`, `#[proptest]` … As with the Java annotation the name lives on
 * a following line, but Rust allows further attributes in between
 * (`#[should_panic]`), so the pending state carries across them until the
 * `fn` line (Issue #1680). `#[cfg(test)]` is deliberately absent: it gates a
 * module, not a test function.
 */
const RUST_TEST_ATTRIBUTE_LINE =
  /^\s*#\[\s*(?:tokio::|async_std::|actix_rt::|smol_potat::)?(?:test|rstest|proptest)\b[^\]]*\]\s*$/;

/** Any attribute alone on a line — may sit between the attribute and the `fn`. */
const RUST_ATTRIBUTE_LINE = /^\s*#!?\[[^\]]*\]\s*$/;

/** A Rust function signature — the declaration a test attribute points at. */
const RUST_FN_LINE =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+\w+\s*[(<]/;

/**
 * A test call opened on one line with nothing after the parenthesis, or the
 * object form's bare `name:` — `deno fmt` wraps a long declaration exactly
 * so, and the name lands on the line that follows (Issue #1581):
 *
 *     Deno.test(
 *       "handle_no_changes_phase - an untrusted image withholds the close",
 *       async () => { … },
 *     );
 *
 * The line carrying `Deno.test(` matches {@link TEST_DECLARATION_PATTERNS}
 * but holds no name, so on its own the gate reported the cited test missing
 * from a branch that added it. As with the Java annotation, the next line is
 * the declaration — when it is a string literal.
 */
const TEST_CALL_OPENER_LINE =
  /(^|[^.\w])(Deno\.test|it|test|specify)\s*(\.\s*[a-z]+\s*)?\(\s*$|^\s*name\s*:\s*$/;

/** A line that is only a string literal (the wrapped test name), with or without its trailing comma. */
const STRING_LITERAL_LINE = /^\s*(["'`])[^"'`]*\1\s*,?\s*$/;

/**
 * Added lines that declare a test, so citing a token from an assertion body
 * does not satisfy the gate (Issue #1279).
 */
function testDeclarationLines(diffText: string): string[] {
  const declarations: string[] = [];
  let previousWasAnnotation = false;
  let previousWasOpener = false;
  let pendingRustAttribute = false;
  for (const line of addedLines(diffText)) {
    const isRustDeclaration = pendingRustAttribute && RUST_FN_LINE.test(line);
    if (
      previousWasAnnotation ||
      isRustDeclaration ||
      (previousWasOpener && STRING_LITERAL_LINE.test(line)) ||
      TEST_DECLARATION_PATTERNS.some((pattern) => pattern.test(line))
    ) {
      declarations.push(line);
    }
    previousWasAnnotation = TEST_ANNOTATION_LINE.test(line);
    previousWasOpener = TEST_CALL_OPENER_LINE.test(line);
    // A test attribute opens the pending state; further attribute lines carry
    // it; anything else closes it, so a stray `fn` never counts (Issue #1680).
    pendingRustAttribute = RUST_TEST_ATTRIBUTE_LINE.test(line) ||
      (pendingRustAttribute && RUST_ATTRIBUTE_LINE.test(line));
  }
  return declarations;
}

/** Cap on test-declaration lines reported back to the agent (Issue #1575). */
export const MAX_REPORTED_TEST_DECLARATIONS = 10;

/** Cap on the length of a single reported declaration line (Issue #1575). */
export const MAX_DECLARATION_LINE_CHARS = 200;

/**
 * The test declarations the gate actually matched in the added lines of the
 * branch's test diff (Issue #1575).
 *
 * A `test-identifier-in-diff` block says only that no cited identifier named a
 * declared test — it never said what the gate *did* see, so a false block
 * (#1385 lost three runs to one) could not be told apart from a real one. The
 * lines are deduplicated, trimmed, truncated and capped at
 * {@link MAX_REPORTED_TEST_DECLARATIONS}: they are agent-authored diff text, so
 * every consumer fences them as untrusted.
 */
export function matchedTestDeclarations(testDiffText: string): string[] {
  const matched = new Set<string>();
  for (const line of testDeclarationLines(testDiffText)) {
    const trimmed = line.trim().slice(0, MAX_DECLARATION_LINE_CHARS);
    if (trimmed) matched.add(trimmed);
    if (matched.size >= MAX_REPORTED_TEST_DECLARATIONS) break;
  }
  return [...matched];
}

/**
 * Render the matched declarations for an operator comment or a retry prompt
 * (Issue #1575). Empty is a finding in its own right — the branch declares no
 * test at all — and is stated rather than left blank.
 */
export function formatMatchedTestDeclarations(
  declarations: readonly string[],
): string {
  if (declarations.length === 0) {
    return "The gate matched NO test-declaration line in the added lines of this branch's test diff, so no citation could have satisfied it.";
  }
  // Scrubbed and code-fenced, not nonce-fenced: the lines are diff text, so
  // they must render as data in the comment and stay inert in the retry
  // prompt, but this message is also the operator's evidence and must read the
  // same every time it is built.
  const body = scrubUntrustedText(declarations.join("\n"));
  const fence = codeFenceFor(body);
  return `The gate matched these test declarations in the added lines of the branch diff (up to ${MAX_REPORTED_TEST_DECLARATIONS}) — if the test you cited is listed here, the name in the summary does not match the declared one:

${fence}text
${body}
${fence}`;
}

/** Whether `haystack` contains `needle` as a whole normalised token run. */
function containsWholeToken(haystack: string, needle: string): boolean {
  return ` ${haystack} `.includes(` ${needle} `);
}

/**
 * Most cited tests {@link citedSecurityTests} returns (Issue #3659). Bounds the
 * number of runs the worker may be asked to perform on agent-authored input.
 */
export const MAX_CITED_SECURITY_TESTS = 10;

/**
 * The test declarations, per file, that the PR summary cites and the added
 * lines of the test diff declare (Issue #3659). Unsupported languages remain
 * represented so the runner can record why each cited test could not run.
 *
 * The file sections come from the `+++ b/<path>` headers of the unified diff;
 * `+++ /dev/null` (a deletion) names no file and is skipped. The match rule is
 * stricter than the static one {@link citedTestIdentifierInDiff} applies: the
 * declared name, normalised, must EQUAL a name the summary cites
 * ({@link extractCitedTestNames}), so a declaration sharing only a word with the
 * cited name is not run in its place. The name returned is the first string
 * literal on the declaration line, as written — or the function name of a
 * Rust, pytest, Go or Java test in its own language's file. JS/TS declarations
 * always retain their string name, even if the callback resembles another
 * language's function declaration. The runner executes only Deno and Rust;
 * the other citations receive a not-run cause. The result is
 * deduplicated by file and name, kept in diff order and capped at
 * {@link MAX_CITED_SECURITY_TESTS}. Bounded patterns over a capped slice only —
 * both inputs are untrusted.
 */
export function citedSecurityTests(
  content: string,
  testDiffText: string,
): CitedSecurityTest[] {
  const cited = extractCitedTestNames(content);
  if (cited.full.size === 0 && cited.tokens.size === 0) return [];

  const sections: { file: string; lines: string[] }[] = [];
  // Hunk-aware split: inside a hunk every line is content, so an added line
  // whose text is `++ b/other_test.ts` (rendered `+++ b/other_test.ts`) cannot
  // re-attribute later declarations to another file. Only outside a hunk may
  // `+++ ` open a new file section.
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const line of testDiffText.slice(0, MAX_SCAN_CHARS).split("\n")) {
    if (oldRemaining > 0 || newRemaining > 0) {
      const marker = line[0];
      if (marker === "\\") {
        // "\ No newline at end of file" consumes neither count.
      } else if (marker === "+") {
        newRemaining--;
      } else if (marker === "-") {
        oldRemaining--;
      } else {
        oldRemaining--;
        newRemaining--;
      }
      sections[sections.length - 1]?.lines.push(line);
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldRemaining = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        sections.push({ file: "", lines: [] });
      } else {
        sections.push({
          file: target.startsWith("b/") ? target.slice(2) : target,
          lines: [],
        });
      }
    } else {
      sections[sections.length - 1]?.lines.push(line);
    }
  }

  const declared: Array<CitedSecurityTest & { normalised: string }> = [];
  for (const section of sections) {
    if (!section.file) continue;
    for (const declaration of testDeclarationLines(section.lines.join("\n"))) {
      const name = section.file.endsWith(".rs")
        ? RUST_FN_NAME_PATTERN.exec(declaration)?.[1] ?? ""
        : declaredFunctionName(section.file, declaration) ??
          STRING_NAME_PATTERN.exec(declaration)?.[2] ?? "";
      if (!name.trim()) continue;
      declared.push({ file: section.file, name, normalised: normalise(name) });
    }
  }

  // The declared name must equal the cited name, not merely contain a word of
  // it: a looser match picks tests the summary never meant (PR #3921 review).
  let chosen = declared.filter((d) => cited.full.has(d.normalised));
  if (chosen.length === 0) {
    chosen = declared.filter((d) => cited.tokens.has(d.normalised));
  }

  const found: CitedSecurityTest[] = [];
  const seen = new Set<string>();
  for (const { file, name } of chosen) {
    const key = `${file}\u0000${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ file, name });
    if (found.length >= MAX_CITED_SECURITY_TESTS) break;
  }
  return found;
}

/** Unsupported function-named tests still need a recorded not-run cause. */
function declaredFunctionName(
  file: string,
  declaration: string,
): string | undefined {
  if (file.endsWith(".py")) {
    return /^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(declaration)?.[1];
  }
  if (file.endsWith(".go")) {
    return /^\s*func\s+(Test\w*)\s*\(/.exec(declaration)?.[1];
  }
  if (file.endsWith(".java")) {
    return /^\s*(?:(?:public|protected|private|static|final)\s+)*void\s+(\w+)\s*\(/
      .exec(declaration)?.[1];
  }
  // JS/TS declarations keep their string name even when the callback contains
  // `void check()` or a string resembling another language's declaration.
  return undefined;
}

/** A unified-diff hunk header; groups 1 and 2 are the optional old/new line counts. */
const HUNK_HEADER = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@/;

/** The function name on a Rust `fn` declaration line (group 1). */
const RUST_FN_NAME_PATTERN = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)/;

/** The first string literal on a declaration line; group 2 is its content. */
const STRING_NAME_PATTERN = /(["'`])([^"'`\n]*)\1/;

/**
 * Whether any identifier cited in the summary actually names a test declared
 * in the added lines of the test diff — the coupling that prose alone cannot
 * fake. The match is on whole tokens of a declaration line, so neither the
 * `test` inside `Deno.test` nor a name used only in an assertion body counts
 * (Issue #1279).
 */
export function citedTestIdentifierInDiff(
  content: string,
  testDiffText: string,
): boolean {
  const declarations = testDeclarationLines(testDiffText)
    .map(normalise)
    .filter((line) => line.length > 0);
  if (declarations.length === 0) return false;
  return extractTestIdentifiers(content).some((id) =>
    declarations.some((line) => containsWholeToken(line, id))
  );
}

/** Whether the issue labels contain `security` as a whole label. */
export function hasSecurityLabel(issueLabels: string): boolean {
  return issueLabels
    .split(",")
    .map((label) => label.trim().toLowerCase())
    .includes("security");
}

/** Whether the content references a `SEC-<hex>` finding id. */
export function referencesFindingId(content: string): boolean {
  return FINDING_ID_PATTERN.test(content);
}

/**
 * Evaluate the security-fix patch-verification gate.
 *
 * The gate is active when the issue carries the `security` label or the PR
 * summary references a `SEC-<hex>` finding id. When active it asserts the
 * machine-checkable diff signals first: a test file changed and a cited test
 * is declared in the added lines. Only when both hold does it check the
 * worker-executed record: null or not_checked yields discrimination-not-checked;
 * any checked outcome other than red → green yields test-discriminates. It
 * then checks the self-reported trigger-closed statement. Pure — inspects the
 * supplied strings and record, never executes anything.
 */
export function evaluateSecurityFixGate(
  input: SecurityFixGateInput,
): SecurityFixGateResult {
  const content = (input.prSummaryContent ?? "").slice(0, MAX_SCAN_CHARS);
  const isSecurityFix = hasSecurityLabel(input.issueLabels) ||
    referencesFindingId(content);

  if (!isSecurityFix) {
    return { isSecurityFix: false, ok: true, missing: [] };
  }

  const missing: SecurityFixEvidenceKind[] = [];

  // Machine-checkable evidence — the gate proper (Issue #3652).
  if (!input.diff) {
    missing.push("diff-unavailable");
  } else {
    if (!input.diff.changedFiles.some(isTestFilePath)) {
      missing.push("test-file-changed");
    }
    if (!citedTestIdentifierInDiff(content, input.diff.testDiffText)) {
      missing.push("test-identifier-in-diff");
    }
  }

  // Executed red → green record (Issue #3659). Due only once a test file is
  // changed and a cited test is declared: those are the preconditions for the
  // worker having anything to run, and each already reports its own fault.
  if (
    input.diff &&
    !missing.includes("test-file-changed") &&
    !missing.includes("test-identifier-in-diff")
  ) {
    const record = input.discrimination;
    if (!record || record.kind === "not_checked") {
      missing.push("discrimination-not-checked");
    } else if (!(record.preFix === "fail" && record.postFix === "pass")) {
      missing.push("test-discriminates");
    }
  }

  // Self-reported prose — retained as a human-review aid, not the gate.
  if (!TRIGGER_CLOSED.test(content)) missing.push("trigger-closed");

  return { isSecurityFix: true, ok: missing.length === 0, missing };
}

/**
 * Remediation instruction for each missing evidence item.
 *
 * Exported (Issue #4057) so the coding prompt can state the same contract up
 * front instead of leaving an agent to discover it by being blocked — one
 * source of truth for what the gate demands and what the prompt promises.
 */
export const SECURITY_FIX_EVIDENCE_DESCRIPTIONS: Record<
  SecurityFixEvidenceKind,
  string
> = {
  "test-file-changed":
    "Add or modify a TEST FILE in this branch. The branch diff currently changes no test file, so there is no regression test to verify — prose in the summary cannot substitute for it. The worker can run only a `Deno.test` or a Rust `#[test] fn`, so for a script in any other language (shell, say) add one of those that runs the script; a shell test alone cannot satisfy this gate.",
  "test-identifier-in-diff":
    "Name the ACTUAL TEST IDENTIFIER you added, in the form `path/to/foo_test.ts::the test name`, and make sure that name matches the declaration of a test added in this branch's diff. A generic token (`test`, `spec`, `case`, …) or a name that only appears inside a test body does not count. The summary either names no test or names one that does not declare a test in the added lines.",
  "diff-unavailable":
    "The branch diff could not be computed against the base branch, so the machine-checkable test assertion could not run. Ensure the base branch is fetched (`git fetch origin <base>`) and retry — an uncheckable security fix is blocked rather than assumed good.",
  "test-discriminates":
    "The cited test must FAIL against the base branch's versions of the changed non-test files and PASS at the head. The worker ran it both ways in a disposable checkout and it did not go red then green, so it does not discriminate the fix. Make the test exercise the vulnerable code path the fix changes, so that it fails on the unfixed code.",
  "discrimination-not-checked":
    "The worker could not run the cited test against both the base and the head (runner error, unresolvable base ref, build failure, timeout, or a cited test in a language the worker cannot execute), so whether it discriminates the fix is unchecked. An unchecked security fix is blocked, never assumed good, and never counted as the red run. Today the worker can execute two kinds of test: a `Deno.test` with a string name in a `*_test.*` or `*.test.*` file under a `deno.json`, `deno.jsonc` or `deno.lock` project, and a Rust `#[test] fn` in a `.rs` file under a `Cargo.toml` package.",
  "trigger-closed":
    'Add a short statement that the ORIGINAL TRIGGER is closed with no trivial bypass (static reasoning over the changed code path — e.g. "the original attack input is now rejected by the allowlist and no equivalent bypass exists").',
};

/**
 * Evidence items a security-fix PR must positively supply, in the order the
 * prompt states them (Issue #4057). `diff-unavailable` and
 * `discrimination-not-checked` are excluded because they report an environment
 * fault the summary cannot be written to satisfy.
 */
export const REQUIRED_SECURITY_FIX_EVIDENCE:
  readonly SecurityFixEvidenceKind[] = [
    "test-file-changed",
    "test-identifier-in-diff",
    "test-discriminates",
    "trigger-closed",
  ];

/** Whether a value is one of the gate's evidence kinds (Issue #4057). */
export function isSecurityFixEvidenceKind(
  value: unknown,
): value is SecurityFixEvidenceKind {
  return typeof value === "string" &&
    Object.hasOwn(SECURITY_FIX_EVIDENCE_DESCRIPTIONS, value);
}

/**
 * Render the recorded discrimination runs (Issue #3659). The test name and the
 * reason are agent-authored or tool output, so they are scrubbed and
 * code-fenced exactly as {@link formatMatchedTestDeclarations} does.
 */
export function formatDiscriminationRecord(
  discrimination: SecurityFixDiscrimination,
): string {
  const runLines = (run: DiscriminationRun) => [
    `${run.test.file}::${run.test.name}`,
    `base production files: ${run.preFix} (expected fail)`,
    `head: ${run.postFix} (expected pass)`,
  ];
  const others = discrimination.kind === "checked"
    ? discrimination.others
    : discrimination.runs;
  const lines = [
    ...(discrimination.kind === "checked"
      ? runLines(discrimination)
      : [discrimination.reason]),
    ...(others ?? []).flatMap((o) => ["", ...runLines(o)]),
    ...(discrimination.notRun ?? []).flatMap((run) => [
      "",
      `${run.test.file}::${run.test.name}`,
      `not run: ${run.reason}`,
    ]),
  ];
  const body = scrubUntrustedText(lines.join("\n"));
  const fence = codeFenceFor(body);
  return `Recorded discrimination runs:

${fence}text
${body}
${fence}`;
}

/**
 * Build the operator-facing failure message for a blocked security-fix PR.
 * Lists exactly what the PR summary must add so the retry is productive.
 */
export function buildSecurityFixGateMessage(
  missing: SecurityFixEvidenceKind[],
  declarations: readonly string[],
  discrimination: SecurityFixDiscrimination | null,
): string {
  const items = missing
    .map((kind) => `- ${SECURITY_FIX_EVIDENCE_DESCRIPTIONS[kind]}`)
    .join("\n");
  // A missing test identifier is the one verdict an agent cannot check for
  // itself, so the block states what the gate matched (Issue #1575).
  const matched = missing.includes("test-identifier-in-diff")
    ? `\n\n${formatMatchedTestDeclarations(declarations)}`
    : "";
  const recorded = (missing.includes("test-discriminates") ||
      missing.includes("discrimination-not-checked")) && discrimination
    ? `\n\n${formatDiscriminationRecord(discrimination)}`
    : "";
  return `PR creation blocked: this PR closes a security-labelled finding but is missing required vulnerability-fix verification evidence.

Any PR that closes a \`security\` finding must show — in the branch diff, not only in prose — that the fault is genuinely closed (fail loud — never mask a fault as success, Issue #3234):

${items}${matched}${recorded}

Fix the branch (and \`docs/archive/pr-summaries/pr-summary-<issue>.md\`), then retry. The test-file and test-identifier assertions are static checks over \`git diff\`; the discrimination check is executed by the worker (not the agent) in a disposable checkout; the trigger-closed statement is static reasoning over the changed code path.`;
}
