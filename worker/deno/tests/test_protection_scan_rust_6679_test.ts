/**
 * The test-protection scan reads Rust test files correctly (Issue #6679): a
 * `.expect(` call is error handling, not an assertion, and a raw string ends at
 * a quote followed by its own number of `#`, so it cannot swallow the lines
 * below it into one "assertion". Removed assertions and tests are still
 * reported, and other languages are read as before.
 */
import { assert, assertEquals } from "@std/assert";
import {
  compareFile,
  maskSource,
  protectedStatements,
  protectionLossFindings,
  scanCheckoutTestProtection,
} from "../lib/test_protection_scan.ts";
import { git, gitOk } from "./support/git_repo_fixture.ts";

const PATH = "tests/a.rs";

const rustTest = (body: string): string => `#[test]\nfn t() {\n${body}\n}\n`;

const lossOf = (base: string, head: string, path = PATH) =>
  compareFile(base, head, [], path);

const NOTHING = { lost: [], removed: [] };

const only = (...statements: string[]) => ({
  lost: statements,
  removed: statements,
});

const RAW_ASSERT = String
  .raw`    assert!(html.contains(r#"id="a" style="display: block"#));`;
const RAW_STATEMENT = String
  .raw`assert!(html.contains(r#"id="a" style="display: block"#));`;

Deno.test("rust: removing an .expect() write loses no protection", () => {
  const kept = `    assert!(html.contains("a"));\n    assert_eq!(n, 3);`;
  const writes = [
    `    std::fs::write(path, &html).expect("write failed");`,
    `    std::fs::write(path, &html)\n        .expect("write failed");`,
  ];
  for (const write of writes) {
    const base = rustTest(`${write}\n${kept}`);
    assertEquals(lossOf(base, rustTest(kept)), NOTHING);
    // Control: a real assertion removed alongside it is still reported.
    assertEquals(
      lossOf(base, rustTest(`    assert!(html.contains("a"));`)),
      only("assert_eq!(n, 3);"),
    );
  }
});

Deno.test("rust: a change below a multi-line raw-string assert is no loss", () => {
  const assertion = [
    "    assert!(",
    String.raw`        html.contains(r#"id="a" style="display: block"#),`,
    `        "missing"`,
    "    );",
  ].join("\n");
  assertEquals(
    lossOf(
      rustTest(`${assertion}\n    let n = 3;`),
      rustTest(`${assertion}\n    let n = count();`),
    ),
    NOTHING,
  );
});

Deno.test("rust: assertions removed below a raw-string assert are reported", () => {
  const base = rustTest(
    `${RAW_ASSERT}\n    assert!(html.contains("b"));\n    assert_eq!(n, 3);`,
  );
  assertEquals(
    lossOf(base, rustTest(RAW_ASSERT)),
    only(`assert!(html.contains("b"));`, "assert_eq!(n, 3);"),
  );
  assertEquals(protectedStatements(base, PATH), [
    "fn t() {",
    RAW_STATEMENT,
    `assert!(html.contains("b"));`,
    "assert_eq!(n, 3);",
  ]);
});

Deno.test("rust: every raw string form ends at its own delimiter", () => {
  const forms = [
    String.raw`    assert_eq!(p, r"C:\");`,
    String.raw`    assert_eq!(s, r#"a "b"#);`,
    String.raw`    assert_eq!(s, r##"a "# b"##);`,
    String.raw`    assert_eq!(s, br"x\");`,
    String.raw`    assert_eq!(s, br#"a "b"#);`,
    String.raw`    assert_eq!(s, cr#"a "b"#);`,
    `    assert_eq!(\n        out,\n        r#"line "one\nline two"#\n    );`,
    "    assert_eq!(x.r#type, 1);",
    `    assert_eq!(s, "r");`,
  ];
  for (const form of forms) {
    assertEquals(
      lossOf(rustTest(`${form}\n    assert_eq!(n, 3);`), rustTest(form)),
      only("assert_eq!(n, 3);"),
      form,
    );
  }
});

Deno.test("rust: code inside a raw string is not code", () => {
  const source = rustTest(
    [
      `    let src = r#"`,
      "#[test]",
      "fn inner() {",
      "    assert!(x);",
      "}",
      `"#; assert!(after);`,
      "    assert!(!src.is_empty());",
    ].join("\n"),
  );
  assertEquals(protectedStatements(source, PATH), [
    "fn t() {",
    `"#; assert!(after);`,
    "assert!(!src.is_empty());",
  ]);
});

Deno.test("rust: removed assertions and removed tests are still reported", () => {
  const first = "#[test]\nfn first() {\n    assert!(a);\n}\n";
  const second = "#[test]\nfn second() {\n    assert!(b);\n}\n";
  assertEquals(
    lossOf(
      rustTest("    assert!(a);\n    assert!(b);"),
      rustTest("    assert!(a);"),
    ),
    only("assert!(b);"),
  );
  assertEquals(
    lossOf(first + second, first),
    only("fn second() {", "assert!(b);"),
  );
});

Deno.test("expect() is still an assertion outside Rust method calls", () => {
  const wrap = (body: string) => `Deno.test("x", () => {\n${body}\n});\n`;
  const free = "  expect(x).toBe(1);";
  const member = "  chai.expect(x).to.equal(1);";
  const base = wrap(`${free}\n${member}`);
  assertEquals(
    lossOf(base, wrap(member), "tests/a_test.ts"),
    only("expect(x).toBe(1);"),
  );
  assertEquals(
    lossOf(base, wrap(free), "tests/a_test.ts"),
    only("chai.expect(x).to.equal(1);"),
  );
  assertEquals(
    lossOf(rustTest("    expect(x);"), rustTest("")),
    only("expect(x);"),
  );
});

