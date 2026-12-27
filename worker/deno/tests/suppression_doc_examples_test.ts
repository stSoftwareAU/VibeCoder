/** Behavioural checks of the documented suppression examples (Issues #6215, #6261). */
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
    checkExample(await workedExample(path, heading, fence), language, "BP");
  });
}

Deno.test("documented security-scan suppression is accepted by the parser", async () => {
  const source = await workedExample(
    "DESIGN-PRINCIPLES.md",
    "Security scans",
    "typescript",
  );
  checkExample(source, "ts", "SEC");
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
    "BP",
  );
});

/** The section's only fenced example in the given language. */
async function workedExample(
  path: string,
  heading: string,
  fence: string,
): Promise<string> {
  const text = section(await readRepoDoc(path), heading);
  const blocks = text.split("```" + fence + "\n");
  assertEquals(blocks.length, 2, "one worked example per language");
  return blocks[1]!.split("```")[0]!;
}

function checkExample(
  source: string,
  language: SupportedLanguage,
  prefix: "BP" | "SEC",
): void {
  const records = findSuppressions(source, language, {
    today: "2026-12-27",
    allowedAuthors: ["nigel"],
    lineAuthors: { 1: "nigel" },
  });
  assertEquals(records.length, 1);
  assertEquals(records[0]?.invalidReason, undefined);
  assertEquals(records[0]?.author, "nigel");
  assertEquals(records[0]?.expiry, "2026-12-31");
  assertEquals(isSuppressed(`${prefix}-1234567890ab`, records, 2), true);
  assertEquals(isSuppressed(`${prefix}-abcdefabcdef`, records, 2), false);
}
