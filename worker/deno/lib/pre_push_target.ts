/** Resolve a dependency checkout's own hook inputs through trusted worker code. */

import {
  authoriseCrossRepoTarget,
  INTERNAL_OWNER,
  type RunCommand,
} from "./cross_repo_fix.ts";
import { repoCiCargoChecks } from "./ci_cargo_checks.ts";
import { spawnGh } from "./gh_spawn.ts";
import { runGitArgv } from "./git_timeout.ts";
import { prBaseCompareRef } from "./git_push.ts";
import { resolveLocalDefaultBranch } from "./local_default_branch.ts";
import { isValidRepoSlug } from "./repo_slug.ts";

/** Read-only operations: use the existing gh/git chokepoints and inherited credentials. */
const run: RunCommand = async (argv) => {
  if (argv[0] === "git") return await runGitArgv(argv);
  // The hook inherits the run's scoped credential and gh shim. A failed read
  // must not stage the worker's broader hosts.yml into the agent's reach.
  const result = await spawnGh(argv.slice(1), { recoverAuth: false });
  return {
    success: result.success,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

/**
 * The saved owner spec never answers for another checkout. Authorise against
 * the claim's default-branch manifests before selecting that target's commands.
 * No worker config file or additional credential is loaded in the hook process.
 */
export async function dependencyPrePushInputs(
  cwd: string,
  consumingRepo: string | undefined,
  preFlightByRepo: Readonly<Record<string, readonly string[]>>,
  deps: {
    runner?: RunCommand;
    defaultBranch?: typeof resolveLocalDefaultBranch;
  } = {},
) {
  if (!consumingRepo) {
    throw new Error(
      "pre-push spec has no claiming repository for dependency lookup",
    );
  }
  const runner = deps.runner ?? run;
  const remote = await runner([
    "git",
    "-C",
    cwd,
    "config",
    "--get",
    "remote.origin.url",
  ]);
  if (!remote.success) {
    const detail = remote.stderr.trim();
    throw new Error(
      "cannot read dependency origin (remote.origin.url is missing or unreadable)" +
        (detail === "" ? "" : `: ${detail}`),
    );
  }
  const raw = remote.stdout.trim();
  const invalidOrigin =
    "dependency origin must identify an internal GitHub repository";
  let url: URL;
  try {
    url = new URL(
      raw.startsWith("git@github.com:")
        ? `ssh://git@github.com/${raw.slice("git@github.com:".length)}`
        : raw,
    );
  } catch {
    // URL's own error can echo credentials embedded in a malformed origin.
    throw new Error(invalidOrigin);
  }
  const path = url.pathname.slice(1);
  const repo = path.endsWith(".git") ? path.slice(0, -4) : path;
  if (
    url.hostname !== "github.com" || url.port !== "" ||
    !["https:", "ssh:"].includes(url.protocol) || url.password !== "" ||
    (url.username !== "" &&
      !(url.protocol === "ssh:" && url.username === "git")) ||
    url.search !== "" || url.hash !== "" || !isValidRepoSlug(repo) ||
    repo.slice(0, repo.indexOf("/")).toLowerCase() !==
      INTERNAL_OWNER.toLowerCase()
  ) {
    throw new Error(invalidOrigin);
  }
  const auth = await authoriseCrossRepoTarget(consumingRepo, repo, runner);
  if (!auth.authorised) {
    throw new Error(`dependency pre-push lookup refused: ${auth.reason}`);
  }
  const branch = await (deps.defaultBranch ?? resolveLocalDefaultBranch)({
    cwd,
  });
  if (!branch) {
    throw new Error(`cannot determine dependency comparison base for ${repo}`);
  }
  const configured = Object.keys(preFlightByRepo).find((key) =>
    key.toLowerCase() === repo.toLowerCase()
  );
  return {
    preFlightCommands: configured === undefined
      ? []
      : preFlightByRepo[configured]!,
    compareRef: prBaseCompareRef(branch),
    findCiCargo: repoCiCargoChecks,
  };
}
