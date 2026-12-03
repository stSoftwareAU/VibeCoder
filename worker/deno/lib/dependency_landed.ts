/**
 * Release a cross-milestone-held dependant once its dependency's code has
 * actually landed on the default branch (Issue #2834).
 *
 * `issue_finder_common.ts`'s cross-milestone hold (Issue #2173) keeps a
 * dependant blocked while its closed dependency sits in a different,
 * still-open milestone, because that milestone's merge to the default
 * branch has not happened yet. But the dependency's own code can land
 * early — via its closing PR merging straight to the default branch, or via
 * a partial rollup of the milestone (Issue #2830) — well before the whole
 * milestone closes. This module answers "has the dependency's code already
 * reached the default branch?" so the hold can be released the moment it
 * has, rather than waiting for the entire milestone.
 *
 * Landed is decided by ancestry, never by state alone: the dependency's
 * closing PR's merge commit must be an ancestor of the default branch, or —
 * because a partial rollup may be squash-merged, so the original commit is
 * never itself an ancestor of the default branch — an ancestor of a merged
 * partial-rollup head, checked with the GitHub compare API.
 *
 * A dependency delivered into its milestone branch has no closing reference:
 * GitHub records none for a PR merged into `milestone/<slug>`. So when a closed
 * issue has no merged closing PR and belongs to a milestone, its merge commits
 * are read from the merged PRs into that milestone branch whose head is
 * `issue-<N>-…` (the first page of closed PRs only). A closed-unmerged PR still
 * carries a test-merge commit, so only a PR with a `merged_at` counts. The
 * ancestry checks then run exactly as for a closing PR.
 *
 * Fails safe throughout: any lookup failure reports "not landed" (`false`)
 * rather than releasing the hold against unmerged work, and every failure
 * is logged rather than swallowed.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { createMilestoneBranchName } from "./git_branch.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import { isValidBranchName } from "./repo_rulesets.ts";
import { isValidRepoSlug } from "./repo_slug.ts";
import {
  type GhCommandFn,
  listMergedPartialRollupHeads,
  listMergedPartialRollupRevisions,
  type PartialRollupLookupOptions,
} from "./milestone_partial_rollup.ts";

export type { GhCommandFn };

/** Answers "has issue `issueNumber`'s dependency code landed?" for one repo. */
export type DependencyLandedLookup = (
  issueNumber: number,
) => Promise<boolean>;

