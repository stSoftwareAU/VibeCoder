/**
 * The pre-push gate run over a babysitter repair's uncommitted tree (Issue #4930).
 *
 * The repair agent leaves its edits uncommitted in a clone whose `.git` is
 * mounted read-only, so nothing here may write to `.git`. The gate runs the
 * checks the host's push would otherwise skip: deno test, markdownlint,
 * `deno fmt --check` on the changed files, the ShellCheck policy, cargo-deny
 * and, when a Rust-relevant file changed, the repo CI's cargo clippy and
 * test-target compile (Issue #5169). The gate's git calls that would write
 * (`worktree add`, `worktree remove`, `worktree prune`) are emulated through the
 * `git` seam: the fork commit is checked out into a fresh repository under a
 * temp root that borrows the clone's objects (`objects/info/alternates`), so
 * the baseline is a real git checkout, and the working-tree paths are listed as
 * tracked, so new files are checked too. The Deno process writes only under
 * that temp root.
 *
 * The checks run inside the clone, so anything they leave there as an untracked
 * or modified path would be staged by the host's later `git add -A`. After the
 * gate returns, the working tree is read again and its paths are compared with
 * the set read before the checks: a change overrides a pass with a blocked
 * outcome, and a failed re-read is an infrastructure outcome.
 *
 * Once those checks pass, the gitleaks secret scan runs over the branch's
 * commit range and the repair's uncommitted files (Issue #5121, PR #5129
 * review). The repair does not go through `runQualityGate`, and its edits are
 * uncommitted, so this is the only scan before the host commits and pushes. A
 * finding is `blocked`; a missing scanner, unresolvable history or a scanner
 * fault is `infrastructure`, so no repair attempt is spent on it.
 *
 * Uses Australian English spelling (behaviour, neutralise, etc.)
 */

import { createHash } from "node:crypto";

import type { CiCargoScan } from "./ci_cargo_checks.ts";
import type { PreFlightRunner } from "./pre_flight_gate.ts";
import {
  defaultPrePushGit,
  PrePushGateInfrastructureError,
  type PrePushGit,
  runPrePushGate,
} from "./pre_push_gate.ts";
import { isBabysitterReady } from "./babysitter_ready.ts";
import { runGitleaksTreeCheck } from "./gitleaks_check.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { redactedHeadTail } from "./redacted_text.ts";

/** Written in front of a response whose READY line was withheld. */
export const BABYSITTER_GATE_BLOCKED_MARKER = "[BABYSITTER_GATE_BLOCKED]";

/** The headline of a withheld response, by the kind of outcome. */
const BLOCKED_HEADLINE = "pre-push checks failed";
const INFRASTRUCTURE_HEADLINE = "pre-push checks could not run";

/**
 * Whether a response was withheld because the gate could not run (a module
 * fetch or tool download outage), not because a check failed. The host raises
 * that as an infrastructure failure, so it spends no repair attempt.
 */
export function isGateInfrastructureResponse(response: string): boolean {
  return response.startsWith(
    `${BABYSITTER_GATE_BLOCKED_MARKER} ${INFRASTRUCTURE_HEADLINE}:`,
  );
}

/**
 * The gate's own reason for withholding READY, without the marker, so a stored
 * record keeps the cause (Issue #5700). The first {@link MESSAGE_CHARS}
 * characters are read: as long as the longest bounded message, so the whole
 * message, tail included, is kept; after a shorter message the start of the
 * agent's own text follows, within that bound. Anchored at the start of the
 * response only, never a substring match, so agent text that quotes the marker
 * does not qualify.
 */
export function gateBlockedReason(response: string): string | null {
  const prefix = `${BABYSITTER_GATE_BLOCKED_MARKER} ${BLOCKED_HEADLINE}: `;
  if (!response.startsWith(prefix)) return null;
  const reason = Array.from(response.slice(prefix.length));
  return `${BLOCKED_HEADLINE}: ${reason.slice(0, MESSAGE_CHARS).join("")}`;
}

