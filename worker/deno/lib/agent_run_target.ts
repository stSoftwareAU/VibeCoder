/**
 * The one repository a coding-agent run works on, for its GitHub credential
 * (Issue #5879).
 *
 * A run gets a per-run write/read token pair (`agent_run_credential.ts`) only
 * when it has a single target repository. That target is the claimed issue's
 * repository, or — for an idle-task scan, which claims no issue — the one
 * repository its write allowlist was seeded with. The target is chosen by
 * trusted worker code (the claim or the seeded allowlist), never by agent
 * output. More than one allowed repository means no single target, so the
 * caller keeps its existing path.
 *
 * On a `github_app_required` host (Issue #6566) the launch's own `repo` option,
 * set by worker code, wins: PR-feedback, CI-fix and planning runs claim no
 * issue and seed no allowlist, and a managed run without a target is refused.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import { claimedIssueGuard } from "./claimed_issue_guard.ts";
import { REPO_SLUG_PATTERN } from "./repo_slug.ts";
import {
  isWriteRepoAllowlistActive,
  listAllowedWriteReposAsRegistered,
} from "./write_repo_allowlist.ts";

/**
 * The run's single target repository, `owner/repo`, or `undefined` when the
 * run has none.
 *
 * The target is chosen by trusted worker code — the claim or the seeded
 * allowlist — never by agent output. More than one allowed repository means
 * no single target, so the caller keeps its existing path. Pinned and
 * token-scoped repositories are not targets, so they are never returned.
 *
 * @param launch - With `managed`, the launch's `repo` option takes precedence
 *   and the answer is a valid slug or `undefined`. Otherwise `repo` is ignored.
 */
export function agentRunTargetRepository(
  launch: { managed: boolean; repo?: string } = { managed: false },
): string | undefined {
  if (!launch.managed) return seededTargetRepository();
  // A malformed `repo` is refused, not replaced by another repository.
  const target = launch.repo?.trim() || seededTargetRepository();
  return target !== undefined && REPO_SLUG_PATTERN.test(target)
    ? target
    : undefined;
}

/** The claimed issue's repository, else the one seeded allowlist entry. */
function seededTargetRepository(): string | undefined {
  const claimed = claimedIssueGuard()?.repo.trim() ?? "";
  if (claimed !== "") return claimed;
  if (!isWriteRepoAllowlistActive()) return undefined;
  const allowed = listAllowedWriteReposAsRegistered();
  return allowed.length === 1 ? allowed[0] : undefined;
}
