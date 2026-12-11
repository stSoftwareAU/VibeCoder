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
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import { claimedIssueGuard } from "./claimed_issue_guard.ts";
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
 */
export function agentRunTargetRepository(): string | undefined {
  const claimed = claimedIssueGuard()?.repo.trim() ?? "";
  if (claimed !== "") return claimed;
  if (!isWriteRepoAllowlistActive()) return undefined;
  const allowed = listAllowedWriteReposAsRegistered();
  return allowed.length === 1 ? allowed[0] : undefined;
}
