/** Tests for hunks that begin inside a block comment in the dummy-test scan (Issue #5688). */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  dummyTestNotesReview,
  scanDummyTests,
} from "../lib/dummy_test_scan.ts";

const TS_PATH = "worker/deno/tests/repo_settings_harden_test.ts";

/**
 * An edited file's diff: the `diff --git`, `---` and `+++` lines, the hunk
 * header, then each line as given, already prefixed by `+`, ` ` or `-`.
 */
function edited(path: string, header: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    header,
    ...lines,
  ].join("\n");
}

/** Each finding as `file:line rule`, so a test pins exactly what the scan reports. */
function found(scan: ReturnType<typeof scanDummyTests>): string[] {
  return scan.findings.map((f) => `${f.file}:${f.line} ${f.rule}`);
}

/** Each note as `file:line kind`, so a test pins exactly what the scan reports. */
function noted(scan: ReturnType<typeof scanDummyTests>): string[] {
  return scan.notes.map((n) => `${n.file}:${n.line} ${n.kind}`);
}

Deno.test("the PR #5687 shape: prose from a hunk that begins inside a comment is not a test (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -4,8 +4,10 @@", [
    " * surfaces, plans and runs the tests.",
    " * in the same way, and reports each one.",
    " * the tests it reads in each hunk.",
    "-  * reviewers, as before.",
    "-  * the old wording of the rule.",
    "+ * itself, whose own ruleset requires it (Issue #5676): the fleet reviewer",
    "+ * and the verifier apply the same rules to every diff.",
    "+ *",
    "+ * Checked before any finding is raised.",
    " *",
    " * Uses Australian English throughout (behaviour, colour, organisation, etc.).",
    " */",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), []);
});

Deno.test("control: the same prose as a complete comment, with its opening in view, is neither a finding nor a note (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -2,0 +3,6 @@", [
    "+/**",
    "+ * surfaces, plans and runs the tests.",
    "+ * itself, whose own ruleset requires it (Issue #5676): the fleet reviewer",
    "+ *",
    "+ * Uses Australian English throughout (behaviour, colour, organisation, etc.).",
    "+ */",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), []);
});

Deno.test("a hunk starting in comment prose with no closer is a comment note, not a finding (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -10,2 +10,3 @@", [
    " * surfaces, plans and runs the tests.",
    "+ * itself, whose own ruleset requires it (Issue #5676): the fleet reviewer",
    " * and the verifier apply the same rules.",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), [`${TS_PATH}:11 comment`]);
  const item = dummyTestNotesReview(scan).state.expected[0]!.item;
  assertStringIncludes(item, "block comment");
});

Deno.test("a stray closer then real code: only the code's empty test is refused (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -20,3 +20,5 @@", [
    " * prose it (x) mentions a test.",
    " * and it (y) names another.",
    " */",
    '+Deno.test("empty", () => {});',
    '+Deno.test("adds", () => { assertEquals(add(1, 2), 3); });',
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:23 no-assertion`]);
  assertEquals(noted(scan), []);
});

Deno.test("an edited hunk that starts in code still refuses a dummy test on its line (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -5,1 +5,2 @@", [
    ' import { add } from "../lib/add.ts";',
    '+Deno.test("empty", () => {});',
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:6 no-assertion`]);
  assertEquals(noted(scan), []);
});

Deno.test("an unplaceable comment region is a note and the code after its closer is still judged (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -7,0 +8,3 @@", [
    "+ * prose that requires it (Issue #1)",
    "+/** doc */",
    '+Deno.test("empty", () => {});',
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:10 no-assertion`]);
  assertEquals(noted(scan), [`${TS_PATH}:8 comment`]);
});

Deno.test("a Rust hunk that begins inside a block comment reads the prose as comment (Issue #5688)", () => {
  const diff = edited("src/lib.rs", "@@ -10,3 +10,6 @@", [
    " * #[test] fn x() {}",
    " * the note explains the fixture.",
    " */",
    "+#[test]",
    "+fn empty() {}",
    "+",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), ["src/lib.rs:14 no-assertion"]);
  assertEquals(noted(scan), []);
});

Deno.test("a stray closer from a regex after `return` keeps the empty test before it as a note, never dropped (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -30,1 +30,5 @@", [
    " const x = 1;",
    '+Deno.test("empty", () => {});',
    "+function blank(s: string) {",
    "+  return /^\\s*/.test(s);",
    "+}",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), [`${TS_PATH}:31 comment`]);
});

Deno.test("a stray closer from a nested Rust comment keeps the empty test before it as a note, never dropped (Issue #5688)", () => {
  const diff = edited("src/lib.rs", "@@ -10,1 +10,4 @@", [
    " use crate::add;",
    "+#[test]",
    "+fn empty() {}",
    "+/* outer /* inner */ still comment */",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), ["src/lib.rs:12 comment"]);
});

Deno.test("code after a stray closer that is not proof of a comment is still judged (Issue #5688)", () => {
  const diff = edited(TS_PATH, "@@ -40,1 +40,4 @@", [
    " const x = 1;",
    "+const blank = (s: string) => { return /^\\s*/.test(s); };",
    '+Deno.test("empty", () => {});',
    '+Deno.test("adds", () => { assertEquals(add(1, 2), 3); });',
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:42 no-assertion`]);
  assertEquals(noted(scan), []);
});

