/**
 * Repository-owned formatters, run and committed as one tidy-up (Issue #2967,
 * part of #2932), wired into the issue run before its gates.
 *
 * A PR sent back by review, or failed by CI, for a formatting-only miss costs
 * a whole round of tokens. {@link formatBranchChanges} lists the files the
 * branch changed — the same non-merge commits ahead of the PR base that the
 * pre-push gate checks — and {@link runRepoFormatters} runs the repository's
 * own formatters over exactly what that gate's `deno fmt --check` and `cargo
 * fmt --check` would flag (`planFormatterFixes` in `pre_push_gate.ts`): `deno
 * fmt` on the changed code files under each outermost tracked `deno.json` /
 * `deno.jsonc` that its fmt scope covers, and `cargo fmt --all` in each
 * outermost tracked `Cargo.toml` directory whose `.rs` files changed. The one
 * exception: a worker-owned archive file with uncommitted changes is left out
 * of `deno fmt` even when its Deno root covers it (Issue #5328), so the gate's
 * check could still flag it. A branch-changed path git no longer tracks
 * (removed from the index but still on disk) is left out too: it is not in the
 * push, and `git add -u` cannot stage it (Issue #5410). If any tracked file
 * differs afterwards, the formatted paths, and only those, are committed as one
 * `style: apply repository formatters` commit, whose subject cites the run's
 * issue when it is known (Issue #5759).
 *
 * Markdown outside the worker's own archive is never handed to `deno fmt`:
 * it re-wraps whole documents and trips markdownlint MD018, so a Markdown
 * miss there is left to the check to report. After those formatters,
 * {@link formatBeforeGate} formats the Markdown and JSON the branch changed
 * under `docs/archive/pr-summaries/` and `docs/archive/handover/` only.
 * `docs/archive/` is excluded from the markdownlint globs, so that wrap does
 * not trip MD018.
 *
 * Callers: the quality-gate phase, before every `./quality.sh` attempt; the
 * completion phase's `gateBeforePush()`, before every pre-push gate run; and
 * the PR-feedback and CI-fix processors, as `commitAndPushPending`'s Step 1a
 * hook between its commit and its Step 1b gate (scoped, like that gate, to
 * the commits on no remote). A formatter that is missing or fails never fails
 * the run on its own: it is logged, and the gate that follows still runs and
 * reports the problem.
 */

import {
  type QualityGateDeps,
  runCommandAsWorker,
} from "./quality_gate_phase.ts";
import {
  type GitCommandOptions,
  type GitCommandOutput,
  runGitCommand,
} from "./git_timeout.ts";
import { defaultLogger } from "./logger.ts";
import {
  type FenceLine,
  isClosingFence,
  parseFenceLine,
} from "./markdown_code_spans.ts";
import type { Logger, Result } from "../types.ts";
import { redactedHeadTail, redactedTail } from "./redacted_text.ts";
import { appendRunIdTrailer, getRunId } from "./run_id.ts";
import {
  listPushedFiles,
  loadDenoScopes,
  planFormatterFixes,
  type PrePushGit,
} from "./pre_push_gate.ts";

export { outermostConfigDirs } from "./pre_push_gate.ts";

/** Subject of the formatters' commits, before any issue reference is added. */
export const FORMATTER_COMMIT_MESSAGE = "style: apply repository formatters";

/**
 * The formatter commit's subject, citing the run's issue when it is known, as
 * the commit-message standard asks (Issue #5759).
 */
export function formatterCommitSubject(issueNumber?: number | null): string {
  return issueNumber
    ? `${FORMATTER_COMMIT_MESSAGE} (Issue #${issueNumber})`
    : FORMATTER_COMMIT_MESSAGE;
}

/** Body of that commit, saying why the worker made it. */
const FORMATTER_COMMIT_BODY =
  "Formatted the files this branch changed with the repository's own " +
  "formatters before the worker's gates, so a formatting-only miss is " +
  "fixed rather than failed.";

/** A formatter this module knows how to run. */
export type FormatterTool = "cargo fmt" | "deno fmt";

/** Outcome of a single formatter invocation in a single directory. */
export interface FormatterRun {
  tool: FormatterTool;
  /** Repo-relative directory; "." for the root. */
  dir: string;
  exitCode: number;
  /** True when tracked files differ after this formatter ran. */
  changed: boolean;
  /**
   * Redacted head and tail of the formatter's output; present only when
   * exitCode !== 0. The head is kept because `cargo fmt` prints the error
   * and then a long usage text (Issue #4113).
   */
  excerpt?: string;
}

