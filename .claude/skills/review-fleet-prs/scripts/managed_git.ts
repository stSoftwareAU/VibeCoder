// The review runner's git on a managed host (Issue #6566): only the reviewer
// App token in GH_TOKEN, never the host's own git credentials. gate.ts and
// post.ts start without the worker's mod.ts, so they register the rule here.
// An unmanaged host reads no environment variable and changes nothing.

import {
  managedGhGitEnv,
  setRequiredGitToken,
} from "../../../../worker/deno/lib/git_timeout.ts";
import { refuseNetrcLogin } from "../../../../worker/deno/lib/service_account_env.ts";

let managed = false;

/**
 * Register the App-only git rule when `config` sets `github_app_required`.
 * Call before any `gh` or `git` call.
 *
 * @throws Error when managed and GH_TOKEN is missing, blank or not an App
 *   installation token, or as `refuseNetrcLogin`.
 */
export function requireAppGit(config: unknown): void {
  const settings = config as { github_app_required?: unknown } | null;
  if (settings?.github_app_required !== true) return;
  const token = Deno.env.get("GH_TOKEN")?.trim();
  if (!token) {
    throw new Error(
      "github_app_required: GH_TOKEN is not set; the review runner needs the " +
        "reviewer App token and will not run as the signed-in user",
    );
  }
  // Twin of the handed-token test in service_account_env.ts.
  if (!token.startsWith("ghs_")) {
    throw new Error(
      "github_app_required: GH_TOKEN is not a GitHub App installation token; " +
        "the review runner needs the reviewer App token",
    );
  }
  refuseNetrcLogin(Deno.env.get("HOME") ?? "");
  managed = true;
  setRequiredGitToken(() => Promise.resolve(token));
}

/**
 * Environment to add to a `gh` call. Only `repo clone` runs git here, and on a
 * managed host it gets the same App-only settings as a direct git call.
 *
 * @throws Error as `managedGhGitEnv`.
 */
export async function ghEnv(
  args: readonly string[],
): Promise<Record<string, string> | undefined> {
  if (!managed || args[0] !== "repo" || args[1] !== "clone") return undefined;
  // Entries already passed through the environment are kept.
  const count = Deno.env.get("GIT_CONFIG_COUNT");
  return await managedGhGitEnv(
    args,
    count ? { GIT_CONFIG_COUNT: count } : {},
    undefined,
  );
}
