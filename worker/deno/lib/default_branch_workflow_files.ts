/**
 * Read the GitHub Actions files on a repository's default branch (Issue #6567).
 *
 * The contents API answers for the default branch, so a stale or feature-branch
 * checkout cannot mislead the audit. Anything that cannot be read in full is
 * `ok: false`, never a partial set.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { parse as parseYaml } from "@std/yaml/parse";
import { isRecord } from "./artifact_upload_scanner.ts";
import { readRemoteWorkflowFiles } from "./merge_queue_workflows.ts";
import { type GhExec, isNotFoundError } from "./repo_rulesets.ts";
import type { WorkflowFile } from "./workflow_scan_common.ts";

/** Most composite-action directories read before giving up. */
const MAX_ACTION_DIRECTORIES = 100;

/** A directory name the API path may safely interpolate (`..` also refused). */
const ACTION_NAME_PATTERN = /^[\w.-]+$/;

type Read = { ok: true; files: WorkflowFile[] } | { ok: false; error: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the workflows, plus composite actions one level under
 * `.github/actions`, sorted by path. A file that does not parse has
 * `parsed: null`; the caller reports it.
 */
export async function readDefaultBranchWorkflowFiles(
  repo: string,
  gh: GhExec,
): Promise<Read> {
  const workflows = await readRemoteWorkflowFiles(repo, gh);
  if (!workflows.ok) return workflows;
  const actions = await readCompositeActions(repo, gh);
  if (!actions.ok) return actions;
  const files = [...workflows.files, ...actions.files];
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, files };
}

async function readCompositeActions(repo: string, gh: GhExec): Promise<Read> {
  let listing: unknown;
  try {
    listing = JSON.parse(
      await gh(["api", `repos/${repo}/contents/.github/actions`]),
    );
  } catch (error) {
    if (isNotFoundError(error)) return { ok: true, files: [] };
    return {
      ok: false,
      error: `could not list .github/actions in ${repo}: ${messageOf(error)}`,
    };
  }
  if (!Array.isArray(listing)) {
    return {
      ok: false,
      error: `the .github/actions listing for ${repo} is not a directory`,
    };
  }

  const names: string[] = [];
  for (const entry of listing) {
    if (
      !isRecord(entry) || typeof entry["type"] !== "string" ||
      typeof entry["name"] !== "string"
    ) {
      return {
        ok: false,
        error: `malformed .github/actions listing for ${repo}`,
      };
    }
    const name = entry["name"];
    if (
      entry["type"] === "dir" && ACTION_NAME_PATTERN.test(name) &&
      !name.includes("..") && name !== "."
    ) {
      names.push(name);
    }
  }
  if (names.length > MAX_ACTION_DIRECTORIES) {
    return {
      ok: false,
      error: `${repo} has ${names.length} action directories; at most ` +
        `${MAX_ACTION_DIRECTORIES} are read, never a partial set`,
    };
  }

  const files: WorkflowFile[] = [];
  for (const name of names) {
    // Try each file name in turn rather than listing every directory.
    for (const fileName of ["action.yml", "action.yaml"]) {
      const path = `.github/actions/${name}/${fileName}`;
      let rawText: string;
      try {
        rawText = await gh([
          "api",
          `repos/${repo}/contents/${path}`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ]);
      } catch (error) {
        if (isNotFoundError(error)) continue;
        return {
          ok: false,
          error: `could not read ${path} in ${repo}: ${messageOf(error)}`,
        };
      }
      let parsed: unknown = null;
      try {
        parsed = parseYaml(rawText);
      } catch {
        parsed = null;
      }
      files.push({ path, rawText, parsed, kind: "composite-action" });
      break;
    }
  }
  return { ok: true, files };
}
