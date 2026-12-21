import { selectCodingGuidelinesLayer } from "../lib/coding_guidelines_overlay.ts";

const prompts = new URL("../../../prompts/", import.meta.url);
const read = (name: string) =>
  Deno.readTextFile(new URL(name + "/prompt.md", prompts));

Deno.test("Issue #5776: replacement rule survives every shared guidelines layer", async () => {
  const template = await read("coding_guidelines");
  for (const layer of ["core", "commit", "code"] as const) {
    const result = selectCodingGuidelinesLayer(template, layer);
    if (!result.ok) throw new Error(String(result.error));
    if (!result.value.includes("the old implementation is no longer present")) {
      throw new Error("Missing removal rule in " + layer);
    }
  }
});

Deno.test("Issue #5776: shared review covers retained code and protects current contracts", async () => {
  const brief = await read("pr_review_brief");
  for (
    const phrase of [
      "even if unreachable",
      "current compatibility requirements",
    ]
  ) {
    if (!brief.includes(phrase)) {
      throw new Error("Missing review guidance: " + phrase);
    }
  }
});
