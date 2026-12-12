/**
 * Issue #5879 — three documents restate the runner phases that take the
 * discussion write ceiling: SECURITY.md (section 6), docs/CONTAINMENT.md (the
 * agent's GitHub credential) and the R11 row of docs/THREAT-MODEL.md (residual
 * risks). Each restatement must name the phases `DISCUSSION_PHASES` holds: a
 * listed phase that is missing, and a listed identifier that keeps the
 * issue-role ceiling, both fail.
 *
 * Australian English spelling used throughout (behaviour, recognised, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  AGENT_DISCUSSION_ROLE_PERMISSIONS,
  agentWriteCeilingForPhase,
  DISCUSSION_PHASES,
} from "../lib/agent_run_credential.ts";
import {
  excerpt,
  flat,
  readRepoDoc,
  section,
} from "./support/markdown_docs.ts";

/** Whether `text` names `phase`: `_` also matches `-` (grill-me), never inside a longer identifier. */
function namesPhase(text: string, phase: string): boolean {
  const words = phase.split("_").join("[_-]");
  return new RegExp(`(?<![A-Za-z0-9_])${words}(?![A-Za-z0-9_])`).test(text);
}

/** The phases in `DISCUSSION_PHASES` that `text` does not name. */
function missingPhases(text: string): string[] {
  return [...DISCUSSION_PHASES].filter((phase) => !namesPhase(text, phase));
}

/** The underscore-joined identifiers in `text` that would not get the discussion ceiling. */
function unlistedPhases(text: string): string[] {
  const tokens = text.match(/[a-z]+(?:_[a-z]+)+/g) ?? [];
  return [...new Set(tokens)].filter((token) =>
    agentWriteCeilingForPhase(token) !== AGENT_DISCUSSION_ROLE_PERMISSIONS
  );
}

/** The one place `anchor` occurs in `text`; its spaces match any whitespace, as prose wraps. */
function anchorSpan(
  text: string,
  anchor: string,
): { start: number; end: number } {
  const pattern = anchor.split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const matches = [...text.matchAll(new RegExp(pattern, "g"))];
  const only = matches[0];
  if (matches.length !== 1 || only?.index === undefined) {
    throw new Error(
      `anchor "${anchor}" found ${matches.length} times in the section; expected exactly one`,
    );
  }
  return { start: only.index, end: only.index + only[0].length };
}

/** The phase list between two anchors of a document's section, flattened to one line. */
async function restatedPhases(
  doc: string,
  title: string,
  from: string,
  to: string,
): Promise<string> {
  const body = section(await readRepoDoc(doc), title);
  const start = anchorSpan(body, from);
  const end = anchorSpan(body, to);
  if (end.start <= start.start) {
    throw new Error(`"${to}" does not follow "${from}" in ${doc}`);
  }
  const text = flat(excerpt(body, start.start, end.end));
  // Positive control: a mis-cut excerpt must not pass with no phases in it.
  assert(
    namesPhase(text, "security_scan") &&
      namesPhase(text, "supply_chain_readiness"),
    `the excerpt from "${from}" in ${doc} does not name security_scan and supply_chain_readiness`,
  );
  return text;
}

Deno.test("SECURITY.md names exactly the discussion phases (Issue #5879)", async () => {
  const text = await restatedPhases(
    "SECURITY.md",
    "6. Egress Containment — Per-Run Write-Repo Allowlist",
    "A `question`, `planning` or `grill_me` run",
    "gets `issues` write",
  );
  assertEquals(missingPhases(text), []);
  assertEquals(unlistedPhases(text), []);
});

Deno.test("docs/CONTAINMENT.md names exactly the discussion phases (Issue #5879)", async () => {
  const text = await restatedPhases(
    "docs/CONTAINMENT.md",
    "The agent's GitHub credential",
    "a question, planning or grill-me run",
    "gets `issues: write`",
  );
  assertEquals(missingPhases(text), []);
  assertEquals(unlistedPhases(text), []);
});

Deno.test("docs/THREAT-MODEL.md R11 names exactly the discussion phases (Issue #5879)", async () => {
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
