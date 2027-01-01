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

/** Most action directories read before giving up. */
const MAX_ACTION_DIRECTORIES = 100;

/** A directory name the API path may safely interpolate (`..` also refused). */
const ACTION_NAME_PATTERN = /^[\w.-]+$/;

const ACTIONS_ROOT = ".github/actions";
const ACTION_FILES = ["action.yml", "action.yaml"];

type Failure = { ok: false; error: string };
type Read =
  | { ok: true; files: WorkflowFile[]; unread: string[] }
  | Failure;

/** What the action reads have gathered so far. */
interface ActionRead {
  repo: string;
  gh: GhExec;
  files: WorkflowFile[];
  unread: Set<string>;
  /** Directories already listed or probed. */
  visited: Set<string>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isSafeName = (name: string): boolean =>
  ACTION_NAME_PATTERN.test(name) && !name.includes("..") && name !== ".";

/**
 * Read the workflows, the actions at any depth under `.github/actions` and the
 * local actions elsewhere that they use, sorted by path. A file that does not
 * parse has `parsed: null`; the caller reports it. A path present but not safe
 * to fetch is named in `unread`.
 */
export async function readDefaultBranchWorkflowFiles(
  repo: string,
  gh: GhExec,
): Promise<Read> {
  const workflows = await readRemoteWorkflowFiles(repo, gh);
  if (!workflows.ok) return workflows;
  const read: ActionRead = {
    repo,
    gh,
    files: [...workflows.files],
    unread: new Set(workflows.unread),
    visited: new Set(),
  };
  const failure = await readListedActions(read) ??
    await readUsedActions(read);
  if (failure) return failure;
  read.files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, files: read.files, unread: [...read.unread].sort() };
}

function overCap(repo: string, count: number): Failure {
  return {
    ok: false,
    error: `${repo} has ${count} action directories; at most ` +
      `${MAX_ACTION_DIRECTORIES} are read, never a partial set`,
  };
}

/** Fetch one action file; `null` when it does not exist. */
async function fetchAction(
  read: ActionRead,
  path: string,
): Promise<WorkflowFile | null | Failure> {
  let rawText: string;
  try {
    rawText = await read.gh([
      "api",
      `repos/${read.repo}/contents/${path}`,
      "-H",
      "Accept: application/vnd.github.raw+json",
    ]);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    return {
      ok: false,
      error: `could not read ${path} in ${read.repo}: ${messageOf(error)}`,
    };
  }
  let parsed: unknown = null;
  try {
    parsed = parseYaml(rawText);
  } catch {
    parsed = null;
  }
  return { path, rawText, parsed, kind: "composite-action" };
}

/** Walk `.github/actions`, listing each directory to see which file it has. */
async function readListedActions(read: ActionRead): Promise<Failure | null> {
  const { repo } = read;
  const queue = [ACTIONS_ROOT];
  read.visited.add(ACTIONS_ROOT);
  let directories = 0;
  // The queue grows while it is walked; the cap bounds the depth too.
  for (const directory of queue) {
    let listing: unknown;
    try {
      listing = JSON.parse(
        await read.gh(["api", `repos/${repo}/contents/${directory}`]),
      );
    } catch (error) {
      if (directory === ACTIONS_ROOT && isNotFoundError(error)) return null;
      return {
        ok: false,
        error: `could not list ${directory} in ${repo}: ${messageOf(error)}`,
      };
    }
    if (!Array.isArray(listing)) {
      return {
        ok: false,
        error: `the ${directory} listing for ${repo} is not a directory`,
      };
    }

    const present = new Set<string>();
    for (const entry of listing) {
      if (
        !isRecord(entry) || typeof entry["type"] !== "string" ||
        typeof entry["name"] !== "string"
      ) {
        return {
          ok: false,
          error: `malformed ${directory} listing for ${repo}`,
        };
      }
      const name = entry["name"];
      if (entry["type"] !== "dir") {
        present.add(name);
      } else if (isSafeName(name)) {
        queue.push(`${directory}/${name}`);
        read.visited.add(`${directory}/${name}`);
        directories++;
      } else {
        read.unread.add(`${directory}/${name}`);
      }
    }
    if (directories > MAX_ACTION_DIRECTORIES) {
      return overCap(repo, directories);
    }

    const fileName = ACTION_FILES.find((name) => present.has(name));
    if (fileName === undefined) continue;
    const path = `${directory}/${fileName}`;
    const file = await fetchAction(read, path);
    // Listed but gone is a partial set, not an absent file.
    if (file === null) {
      return { ok: false, error: `could not read ${path} in ${repo}` };
    }
    if ("ok" in file) return file;
    read.files.push(file);
  }
  return null;
}

/** Every step-level `uses:` of a workflow or composite action. */
function stepUses(file: WorkflowFile): string[] {
  const parsed = file.parsed;
  if (!isRecord(parsed)) return [];
  const bodies = file.kind === "composite-action"
    ? [parsed["runs"]]
    : isRecord(parsed["jobs"])
    ? Object.values(parsed["jobs"])
    : [];
  return bodies.flatMap((body) =>
    isRecord(body) && Array.isArray(body["steps"]) ? body["steps"] : []
  ).flatMap((step) =>
    isRecord(step) && typeof step["uses"] === "string" ? [step["uses"]] : []
  );
}

/** Follow local `uses:` to actions not yet read, and theirs in turn. */
async function readUsedActions(read: ActionRead): Promise<Failure | null> {
  let directories = [...read.visited].filter((d) => d !== ACTIONS_ROOT).length;
  // `read.files` grows while it is walked; `visited` stops cycles.
  for (const source of read.files) {
    for (const uses of stepUses(source)) {
      if (!uses.startsWith("./")) continue;
      const directory = uses.slice(2).replace(/\/$/, "");
      if (
        directory === ".github/workflows" ||
        directory.startsWith(".github/workflows/") ||
        read.visited.has(directory)
      ) continue;
      // `./` itself names the repository's own root action.
      const isRoot = uses === "./";
      if (!isRoot && !directory.split("/").every(isSafeName)) {
        read.unread.add(directory || uses);
        continue;
      }
      read.visited.add(directory);
      if (++directories > MAX_ACTION_DIRECTORIES) {
        return overCap(read.repo, directories);
      }
      // Neither file existing is fine: it may be checked out at run time.
      for (const fileName of ACTION_FILES) {
        const path = isRoot ? fileName : `${directory}/${fileName}`;
        const file = await fetchAction(read, path);
        if (file === null) continue;
        if ("ok" in file) return file;
        read.files.push(file);
        break;
      }
    }
  }
  return null;
}
