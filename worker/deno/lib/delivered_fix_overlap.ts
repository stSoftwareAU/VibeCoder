/**
 * Delivered-fix overlap pre-filter (Issue #5691).
 *
 * Decides cheaply, from the GitHub compare API alone (no clone), whether the
 * base branch delivered changes since a PR branch's merge base that overlap
 * the PR's own changes. The branch-update loop uses it to route only affected
 * PRs through the local, delivered-fix-guarded merge path. It is a pre-filter,
 * not a verdict: the delivered-fix guard itself decides whether a merge
 * regresses a fix.
 */
import { isExcludedPath } from "./delivered_fix_guard.ts";
import { assertSafeGitRef } from "./git_ref_args.ts";

/** Result of the overlap pre-filter. */
export type DeliveredFixOverlap =
  /** Branch paths that overlap a delivered change, sorted and deduplicated. */
  | { status: "overlap"; files: string[] }
  /** No overlap between the delivered and branch changes. */
  | { status: "independent" }
  /** The overlap could not be decided. */
  | { status: "unknown"; detail: string };

/** GitHub's compare API returns at most 300 files. */
export const COMPARE_FILE_LIMIT = 300;

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const TEST_MARKER = /[._-](test|spec)$/i;
const MIN_STEM_LENGTH = 4;
const COMMON_STEMS = new Set([
  "index",
  "main",
  "mod",
  "lib",
  "types",
  "utils",
  "README",
]);
const DETAIL_LIMIT = 200;
/**
 * jq filter for the compare API: the changed filenames, or the string
 * `"missing files"` when the response has no `files` array, so a response
 * without the key fails loud instead of reading as "no files changed".
 */
const COMPARE_FILES_JQ =
  'if (.files|type) == "array" then [.files[].filename] else "missing files" end';

/**
 * The module stem of a path: its basename without the last extension and
 * without one trailing test marker (`_test`, `.test`, `-test`, `_spec`,
 * `.spec`, `-spec`, matched case-insensitively). Returns undefined when the
 * stem is too short (under 4 characters) or too common to identify a module.
 */
function moduleStem(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const withoutExt = dot > 0 ? name.slice(0, dot) : name;
  const stem = withoutExt.replace(TEST_MARKER, "");
  if (stem.length < MIN_STEM_LENGTH || COMMON_STEMS.has(stem)) {
    return undefined;
  }
  return stem;
}

/**
 * Pure decision on "dependency/test overlap" — the cheap pre-filter, not a
 * verdict.
 *
 * Delivered paths the delivered-fix guard excludes (prose, lockfiles, `docs/`)
 * are dropped first. A branch file overlaps when its path equals a delivered
 * path, or when both share a module stem (see {@link moduleStem}): the
 * basename without its last extension and one trailing test marker, compared
 * case-sensitively. Stems shorter than 4 characters and the common stems
 * `index`, `main`, `mod`, `lib`, `types`, `utils` and `README` never match by
 * stem, only by exact path.
 *
 * Overlap is reported regardless of completeness. With no overlap, an
 * incomplete list (`complete` false: a list may have been truncated at the
 * compare API's 300-file limit) yields `unknown`; otherwise `independent`.
 */
export function classifyDeliveredFixOverlap(input: {
  deliveredFiles: readonly string[];
  branchFiles: readonly string[];
  complete: boolean;
}): DeliveredFixOverlap {
  const delivered = [
    ...new Set(input.deliveredFiles.filter((path) => !isExcludedPath(path))),
  ];
  const deliveredPaths = new Set(delivered);
  const deliveredStems = new Set(
    delivered.map(moduleStem).filter((stem) => stem !== undefined),
  );
  const overlapping = new Set(
    input.branchFiles.filter((path) => {
      if (deliveredPaths.has(path)) return true;
      const stem = moduleStem(path);
      return stem !== undefined && deliveredStems.has(stem);
    }),
  );
  if (overlapping.size > 0) {
    return { status: "overlap", files: [...overlapping].sort() };
  }
  if (!input.complete) {
    return {
      status: "unknown",
      detail: `compare file list may be truncated at GitHub's ` +
        `${COMPARE_FILE_LIMIT}-file limit; no overlap found in what was listed`,
    };
  }
  return { status: "independent" };
}

/**
 * The reason a PR cannot take a server-side refresh, or undefined when it is
 * independent of the base's delivered fixes. One owner of this text for every
 * lane that holds a refresh on it.
 */
export function describeDeliveredFixOverlap(
  overlap: DeliveredFixOverlap,
): string | undefined {
  if (overlap.status === "independent") return undefined;
  if (overlap.status === "overlap") {
    const shown = overlap.files.slice(0, 5).join(", ");
    const extra = overlap.files.length > 5
      ? ` and ${overlap.files.length - 5} more`
      : "";
    return `overlaps a fix the base delivered (${shown}${extra})`;
  }
  return `could not be checked against delivered fixes (${overlap.detail})`;
}