/** Inputs for {@link createDependencyLandedLookup}. */
export interface DependencyLandedOptions {
  /** Sink for fail-safe diagnostics; default: `console.warn`. */
  log?: (message: string) => void;
  /** Passed through to `listMergedPartialRollupHeads` (fleet author check). */
  rollupLookup?: PartialRollupLookupOptions;
  /** Require a successful production deployment of the delivered revision. */
  requireDeployment?: boolean;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;

/** GraphQL query reading the issue's milestone and closing PR merge commits. */
const LANDED_QUERY =
  `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){milestone{title} closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{merged mergeCommit{oid}}}}}}`;

interface GraphQLLandedResponse {
  data?: {
    repository?: {
      issue?: {
        milestone?: { title?: string | null } | null;
        closedByPullRequestsReferences?: {
          nodes?: Array<
            { merged?: boolean; mergeCommit?: { oid?: string | null } | null }
          >;
        };
      };
    };
  };
}

/** One row of the REST `repos/<repo>/pulls` listing, as far as it is read. */
interface MilestonePull {
  head?: { ref?: string } | null;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Merge commits of the merged PRs into `milestone/<slug>` that belong to
 * `issueNumber` (Issue #5725). GitHub records no closing reference for these,
 * so the milestone branch's own pulls listing is the only record.
 */
async function mergedMilestoneBranchShas(
  repo: string,
  issueNumber: number,
  milestoneTitle: string,
  ghFn: GhCommandFn,
): Promise<string[]> {
  const branch = createMilestoneBranchName(milestoneTitle);
  if (!isValidBranchName(branch)) {
    throw new Error(`milestone branch "${branch}" failed the allowlist`);
  }
  // SIMPLE-ON-PURPOSE: first page of 100 closed PRs only — upgrade when a milestone branch exceeds 100 closed PRs.
  const raw = await ghFn([
    "api",
    `repos/${repo}/pulls?state=closed&base=${
      encodeURIComponent(branch)
    }&per_page=100`,
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`repos/${repo} pulls for "${branch}" were not an array`);
  }
  return (parsed as Array<MilestonePull | null>)
    .filter((pull) =>
      typeof pull?.merged_at === "string" &&
      issueNumberFromBranch(pull.head?.ref ?? "") === issueNumber
    )
    .map((pull) => pull?.merge_commit_sha)
    .filter((sha): sha is string =>
      typeof sha === "string" && SHA_PATTERN.test(sha)
    );
}

/** True when `sha` is already an ancestor of `target` (landed relative to it). */
export async function isAncestorOf(
  repo: string,
  target: string,
  sha: string,
  ghFn: GhCommandFn,
): Promise<boolean> {
  const status = (await ghFn([
    "api",
    `repos/${repo}/compare/${target}...${sha}`,
    "--jq",
    ".status",
  ])).trim();
  return status === "behind" || status === "identical";
}

/**
 * Read the latest production deployment and its latest status. A pending,
 * failed, inactive, or unreadable deployment is not evidence of delivery.
 * The deployed commit must also belong to the trusted default branch.
 */
async function productionRevision(
  repo: string,
  branch: string,
  ghFn: GhCommandFn,
): Promise<string | undefined> {
  const deployments = JSON.parse(
    await ghFn([
      "api",
      `repos/${repo}/deployments?environment=production&per_page=1`,
    ]),
  ) as {
    id?: number;
    sha?: string;
    environment?: string;
    production_environment?: boolean;
  }[];
  if (!Array.isArray(deployments)) return undefined;
  const deployment = deployments[0];
  if (
    deployment?.production_environment !== true ||
    deployment.environment !== "production" ||
    !Number.isSafeInteger(deployment.id) || deployment.id! <= 0 ||
    typeof deployment.sha !== "string" || !SHA_PATTERN.test(deployment.sha)
  ) return undefined;
  const statuses = JSON.parse(
    await ghFn([
      "api",
      `repos/${repo}/deployments/${deployment.id}/statuses?per_page=1`,
    ]),
  ) as { state?: string }[];
  if (!Array.isArray(statuses) || statuses[0]?.state !== "success") {
    return undefined;
  }
  return await isAncestorOf(repo, branch, deployment.sha, ghFn)
    ? deployment.sha
    : undefined;
}

/** Final milestone rollup revisions, including squash merges. */
async function mergedFinalRollupRevisions(
  repo: string,
  branch: string,
  milestone: string,
  ghFn: GhCommandFn,
): Promise<{ head: string; merge: string }[]> {
  const milestoneBranch = createMilestoneBranchName(milestone);
  if (!isValidBranchName(milestoneBranch)) return [];
  const owner = repo.split("/")[0]!;
  const pulls = JSON.parse(
    await ghFn([
      "api",
      `repos/${repo}/pulls?state=closed&base=${
        encodeURIComponent(branch)
      }&head=${encodeURIComponent(owner + ":" + milestoneBranch)}&per_page=100`,
    ]),
  ) as {
    head?: { sha?: string };
    merged_at?: string;
    merge_commit_sha?: string;
  }[];
  if (!Array.isArray(pulls)) return [];
  return pulls.flatMap((pull) => {
    const head = pull.head?.sha;
    const merge = pull.merge_commit_sha;
    return typeof pull.merged_at === "string" &&
        typeof head === "string" && SHA_PATTERN.test(head) &&
        typeof merge === "string" && SHA_PATTERN.test(merge)
      ? [{ head, merge }]
      : [];
  });
}

/**
 * Build the lazy per-issue dependency-landed lookup behind the cross-milestone
 * hold (Issue #2834).
 *
 * @param repo - Repository in "owner/repo" format.
 * @param defaultBranch - The repo's default branch; when omitted, resolved
 *   lazily on first use and memoised for the lookup's lifetime.
 * @param ghFn - Function to run gh CLI commands.
 * @param options - Diagnostics sink and rollup fleet-author options.
 * @returns A memoised predicate answering "has this issue's dependency landed?"
 */
export function createDependencyLandedLookup(
  repo: string,
  defaultBranch: string | undefined,
  ghFn: GhCommandFn,
  options: DependencyLandedOptions = {},
): DependencyLandedLookup {
  const log = options.log ?? console.warn;
  const memo = new Map<number, Promise<boolean>>();
  let branchPromise: Promise<string> | undefined;
  let deploymentPromise: Promise<string | undefined> | undefined;

  async function resolveDefaultBranch(): Promise<string> {
    if (defaultBranch !== undefined) return defaultBranch;
    if (!branchPromise) {
      branchPromise = (async () => {
        const raw = await ghFn([
          "api",
          `repos/${repo}`,
          "--jq",
          ".default_branch",
        ]);
        const trimmed = raw.trim();
        if (!trimmed) {
          throw new Error(`repos/${repo} returned no default_branch`);
        }
        return trimmed;
      })();
    }
    return await branchPromise;
  }

  async function compute(issueNumber: number): Promise<boolean> {
    try {
      const branch = await resolveDefaultBranch();
      if (!isValidBranchName(branch)) {
        throw new Error(`default branch "${branch}" failed the allowlist`);
      }

      // Cache deployment evidence only for this scan, just like the branch.
      const target = options.requireDeployment
        ? await (deploymentPromise ??= productionRevision(repo, branch, ghFn))
        : branch;
      if (target === undefined) return false;

      const slash = repo.indexOf("/");
      const owner = repo.substring(0, slash);
      const name = repo.substring(slash + 1);
      const raw = await ghFn([
        "api",
        "graphql",
        "-f",
        `query=${LANDED_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${issueNumber}`,
      ]);
      const parsed = JSON.parse(raw) as GraphQLLandedResponse;
      const issue = parsed.data?.repository?.issue;

      let mergedShas = (issue?.closedByPullRequestsReferences?.nodes ?? [])
        .filter((node) => node.merged === true)
        .map((node) => node.mergeCommit?.oid)
        .filter((oid): oid is string =>
          typeof oid === "string" && SHA_PATTERN.test(oid)
        );

      const milestoneTitle = issue?.milestone?.title;
      if (mergedShas.length === 0 && milestoneTitle) {
        mergedShas = await mergedMilestoneBranchShas(
          repo,
          issueNumber,
          milestoneTitle,
          ghFn,
        );
      }

      if (mergedShas.length === 0) {
        throw new Error(
          "no merged closing PR or merged milestone-branch PR with a merge commit",
        );
      }

      for (const sha of mergedShas) {
        if (await isAncestorOf(repo, target, sha, ghFn)) {
          return true;
        }
      }

      if (milestoneTitle && options.requireDeployment) {
        const rollups = [
          ...await listMergedPartialRollupRevisions(
            repo,
            milestoneTitle,
            ghFn,
            options.rollupLookup ?? {},
          ),
          ...await mergedFinalRollupRevisions(
            repo,
            branch,
            milestoneTitle,
            ghFn,
          ),
        ];
        for (const rollup of rollups) {
          if (!(await isAncestorOf(repo, target, rollup.merge, ghFn))) {
            continue;
          }
          for (const sha of mergedShas) {
            if (await isAncestorOf(repo, rollup.head, sha, ghFn)) return true;
          }
        }
      } else if (milestoneTitle) {
        const heads = await listMergedPartialRollupHeads(
          repo,
          milestoneTitle,
          ghFn,
          options.rollupLookup ?? {},
        );
        for (const head of heads) {
          if (!SHA_PATTERN.test(head)) continue;
          for (const sha of mergedShas) {
            if (await isAncestorOf(repo, head, sha, ghFn)) {
              return true;
            }
          }
        }
      }

      return false;
    } catch (err) {
      log(
        `dependency_landed: ${repo}#${issueNumber} not treated as landed — ${
          errorText(err)
        }`,
      );
      return false;
    }
  }

  return (issueNumber: number): Promise<boolean> => {
    if (
      !isValidRepoSlug(repo) || !Number.isInteger(issueNumber) ||
      issueNumber <= 0
    ) {
      log(
        `dependency_landed: ${repo}#${issueNumber} rejected — invalid repo ` +
          "or issue number",
      );
      return Promise.resolve(false);
    }
    let cached = memo.get(issueNumber);
    if (!cached) {
      cached = compute(issueNumber);
      memo.set(issueNumber, cached);
    }
    return cached;
  };
}

/** Resolve only the deployment prerequisites mentioned by this scan's issues. */
export async function collectDeployedPrerequisites(
  repo: string,
  issues: readonly { number: number; body?: string | null }[],
  ghFn: GhCommandFn,
): Promise<ReadonlySet<number>> {
  const open = new Set(issues.map((issue) => issue.number));
  const candidates = new Set(
    issues.flatMap((issue) => extractDeploymentPrerequisites(issue.body ?? "")),
  );
  const lookup = createDependencyLandedLookup(repo, undefined, ghFn, {
    requireDeployment: true,
  });
  const deployed = new Set<number>();
  for (const number of candidates) {
    if (open.has(number) || !Number.isSafeInteger(number) || number <= 0) {
      continue;
    }
    try {
      const state = (await ghFn([
        "api",
        `repos/${repo}/issues/${number}`,
        "--jq",
        ".state",
      ])).trim().toLowerCase();
      if (state === "closed" && await lookup(number)) deployed.add(number);
    } catch {
      // Missing evidence retains the hold.
    }
  }
  return deployed;
}