Deno.test("raw string handling applies to .rs paths only", () => {
  assertEquals(
    maskSource(String.raw`x = r"a\"(b"`, "tests/test_a.py").code,
    [`x = r"     "`],
  );
});

Deno.test("rust: masking keeps a multi-line raw string line for line", () => {
  const source = `let s = r#"a // b\n/* c "d" */\n"#;\nassert!(s);`;
  const masked = maskSource(source, PATH);
  assertEquals(masked.text.join("\n"), source);
  assertEquals(masked.code, [
    `let s = r#"${" ".repeat(6)}`,
    " ".repeat(11),
    `"#;`,
    "assert!(s);",
  ]);
});

Deno.test("rust: hostile input is read correctly", () => {
  const hashes = "r" + "#".repeat(200_000);
  assertEquals(maskSource(hashes, PATH).code, [hashes]);
  const quotes = '"'.repeat(200_000);
  assertEquals(maskSource(`r#"${quotes}`, PATH).code, [
    `r#"${" ".repeat(200_000)}`,
  ]);
  const gap = " ".repeat(200_000);
  assertEquals(protectedStatements(`.${gap}expect(x);`, PATH), []);
  assertEquals(protectedStatements(`a${gap}expect(x);`, PATH), [
    `a${gap}expect(x);`,
  ]);
});

Deno.test("rust: the checkout scan reports only the dropped assertion", async () => {
  const repo = await Deno.makeTempDir({ prefix: "test-protection-rust-" });
  try {
    await gitOk(["init", "--quiet", "-b", "main"], repo);
    await gitOk(["config", "user.email", "t@example.com"], repo);
    await gitOk(["config", "user.name", "T"], repo);
    await gitOk(["config", "commit.gpgsign", "false"], repo);
    await Deno.mkdir(`${repo}/tests`);
    const commit = async (body: string[]) => {
      await Deno.writeTextFile(`${repo}/${PATH}`, rustTest(body.join("\n")));
      await gitOk(["add", "-A"], repo);
      await gitOk(["commit", "--quiet", "-m", "change"], repo);
      return (await gitOk(["rev-parse", "HEAD"], repo)).trim();
    };
    const write = `    std::fs::write(path, &html).expect("write failed");`;
    const last = "    assert_eq!(n, 3);";
    const base = await commit([write, RAW_ASSERT, last]);
    const unwritten = await commit([RAW_ASSERT, last]);
    const weakened = await commit([RAW_ASSERT]);

    const scanned = await scanCheckoutTestProtection(
      git,
      repo,
      base,
      unwritten,
    );
    assertEquals(scanned, { files: new Map() });
    assert("files" in scanned);
    // No file lost anything, so even a reply of "no test change" has no finding.
    assertEquals(protectionLossFindings(scanned.files, [], "none"), []);
    assertEquals(
      await scanCheckoutTestProtection(git, repo, unwritten, weakened),
      { files: new Map([[PATH, only("assert_eq!(n, 3);")]]) },
    );
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("rust: a raw string after a lifetime on the same line is read as one literal", () => {
  const last = "    assert_eq!(n, 3);";
  const oneLine = String
    .raw`let s: &'static str = r#"a "b"#; assert!(s.len() > 1);`;
  const base = rustTest(`    ${oneLine}\n${last}`);
  assertEquals(
    lossOf(base, rustTest(`    ${oneLine}`)),
    only("assert_eq!(n, 3);"),
  );
  assertEquals(protectedStatements(base, PATH), [
    "fn t() {",
    oneLine,
    "assert_eq!(n, 3);",
  ]);

  const multiLine = rustTest(
    [
      `    let s: &'static str = r#"`,
      `say "hi"`,
      "#[test]",
      "fn inner() {",
      "    assert!(x);",
      "}",
      `"#;`,
      "    assert!(s.len() > 1);",
    ].join("\n"),
  );
  assertEquals(protectedStatements(multiLine, PATH), [
    "fn t() {",
    "assert!(s.len() > 1);",
  ]);

  // Controls: char literals are still masked.
  const chars: [string, string][] = [
    [`assert_eq!(c, '(');`, `assert_eq!(c, ' ');`],
    [`assert_eq!(c, '"');`, `assert_eq!(c, ' ');`],
    [String.raw`assert_eq!(c, '\'');`, `assert_eq!(c, '  ');`],
    [String.raw`assert_eq!(c, '\u{28}');`, `assert_eq!(c, '      ');`],
    [`assert_eq!(b, b'(');`, `assert_eq!(b, b' ');`],
    [`assert_eq!(c, '😀');`, `assert_eq!(c, '  ');`],
  ];
  for (const [form, masked] of chars) {
    assertEquals(maskSource(form, PATH).code, [masked], form);
    assertEquals(
      lossOf(rustTest(`    ${form}\n${last}`), rustTest(`    ${form}`)),
      only("assert_eq!(n, 3);"),
      form,
    );
  }

  // Lifetimes and labels are code.
  const lifetimes = [
    "fn pick<'a, 'b>(x: &'a str, y: &'b str) -> &'a str { x }",
    "'outer: loop { break 'outer; }",
    "assert!(ok);",
  ];
  assertEquals(maskSource(lifetimes.join("\n"), PATH).code, lifetimes);
});
