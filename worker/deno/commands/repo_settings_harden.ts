/**
 * `repo-settings-harden` — close the repository-settings gaps the Actions
 * audit reports (Issues #4397, #4398, #4401).
 *
 *   mod.ts repo-settings-harden --repo owner/name            # dry run: show the plan
 *   mod.ts repo-settings-harden --repo owner/name --apply    # write the safe subset
 *
 * The default plan: read-only default token, no approve-PRs, SHA-pin
 * enforcement, an allow-list of the actions the workflows use (and the
 * workflow-sync templates would bring, Issue #4448), one approving
 * review on the default branch (Issue #2680 — skipped and reported on a
 * branch that takes direct pushes), and — on a public repository only —
 * secret scanning + push protection; a private or internal repository needs
 * the paid GitHub Secret Protection add-on, so that step is skipped and the
 * skip printed (Issue #2225). Code-owner review is turned **off** wherever a
 * ruleset requires it, except on VibeCoder, whose own ruleset requires it
 * (Issue #5676): the fleet reviewer App cannot be a code owner, and its
 * approval is the gate. `--require-code-owner-review` and its older spelling
 * `--require-reviews` are retired and refused, so a script still passing
 * them learns why rather than having the flag silently ignored.
 *
 * Needs an admin token; the worker's own token cannot write settings, so
 * this is an operator command, not a fleet task.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { runGhCommand } from "../lib/github.ts";
import { isValidRepoSlug } from "../lib/repo_rulesets.ts";
import {
  hardenRepo,
  type HardenResult,
  isValidActionCoordinate,
  outcomeSkipNotes,
} from "../lib/repo_settings_harden.ts";

/** What the command reports. */
export interface RepoSettingsHardenReport {
  repo: string;
  applied: boolean;
  results: HardenResult[];
}

/**
 * `--allow-action owner/repo[,owner/repo…]`: extra coordinates the operator
 * vouches for (an action the resolver could not read, or one a workflow
 * will use next). Anything that is not `owner/repo` is rejected loudly.
 */
export function parseAllowActionArg(value: unknown): string[] {
  if (value === undefined || value === true) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of raw) {
    for (const part of String(item).split(",")) {
      const trimmed = part.trim();
      if (trimmed === "") continue;
      const [owner, repo, ...rest] = trimmed.split("/");
      // Rejected loudly here so an operator coordinate the pattern builder
      // would drop (a `.`/`..` segment) can never pass silently (Issue #1235).
      if (
        rest.length > 0 || !owner || !repo ||
        !isValidActionCoordinate(owner, repo)
      ) {
        throw new Error(
          `--allow-action expects owner/repo, got ${JSON.stringify(trimmed)}`,
        );
      }
      out.push(trimmed);
    }
  }
  return out;
}

export const repoSettingsHardenCommand: Command = {
  name: "repo-settings-harden",
  description:
    "Plan (default) or apply (--apply) the repository-settings hardening the Actions audit reports: read-only token, no approve-PRs, SHA-pin enforcement, action allow-list, secret scanning, one approving review on the default branch (never on a direct-push branch), and code-owner review turned off (the fleet reviewer App cannot be a code owner), except on VibeCoder, whose own ruleset requires it; the allow-list follows composite actions' own uses: and --allow-action adds more (Issues #4397 #4398 #4401 #4424 #2680)",
  execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult<RepoSettingsHardenReport>> {
    return runHardenCommand(args);
  },
};

/**
 * Run the command with an injected default-branch cache file, so a test never
 * sets `VIBE_CODER_DEFAULT_BRANCH_CACHE_PATH` in the shared process
 * environment (Issue #880). Production goes through
 * {@link repoSettingsHardenCommand}, which passes no override.
 */
export async function runHardenCommand(
  args: Record<string, unknown>,
  defaultBranchCachePath?: string,
): Promise<CommandResult<RepoSettingsHardenReport>> {
  const repo = typeof args["repo"] === "string" ? args["repo"] : "";
  if (!isValidRepoSlug(repo)) {
    return {
      success: false,
      message: "repo-settings-harden requires --repo owner/name",
    };
  }
  const apply = args["apply"] === true;
  if (
    args["require-code-owner-review"] !== undefined ||
    args["require-reviews"] !== undefined
  ) {
    return {
      success: false,
      message: "--require-code-owner-review / --require-reviews are " +
        "retired: code-owner review is now turned off, never on, " +
        "except on VibeCoder, whose own ruleset requires it, because " +
        "the fleet reviewer App cannot be a code owner and its approval " +
        "is the gate",
    };
  }
  let extraCoordinates: string[];
  try {
    extraCoordinates = parseAllowActionArg(args["allow-action"]);
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const outcome = await hardenRepo(repo, {
    apply,
    ghCommandFn: runGhCommand,
    extraCoordinates,
    defaultBranchCachePath,
  });
  const {
    results,
    coordinates,
    referenceCount,
    templateReferenceCount,
    templateFault,
    unreadable,
  } = outcome;
  const lines = results.map((r) =>
    `- [${r.status}] ${r.step.kind}: ${r.step.title}` +
    (r.step.warning ? ` — ⚠ ${r.step.warning}` : "") +
    (r.detail ? ` — ${r.detail}` : "")
  );
  // The exempted step is stated in the output, never silently absent.
  const skipNote = outcomeSkipNotes(outcome)
    .map((note) => `\n${note}`)
    .join("");
  // Appended after the plan/no-plan branch, like the skip notes: a fault
  // reading the allow-list's sources matters most when nothing was planned,
  // because that is when a short list would otherwise read as "all holds".
  const readFaultNotes =
    (unreadable.length > 0
      ? `\n⚠ Could not read the manifest of ${unreadable.length} action(s) — the allow-list may be incomplete: ${
        unreadable.join("; ")
      }`
      : "") +
    (templateFault
      ? `\n⚠ Could not read the workflow-sync templates — the allow-list may be incomplete: ${templateFault}`
      : "");
  const message =
    (results.length === 0
      ? `${repo}: nothing to harden — every checked setting already holds.`
      : `${repo}: ${
        apply ? "applied" : "planned (dry run; add --apply)"
      } ${results.length} step(s):\n${lines.join("\n")}` +
        (coordinates.length > 0
          ? `\nAllow-list source: ${coordinates.length} action coordinate(s) from ${referenceCount} workflow reference(s) on the default branch plus ${templateReferenceCount} workflow-sync template reference(s)` +
            (extraCoordinates.length > 0
              ? ` plus --allow-action ${extraCoordinates.join(", ")}`
              : "")
          : "")) + readFaultNotes + skipNote;
  const failed = results.some((r) => r.status === "failed");
  return {
    success: !failed,
    message,
    data: { repo, applied: apply, results },
  };
}