/**
 * The agent's own text with the gate marker defused. Only the gate may write
 * the marker, as the host reads its headline to tell an outage from a verdict,
 * so agent text never reaches a response with it intact (Issue #4930).
 */
export function neutraliseGateMarker(text: string): string {
  return text.replaceAll(BABYSITTER_GATE_BLOCKED_MARKER, "gate blocked marker");
}

/** The READY line the host looks for; never allowed in a withheld message. */
const READY_LINE = "BABYSITTER_READY";

/**
 * The agent's split-out hand-off file (Issue #5896). The runner reads and
 * removes it, so the gate must not count it as one of the agent's edits.
 */
export const SPLIT_OUT_REQUESTS_FILE = ".babysitter-split-out.json";

/** The scratch files the agent may leave in the clone; they are not its edits. */
const SCRATCH_PATHS: ReadonlySet<string> = new Set([
  ".babysitter-response",
  ".babysitter-pr-body",
  SPLIT_OUT_REQUESTS_FILE,
]);

/** Longest message written to a response or a log. */
const MESSAGE_CHARS = 1500;

/**
 * The head keeps the BLOCK sentence and failed-test summary, the tail the end of
 * the check's output. With `redactedHeadTail`'s elision they add up to
 * {@link MESSAGE_CHARS}, so a bounded message is not cut again (Issue #5729).
 */
const MESSAGE_TAIL_CHARS = 600;
const MESSAGE_HEAD_CHARS = MESSAGE_CHARS - MESSAGE_TAIL_CHARS - "\n…\n".length;

/** The pseudo ref the gate is asked to check, as git's pre-push stdin names it. */
const TREE_REF = "refs/heads/babysitter-tree";

/** The pseudo ref naming the base commit an uncommitted merge brings in. */
const MERGE_REF = "refs/heads/babysitter-merge-head";

const SHA_PATTERN = /^[0-9a-f]{40,64}$/;

/** The status call read before and after the checks (Issue #4930). */
const STATUS_ARGS = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
];

/** Most changed paths named in a message that reports a changed tree. */
const CHANGED_PATHS_NAMED = 10;

/** What the gate found for the uncommitted tree. */
export type BabysitterTreeGateOutcome =
  | { kind: "clean" }
  | { kind: "passed"; checksRun: string[] }
  | { kind: "blocked"; message: string }
  | { kind: "infrastructure"; message: string };

/** The seams the gate touches, injected so tests need no real checks. */
export interface BabysitterTreeGateDeps {
  git?: PrePushGit;
  gate?: typeof runPrePushGate;
  /** Command runner and markdownlint lookup handed to the real gate. */
  runner?: PreFlightRunner;
  findMarkdownlint?: (repoRoot: string) => Promise<string | null>;
  /**
   * Reads the repo's CI cargo checks; defaults to `repoCiCargoChecks`, loaded
   * on demand so the workflow scanner stays out of this module's static graph
   * (Issue #5169).
   */
  findCiCargo?: (
    repoRoot: string,
    tracked: readonly string[],
  ) => Promise<CiCargoScan>;
  /** The secret scan; defaults to {@link runGitleaksTreeCheck} (Issue #5121). */
  gitleaks?: typeof runGitleaksTreeCheck;
  makeTempDir?: () => Promise<string>;
  removeTree?: (path: string) => Promise<void>;
  checkoutTree?: (
    dir: string,
    sha: string,
    dest: string,
  ) => Promise<{ code: number; stderr: string }>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Redacts, neutralises the READY text and the gate marker (a check's output can
 * quote either), and keeps the head and tail of a long message.
 */
function boundedMessage(text: string): string {
  const safe = neutraliseGateMarker(redactSecrets(text)).replaceAll(
    READY_LINE,
    "ready marker",
  );
  if (safe.length <= MESSAGE_CHARS) return safe;
  return redactedHeadTail(safe, MESSAGE_HEAD_CHARS, MESSAGE_TAIL_CHARS);
}

function infrastructure(message: string): BabysitterTreeGateOutcome {
  return { kind: "infrastructure", message: boundedMessage(message) };
}

async function defaultMakeTempDir(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "babysitter-tree-gate-" });
}