/** Outcome of running every applicable formatter across the repository. */
export interface RepoFormattersResult {
  runs: FormatterRun[];
  /** Runs that exited non-zero (includes a missing binary). */
  failures: FormatterRun[];
  committed: boolean;
  /** Set when a git step failed; the function never throws. */
  gitError?: string;
}

/** Injectable dependencies for {@link runRepoFormatters}. */
export interface RepoFormatterDeps {
  runCommand: QualityGateDeps["runCommand"];
  runGitCommand: (
    args: string[],
    options?: GitCommandOptions,
  ) => Promise<Result<GitCommandOutput>>;
  logger: Logger;
  /** Run id stamped as the commit's trailer. */
  runId: () => string;
}

/**
 * Real dependencies: git, the logger, and a command runner that stays the
 * worker account (Issue #4113).
 *
 * The quality gate's runner drops to the untrusted `agent` account so a
 * repository script cannot read the worker's credential files (Issue #571).
 * These formatters are the repository's pinned toolchains, run on files the
 * agent already wrote, and that account cannot write the worktree — a
 * formatting miss was never fixed. The environment is still the allowlist,
 * with no credential variable in it. The agent's own commands are unchanged.
 */
export function createRepoFormatterDeps(): RepoFormatterDeps {
  return {
    runCommand: runCommandAsWorker,
    runGitCommand,
    logger: defaultLogger,
    runId: () => getRunId(),
  };
}

/** Join a repo-relative directory onto an absolute repo path. */
function resolveDir(repoPath: string, dir: string): string {
  return dir === "." ? repoPath : `${repoPath}/${dir}`;
}

/**
 * Describe why a git step failed, or `undefined` when it succeeded.
 *
 * `step` names the operation for the message (e.g. `"ls-files"`); stderr is
 * run through {@link redactedTail} so a credential a failing git call echoes
 * never reaches a log line.
 */
function gitStepError(
  step: string,
  result: Result<GitCommandOutput>,
): string | undefined {
  if (!result.ok) return result.error.message;
  if (result.value.code === 0) return undefined;
  return `git ${step} failed (exit ${result.value.code}): ${
    redactedTail(result.value.stderr, 500)
  }`;
}

/** Snapshot of the tracked tree, used to detect whether a formatter changed it. */
async function snapshot(
  repoPath: string,
  deps: RepoFormatterDeps,
): Promise<Result<string>> {
  const result = await deps.runGitCommand(
    ["diff", "--no-ext-diff", "--binary"],
    { cwd: repoPath },
  );
  if (!result.ok) return result;
  const error = gitStepError("diff", result);
  if (error !== undefined) return { ok: false, error: new Error(error) };
  return { ok: true, value: result.value.stdout };
}

/**
 * Stage and commit exactly these tracked paths.
 *
 * The commit is limited to them too (`commit -- <paths>`), so a change
 * someone else staged elsewhere stays staged, out of the formatter's commit.
 *
 * Returns the git error, or `undefined` when the commit landed. The body
 * keeps the run-id trailer in a paragraph of its own: the subject reads as a
 * `Key: value` line, so the trailer would otherwise join it.
 */
async function commitTrackedPaths(
  repoPath: string,
  deps: RepoFormatterDeps,
  paths: readonly string[],
  issueNumber: number | null | undefined,
): Promise<string | undefined> {
  const pathspecs = [...new Set(paths)].map((path) => `:(literal)${path}`);
  const add = await deps.runGitCommand(["add", "-u", "--", ...pathspecs], {
    cwd: repoPath,
  });
  const addError = gitStepError("add -u", add);
  if (addError !== undefined) return addError;
  const message = appendRunIdTrailer(
    `${formatterCommitSubject(issueNumber)}\n\n${FORMATTER_COMMIT_BODY}`,
    deps.runId(),
  );
  const commit = await deps.runGitCommand(
    ["commit", "-m", message, "--", ...pathspecs],
    { cwd: repoPath },
  );
  return gitStepError("commit", commit);
}

/** Directories whose Markdown and JSON the worker itself writes (Issue #4129). */
const WORKER_OWNED_ARCHIVE_DIRS = [
  "docs/archive/pr-summaries/",
  "docs/archive/handover/",
] as const;

