import { assertEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";
import manifest from "../../../container/tools.json" with { type: "json" };
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

function pinProblems(
  input: Record<string, unknown> | undefined,
  version: string,
): string[] {
  return input?.["deno-version"] === version &&
      input["deno-version-file"] === undefined
    ? []
    : ["generated Deno runtime must equal the container version"];
}

Deno.test("generated Deno parity rejects floating, different and missing runtime pins", () => {
  assertEquals(pinProblems({ "deno-version": "2.9.9" }, "2.9.9"), []);
  for (
    const input of [undefined, {}, { "deno-version": "v2.x" }, {
      "deno-version": "2.9.8",
    }, { "deno-version-file": ".deno-version" }]
  ) {
    assertEquals(pinProblems(input, "2.9.9"), [
      "generated Deno runtime must equal the container version",
    ]);
  }
});

Deno.test("generated Deno jobs use the same runtime as the image and local CI", async () => {
  const expected = (await Deno.readTextFile(
    new URL("../../../.deno-version", import.meta.url),
  )).trim();
  assertEquals(
    manifest.images.find((image) => image.provides.includes("deno"))!.tag,
    `bin-${expected}`,
  );
  let checked = 0;
  for (const spec of WORKFLOW_SPECS) {
    const doc = parse(spec.template) as {
      jobs?: Record<string, { steps?: Record<string, unknown>[] }>;
    };
    for (const job of Object.values(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (
          typeof step.uses !== "string" ||
          !step.uses.startsWith("denoland/setup-deno@")
        ) continue;
        checked++;
        assertEquals(
          pinProblems(
            step.with as Record<string, unknown> | undefined,
            expected,
          ),
          [],
          spec.id,
        );
      }
    }
  }
  assertEquals(checked, 4);
});
