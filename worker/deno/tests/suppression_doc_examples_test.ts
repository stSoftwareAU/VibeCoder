/** Behavioural checks of the documented suppression examples (Issues #6215, #6261, #6272). */
import { assertEquals } from "@std/assert";
import {
  findSuppressions,
  isSuppressed,
  type SupportedLanguage,
} from "../lib/suppression_comments.ts";
import { readRepoDoc, section } from "./support/markdown_docs.ts";

const cases = [
  ["docs/TEST-AUDIT-SCAN.md", "Suppression-comment syntax", "typescript", "ts"],
  ["docs/TEST-AUDIT-SCAN.md", "Suppression-comment syntax", "rust", "rs"],
  ["docs/TEST-AUDIT-SCAN.md", "Suppression-comment syntax", "python", "py"],
  ["DESIGN-PRINCIPLES.md", "Best-practices scans (template #2)", "rust", "rs"],
] as const;

for (const [path, heading, fence, language] of cases) {
  Deno.test(`documented suppression works: ${path} ${fence}`, async () => {
    checkExample(
      await workedExample(path, heading, fence),
      language,
      "BP-1234567890ab",
    );
  });
}

Deno.test("documented security-scan suppression is accepted by the parser", async () => {
  const source = await workedExample(
    "DESIGN-PRINCIPLES.md",
    "Security scans",
    "typescript",
  );
  checkExample(source, "ts", "SEC-1234567890ab");
});

Deno.test("test-audit canonical suppression works with placeholders filled", async () => {
  const text = section(
    await readRepoDoc("docs/TEST-AUDIT-SCAN.md"),
    "Suppression-comment syntax",
  );
  const canonical = text.split("The canonical form is")[1]!.split("`")[1]!;
  checkExample(
    "// " + canonical.replace("<id>", "1234567890ab")
      .replace("<login>", "nigel")
      .replace("<YYYY-MM-DD>", "2026-12-31")
      .replace("<reason>", "reviewed false positive") +
      "\ncheck();",
    "ts",
    "BP-1234567890ab",
  );
});

/** Documented examples, each with the whole line of code its marker must waive. */
const placedExamples: ReadonlyArray<{
  path: string;
  fence: string;
  language: SupportedLanguage;
  id: string;
  flagged: string;
}> = [
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "rust",
    language: "rs",
    id: "BP-1234567890ab",
    flagged: 'let port = MAP.get("default").unwrap();',
  },
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "typescript",
    language: "ts",
    id: "BP-1234567890ab",
    flagged: "function bridge(value: any): MyType {/* … */}",
  },
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "python",
    language: "py",
    id: "BP-1234567890ab",
    flagged: "except Exception:",
  },
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "yaml",
    language: "sh",
    id: "BP-1234567890ab",
    flagged: "uses: actions/checkout@main",
  },
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "java",
    language: "java",
    id: "BP-1234567890ab",
    flagged: "catch (Throwable t) { /* … */ }",
  },
  {
    path: "docs/BEST-PRACTICES-SCAN.md",
    fence: "hcl",
    language: "sh",
    id: "BP-1234567890ab",
    flagged: 'egress { cidr_blocks = ["0.0.0.0/0"] }',
  },
  {
    path: "docs/GITHUB-ACTIONS-AUDIT-SCAN.md",
    fence: "yaml",
    language: "sh",
    id: "BP-1234567890ab",
    flagged: "uses: actions/checkout@main",
  },
  {
    path: "docs/GITHUB-ACTIONS-AUDIT-SCAN.md",
    fence: "yaml",
    language: "sh",
    id: "BP-STALE-ACTION-actions-setup-node",
    flagged: "uses: actions/setup-node@v3",
  },
  {
    path: "docs/ORPHAN-DEPS-SCAN.md",
    fence: "jsonc",
    language: "ts",
    id: "BP-1234567890ab",
    flagged: '"dependencies": { "left-pad": "1.3.0" }',
  },
  {
    path: "docs/ORPHAN-DEPS-SCAN.md",
    fence: "toml",
    language: "sh",
    id: "BP-1234567890ab",
    flagged: 'some-crate = "0.4"',
  },
  {
    path: "docs/SUPPLY-CHAIN-DETECTION-SCAN.md",
    fence: "jsonc",
    language: "ts",
    id: "SEC-1234567890ab",
    flagged: '"scripts": { "postinstall": "node-gyp rebuild" }',
  },
  {
    path: "docs/SUPPLY-CHAIN-READINESS-SCAN.md",
    fence: "jsonc",
    language: "ts",
    id: "BP-1234567890ab",
    flagged: '"scripts": { "postinstall": "node-gyp rebuild" }',
  },
  {
    path: "docs/SUPPLY-CHAIN-READINESS-SCAN.md",
    fence: "yaml",
    language: "sh",
    id: "BP-1234567890ab",
    flagged: "on: [pull_request]",
  },
];

for (const { path, fence, language, id, flagged } of placedExamples) {
  Deno.test(`documented suppression reaches its flagged line: ${path} ${flagged}`, async () => {
    const blocks = await workedExamples(
      path,
      "Suppression-comment syntax",
      fence,
    );
    assertEquals(
      blocks.length,
      placedExamples.filter((e) => e.path === path && e.fence === fence).length,
      "every worked example has a case",
    );
    const matching = blocks.filter((b) => b.split("\n").includes(flagged));
    assertEquals(matching.length, 1);
    const source = matching[0]!;
    checkExample(
      source,
      language,
      id,
      source.split("\n").indexOf(flagged) + 1,
    );
  });
}

/** Every fenced example in the given language within the section. */
async function workedExamples(
  path: string,
  heading: string,
  fence: string,
): Promise<string[]> {
  const text = section(await readRepoDoc(path), heading);
  return text.split("```" + fence + "\n").slice(1)
    .map((block) => block.split("```")[0]!);
}

/** The section's only fenced example in the given language. */
async function workedExample(
  path: string,
  heading: string,
  fence: string,
): Promise<string> {
  const blocks = await workedExamples(path, heading, fence);
  assertEquals(blocks.length, 1, "one worked example per language");
  return blocks[0]!;
}

function checkExample(
  source: string,
  language: SupportedLanguage,
  id: string,
  flaggedLine = 2,
): void {
  const records = findSuppressions(source, language, {
    today: "2026-12-27",
    allowedAuthors: ["nigel"],
    commitAuthors: ["nigel"],
  });
  assertEquals(records.length, 1);
  assertEquals(records[0]?.id, id);
  assertEquals(records[0]?.invalidReason, undefined);
  assertEquals(records[0]?.author, "nigel");
  assertEquals(records[0]?.expiry, "2026-12-31");
  assertEquals(isSuppressed(id, records, flaggedLine), true);
  assertEquals(
    isSuppressed(`${id.split("-")[0]}-abcdefabcdef`, records, flaggedLine),
    false,
  );
}
