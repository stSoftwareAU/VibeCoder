/**
 * Deployment Environment branch policy: the "default-branch-only" rule
 * (Issue #5860).
 *
 * A deployment Environment keeps its secrets from a pushed `probe-*` branch
 * only when its deployment-branch policy allows the default branch and nothing
 * else. Both the hardening planner (`repo_settings_harden.ts`, which writes the
 * policy) and the audit (`deploy_secret_environment_scanner.ts` through the
 * github-actions-audit template, which reads it) must agree on what counts, so
 * the predicates the rule is built from (`customPoliciesOnly`,
 * `isDefaultBranchPolicy`) and the Environment read (`readEnvironmentPolicy`)
 * live here. The audit judges with `environmentBranchStatus`; hardening plans
 * its writes from the same predicates.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { isNotFoundError } from "./repo_rulesets.ts";
import type { GhCommandFn } from "./repo_settings_harden.ts";

/** What an Environment's deployment-branch policy permits. */
export type EnvironmentBranchStatus =
  | "default-branch-only"
  | "not-default-branch-only"
  | "missing"
  | "unknown";

/** The fields of `GET repos/{repo}/environments/{name}` the code uses. */
export interface EnvironmentRead {
  deployment_branch_policy?: {
    protected_branches?: boolean;
    custom_branch_policies?: boolean;
  } | null;
  /** The owner's protection rules, re-sent unchanged on the PUT. */
  protection_rules?: Array<{
    type?: string;
    wait_timer?: number;
    prevent_self_review?: boolean;
    reviewers?: Array<{ type?: string; reviewer?: { id?: number } }>;
  }>;
  can_admins_bypass?: boolean;
}

/** One entry of an Environment's `deployment-branch-policies` list. */
export interface BranchPolicyRead {
  id: number;
  name?: string;
  type?: string;
}

/** True iff the policy is "selected branches and tags" (custom rules only). */
export function customPoliciesOnly(
  policy: EnvironmentRead["deployment_branch_policy"],
): boolean {
  return policy?.custom_branch_policies === true &&
    policy.protected_branches !== true;
}

/** Is this custom policy the branch rule naming the default branch? */
export function isDefaultBranchPolicy(
  p: { name?: string; type?: string },
  defaultBranch: string,
): boolean {
  return (p.type ?? "branch") === "branch" && p.name === defaultBranch;
}

/**
 * Judge an Environment: default-branch-only means custom policies only, at
 * least one of them, and every one a branch rule naming the default branch.
 */
export function environmentBranchStatus(
  environment: EnvironmentRead | undefined,
  policies: readonly BranchPolicyRead[],
  defaultBranch: string,
): EnvironmentBranchStatus {
  if (environment === undefined) return "missing";
  if (!customPoliciesOnly(environment.deployment_branch_policy)) {
    return "not-default-branch-only";
  }
  if (
    policies.length === 0 ||
    policies.some((p) => !isDefaultBranchPolicy(p, defaultBranch))
  ) {
    return "not-default-branch-only";
  }
  return "default-branch-only";
}

/** The outcome of reading one Environment and its branch policies. */
export type EnvironmentPolicyRead =
  | {
    ok: true;
    /** Absent when the Environment does not exist (404). */
    environment?: EnvironmentRead;
    branchPolicies: BranchPolicyRead[];
  }
  | { ok: false; endpoint: string; detail: string };

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Read an Environment and, when it uses custom policies, its branch policies.
 * A 404 is "no such Environment". Any other failure, or a policy list shorter
 * than GitHub's `total_count`, is `ok: false`: a truncated list is never judged.
 */
export async function readEnvironmentPolicy(
  repo: string,
  name: string,
  gh: GhCommandFn,
): Promise<EnvironmentPolicyRead> {
  const envEndpoint = `repos/${repo}/environments/${encodeURIComponent(name)}`;
  let environment: EnvironmentRead | undefined;
  try {
    environment = JSON.parse(await gh(["api", envEndpoint])) as EnvironmentRead;
  } catch (err) {
    if (!isNotFoundError(err)) {
      return {
        ok: false,
        endpoint: envEndpoint,
        detail: `could not read ${envEndpoint}: ${messageOf(err)}`,
      };
    }
    return { ok: true, branchPolicies: [] };
  }
  if (environment?.deployment_branch_policy?.custom_branch_policies !== true) {
    return {
      ok: true,
      ...(environment ? { environment } : {}),
      branchPolicies: [],
    };
  }
  const endpoint = `${envEndpoint}/deployment-branch-policies?per_page=100`;
  let branchPolicies: BranchPolicyRead[] = [];
  try {
    const list = JSON.parse(await gh(["api", endpoint])) as {
      total_count?: unknown;
      branch_policies?: unknown;
    } | null;
    const malformed = (field: string): EnvironmentPolicyRead => ({
      ok: false,
      endpoint,
      detail: `malformed response from ${endpoint}: missing \`${field}\``,
    });
    if (typeof list !== "object" || list === null) {
      return {
        ok: false,
        endpoint,
        detail: `malformed response from ${endpoint}: not an object`,
      };
    }
    if (!Array.isArray(list.branch_policies)) {
      return malformed("branch_policies");
    }
    if (typeof list.total_count !== "number") return malformed("total_count");
    branchPolicies = list.branch_policies as BranchPolicyRead[];
    if (list.total_count > branchPolicies.length) {
      return {
        ok: false,
        endpoint,
        detail:
          `${list.total_count} deployment-branch policies, only the first ${branchPolicies.length} were read`,
      };
    }
  } catch (err) {
    if (!isNotFoundError(err)) {
      return {
        ok: false,
        endpoint,
        detail: `could not read ${endpoint}: ${messageOf(err)}`,
      };
    }
  }
  return { ok: true, ...(environment ? { environment } : {}), branchPolicies };
}

/**
 * Judge each named Environment once. Keys are lower-cased (GitHub Environment
 * names are case-insensitive). A failed read is "unknown" plus a failure entry.
 */
export async function readEnvironmentBranchStatuses(
  repo: string,
  names: readonly string[],
  defaultBranch: string,
  gh: GhCommandFn,
): Promise<{
  statuses: Map<string, EnvironmentBranchStatus>;
  failures: Array<{ environment: string; reason: string }>;
}> {
  const statuses = new Map<string, EnvironmentBranchStatus>();
  const failures: Array<{ environment: string; reason: string }> = [];
  for (const name of names) {
    const key = name.toLowerCase();
    if (statuses.has(key)) continue;
    const read = await readEnvironmentPolicy(repo, name, gh);
    if (!read.ok) {
      statuses.set(key, "unknown");
      failures.push({ environment: name, reason: read.detail });
      continue;
    }
    statuses.set(
      key,
      environmentBranchStatus(
        read.environment,
        read.branchPolicies,
        defaultBranch,
      ),
    );
  }
  return { statuses, failures };
}