/** Extensions `deno fmt` will rewrite under those directories. */
const ARCHIVE_FORMAT_EXTENSIONS = [".md", ".markdown", ".json", ".jsonc"];

/** Largest archive file the worker will read and rewrite (1 MiB). */
export const MAX_ARCHIVE_REWRITE_BYTES = 1024 * 1024;

/**
 * A branch path the archive step may rewrite.
 *
 * Refuses a path git could hand us that leaves the two directories: a
 * leading slash, a NUL, or a `..` segment.
 */
function isWorkerOwnedArchiveFile(path: string): boolean {
  if (
    path.length === 0 || path.includes("\0") || path.startsWith("/") ||
    path.split("/").includes("..")
  ) {
    return false;
  }
  const lower = path.toLowerCase();
  if (!ARCHIVE_FORMAT_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    return false;
  }
  return WORKER_OWNED_ARCHIVE_DIRS.some((dir) => path.startsWith(dir));
}

function isDenoConfig(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base === "deno.json" || base === "deno.jsonc";
}

/**
 * Stable key order, two-space indent, and one trailing newline.
 *
 * `deno fmt` pretty-prints JSON and leaves key order alone, so a writer that
 * emitted keys in encounter order would fail a later check the moment the
 * object was built differently. Invalid JSON is returned unchanged for the
 * formatter to judge.
 */
