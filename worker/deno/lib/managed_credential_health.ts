/**
 * Health ledger for the worker's managed GitHub App credential (Issue #6566):
 * one small JSON file recording the current success or failure streak.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import { atomicWrite } from "./file_utils.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** Max characters of a failure cause kept in the ledger. */
const CAUSE_LIMIT = 300;
/** A transient streak alerts at this many failures... */
const TRANSIENT_ALERT_FAILURES = 3;
/** ...or once it is this old. */
const TRANSIENT_ALERT_AGE_MS = 15 * 60_000;
/** An unresolved streak alerts again this often. */
const ALERT_REPEAT_MS = 60 * 60_000;

/** Whether retrying alone can clear a credential failure. */
export type CredentialFailureClass = "transient" | "permanent";

/** The ledger file's content. */
export interface CredentialHealthRecord {
  version: 1;
  status: "healthy" | "failing";
  failureClass?: CredentialFailureClass;
  cause?: string;
  firstFailureAt?: string;
  lastFailureAt?: string;
  consecutiveFailures: number;
  lastAlertAt?: string;
  lastSuccessAt?: string;
  tokenExpiresAt?: string;
}

/** What reading the ledger found. */
export type CredentialHealthRead =
  | { kind: "absent" }
  | { kind: "record"; record: CredentialHealthRecord }
  | { kind: "unreadable"; cause: string };

/** Where the ledger lives for a work directory. */
export function managedCredentialHealthFile(workDir: string): string {
  return `${workDir}/.github_app_credential_health.json`;
}

const TIMESTAMP_FIELDS = [
  "firstFailureAt",
  "lastFailureAt",
  "lastAlertAt",
  "lastSuccessAt",
  "tokenExpiresAt",
] as const;

/** Whether parsed JSON has the ledger's shape. */
function isRecord(value: unknown): value is CredentialHealthRecord {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return r.version === 1 &&
    (r.status === "healthy" || r.status === "failing") &&
    (r.failureClass === undefined || r.failureClass === "transient" ||
      r.failureClass === "permanent") &&
    (r.cause === undefined || typeof r.cause === "string") &&
    Number.isSafeInteger(r.consecutiveFailures) &&
    (r.consecutiveFailures as number) >= 0 &&
    TIMESTAMP_FIELDS.every((name) =>
      r[name] === undefined ||
      (typeof r[name] === "string" && !Number.isNaN(Date.parse(r[name])))
    );
}

/** Read the ledger. Never throws. */
export async function readCredentialHealth(
  path: string,
): Promise<CredentialHealthRead> {
  try {
    const parsed: unknown = JSON.parse(await Deno.readTextFile(path));
    return isRecord(parsed)
      ? { kind: "record", record: parsed }
      : { kind: "unreadable", cause: "unexpected record shape" };
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return { kind: "absent" };
    return {
      kind: "unreadable",
      cause: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

/** Write the ledger; returns why it could not be written, if it could not. */
async function writeRecord(
  path: string,
  record: CredentialHealthRecord,
): Promise<string | undefined> {
  try {
    const written = await atomicWrite({
      targetFile: path,
      content: `${JSON.stringify(record)}\n`,
      mode: 0o600,
    });
    return written.ok ? undefined : redactSecrets(written.error.message);
  } catch (err) {
    return redactSecrets(err instanceof Error ? err.message : String(err));
  }
}

/** Record one failed mint series and say whether an alert is due. */
export async function recordCredentialFailure(
  path: string,
  failure: {
    failureClass: CredentialFailureClass;
    cause: string;
    nowMs: number;
  },
): Promise<
  { record: CredentialHealthRecord; alert: boolean; writeError?: string }
> {
  const { failureClass, nowMs } = failure;
  const read = await readCredentialHealth(path);
  const previous = read.kind === "record" ? read.record : undefined;
  const streak = previous?.status === "failing" ? previous : undefined;
  const now = new Date(nowMs).toISOString();
  const consecutiveFailures = (streak?.consecutiveFailures ?? 0) + 1;
  const firstFailureAt = streak?.firstFailureAt ?? now;
  const lastAlertAt = streak?.lastAlertAt;
  const alert = lastAlertAt !== undefined
    ? nowMs - Date.parse(lastAlertAt) >= ALERT_REPEAT_MS
    : failureClass === "permanent" ||
      consecutiveFailures >= TRANSIENT_ALERT_FAILURES ||
      nowMs - Date.parse(firstFailureAt) >= TRANSIENT_ALERT_AGE_MS;
  const alertedAt = alert ? now : lastAlertAt;
  const record: CredentialHealthRecord = {
    version: 1,
    status: "failing",
    failureClass,
    cause: redactSecrets(failure.cause).slice(0, CAUSE_LIMIT),
    firstFailureAt,
    lastFailureAt: now,
    consecutiveFailures,
    ...(alertedAt === undefined ? {} : { lastAlertAt: alertedAt }),
    ...(previous?.lastSuccessAt === undefined
      ? {}
      : { lastSuccessAt: previous.lastSuccessAt }),
    ...(previous?.tokenExpiresAt === undefined
      ? {}
      : { tokenExpiresAt: previous.tokenExpiresAt }),
  };
  const writeError = await writeRecord(path, record);
  return {
    record,
    alert,
    ...(writeError === undefined ? {} : { writeError }),
  };
}

/** Record a successful mint; `recovered` when it ends a failure streak. */
export async function recordCredentialSuccess(
  path: string,
  success: { nowMs: number; expiresAtMs: number },
): Promise<{ recovered: boolean; writeError?: string }> {
  const read = await readCredentialHealth(path);
  const recovered = read.kind === "record" && read.record.status === "failing";
  const writeError = await writeRecord(path, {
    version: 1,
    status: "healthy",
    consecutiveFailures: 0,
    lastSuccessAt: new Date(success.nowMs).toISOString(),
    tokenExpiresAt: new Date(success.expiresAtMs).toISOString(),
  });
  return { recovered, ...(writeError === undefined ? {} : { writeError }) };
}
