/**
 * Health ledger for the worker's managed GitHub App credential (Issue #6566):
 * one small JSON file recording each scope's current success or failure streak.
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
/** An unresolved streak alerts again this often, or on turning permanent. */
const ALERT_REPEAT_MS = 60 * 60_000;
/** A scope idle this long is dropped: its repository may never recur. */
const ENTRY_TTL_MS = 24 * 60 * 60_000;
const ENTRY_LIMIT = 50;

/** Whether retrying alone can clear a credential failure. */
export type CredentialFailureClass = "transient" | "permanent";

/** One scope's streak. */
export interface CredentialHealthRecord {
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

/** The ledger file's content, keyed by scope. */
export interface CredentialHealthLedger {
  version: 1;
  scopes: Record<string, CredentialHealthRecord>;
}

/** What reading the ledger found. */
export type CredentialHealthRead =
  | { kind: "absent" }
  | { kind: "record"; ledger: CredentialHealthLedger }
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether parsed JSON has a scope record's shape. */
function isRecord(value: unknown): value is CredentialHealthRecord {
  if (!isObject(value)) return false;
  const r = value;
  return (r.status === "healthy" || r.status === "failing") &&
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

/** Whether parsed JSON has the ledger's shape. */
function isLedger(value: unknown): value is CredentialHealthLedger {
  return isObject(value) && value.version === 1 && isObject(value.scopes) &&
    Object.values(value.scopes).every(isRecord);
}

/** Read the ledger. Never throws. */
export async function readCredentialHealth(
  path: string,
): Promise<CredentialHealthRead> {
  try {
    const parsed: unknown = JSON.parse(await Deno.readTextFile(path));
    return isLedger(parsed)
      ? { kind: "record", ledger: parsed }
      : { kind: "unreadable", cause: "unexpected record shape" };
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return { kind: "absent" };
    return {
      kind: "unreadable",
      cause: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

/** When a scope last succeeded or failed. */
function lastActivity(record: CredentialHealthRecord): number {
  return Math.max(
    Date.parse(record.lastFailureAt ?? "") || 0,
    Date.parse(record.lastSuccessAt ?? "") || 0,
  );
}

/** The scopes already recorded; none when absent or unreadable. */
async function readScopes(
  path: string,
): Promise<Record<string, CredentialHealthRecord>> {
  const read = await readCredentialHealth(path);
  return read.kind === "record" ? read.ledger.scopes : {};
}

/**
 * Write the ledger without idle scopes; returns why it could not be written,
 * if it could not.
 */
async function writeScopes(
  path: string,
  scopes: Record<string, CredentialHealthRecord>,
  nowMs: number,
): Promise<string | undefined> {
  const kept = Object.entries(scopes)
    .filter(([, record]) => nowMs - lastActivity(record) <= ENTRY_TTL_MS)
    .sort(([, a], [, b]) => lastActivity(b) - lastActivity(a))
    .slice(0, ENTRY_LIMIT);
  const ledger: CredentialHealthLedger = {
    version: 1,
    scopes: Object.fromEntries(kept),
  };
  try {
    const written = await atomicWrite({
      targetFile: path,
      content: `${JSON.stringify(ledger)}\n`,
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
    scope: string;
    failureClass: CredentialFailureClass;
    cause: string;
    nowMs: number;
  },
): Promise<
  { record: CredentialHealthRecord; alert: boolean; writeError?: string }
> {
  const { scope, failureClass, nowMs } = failure;
  const scopes = await readScopes(path);
  const previous = scopes[scope];
  const streak = previous?.status === "failing" ? previous : undefined;
  const now = new Date(nowMs).toISOString();
  const consecutiveFailures = (streak?.consecutiveFailures ?? 0) + 1;
  const firstFailureAt = streak?.firstFailureAt ?? now;
  const lastAlertAt = streak?.lastAlertAt;
  const turnedPermanent = failureClass === "permanent" &&
    streak?.failureClass === "transient";
  const alert = turnedPermanent ||
    (lastAlertAt !== undefined
      ? nowMs - Date.parse(lastAlertAt) >= ALERT_REPEAT_MS
      : failureClass === "permanent" ||
        consecutiveFailures >= TRANSIENT_ALERT_FAILURES ||
        nowMs - Date.parse(firstFailureAt) >= TRANSIENT_ALERT_AGE_MS);
  const alertedAt = alert ? now : lastAlertAt;
  const record: CredentialHealthRecord = {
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
  const writeError = await writeScopes(
    path,
    { ...scopes, [scope]: record },
    nowMs,
  );
  return {
    record,
    alert,
    ...(writeError === undefined ? {} : { writeError }),
  };
}

/** Record a successful mint; `recovered` when it ends a failure streak. */
export async function recordCredentialSuccess(
  path: string,
  success: { scope: string; nowMs: number; expiresAtMs: number },
): Promise<{ recovered: boolean; writeError?: string }> {
  const { scope, nowMs } = success;
  const scopes = await readScopes(path);
  const recovered = scopes[scope]?.status === "failing";
  const writeError = await writeScopes(path, {
    ...scopes,
    [scope]: {
      status: "healthy",
      consecutiveFailures: 0,
      lastSuccessAt: new Date(nowMs).toISOString(),
      tokenExpiresAt: new Date(success.expiresAtMs).toISOString(),
    },
  }, nowMs);
  return { recovered, ...(writeError === undefined ? {} : { writeError }) };
}
