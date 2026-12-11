// Issue #5717: a release-bound (non-draft) pull request gets a fresh advisory
// audit, unchanged lockfile included. GitHub's default pull_request types
// leave out `ready_for_review`, so without it a draft marked ready kept only
// its draft-time result. The audit templates list the type explicitly and do
// not skip drafts, since a skipped job reports success.
import { assert, assertEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

const AUDIT_TYPES = ["opened", "synchronize", "reopened", "ready_for_review"];

// deno-lint-ignore no-explicit-any
function parseTemplate(id: string): any {
  const spec = WORKFLOW_SPECS.find((s) => s.id === id);
  assert(spec, `${id} template must exist`);
  return parse(spec.template);
}

for (
  const [id, job] of [
    ["cargo-audit", "audit"],
    ["npm-audit", "audit"],
    ["java-dependency-check", "dependency-check"],
  ] as const
) {
  Deno.test(`Issue #5717: ${id} audits a draft afresh when it is marked ready`, () => {
    const doc = parseTemplate(id);
    assertEquals(doc.on.pull_request.types, AUDIT_TYPES);
    // The scheduled scan stays, for disclosures between merges.
    assert(Array.isArray(doc.on.schedule), `${id} keeps its schedule`);
  });

  Deno.test(`Issue #5717: ${id} does not skip the pull request audit on a draft`, () => {
    const doc = parseTemplate(id);
    const audit = doc.jobs[job];
    assert(audit, `${id} must have a ${job} job`);
    const conditions = [audit, ...(audit.steps ?? [])]
      .map((node: { if?: unknown }) => String(node.if ?? ""));
    assertEquals(conditions.filter((c) => c.includes("draft")), []);
  });
}

Deno.test("Issue #5717: VibeCoder's own cargo-audit workflow audits a draft afresh when it is marked ready", () => {
  const doc = parse(
    Deno.readTextFileSync(
      new URL("../../../.github/workflows/cargo-audit.yml", import.meta.url),
    ),
    // deno-lint-ignore no-explicit-any
  ) as any;
  assertEquals(doc.on.pull_request.types, AUDIT_TYPES);
});