Deno.test("a real empty test in an unplaceable region is still reported when the note cap is full (Issue #5688 review)", () => {
  // Ten mock-interaction tests fill the note cap, then an edited hunk puts an
  // empty test where the scan cannot place it: the downgrade note cannot be
  // recorded, so the verdict keeps its finding.
  const mockLines = Array.from({ length: 10 }, (_, i) => [
    `+it("m${i}", () => {`,
    "+  const send = vi.fn();",
    "+  notify(send);",
    "+  expect(send).toHaveBeenCalledTimes(1);",
    "+});",
    "+",
  ]).flat();
  const diff = [
    edited("tests/notify_test.ts", "@@ -0,0 +1,60 @@", mockLines),
    edited(TS_PATH, "@@ -30,1 +30,5 @@", [
      " const x = 1;",
      '+Deno.test("empty", () => {});',
      "+function blank(s: string) {",
      "+  return /^\\s*/.test(s);",
      "+}",
    ]),
  ].join("\n");
  const scan = scanDummyTests(diff);
  assertEquals(scan.notes.length, 10);
  assertEquals(found(scan), [`${TS_PATH}:31 no-assertion`]);
});

Deno.test("an ignored test in an unplaceable region keeps its rule in the note item (Issue #5688 review)", () => {
  const diff = edited(TS_PATH, "@@ -30,1 +30,5 @@", [
    " const x = 1;",
    '+Deno.test.ignore("skipped", () => { assertEquals(1, 1); });',
    "+function blank(s: string) {",
    "+  return /^\\s*/.test(s);",
    "+}",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), [`${TS_PATH}:31 comment`]);
  const item = dummyTestNotesReview(scan).state.expected[0]!.item;
  assertStringIncludes(item, "not ignored or skipped without a reason");
});

Deno.test("two verdicts on one line of an unplaceable region are one comment note, not a finding (Issue #5688 review)", () => {
  const diff = edited(TS_PATH, "@@ -10,2 +10,3 @@", [
    " * surfaces, plans and runs the tests.",
    "+ * requires it (Issue #5676) and it (Issue #5680) to agree.",
    " * and the verifier apply the same rules.",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), [`${TS_PATH}:11 comment`]);
});

Deno.test("a downgraded mock-interaction note keeps the external-boundary condition in its item (Issue #5688 review)", () => {
  const diff = edited(TS_PATH, "@@ -30,1 +30,5 @@", [
    " const x = 1;",
    '+it("m", () => { expect(run()).toBe(3); expect(send).toHaveBeenCalledTimes(1); });',
    "+function blank(s: string) {",
    "+  return /^\\s*/.test(s);",
    "+}",
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), []);
  assertEquals(noted(scan), [`${TS_PATH}:31 comment`]);
  const item = dummyTestNotesReview(scan).state.expected[0]!.item;
  assertStringIncludes(item, "block comment");
  assertStringIncludes(
    item,
    "real external boundary (network, broker, clock)",
  );
});

const EMPTY = 'Deno.test("empty", () => {});';

Deno.test("fixture source in a template literal opened above the hunk is a note, and a real empty test after it is refused (Issue #5922)", () => {
  const diff = edited(TS_PATH, "@@ -20,2 +20,4 @@", [
    ' import { add } from "../lib/add.ts";',
    `+${EMPTY}`,
    " `;",
    `+${EMPTY}`,
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:23 no-assertion`]);
  assertEquals(noted(scan), [`${TS_PATH}:21 comment`]);
  const item = dummyTestNotesReview(scan).state.expected[0]!.item;
  assertStringIncludes(item, "template literal");
});

Deno.test("control: the same literal with its opening in view is neither a finding nor a note (Issue #5922)", () => {
  const diff = edited(TS_PATH, "@@ -20,2 +20,5 @@", [
    " const fixture = `",
    ' import { add } from "../lib/add.ts";',
    `+${EMPTY}`,
    " `;",
    `+${EMPTY}`,
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:24 no-assertion`]);
  assertEquals(noted(scan), []);
});

Deno.test("an escaped backtick shows the hunk began inside a template literal (Issue #5922)", () => {
  const diff = edited(TS_PATH, "@@ -20,2 +20,4 @@", [
    " const a = \\`x\\`;",
    `+${EMPTY}`,
    " `, run);",
    `+${EMPTY}`,
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:23 no-assertion`]);
  assertEquals(noted(scan), []);
});

Deno.test("an empty test before a literal the hunk opens and does not close is still refused (Issue #5922)", () => {
  const diff = edited(TS_PATH, "@@ -20,1 +20,3 @@", [
    `+${EMPTY}`,
    "+const fixture = `",
    ` ${EMPTY}`,
  ]);
  const scan = scanDummyTests(diff);
  assertEquals(found(scan), [`${TS_PATH}:20 no-assertion`]);
  assertEquals(noted(scan), []);
});