function canonicalArchiveJson(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return `${JSON.stringify(sortJsonKeys(parsed), null, 2)}\n`;
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonKeys(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * A line that is only a linkage keyword and an issue reference, such as
 * `Part of #4802` or `Closes owner/repo#12`.
 *
 * The line is trimmed before the test, so the pattern carries no leading or
 * trailing whitespace quantifiers and stray spaces cannot hide a linkage line.
 * Whitespace is allowed between the number and the full stop, matching the
 * reviewer's `PART_OF_SAME` and `PART_OF_OTHER`
 * (`.claude/skills/review-fleet-prs/scripts/test_change_policy.ts`); a test
 * runs both over the same table so they cannot drift.
 */
const LINKAGE_LINE =
  /^(?:Closes|Fixes|Resolves|Part of) (?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+[ \t]*\.?$/i;

/**
 * Give each linkage-only line its own paragraph before `deno fmt` runs.
 *
 * `deno fmt` joins adjacent lines into one paragraph, so `Part of #A` over
 * `Part of #B` would become `Part of #A Part of #B`, which breaks the
 * reviewer's anchored-line rule (Issue #4802). A blank line goes above and
 * below each linkage line that touches a non-blank line, so consecutive
 * linkage lines end up with exactly one blank between them. Lines inside a
 * fenced code block are left alone, and every other line is unchanged. A
 * fence closes only on the opener's character with a run at least as long, as
 * in CommonMark, so a ``` line inside a ~~~ block does not end it.
 */
export function isolateLinkageLines(text: string): string {
  const input = text.split("\n");
  const output: string[] = [];
  let opener: FenceLine | null = null;
  for (const [i, line] of input.entries()) {
    const fence = parseFenceLine(line);
    if (opener === null && fence !== null) {
      opener = fence;
      output.push(line);
      continue;
    }
    if (opener !== null) {
      if (isClosingFence(line, opener)) opener = null;
      output.push(line);
      continue;
    }
    if (!LINKAGE_LINE.test(line.trim())) {
      output.push(line);
      continue;
    }
    if ((output.at(-1) ?? "").trim() !== "") output.push("");
    output.push(line);
    if ((input[i + 1] ?? "").trim() !== "") output.push("");
  }
  return output.join("\n");
}

/**
 * Which of `archiveFiles` differ from HEAD in the index or the working tree,
 * or the git error when that could not be read (Issue #5328).
 *
 * Shared by {@link runRepoFormatters}, which keeps such a file out of
 * `deno fmt` and its commit, and {@link formatWorkerOwnedArchive}.
 */
async function uncommittedArchivePaths(
  repoPath: string,
  deps: RepoFormatterDeps,
  archiveFiles: readonly string[],
): Promise<Result<Set<string>>> {
  const dirty = await deps.runGitCommand(
    [
      "diff",
      "--name-only",
      "-z",
      "HEAD",
      "--",
      ...archiveFiles.map((path) => `:(literal)${path}`),
    ],
    { cwd: repoPath },
  );
  const error = gitStepError("diff --name-only HEAD", dirty);
  if (error !== undefined) return { ok: false, error: new Error(error) };
  return {
    ok: true,
    value: new Set(dirty.ok ? dirty.value.stdout.split("\0") : []),
  };
}

/**
 * Move uncommitted edits to archive files into a git stash (Issue #5328).
 *
 * The completion phase's pre-push gate runs `deno fmt --check` on the working
 * tree copy of every branch-changed archive file, so an unformatted edit that
 * is not in the push would block it, and the recovery turn would commit it.
 * Its markdownlint and cspell checks also read the working-tree copy, including
 * in a repository with no Deno config (Issue #5393).
 * Stashing keeps the edit recoverable (`git stash list`) while the gate and
 * the PR body both see the committed copy. A failed stash is logged and
 * returns false; the gate then reports whatever it finds. Returns true when
 * the paths now hold exactly their committed copy.
 */
async function stashUncommittedArchive(
  repoPath: string,
  deps: RepoFormatterDeps,
  paths: string[],
): Promise<boolean> {
  const stash = await deps.runGitCommand(
    [
      "stash",
      "push",
      "-m",
      `worker: uncommitted archive edit set aside before the pre-push gate (Issue #5328, run ${deps.runId()})`,
      "--",
      ...paths.map((path) => `:(literal)${path}`),
    ],
    { cwd: repoPath },
  );
  if (!stash.ok || stash.value.code !== 0) {
    deps.logger.warn(
      `repo formatters: could not set aside ${paths.join(", ")}: ${
        gitStepError("stash push", stash)
      }`,
    );
    return false;
  }
  deps.logger.info(
    `repo formatters: set aside uncommitted ${
      paths.join(", ")
    } in a git stash; the gate judges the committed copy (Issue #5328)`,
  );
  return true;
}

/**
 * Format the worker's own archive Markdown and JSON, then commit.
 *
 * Runs after the repository formatters. Only the two worker-owned
 * directories are touched, and they are formatted only when the repository
 * tracks a Deno config — that is the formatter the pre-push gate will check
 * them with. The `setAsideUncommitted` stash below happens regardless of a Deno
 * config (Issue #5393). An archive path git no longer tracks is left out
 * first, since `git add -u` cannot stage it (Issue #5410).
 * Before `deno fmt` runs, each Markdown file has its linkage-only lines
 * isolated (see {@link isolateLinkageLines}) and each JSON file is rewritten
 * with sorted keys; a file is written back only when it changed. Files over
 * MAX_ARCHIVE_REWRITE_BYTES are skipped with a warning and left for the gate
 * to report. An archive file with uncommitted changes is left out, neither
 * formatted nor committed, and a failed check skips the step (Issue #5328).
 * With `setAsideUncommitted`, that edit is instead moved into a git stash, so a
 * gate that judges the working tree sees the committed copy; the file then
 * holds exactly its committed copy and is formatted and committed like any
 * other (a failed stash leaves it out). A missing
 * formatter, a write failure, or a formatter that exits non-zero is logged.
 * This function never throws, so the gate still runs.
 */
export async function formatWorkerOwnedArchive(
  repoPath: string,
  baseRef: string | undefined,
  deps: RepoFormatterDeps,
  options: { issueNumber: number | null; setAsideUncommitted?: boolean },
): Promise<void> {
  try {
    const git: PrePushGit = async (args, cwd) => {
      const result = await deps.runGitCommand(args, { cwd });
      if (!result.ok) {
        return { code: 1, stdout: "", stderr: result.error.message };
      }
      return result.value;
    };
    const changed = await listPushedFiles(
      [{
        localRef: "HEAD",
        localSha: "HEAD",
        remoteRef: "HEAD",
        remoteSha: "0".repeat(40),
      }],
      repoPath,
      git,
      baseRef,
    );
    if (!changed.ok) {
      deps.logger.warn(`repo formatters: ${changed.error}`);
      return;
    }
    const changedArchive = changed.value.filter(isWorkerOwnedArchiveFile);
    if (changedArchive.length === 0) return;

    const tracked = await deps.runGitCommand(["ls-files", "-z"], {
      cwd: repoPath,
    });
    if (!tracked.ok || tracked.value.code !== 0) {
      deps.logger.warn(
        `repo formatters: ${gitStepError("ls-files", tracked)}`,
      );
      return;
    }
    const trackedPaths = tracked.value.stdout.split("\0").filter((p) =>
      p.length > 0
    );
    // A path git no longer tracks cannot be staged by `git add -u` (Issue #5410).
    const trackedSet = new Set(trackedPaths);
    const archiveFiles = changedArchive.filter((path) => trackedSet.has(path));
    const untrackedArchive = changedArchive.filter((path) =>
      !trackedSet.has(path)
    );
    if (untrackedArchive.length > 0) {
      deps.logger.info(
        `repo formatters: left ${
          untrackedArchive.join(", ")
        } out of the archive formatting: no longer tracked by git (Issue #5410)`,
      );
    }
    if (archiveFiles.length === 0) return;
    const hasDenoFormatter = trackedPaths.some(isDenoConfig);
    const noFormatterMessage = "repo formatters: no Deno formatter in this " +
      "repository; worker-owned archive Markdown and JSON left for the gate";
    if (!hasDenoFormatter && !options.setAsideUncommitted) {
      deps.logger.info(noFormatterMessage);
      return;
    }

    // Uncommitted edits stay out (Issue #5328): the formatter's commit must not
    // publish them. loadSummaryForPublication uses the committed copy (#4764).
    const dirty = await uncommittedArchivePaths(repoPath, deps, archiveFiles);
    if (!dirty.ok) {
      deps.logger.warn(
        `repo formatters: worker-owned archive skipped: ${dirty.error.message}`,
      );
      return;
    }
    const dirtyPaths = dirty.value;
    const leftOut = archiveFiles.filter((path) => dirtyPaths.has(path));
    let stashed = false;
    if (leftOut.length > 0) {
      deps.logger.warn(
        `repo formatters: left ${
          leftOut.join(", ")
        } out of the archive formatting: uncommitted changes stay uncommitted (Issue #5328)`,
      );
      if (options.setAsideUncommitted) {
        // A stashed file now equals HEAD, so it is formatted and committed
        // like any clean file; the gate must not meet an unformatted copy.
        stashed = await stashUncommittedArchive(repoPath, deps, leftOut);
      }
    }
    // The set-aside runs without a Deno formatter too: the gate's markdownlint
    // and cspell also judge the working-tree copy (Issue #5393).
    if (!hasDenoFormatter) {
      deps.logger.info(noFormatterMessage);
      return;
    }
    const cleanFiles = archiveFiles.filter((path) =>
      stashed || !dirtyPaths.has(path)
    );
    if (cleanFiles.length === 0) return;

    const skipped = new Set<string>();
    for (const path of cleanFiles) {
      const lower = path.toLowerCase();
      const isMarkdown = lower.endsWith(".md") || lower.endsWith(".markdown");
      const isJson = lower.endsWith(".json") || lower.endsWith(".jsonc");
      if (!isMarkdown && !isJson) continue;
      const absolute = `${repoPath}/${path}`;
      try {
        // `listPushedFiles` has already dropped symlinks and paths that
        // resolve outside the checkout; the cap keeps a huge file out of memory.
        const info = await Deno.lstat(absolute);
        if (info.size > MAX_ARCHIVE_REWRITE_BYTES) {
          skipped.add(path);
          deps.logger.warn(
            `repo formatters: skipped ${path}: larger than ${MAX_ARCHIVE_REWRITE_BYTES} bytes`,
          );
          continue;
        }
        const current = await Deno.readTextFile(absolute);
        const rewritten = isMarkdown
          ? isolateLinkageLines(current)
          : canonicalArchiveJson(current);
        if (rewritten !== undefined && rewritten !== current) {
          await Deno.writeTextFile(absolute, rewritten);
        }
      } catch (error: unknown) {
        deps.logger.warn(
          `repo formatters: could not rewrite ${path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const formatPaths = cleanFiles.filter((path) => !skipped.has(path));
    // `deno fmt` with no paths formats the whole repository: never run it empty.
    if (formatPaths.length === 0) return;

    const { exitCode, output } = await deps.runCommand(
      [
        "deno",
        "fmt",
        "--permit-no-files",
        ...formatPaths.map((path) => path.startsWith("-") ? `./${path}` : path),
      ],
      { stdin: "null", cwd: repoPath },
    );
    const diff = await deps.runGitCommand(
      [
        "diff",
        "--name-only",
        "-z",
        "--",
        ...formatPaths.map((path) => `:(literal)${path}`),
      ],
      { cwd: repoPath },
    );
    const diffError = gitStepError("diff --name-only", diff);
    const changedCount = diff.ok && diff.value.code === 0
      ? diff.value.stdout.split("\0").filter((name) =>
        formatPaths.includes(name)
      ).length
      : undefined;
    const countText = changedCount === undefined
      ? "could not count changed files"
      : `${changedCount} files changed`;
    if (exitCode === 0) {
      deps.logger.info(
        `Formatter deno fmt on worker-owned archive: exit ${exitCode}, ${countText}`,
      );
    } else {
      deps.logger.warn(
        `Formatter deno fmt on worker-owned archive: exit ${exitCode}, ${countText} — ${
          redactedHeadTail(output, 500, 500)
        }`,
      );
    }
    if (diffError !== undefined) {
      deps.logger.warn(`repo formatters: ${diffError}`);
    }
    if (changedCount === 0) return;

    const gitError = await commitTrackedPaths(
      repoPath,
      deps,
      formatPaths,
      options.issueNumber,
    );
    if (gitError !== undefined) {
      deps.logger.warn(`repo formatters: ${gitError}`);
      return;
    }
    deps.logger.info(
      "repo formatters: committed worker-owned archive formatting",
    );
  } catch (error: unknown) {
    deps.logger.warn(
      `repo formatters: worker-owned archive skipped: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * `changed` without the worker-owned archive files that hold uncommitted
 * changes (Issue #5328).
 *
 * The formatters' commit stages whole files, so an archive file with an edit
 * nobody committed would be published under the formatter's message. A failed
 * check leaves every archive file out: it cannot be told apart, and
 * {@link formatWorkerOwnedArchive} still handles them.
 */
async function withoutUncommittedArchive(
  repoPath: string,
  changed: readonly string[],
  deps: RepoFormatterDeps,
): Promise<string[]> {
  const archiveFiles = changed.filter(isWorkerOwnedArchiveFile);
  if (archiveFiles.length === 0) return [...changed];
  const dirty = await uncommittedArchivePaths(repoPath, deps, archiveFiles);
  if (!dirty.ok) {
    deps.logger.warn(
      `repo formatters: worker-owned archive left out of the formatters: ${dirty.error.message}`,
    );
    return changed.filter((path) => !isWorkerOwnedArchiveFile(path));
  }
  const leftOut = archiveFiles.filter((path) => dirty.value.has(path));
  if (leftOut.length > 0) {
    deps.logger.warn(
      `repo formatters: left ${
        leftOut.join(", ")
      } out of the formatters: uncommitted changes stay uncommitted (Issue #5328)`,
    );
  }
  return changed.filter((path) => !dirty.value.has(path));
}

/**
 * `changed` without the paths git no longer tracks (Issue #5410).
 *
 * A file removed from the index with `git rm --cached` but still on disk is in
 * the branch's file list. `git add -u` cannot stage it and it is not in the
 * push, so the formatters leave it alone and say so in the log.
 */
function withoutUntracked(
  changed: readonly string[],
  tracked: ReadonlySet<string>,
  deps: RepoFormatterDeps,
): string[] {
  const dropped = changed.filter((path) => !tracked.has(path));
  if (dropped.length > 0) {
    deps.logger.info(
      `repo formatters: left ${
        dropped.join(", ")
      } out of the formatters: no longer tracked by git (Issue #5410)`,
    );
  }
  return changed.filter((path) => tracked.has(path));
}

/**
 * Run the repository's formatters over `changed` and commit the result.
 *
 * Only the files a changed-file check (`planChangedFileChecks`) would flag
 * are formatted — see `planFormatterFixes`: never Markdown, never an
 * untouched code file under `deno fmt`, and `cargo fmt --all` only for a
 * cargo root whose `.rs` files changed. Only those paths are staged (`git add
 * -u -- <paths>`, then `commit -- <paths>`), so an unrelated edit elsewhere in
 * the tree, or a file staged outside the formatted paths, stays out of the
 * commit. An uncommitted edit already in a formatted code file does go in with
 * it: the quality-gate loop leaves the fix agent's code edits uncommitted for
 * `./quality.sh` to judge, so formatting and committing them puts on the branch
 * the same code the gate checks. An archive summary describes the branch, so
 * a worker-owned archive file (Markdown or JSON under `docs/archive/pr-summaries/`
 * or `docs/archive/handover/`) with uncommitted changes is dropped from
 * `changed` first: not formatted and not committed here, whatever Deno config
 * covers it (see {@link formatWorkerOwnedArchive}). A gate that judges the
 * working tree still sees that edit unless the caller asks for it to be set
 * aside (the completion phase does). A changed path git no longer tracks is
 * dropped from `changed` as well, since `git add -u` cannot stage it (Issue
 * #5410).
 * Never throws: any unexpected failure is logged and reported via `gitError`
 * instead, and a formatter that fails is logged and recorded in `failures` —
 * the caller's own check still runs and reports what was left unfixed.
 *
 * @param changed - Repo-relative paths the run changed (as `git log
 *   --name-only` prints them).
 * @param issueNumber - The run's issue, cited in the commit subject.
 */
export async function runRepoFormatters(
  repoPath: string,
  changed: readonly string[],
  deps: RepoFormatterDeps = createRepoFormatterDeps(),
  issueNumber?: number | null,
): Promise<RepoFormattersResult> {
  try {
    const lsFiles = await deps.runGitCommand(["ls-files", "-z"], {
      cwd: repoPath,
    });
    if (!lsFiles.ok || lsFiles.value.code !== 0) {
      const gitError = gitStepError("ls-files", lsFiles)!;
      deps.logger.warn(`repo formatters: ${gitError}`);
      return { runs: [], failures: [], committed: false, gitError };
    }
    const paths = lsFiles.value.stdout.split("\0").filter((p) => p.length > 0);

    const steps = planFormatterFixes(
      await withoutUncommittedArchive(
        repoPath,
        withoutUntracked(changed, new Set(paths), deps),
        deps,
      ),
      paths,
      await loadDenoScopes(repoPath, paths),
    );
    if (steps.length === 0) {
      return { runs: [], failures: [], committed: false };
    }

    const initialSnapshot = await snapshot(repoPath, deps);
    if (!initialSnapshot.ok) {
      const gitError = initialSnapshot.error.message;
      deps.logger.warn(`repo formatters: ${gitError}`);
      return { runs: [], failures: [], committed: false, gitError };
    }

    const runs: FormatterRun[] = [];
    const failures: FormatterRun[] = [];
    let before = initialSnapshot.value;

    for (const step of steps) {
      const { exitCode, output } = await deps.runCommand(step.cmd, {
        stdin: "null",
        cwd: resolveDir(repoPath, step.dir),
      });
      const after = await snapshot(repoPath, deps);
      const changed = after.ok ? after.value !== before : false;

      const run: FormatterRun = {
        tool: step.tool,
        dir: step.dir,
        exitCode,
        changed,
        ...(exitCode !== 0
          ? { excerpt: redactedHeadTail(output, 500, 500) }
          : {}),
      };
      runs.push(run);

      if (exitCode === 0) {
        deps.logger.info(
          `Formatter ${step.tool} in ${step.dir}: exit ${exitCode}, ${
            changed ? "files changed" : "no changes"
          }`,
        );
      } else {
        failures.push(run);
        deps.logger.warn(
          `Formatter ${step.tool} in ${step.dir}: exit ${exitCode}, ${
            changed ? "files changed" : "no changes"
          } — ${run.excerpt}`,
        );
      }

      // A snapshot that failed mid-loop must not be silently read as "no
      // change" — the tree's real state afterwards is unknown, so staging and
      // committing on a stale `before` risks folding an unrelated or missing
      // change into the formatters' commit. Fail loud instead.
      if (!after.ok) {
        const gitError = after.error.message;
        deps.logger.warn(`repo formatters: ${gitError}`);
        return { runs, failures, committed: false, gitError };
      }
      before = after.value;
    }

    if (before === initialSnapshot.value) {
      return { runs, failures, committed: false };
    }

    const gitError = await commitTrackedPaths(
      repoPath,
      deps,
      steps.flatMap((step) => step.paths),
      issueNumber,
    );
    if (gitError !== undefined) {
      deps.logger.warn(`repo formatters: ${gitError}`);
      return { runs, failures, committed: false, gitError };
    }

    deps.logger.info("repo formatters: committed formatter output");
    return { runs, failures, committed: true };
  } catch (error: unknown) {
    const gitError = error instanceof Error ? error.message : String(error);
    deps.logger.warn(`repo formatters: unexpected error: ${gitError}`);
    return { runs: [], failures: [], committed: false, gitError };
  }
}

/**
 * Run the formatters over every file the branch changed, then commit.
 *
 * The file list is the pre-push gate's own (`listPushedFiles`): every
 * commit ahead of `baseRef` (for a merge commit, only the paths the merge
 * itself changed, such as a conflict resolution), or — with no `baseRef` (the PR base
 * could not be resolved, or a PR round whose `commitAndPushPending` Step 1b
 * gate checks only these) — every commit on no remote-tracking ref, so the
 * formatters and
 * the gate that follows always agree on scope. Files a merge merely
 * brings in from the base are never reformatted. Never throws.
 *
 * @param issueNumber - The run's issue, cited in the commit subject.
 */
export async function formatBranchChanges(
  repoPath: string,
  baseRef: string | undefined,
  deps: RepoFormatterDeps = createRepoFormatterDeps(),
  issueNumber?: number | null,
): Promise<RepoFormattersResult> {
  try {
    const git: PrePushGit = async (args, cwd) => {
      const result = await deps.runGitCommand(args, { cwd });
      if (!result.ok) {
        return { code: 1, stdout: "", stderr: result.error.message };
      }
      return result.value;
    };
    const changed = await listPushedFiles(
      [{
        localRef: "HEAD",
        localSha: "HEAD",
        remoteRef: "HEAD",
        remoteSha: "0".repeat(40),
      }],
      repoPath,
      git,
      baseRef,
    );
    if (!changed.ok) {
      deps.logger.warn(`repo formatters: ${changed.error}`);
      return {
        runs: [],
        failures: [],
        committed: false,
        gitError: changed.error,
      };
    }
    if (changed.value.length === 0) {
      return { runs: [], failures: [], committed: false };
    }
    return await runRepoFormatters(
      repoPath,
      changed.value,
      deps,
      issueNumber,
    );
  } catch (error: unknown) {
    const gitError = error instanceof Error ? error.message : String(error);
    deps.logger.warn(`repo formatters: unexpected error: ${gitError}`);
    return { runs: [], failures: [], committed: false, gitError };
  }
}

/**
 * The issue run's call site: format the branch's changes before a gate runs.
 *
 * Never throws and returns nothing the caller must act on — a formatter that
 * is missing, fails or throws is logged here, and the gate that follows still
 * runs and reports whatever is left unfixed. After the repository formatters,
 * the worker's own archive Markdown and JSON are formatted the same way
 * (Issue #4129). `options.setAsideUncommittedArchive` is for a caller whose
 * gate judges the working tree but whose push carries commits only: an archive
 * file with uncommitted edits is then stashed rather than left in place, with
 * or without a Deno config, and its committed copy is formatted and committed
 * like any other archive file (when a Deno config exists).
 * Both formatter commits cite `options.issueNumber` in their subject when it is
 * known (Issue #5759); it is required so no caller drops it silently.
 */
export async function formatBeforeGate(
  deps: {
    git: { formatBranchChanges: typeof formatBranchChanges };
    logger: Logger;
    /** Defaults to the production formatter runner, logging on `deps.logger`. */
    formatterDeps?: RepoFormatterDeps;
  },
  repoPath: string,
  baseRef: string | undefined,
  options: {
    issueNumber: number | null;
    setAsideUncommittedArchive?: boolean;
  },
): Promise<void> {
  try {
    const result = await deps.git.formatBranchChanges(
      repoPath,
      baseRef,
      undefined,
      options.issueNumber,
    );
    if (result.committed) {
      deps.logger.info(
        `Formatted the branch's changed files before the gate ` +
          `(${formatterCommitSubject(options.issueNumber)})`,
      );
    }
  } catch (error: unknown) {
    deps.logger.warn(
      `repo formatters: skipped before the gate: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const formatterDeps = deps.formatterDeps ?? {
    ...createRepoFormatterDeps(),
    logger: deps.logger,
  };
  await formatWorkerOwnedArchive(repoPath, baseRef, formatterDeps, {
    issueNumber: options.issueNumber,
    setAsideUncommitted: options.setAsideUncommittedArchive,
  });
}
