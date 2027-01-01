/**
 * How a workflow is started, and whether it is a recovery or diagnostic route
 * (Issue #6567). Pure; never throws.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { extractTriggerEvents } from "./artifact_upload_scanner.ts";
import { workflowBasename } from "./deploy_secret_environment_scanner.ts";
import type { WorkflowFile } from "./workflow_scan_common.ts";
import { readOnBlock } from "./workflow_trigger_scanner.ts";

export type WorkflowRunMode =
  | "automated"
  | "manual-only"
  | "reusable-only"
  | "unknown";

const DISPATCH = "workflow_dispatch";
const CALL = "workflow_call";

/** Words that mark a workflow as a by-hand recovery or diagnostic route. */
const RECOVERY_WORDS: ReadonlySet<string> = new Set([
  "rescue",
  "recover",
  "recovery",
  "rollback",
  "breakglass",
  "emergency",
  "bootstrap",
  "restore",
  "rotate",
  "rotation",
  "migrate",
  "migration",
  "backfill",
  "teardown",
  "diagnose",
  "diagnostic",
  "diagnostics",
  "debug",
  "probe",
  "benchmark",
  "profile",
  "investigate",
  "repair",
  "purge",
  "replay",
]);

/** The two-word spellings, as adjacent words. */
const RECOVERY_PAIRS: ReadonlySet<string> = new Set([
  "roll back",
  "break glass",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Classify a parsed workflow by the events that can start it. */
export function workflowRunMode(parsed: unknown): WorkflowRunMode {
  if (!isRecord(parsed)) return "unknown";
  const events = extractTriggerEvents({ on: readOnBlock(parsed) });
  if (events.length === 0) return "unknown";
  if (events.every((e) => e === DISPATCH)) return "manual-only";
  if (events.every((e) => e === DISPATCH || e === CALL)) {
    return "reusable-only";
  }
  return "automated";
}

function hasRecoveryWord(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const words = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((word, i) =>
    RECOVERY_WORDS.has(word) || RECOVERY_PAIRS.has(`${word} ${words[i + 1]}`)
  );
}

/**
 * Does the filename, the `name:`, or every job (id or name) carry recovery or
 * diagnostic vocabulary? Comments and step text are never read.
 */
export function isRecoveryOrDiagnostic(file: WorkflowFile): boolean {
  if (hasRecoveryWord(workflowBasename(file.path))) return true;
  if (!isRecord(file.parsed)) return false;
  if (hasRecoveryWord(file.parsed["name"])) return true;
  const jobs = file.parsed["jobs"];
  if (!isRecord(jobs)) return false;
  const entries = Object.entries(jobs);
  return entries.length > 0 &&
    entries.every(([id, job]) =>
      hasRecoveryWord(id) || (isRecord(job) && hasRecoveryWord(job["name"]))
    );
}
