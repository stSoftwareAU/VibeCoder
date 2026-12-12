/**
 * Issue #5879 — three documents restate the runner phases that take the
 * discussion write ceiling: SECURITY.md (section 6), docs/CONTAINMENT.md (the
 * agent's GitHub credential) and the R11 row of docs/THREAT-MODEL.md (residual
 * risks). Each restatement must name the phases `DISCUSSION_PHASES` holds: a
 * phase missing from a list fails, and so does an underscore-joined identifier
 * in a list that keeps the issue-role ceiling.
 */

import { assert, assertEquals } from "@std/assert";
import {
  AGENT_DISCUSSION_ROLE_PERMISSIONS,
  agentWriteCeilingForPhase,
  DISCUSSION_PHASES,
} from "../lib/agent_run_credential.ts";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

/** Whether `text` names `phase`: `_` also matches `-` (grill-me), never inside a longer identifier. */
function namesPhase(text: string, phase: string): boolean {
  const tokens = text.split(/[^A-Za-z0-9_-]+/).map((token) =>
    token.replaceAll("-", "_")
  );
  return tokens.includes(phase);
}

/** The phases in `DISCUSSION_PHASES` that `text` does not name. */
function missingPhases(text: string): string[] {
  return [...DISCUSSION_PHASES].filter((phase) => !namesPhase(text, phase));
}

/**
 * The underscore-joined identifiers in `text` that would not get the discussion ceiling.
 * It inspects underscore-joined identifiers only, so a single-word phase (for example `retro`) dropped from the code but still listed in a document is not reported.
 */
function unlistedPhases(text: string): string[] {
  const tokens = text.match(/[a-z]+(?:_[a-z]+)+/g) ?? [];
  return [...new Set(tokens)].filter((token) =>
    agentWriteCeilingForPhase(token) !== AGENT_DISCUSSION_ROLE_PERMISSIONS
  );
}

/** The one place `anchor` occurs in the flattened `text`; its span. */
function anchorSpan(
  text: string,
  anchor: string,
): { start: number; end: number } {
  const starts: number[] = [];
  for (
    let at = text.indexOf(anchor);
    at !== -1;
    at = text.indexOf(anchor, at + 1)
  ) {
    starts.push(at);
  }
  const only = starts[0];
  if (starts.length !== 1 || only === undefined) {
    throw new Error(
      `anchor "${anchor}" found ${starts.length} times in the section; expected exactly one`,
    );
  }
  return { start: only, end: only + anchor.length };
}

/** The phase list between two anchors of a document's section, flattened to one line. */
async function restatedPhases(
  doc: string,
  title: string,
  from: string,
  to: string,
): Promise<string> {
  const flatBody = flat(section(await readRepoDoc(doc), title));
  const start = anchorSpan(flatBody, from);
  const end = anchorSpan(flatBody, to);
  if (end.start <= start.start) {
    throw new Error(`"${to}" does not follow "${from}" in ${doc}`);
  }
  const text = flatBody.slice(start.start, end.end);
  // Positive control: a mis-cut excerpt must not pass with no phases in it.
  assert(
    namesPhase(text, "security_scan") &&
      namesPhase(text, "supply_chain_readiness"),
    `the excerpt from "${from}" in ${doc} does not name security_scan and supply_chain_readiness`,
  );
  return text;
}

Deno.test("SECURITY.md names every discussion phase and no multi-word identifier that keeps the issue-role ceiling (Issue #5879)", async () => {
  const text = await restatedPhases(
    "SECURITY.md",
    "6. Egress Containment — Per-Run Write-Repo Allowlist",
    "A `question`, `planning` or `grill_me` run",
    "gets `issues` write",
  );
  assertEquals(missingPhases(text), []);
  assertEquals(unlistedPhases(text), []);
});

Deno.test("docs/CONTAINMENT.md names every discussion phase and no multi-word identifier that keeps the issue-role ceiling (Issue #5879)", async () => {
  const text = await restatedPhases(
    "docs/CONTAINMENT.md",
    "The agent's GitHub credential",
    "a question, planning or grill-me run",
    "gets `issues: write`",
  );
  assertEquals(missingPhases(text), []);
  assertEquals(unlistedPhases(text), []);
});

Deno.test("docs/THREAT-MODEL.md R11 names every discussion phase and no multi-word identifier that keeps the issue-role ceiling (Issue #5879)", async () => {
  const text = await restatedPhases(
    "docs/THREAT-MODEL.md",
    "Residual risks",
    "a question, planning or grill_me run",
    "gets issues: write",
  );
  assertEquals(missingPhases(text), []);
  assertEquals(unlistedPhases(text), []);
});

Deno.test("missingPhases reports exactly the phase a list leaves out (Issue #5879)", () => {
  const all = [...DISCUSSION_PHASES];
  assertEquals(missingPhases(all.join(", ")), []);
  assertEquals(
    missingPhases(all.filter((phase) => phase !== "retro").join(", ")),
    ["retro"],
  );
});

Deno.test("unlistedPhases reports an identifier that keeps the issue-role ceiling (Issue #5879)", () => {
  const without = "a `grill_me` run and a `security_scan` run";
  const withExtra =
    "a `grill_me` run, a `security_scan` run and a `spelling_fix` run";
  assertEquals(unlistedPhases(withExtra), ["spelling_fix"]);
  assertEquals(unlistedPhases(without), []);
});
