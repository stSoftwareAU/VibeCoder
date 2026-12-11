/**
 * Split-out filing for the fleet PR babysitter (Issue #5896).
 *
 * The babysitter's repair agent holds a read-only token, so it cannot file
 * issues. When it finds something out of scope for the PR it is repairing, it
 * writes split-out requests to a file in the clone; the runner reads that file
 * (never committing it), dedups against open issues, and files each request
 * as an idle-task issue with the runner's own token.
 */

import type { Result } from "../types.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import { SPLIT_OUT_REQUESTS_FILE } from "./babysitter_tree_gate.ts";
import { readAgentOutput } from "./fleet_babysitter_exchange.ts";
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import { guardedLabelArgs } from "./guarded_issue_labels.ts";
import { ensureIdleTaskLabel } from "./label_operations.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { findOwnedOpenArtefact } from "./owned_open_artefact.ts";

export { SPLIT_OUT_REQUESTS_FILE };
export const MAX_SPLIT_OUTS_PER_ROUND = 3;

const CALLER = "worker/deno/lib/babysitter_split_out.ts";
const MAX_TITLE = 200;
const MAX_BODY = 20000;

export interface SplitOutRequest {
  title: string;
  body: string;
}

export interface FiledSplitOut {
  title: string;
  issue: number;
}

/** Remove the hand-off file, tolerating its absence. */
async function removeSplitOutFile(dir: string): Promise<void> {
  try {
    await Deno.remove(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * Read and remove the agent's split-out request file, then validate it.
 * Missing file yields `[]`; anything unreadable or malformed throws, after the
 * file is removed.
 */
export async function takeSplitOutRequests(
  dir: string,
): Promise<SplitOutRequest[]> {
  let raw: string | null;
  try {
    raw = await readAgentOutput(dir, SPLIT_OUT_REQUESTS_FILE, {
      maxBytes: 64 * 1024,
    });
  } finally {
    // Whatever the read decided, the file never stays in the clone: a refused
    // (oversized or non-regular) file would otherwise be committed by `git add`.
    await removeSplitOutFile(dir);
  }
  if (raw === null) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `split-out requests are not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("split-out requests must be a JSON array");
  }
  return parsed.map((item: unknown, index): SplitOutRequest => {
    const label = `split-out request ${index + 1}`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`${label}: not an object`);
    }
    const { title, body } = item as Record<string, unknown>;
    if (typeof title !== "string") {
      throw new Error(`${label}: title is not a string`);
    }
    if (typeof body !== "string") {
      throw new Error(`${label}: body is not a string`);
    }
    const trimmed = title.trim();
    if (!trimmed) throw new Error(`${label}: title is empty`);
    if (/[\r\n]/.test(trimmed)) {
      throw new Error(`${label}: title contains a newline`);
    }
    if (trimmed.length > MAX_TITLE) {
      throw new Error(
        `${label}: title is ${trimmed.length} characters; the limit is ${MAX_TITLE}`,
      );
    }
    if (body.length > MAX_BODY) {
      throw new Error(
        `${label}: body is ${body.length} characters; the limit is ${MAX_BODY}`,
      );
    }
    return {
      title: neutraliseAgentMarkers(redactSecrets(trimmed)).text,
      body: neutraliseAgentMarkers(redactSecrets(body)).text,
    };
  });
}

export interface SplitOutDeps {
  gh: (args: string[]) => Promise<string>;
  /** Fleet author override for the owned-issue lookup (tests). */
  authors?: AlertDedupAuthorOptions;
  ensureLabel?: (repo: string) => Promise<Result<void>>;
  /**
   * Private label-cache directory for the default label ensure. Tests pass
   * one, so they never read or write the host's shared per-account cache;
   * production leaves it unset and uses the host cache.
   */
  cacheDir?: string;
}

/** Body marker keyed on the lower-cased trimmed title. */
async function splitOutMarker(wantedTitle: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(wantedTitle),
  );
  const key = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
  return `<!-- vibe-split-out key="${key}" -->`;
}

/** File (or reuse) one idle-task issue per request, up to the per-round cap. */
export async function fileSplitOutIssues(
  repo: string,
  prNumber: number,
  requests: readonly SplitOutRequest[],
  deps: SplitOutDeps,
): Promise<FiledSplitOut[]> {
  if (requests.length > MAX_SPLIT_OUTS_PER_ROUND) {
    console.warn(
      `Babysitter split-out: ${
        requests.length - MAX_SPLIT_OUTS_PER_ROUND
      } request(s) dropped; the cap is ${MAX_SPLIT_OUTS_PER_ROUND} per round`,
    );
  }
  // The label check goes through the same `gh` runner as the filing, so one
  // seam covers every call the filing makes.
  const ensureLabel = deps.ensureLabel ??
    ((r: string) =>
      ensureIdleTaskLabel(r, {
        ghCommandFn: deps.gh,
        cacheDir: deps.cacheDir,
      }));
  const filed: FiledSplitOut[] = [];
  let labelReady = false;

  for (const request of requests.slice(0, MAX_SPLIT_OUTS_PER_ROUND)) {
    const wanted = request.title.trim().toLowerCase();
    const marker = await splitOutMarker(wanted);
    const existing = await findOwnedOpenArtefact({
      repo,
      kind: "issue",
      marker,
      search: `${request.title} in:title`,
      ghCommandFn: deps.gh,
      authors: deps.authors,
      accept: (row) => row.title?.trim().toLowerCase() === wanted,
    });
    if (existing) {
      filed.push({
        title: request.title,
        issue: existing.number,
      });
      continue;
    }

    if (!labelReady) {
      const ensured = await ensureLabel(repo);
      if (!ensured.ok) {
        throw new Error(
          `cannot file split-out issues: idle-task label unavailable: ${ensured.error.message}`,
          { cause: ensured.error },
        );
      }
      labelReady = true;
    }

    const output = await deps.gh([
      "issue",
      "create",
      "--repo",
      repo,
      "--title",
      request.title,
      "--body",
      `${request.body}\n\n${marker}\n\nSplit out from PR #${prNumber} by the fleet PR babysitter (Issue #5896).`,
      ...guardedLabelArgs(["idle-task"], CALLER),
    ]);
    const lastLine = output.trim().split("\n").pop() ?? "";
    const match = lastLine.trim().match(/\/issues\/(\d+)$/);
    if (!match) {
      throw new Error(
        `could not read the issue number from gh issue create output: ${output}`,
      );
    }
    filed.push({
      title: request.title,
      issue: Number(match[1]),
    });
  }
  return filed;
}

/** One `Split out to #N: title` line per entry. */
export function splitOutLinkLines(filed: readonly FiledSplitOut[]): string {
  return filed.map((f) => `Split out to #${f.issue}: ${f.title}`).join("\n");
}
