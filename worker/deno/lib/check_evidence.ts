/**
 * Evidence of checks the worker itself ran on a commit (Issue #6049).
 *
 * The completion phase runs the pre-push gate and, minutes later, asks an
 * independent verifier to review the same commit. The verifier could not see
 * which checks had passed, so it could only run them again. This module keeps
 * a small record of a passed gate and hands it to that verifier.
 *
 * A record is one file, written once, beside the work directory. Its reference
 * (path and digest) stays in the worker's memory, so a file that was changed,
 * swapped or left by another run is not used. Anything missing, altered, old,
 * or about another commit, base or check set is refused with a reason, and the
 * reader then carries on exactly as if there were no record.
 *
 * A record is information for a reviewer. No gate, required check, merge or
 * deployment reads it.
 */
import type { Result } from "../types.ts";
import { resolveContentApprovalStateDir } from "./content_approval_state_dir.ts";
import { atomicWrite } from "./file_utils.ts";
import type { runGitCommand } from "./git_timeout.ts";
import { computePromptHash } from "./prompt_hash.ts";
import { redactSecrets } from "./secret_redaction.ts";

export const CHECK_EVIDENCE_VERSION = 1;
/** Records kept on the host; the oldest go first. */
export const CHECK_EVIDENCE_KEPT = 50;
const MAX_CHECKS = 100;
const MAX_TEXT = 500;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Only `passed` is ever offered to a reader as a passed check. */
const OUTCOMES = [
  "passed",
  "failed",
  "skipped",
  "unavailable",
  "cached",
  "unknown",
] as const;
export type CheckOutcome = typeof OUTCOMES[number];

export interface CheckRun {
  command: string;
  outcome: CheckOutcome;
}

/** What was checked, and what it was compared with. */
export interface CheckedContent {
  repo: string;
  /** The commit checked out while the checks ran. */
  commit: string;
  /** The base commit the checks compared with. */
  base: string;
  /** Digest of what the gate was told to run. */
  policy: string;
}

export interface CheckEvidence extends CheckedContent {
  version: typeof CHECK_EVIDENCE_VERSION;
  producer: { name: "pre-push-gate"; runId: string; attempt: number };
  recordedAt: string;
  checks: CheckRun[];
}

/** Held in the worker's memory, never read back from disk. */
export interface CheckEvidenceRef {
  path: string;
  sha256: string;
  runId: string;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The digest of the commands a gate was given. */
export function checkPolicy(commands: readonly string[]): Promise<string> {
  return computePromptHash(JSON.stringify(commands));
}

/**
 * The checked-out commit, or null when the files differ from it. A check reads
 * the files, so its result belongs to the commit only when the two are the
 * same.
 */
export async function cleanCommit(
  cwd: string,
  git: typeof runGitCommand,
): Promise<string | null> {
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"], { cwd });
  const status = await git(
    ["status", "--porcelain=v1", "--untracked-files=all"],
    { cwd },
  );
  if (!head.ok || head.value.code !== 0) return null;
  if (!status.ok || status.value.code !== 0 || status.value.stdout !== "") {
    return null;
  }
  const sha = head.value.stdout.trim();
  return SHA.test(sha) ? sha : null;
}

const bounded = (text: string): string => {
  const line = redactSecrets(text).replace(/\s+/g, " ").trim();
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
};

/** Drop the oldest records past the limit. */
async function prune(dir: string): Promise<void> {
  const files: { path: string; at: number }[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !entry.name.endsWith(".json")) continue;
    const path = `${dir}/${entry.name}`;
    files.push({ path, at: (await Deno.stat(path)).mtime?.getTime() ?? 0 });
  }
  files.sort((a, b) => b.at - a.at);
  for (const { path } of files.slice(CHECK_EVIDENCE_KEPT)) {
    await Deno.remove(path);
  }
}

/**
 * Write one record for one attempt of one run. Recording the same result again
 * returns the same reference; a different result for the same attempt is
 * refused, because a record never changes.
 */
export async function recordCheckEvidence(
  workDir: string,
  evidence: Omit<CheckEvidence, "version">,
): Promise<Result<CheckEvidenceRef>> {
  const parent = resolveContentApprovalStateDir(workDir);
  if (parent === "") {
    return { ok: false, error: new Error("no work directory is configured") };
  }
  const record: CheckEvidence = {
    version: CHECK_EVIDENCE_VERSION,
    ...evidence,
    checks: evidence.checks.slice(0, MAX_CHECKS).map((c) => ({
      command: bounded(c.command),
      outcome: c.outcome,
    })),
  };
  const content = JSON.stringify(record) + "\n";
  const { name, runId, attempt } = record.producer;
  const dir = `${parent}/check-evidence`;
  const id = (await computePromptHash(`${record.repo}\n${runId}`)).slice(0, 32);
  const path = `${dir}/${name}-${id}-${attempt}.json`;
  try {
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const existing = await Deno.readTextFile(path).catch((error: unknown) => {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    });
    if (existing === null) {
      const written = await atomicWrite({
        targetFile: path,
        content,
        mode: 0o600,
      });
      if (!written.ok) return written;
      await prune(dir);
    } else if (existing !== content) {
      return {
        ok: false,
        error: new Error("this attempt already has a different record"),
      };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
  return {
    ok: true,
    value: {
      path,
      sha256: await computePromptHash(content),
      runId,
    },
  };
}

function isEvidence(value: unknown): value is CheckEvidence {
  const v = value as Partial<CheckEvidence> | null;
  return typeof v === "object" && v !== null &&
    v.version === CHECK_EVIDENCE_VERSION &&
    v.producer?.name === "pre-push-gate" &&
    typeof v.recordedAt === "string" &&
    Array.isArray(v.checks) && v.checks.length <= MAX_CHECKS &&
    v.checks.every((c: Partial<CheckRun> | null) =>
      typeof c?.command === "string" && c.command.length <= MAX_TEXT &&
      OUTCOMES.some((o) => o === c.outcome)
    );
}

/**
 * The commands a record proves passed on exactly this commit against exactly
 * this base, or why there are none.
 */
export async function passedChecks(
  ref: CheckEvidenceRef,
  wanted: CheckedContent,
  now: Date = new Date(),
): Promise<Result<string[], string>> {
  const refuse = (error: string) => ({ ok: false as const, error });
  let text: string;
  try {
    if ((await Deno.stat(ref.path)).size > MAX_FILE_BYTES) {
      return refuse("the record is too large");
    }
    text = await Deno.readTextFile(ref.path);
  } catch (error) {
    return refuse(
      error instanceof Deno.errors.NotFound
        ? "the record is gone"
        : "the record could not be read",
    );
  }
  if (await computePromptHash(text) !== ref.sha256) {
    return refuse("the record was changed after it was written");
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return refuse("the record is malformed");
  }
  if (!isEvidence(record)) return refuse("the record is malformed");
  if (record.producer.runId !== ref.runId) {
    return refuse("another run's record");
  }
  if (record.repo !== wanted.repo) return refuse("another repository's record");
  if (record.commit !== wanted.commit) return refuse("another commit");
  if (record.base !== wanted.base) return refuse("the base has moved");
  if (record.policy !== wanted.policy) {
    return refuse("other checks were asked for");
  }
  const age = now.getTime() - Date.parse(record.recordedAt);
  if (!(age >= 0 && age <= MAX_AGE_MS)) return refuse("the record is too old");
  const passed = record.checks.filter((c) => c.outcome === "passed");
  return passed.length === 0
    ? refuse("no check is recorded as passed")
    : { ok: true, value: passed.map((c) => c.command) };
}