async function defaultRemoveTree(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/** A repository path `git rev-parse --git-path` printed, made absolute. */
function absoluteGitPath(dir: string, printed: string): string {
  const path = printed.trim();
  return path.startsWith("/") ? path : `${dir}/${path}`;
}

/**
 * Checks `sha` out into the empty directory `dest` as a real git checkout,
 * without writing to the clone's read-only `.git` (Issue #4930). `dest` gets
 * its own repository (`git init` with no template, so no hooks are copied)
 * whose `objects/info/alternates` names the clone's object directory, plus a
 * copy of the clone's `shallow` file when there is one, so a depth-1 clone's
 * history reads as it does in the clone. The commit is then checked out
 * detached with hooks off. A test that needs its checkout to be a git
 * repository (`git rev-parse`, `git ls-files`) therefore behaves as it does on
 * the base, so a failure only an archive extraction would cause can never pass
 * for a base-owned failure. A shared clone is not used: git refuses a local
 * clone of a shallow repository and fetches only its branches, so the base
 * commit, reachable only from a remote-tracking ref, would be missing.
 */
export async function defaultCheckoutTree(
  dir: string,
  sha: string,
  dest: string,
  git: PrePushGit = defaultPrePushGit,
): Promise<{ code: number; stderr: string }> {
  const objects = await git(["rev-parse", "--git-path", "objects"], dir);
  if (objects.code !== 0 || objects.stdout.trim() === "") {
    return {
      code: objects.code || 1,
      stderr: `cannot read the clone's object directory: ${objects.stderr}`,
    };
  }
  const shallow = await git(["rev-parse", "--git-path", "shallow"], dir);
  if (shallow.code !== 0 || shallow.stdout.trim() === "") {
    return {
      code: shallow.code || 1,
      stderr: `cannot read the clone's shallow file path: ${shallow.stderr}`,
    };
  }
  const init = await git(["init", "--quiet", "--template="], dest);
  if (init.code !== 0) return { code: init.code, stderr: init.stderr };
  try {
    await Deno.mkdir(`${dest}/.git/objects/info`, { recursive: true });
    await Deno.writeTextFile(
      `${dest}/.git/objects/info/alternates`,
      `${absoluteGitPath(dir, objects.stdout)}\n`,
    );
    try {
      await Deno.copyFile(
        absoluteGitPath(dir, shallow.stdout),
        `${dest}/.git/shallow`,
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  } catch (error) {
    return {
      code: 1,
      stderr: `cannot link ${dest} to the clone's objects: ${
        errorMessage(error)
      }`,
    };
  }
  const checkout = await git([
    "-c",
    "core.hooksPath=/dev/null",
    "checkout",
    "--quiet",
    "--detach",
    sha,
  ], dest);
  return { code: checkout.code, stderr: checkout.stderr };
}

/**
 * The paths `git status --porcelain=v1 -z` reports, without the scratch files.
 * `paths` holds every touched path; `added` holds the untracked or new ones;
 * `untracked` holds those git does not know at all.
 * A rename or copy record is `XY new\0orig`, so the next field is taken too.
 */
function parseStatus(
  output: string,
): {
  paths: string[];
  added: string[];
  untracked: Set<string>;
  states: Map<string, string>;
} {
  const states = new Map<string, string>();
  const paths = new Set<string>();
  const added = new Set<string>();
  const untracked = new Set<string>();
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record === "") continue;
    if (record.length < 4) {
      throw new Error(`malformed git status record: ${JSON.stringify(record)}`);
    }
    const xy = record.slice(0, 2);
    const path = record.slice(3);
    const fields = [{
      path,
      isNew: xy === "??" || /[ARC]/.test(xy),
      untracked: xy === "??",
    }];
    if (/[RC]/.test(xy)) {
      const original = records[++i];
      if (original === undefined || original === "") {
        throw new Error(`git status rename without an original path: ${path}`);
      }
      fields.push({ path: original, isNew: false, untracked: false });
    }
    for (const field of fields) {
      if (SCRATCH_PATHS.has(field.path)) continue;
      paths.add(field.path);
      states.set(
        field.path,
        `${xy}\0${path}\0${fields.length === 2 ? fields[1]!.path : ""}`,
      );
      if (field.isNew) added.add(field.path);
      if (field.untracked) untracked.add(field.path);
    }
  }
  return { paths: [...paths], added: [...added], untracked, states };
}

/** Whether `target` is a path strictly under `root` (no traversal). */
function isUnder(target: string, root: string): boolean {
  return target.startsWith(`${root}/`) && !target.split("/").includes("..");
}

/**
 * The {@link PrePushGit} the gate sees. Only the calls that would write to
 * `.git` (or read the common git directory they need) are intercepted; the
 * rest pass through to the real git.
 */
function gateGit(opts: {
  real: PrePushGit;
  root: string;
  paths: readonly string[];
  added: readonly string[];
  removeTree: (path: string) => Promise<void>;
  checkoutTree: NonNullable<BabysitterTreeGateDeps["checkoutTree"]>;
}): PrePushGit {
  const refused = (message: string) => ({
    code: 1,
    stdout: "",
    stderr: message,
  });
  return async (args, cwd) => {
    if (args[0] === "log" && args.includes("--name-only")) {
      return { code: 0, stdout: opts.paths.join("\0"), stderr: "" };
    }
    if (args[0] === "ls-files" && args.includes("-z")) {
      const listed = await opts.real(args, cwd);
      if (listed.code !== 0) return listed;
      const names = new Set(listed.stdout.split("\0").filter((p) => p !== ""));
      for (const path of opts.added) names.add(path);
      return { code: 0, stdout: [...names].join("\0") + "\0", stderr: "" };
    }
    if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
      return { code: 0, stdout: `${opts.root}\n`, stderr: "" };
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const target = args[3] ?? "";
      const sha = args[4] ?? "";
      if (!isUnder(target, opts.root)) {
        return refused(`refusing worktree outside ${opts.root}: ${target}`);
      }
      try {
        await Deno.mkdir(target, { recursive: true });
      } catch (error) {
        return refused(`cannot create ${target}: ${errorMessage(error)}`);
      }
      const checkedOut = await opts.checkoutTree(cwd, sha, target);
      return { code: checkedOut.code, stdout: "", stderr: checkedOut.stderr };
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      const target = args.at(-1) ?? "";
      if (!isUnder(target, opts.root)) {
        return refused(`refusing to remove outside ${opts.root}: ${target}`);
      }
      try {
        await opts.removeTree(target);
      } catch (error) {
        return refused(`cannot remove ${target}: ${errorMessage(error)}`);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "worktree" && args[1] === "prune") {
      return { code: 0, stdout: "", stderr: "" };
    }
    return await opts.real(args, cwd);
  };
}

/**
 * The commit an uncommitted `git merge --no-commit` is merging in, or
 * undefined when no merge is in progress. Any other failure is thrown, so an
 * unreadable merge state is never taken for no merge.
 */
async function readMergeHead(
  git: PrePushGit,
  dir: string,
): Promise<string | undefined> {
  const result = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], dir);
  const sha = result.stdout.trim();
  if (result.code === 0 && SHA_PATTERN.test(sha)) return sha;
  if (result.code === 1 && sha === "") return undefined;
  throw new Error(
    `git rev-parse MERGE_HEAD failed (exit ${result.code}): ${result.stderr.trim()}`,
  );
}