function firstLine(message: string): string {
  return (message.split("\n")[0] ?? "").slice(0, DETAIL_LIMIT);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CompareResult = { files: string[] } | { detail: string };

async function compareFiles(
  repo: string,
  from: string,
  to: string,
  gh: (args: string[]) => Promise<string>,
): Promise<CompareResult> {
  const range = `${from}...${to}`;
  let output: string;
  try {
    output = await gh([
      "api",
      `repos/${repo}/compare/${range}`,
      "--jq",
      COMPARE_FILES_JQ,
    ]);
  } catch (error) {
    return {
      detail: `compare ${range} failed: ${firstLine(messageOf(error))}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    return {
      detail: `compare ${range} returned invalid JSON: ${
        firstLine(messageOf(error))
      }`,
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      detail: `compare ${range} response has no files array: ${
        firstLine(output)
      }`,
    };
  }
  if (!parsed.every((item) => typeof item === "string")) {
    return {
      detail: `compare ${range} did not return a JSON array of strings: ${
        firstLine(output)
      }`,
    };
  }
  return { files: parsed };
}

/** Why the compare cannot run for these refs, or undefined when it can. */
function unusableTarget(
  repo: string,
  baseBranch: string,
  headBranch: string,
): string | undefined {
  if (!REPO_PATTERN.test(repo)) return `invalid repo '${repo}'`;
  try {
    assertSafeGitRef(baseBranch, "base branch");
    assertSafeGitRef(headBranch, "head branch");
  } catch (error) {
    return firstLine(messageOf(error));
  }
  return undefined;
}

/**
 * Fetch both sides of the comparison from the GitHub compare API and classify
 * them. `head...base` lists what the base delivered since the merge base;
 * `base...head` lists the branch's own changes. Never throws: invalid inputs
 * and API or parse failures return `unknown`.
 */
export async function fetchDeliveredFixOverlap(
  repo: string,
  baseBranch: string,
  headBranch: string,
  gh: (args: string[]) => Promise<string>,
): Promise<DeliveredFixOverlap> {
  const unusable = unusableTarget(repo, baseBranch, headBranch);
  if (unusable !== undefined) return { status: "unknown", detail: unusable };
  try {
    const delivered = await compareFiles(repo, headBranch, baseBranch, gh);
    if ("detail" in delivered) {
      return { status: "unknown", detail: delivered.detail };
    }
    const branch = await compareFiles(repo, baseBranch, headBranch, gh);
    if ("detail" in branch) return { status: "unknown", detail: branch.detail };
    return classifyDeliveredFixOverlap({
      deliveredFiles: delivered.files,
      branchFiles: branch.files,
      complete: delivered.files.length < COMPARE_FILE_LIMIT &&
        branch.files.length < COMPARE_FILE_LIMIT,
    });
  } catch (error) {
    return { status: "unknown", detail: firstLine(messageOf(error)) };
  }
}

/** What the base delivered since a branch's merge base, for a caller that has a clone. */
export type DeliveredFixChanges =
  /** Code or test paths the delivered-fix guard reads, sorted and deduplicated. */
  | { status: "delivered"; files: string[] }
  /** Nothing the delivered-fix guard reads: the guard cannot find a regression. */
  | { status: "none" }
  /** The delivered files could not be listed. */
  | { status: "unknown"; detail: string };

/**
 * Whether the base delivered any path the delivered-fix guard reads since the
 * branch's merge base, from one compare of `head...base`. Unlike
 * {@link fetchDeliveredFixOverlap} it never compares the branch's own files:
 * a file-name match cannot show a branch independent of a delivered fix, since
 * a consumer of a replaced value can sit in a file with a different name.
 * Only a caller that can then trial-merge the branch uses it. Never throws.
 */
export async function fetchDeliveredFixChanges(
  repo: string,
  baseBranch: string,
  headBranch: string,
  gh: (args: string[]) => Promise<string>,
): Promise<DeliveredFixChanges> {
  const unusable = unusableTarget(repo, baseBranch, headBranch);
  if (unusable !== undefined) return { status: "unknown", detail: unusable };
  try {
    const delivered = await compareFiles(repo, headBranch, baseBranch, gh);
    if ("detail" in delivered) {
      return { status: "unknown", detail: delivered.detail };
    }
    const files = [
      ...new Set(delivered.files.filter((path) => !isExcludedPath(path))),
    ].sort();
    if (files.length > 0) return { status: "delivered", files };
    if (delivered.files.length >= COMPARE_FILE_LIMIT) {
      return {
        status: "unknown",
        detail: `compare file list may be truncated at GitHub's ` +
          `${COMPARE_FILE_LIMIT}-file limit; no code or test path was listed`,
      };
    }
    return { status: "none" };
  } catch (error) {
    return { status: "unknown", detail: firstLine(messageOf(error)) };
  }
}