/**
 * The status paths the agent's repair owns while a merge is in progress: those
 * that are untracked or whose working-tree content differs from `mergeHead`.
 * A path the merge merely brought in is the base's, so it is neither checked
 * nor compared (the host's `checkBaseline` reads the merged tree the same way).
 */
async function pathsBeyondMerge(
  git: PrePushGit,
  dir: string,
  mergeHead: string,
  status: { paths: string[]; untracked: Set<string> },
): Promise<string[]> {
  const diff = await git(
    [
      "--no-optional-locks",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      mergeHead,
    ],
    dir,
  );
  if (diff.code !== 0) {
    throw new Error(
      `git diff against MERGE_HEAD failed (exit ${diff.code}): ${diff.stderr.trim()}`,
    );
  }
  const differing = new Set(diff.stdout.split("\0").filter((p) => p !== ""));
  return status.paths.filter((path) =>
    status.untracked.has(path) || differing.has(path)
  );
}

/**
 * Sorted, comma-separated list of the first {@link CHANGED_PATHS_NAMED} paths
 * the checks added or removed, with a count of any beyond them.
 */
function listChangedPaths(changed: readonly string[]): string {
  const named = changed.slice(0, CHANGED_PATHS_NAMED).join(", ");
  const rest = changed.length - CHANGED_PATHS_NAMED;
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

/**
 * A content snapshot of every dirty file the host could stage after the gate,
 * plus Git's index entries. Comparing only status *paths* is unsafe: a passing
 * check may overwrite an already-dirty file without changing its status.
 */
interface TreeSnapshot {
  states: Map<string, string>;
  content: Map<string, string>;
  index: string;
}

/**
 * A dirty path the gate cannot fingerprint safely (a file over the size cap, or
 * a path whose real location leaves the clone). That is a verdict on the tree,
 * not an outage, so it is `blocked`: the attempt is counted and the repair cap
 * and the human hand-off are reachable (Issue #4930).
 */
class TreeInspectionError extends Error {}

/** Largest dirty file the gate will hash; a bigger one blocks, naming it. */
export const MAX_FINGERPRINT_BYTES = 64 * 1024 * 1024;

const HASH_CHUNK_BYTES = 64 * 1024;

/** Whether `error` says a path, or a parent of it, is not there. */
function isMissingError(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory;
}

/** SHA-256 of a file, streamed, refusing a file that passes `limit` bytes. */
export async function hashFile(
  name: string,
  path: string,
  limit: number,
): Promise<string> {
  const hash = createHash("sha256");
  const file = await Deno.open(name, { read: true });
  try {
    const chunk = new Uint8Array(HASH_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const read = await file.read(chunk);
      if (read === null) break;
      total += read;
      if (total > limit) {
        throw new TreeInspectionError(
          `${path} is larger than the ${limit}-byte limit the gate can compare`,
        );
      }
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    file.close();
  }
  return hash.digest("hex");
}

/**
 * Fingerprint the bytes and type/mode of a path, not its mtime (which can change
 * without a content change). Preserve symlink targets without following them.
 * A deleted path is a legitimate part of a repair, and so is one that is now a
 * directory (a submodule or a nested repository) or sits under a file where a
 * directory was: each is recorded by its kind. A path whose parent leads out of
 * the clone, or a file over the size cap, is a {@link TreeInspectionError}, and
 * so is any other path the gate cannot read (a mode-000 file, a looping
 * symlink): each is a fact about the tree, so it is `blocked`, never a pass and
 * never an uncapped infrastructure retry.
 */
async function fingerprintPath(
  dir: string,
  realDir: string,
  path: string,
): Promise<string> {
  try {
    return await inspectPath(dir, realDir, path);
  } catch (error) {
    if (error instanceof TreeInspectionError) throw error;
    throw new TreeInspectionError(
      `cannot read ${path} to compare it: ${errorMessage(error)}`,
    );
  }
}

async function inspectPath(
  dir: string,
  realDir: string,
  path: string,
): Promise<string> {
  if (
    path.startsWith("/") ||
    path.split("/").some((component) => component === ".." || component === ".")
  ) {
    throw new Error(`unsafe git status path: ${path}`);
  }
  const trimmed = path.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  if (cut !== -1) {
    // lstat does not follow the final component but does follow a parent, so
    // a directory swapped for a symlink must not lead the read outside.
    let parent: string;
    try {
      parent = await Deno.realPath(`${dir}/${trimmed.slice(0, cut)}`);
    } catch (error) {
      if (isMissingError(error)) return "missing";
      throw error;
    }
    if (parent !== realDir && !parent.startsWith(`${realDir}/`)) {
      throw new TreeInspectionError(
        `${path} resolves outside the clone, so the gate cannot compare it`,
      );
    }
  }
  const name = `${dir}/${trimmed}`;
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(name);
  } catch (error) {
    if (isMissingError(error)) return "missing";
    throw error;
  }
  if (info.isSymlink) {
    return `symlink:${info.mode}:${await Deno.readLink(name)}`;
  }
  // A gitlink's commit is held by the index snapshot; a directory has no bytes.
  if (info.isDirectory) return "directory";
  if (!info.isFile) return `special:${info.mode}`;
  if (info.size > MAX_FINGERPRINT_BYTES) {
    throw new TreeInspectionError(
      `${path} is larger than the ${MAX_FINGERPRINT_BYTES}-byte limit the gate can compare`,
    );
  }
  return `file:${info.mode}:${await hashFile(
    name,
    path,
    MAX_FINGERPRINT_BYTES,
  )}`;
}

/** Capture both unstaged bytes and staged object IDs without writing to .git. */
async function snapshotTree(
  git: PrePushGit,
  dir: string,
  parsed: ReturnType<typeof parseStatus>,
): Promise<TreeSnapshot> {
  // Literal pathspecs prevent a filename containing Git glob syntax from
  // accidentally expanding to unrelated paths.
  const index = await git(
    [
      "ls-files",
      "--stage",
      "-z",
      "--",
      ...parsed.paths.map((p) => `:(literal)${p}`),
    ],
    dir,
  );
  if (index.code !== 0) {
    throw new Error(
      `git ls-files --stage failed (exit ${index.code}): ${index.stderr.trim()}`,
    );
  }
  const content = new Map<string, string>();
  const realDir = await Deno.realPath(dir);
  for (const path of parsed.paths) {
    content.set(path, await fingerprintPath(dir, realDir, path));
  }
  return { states: parsed.states, content, index: index.stdout };
}

/** The specific files that changed, including same-path edits or index changes. */
function changedSnapshotPaths(
  before: TreeSnapshot,
  after: TreeSnapshot,
): string[] {
  const paths = new Set([...before.content.keys(), ...after.content.keys()]);
  const changed = [...paths].filter((path) =>
    before.content.get(path) !== after.content.get(path) ||
    before.states.get(path) !== after.states.get(path)
  );
  // The status may stay the same even when a check replaces a staged blob.
  // If only the index changed, name the dirty files rather than silently pass.
  if (before.index !== after.index && changed.length === 0) {
    changed.push(...paths);
  }
  return changed.sort();
}

/**
 * Re-read both Git state and file contents after the gate returns. Any change
 * attributable to checks blocks a pass; snapshot failures are infrastructure.
 */
async function settleAfterChecks(
  git: PrePushGit,
  dir: string,
  before: TreeSnapshot,
  verdict: BabysitterTreeGateOutcome,
): Promise<BabysitterTreeGateOutcome> {
  const status = await git([...STATUS_ARGS], dir);
  if (status.code !== 0) {
    return infrastructure(
      `git status failed after the checks (exit ${status.code}): ${status.stderr.trim()}`,
    );
  }
  const after = await snapshotTree(git, dir, parseStatus(status.stdout));
  const changed = changedSnapshotPaths(before, after);
  if (changed.length === 0 || verdict.kind !== "passed") return verdict;
  return {
    kind: "blocked",
    message: boundedMessage(
      `the checks changed the working tree: ${listChangedPaths(changed)}`,
    ),
  };
}

/**
 * Runs the pre-push gate over the uncommitted tree at `dir`. A clean tree is
 * `clean` and the gate is not called. Any failure to read the tree, to make
 * the temp root, or to run the gate is `infrastructure`; a failed check is
 * `blocked`; only a gate that passed is `passed`. A passed gate is followed by
 * the gitleaks scan, whose finding is `blocked` and whose fault is
 * `infrastructure`. After the gate returns, the
 * tree is read again and compared with the set read before the checks: a
 * change the checks left behind turns a pass into `blocked`, and a failed
 * re-read is `infrastructure` (Issue #4930). The temp root is always removed.
 *
 * When a Rust-relevant file changed, the gate also runs the repo CI's cargo
 * clippy and test-target compile (Issue #5169): a failing one is `blocked`, and
 * one that cannot be reproduced here (toolchain, disk or network fault) is
 * `infrastructure`, as `runPrePushGate` reports it through
 * `PrePushGateInfrastructureError`. Cargo may write its target directory in the
 * clone: an ignored `target/` is not listed by the status read (it excludes
 * ignored files), while an unignored one turns a pass into `blocked` through the
 * settle step above.
 */
export async function runBabysitterTreeGate(
  dir: string,
  baseBranch: string | undefined,
  deps: BabysitterTreeGateDeps = {},
): Promise<BabysitterTreeGateOutcome> {
  const git = deps.git ?? defaultPrePushGit;
  const gate = deps.gate ?? runPrePushGate;
  const makeTempDir = deps.makeTempDir ?? defaultMakeTempDir;
  const removeTree = deps.removeTree ?? defaultRemoveTree;
  const gitleaks = deps.gitleaks ?? runGitleaksTreeCheck;
  const findCiCargo = deps.findCiCargo ??
    (async (repoRoot: string, tracked: readonly string[]) => {
      // Loaded on demand: a static import would put the YAML parser into this
      // module's graph.
      const { repoCiCargoChecks } = await import("./ci_cargo_checks.ts");
      return repoCiCargoChecks(repoRoot, tracked);
    });
  const checkoutTree = deps.checkoutTree ??
    ((dir: string, sha: string, dest: string) =>
      defaultCheckoutTree(dir, sha, dest, git));
  let root: string | undefined;

  const check = async (): Promise<BabysitterTreeGateOutcome> => {
    const status = await git([...STATUS_ARGS], dir);
    if (status.code !== 0) {
      return infrastructure(
        `git status failed (exit ${status.code}): ${status.stderr.trim()}`,
      );
    }
    const parsed = parseStatus(status.stdout);
    const { paths, added } = parsed;
    if (paths.length === 0) return { kind: "clean" };

    // An uncommitted merge of the PR's base lists every file it brings in. The
    // gate sees only what the repair changed on top of it, and compares at the
    // base commit the merge brings in, not the PR's old fork point.
    const mergeHead = await readMergeHead(git, dir);
    const gatePaths = mergeHead === undefined
      ? paths
      : await pathsBeyondMerge(git, dir, mergeHead, parsed);
    if (gatePaths.length === 0) return { kind: "clean" };

    const head = await git(["rev-parse", "HEAD"], dir);
    const sha = head.stdout.trim();
    if (head.code !== 0 || !SHA_PATTERN.test(sha)) {
      return infrastructure(
        `git rev-parse HEAD failed (exit ${head.code}): ${head.stderr.trim()}`,
      );
    }

    // Snapshot the agent's files and staged blobs before any check can mutate them.
    const before = await snapshotTree(git, dir, parsed);
    const tempRoot = await makeTempDir();
    root = tempRoot;
    const adapter = gateGit({
      real: git,
      root: tempRoot,
      paths: gatePaths,
      added,
      removeTree,
      checkoutTree,
    });
    const result = await gate({
      cwd: dir,
      stdin: `${TREE_REF} ${sha} ${TREE_REF} ${sha}\n` +
        (mergeHead === undefined
          ? ""
          : `${MERGE_REF} ${mergeHead} ${TREE_REF} ${sha}\n`),
      preFlightCommands: [],
      repairChecksWithCiCargo: true,
      findCiCargo,
      // No `compareRef` or `baseRef`: the base comparison fetches into the clone
      // and makes a worktree outside the temp root, and both fail here (`.git`
      // is read-only). CI runs on the PR's own tree, so a failing CI cargo check
      // fails CI whatever the base does.
      git: adapter,
      ...(deps.runner ? { runner: deps.runner } : {}),
      ...(deps.findMarkdownlint
        ? { findMarkdownlint: deps.findMarkdownlint }
        : {}),
      ...(baseBranch ? { baselineBranch: baseBranch } : {}),
      // The gate runs `runGitleaksTreeCheck` itself, over the range and the uncommitted files.
      secretScan: "off",
    });
    let verdict: BabysitterTreeGateOutcome;
    if (result.ok) {
      verdict = { kind: "passed", checksRun: result.value.checksRun };
      // The scan runs only on a tree the other checks passed, and reads
      // without writing to `.git` or the tree, so the snapshot below still holds.
      const secrets = await gitleaks(dir, baseBranch, gatePaths);
      if (secrets.kind === "passed") {
        verdict.checksRun = [...verdict.checksRun, "gitleaks"];
      } else if (secrets.kind === "blocked") {
        verdict = { kind: "blocked", message: boundedMessage(secrets.message) };
      } else {
        verdict = infrastructure(secrets.message);
      }
    } else if (result.error instanceof PrePushGateInfrastructureError) {
      verdict = infrastructure(result.error.message);
    } else {
      verdict = {
        kind: "blocked",
        message: boundedMessage(result.error.message),
      };
    }
    return await settleAfterChecks(git, dir, before, verdict);
  };

  let outcome: BabysitterTreeGateOutcome;
  try {
    outcome = await check();
  } catch (error) {
    outcome = error instanceof TreeInspectionError
      ? { kind: "blocked", message: boundedMessage(error.message) }
      : infrastructure(errorMessage(error));
  }
  if (root !== undefined) {
    try {
      await removeTree(root);
    } catch (error) {
      // A leftover temp root is not a verdict on the tree, but a pass that
      // cannot clean up after itself is reported as a failure, never silently.
      if (outcome.kind === "passed") {
        outcome = infrastructure(
          `could not remove the temp root ${root}: ${errorMessage(error)}`,
        );
      }
    }
  }
  return outcome;
}

/**
 * Removes a trailing READY line, repeatedly, until the text no longer satisfies
 * {@link isBabysitterReady}. Text without READY is returned unchanged.
 */
function withoutReadyLines(output: string): string {
  let text = output;
  while (text !== "" && isBabysitterReady(text)) {
    const trimmed = text.trimEnd();
    const cut = trimmed.lastIndexOf("\n");
    text = cut === -1 ? "" : trimmed.slice(0, cut);
  }
  return text;
}

/**
 * The response written when the gate blocked or could not run: a marker line
 * with the cause, then the agent's output with its READY line removed. The
 * result never satisfies {@link isBabysitterReady}, so the host refuses to push.
 */
export function withholdReady(
  output: string,
  outcome: Extract<
    BabysitterTreeGateOutcome,
    { kind: "blocked" | "infrastructure" }
  >,
): string {
  const headline = outcome.kind === "blocked"
    ? BLOCKED_HEADLINE
    : INFRASTRUCTURE_HEADLINE;
  return `${BABYSITTER_GATE_BLOCKED_MARKER} ${headline}: ${
    boundedMessage(outcome.message)
  }\n\n${neutraliseGateMarker(withoutReadyLines(output))}`;
}
