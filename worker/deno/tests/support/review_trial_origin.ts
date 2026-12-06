/**
 * A disposable bare "origin" for the reviewer's trial merge (Issue #5691).
 *
 * The base delivered the cap fix after three branches were cut:
 * - `feature` adds an independent file;
 * - `stale` adds a consumer (`src/replay.ts`) of the obsolete cap under a
 *   different file name, so Git merges it cleanly;
 * - `conflict` edits the line the base changed, so the merge conflicts.
 *
 * `clone` answers the `gh repo clone` the trial makes with a real
 * `git clone` from the bare repository, so the trial, its merge and the guard
 * all run real git with no network.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { commit, git, head, write } from "./delivered_fix_fixture.ts";
import { NO_HOST_GIT_CONFIG } from "./no_host_git_config.ts";

export type TrialBranch = "feature" | "stale" | "conflict";

/** What `main` delivered, as the compare API lists it for `head...main`. */
export const DELIVERED_FILES = ["src/budget.ts", "src/budget_test.ts"];

/** What each branch changed, as the compare API lists `base...head`. */
export const BRANCH_FILES: Record<TrialBranch, string[]> = {
  feature: ["src/independent.ts"],
  stale: ["src/replay.ts", "src/replay_test.ts"],
  conflict: ["src/budget.ts"],
};

const CAP_TEST = (value: string) =>
  'import { assertEquals } from "@std/assert";\n' +
  `import { CAP } from "./budget.ts";\n\nassertEquals(CAP, ${value});\n`;

export interface TrialOrigin {
  bare: string;
  /** Tip of each branch, by branch name. */
  tips: Record<TrialBranch, string>;
  /** Tip of the base branch: the commit the delivered-fix check clears. */
  baseTip: string;
  /** Every directory a `gh repo clone` was asked to fill. */
  cloneDirs: string[];
  /** Answers `gh repo clone`; any other call is passed on to `otherwise`. */
  gh(
    otherwise: (args: string[]) => Promise<string>,
  ): (args: string[]) => Promise<string>;
  dispose(): Promise<void>;
}

/**
 * Builds the origin with `base` as the delivered-to branch and the three
 * branches above, each under the name in `names`. Pass the base and head
 * branch names the PR fixture reports (`main`, `Develop`, `feature-10`).
 */
export async function makeTrialOrigin(
  base = "main",
  names: Record<TrialBranch, string> = {
    feature: "feature",
    stale: "stale",
    conflict: "conflict",
  },
  options: {
    /** The repository the PR under test belongs to. */
    repo?: string;
  } = {},
): Promise<TrialOrigin> {
  const repo = options.repo ?? "owner/repo";
  const root = await Deno.makeTempDir({ prefix: "trial-origin-5691-" });
  const work = `${root}/work`;
  const bare = `${root}/origin.git`;
  await Deno.mkdir(work);
  await Deno.mkdir(bare);
  await git(work, ["init", "-q"]);
  await git(work, ["symbolic-ref", "HEAD", `refs/heads/${base}`]);
  await write(work, {
    "src/budget.ts": "export const CAP = 30_840;\n",
    "src/budget_test.ts": CAP_TEST("30_840"),
  });
  await commit(work, "Seed the cap");
  await git(work, ["checkout", "-q", "-b", names.feature]);
  await write(work, { "src/independent.ts": "export const OTHER = true;\n" });
  await commit(work, "Add an independent file");
  const feature = await head(work);
  await git(work, ["checkout", "-q", "-b", names.stale, base]);
  await write(work, {
    "src/replay.ts": "export const REPLAY_BUDGET = 30_840;\n",
    "src/replay_test.ts":
      'import { assertEquals } from "@std/assert";\nimport { REPLAY_BUDGET } from "./replay.ts";\n\nassertEquals(REPLAY_BUDGET, 30_840);\n',
  });
  await commit(work, "Add the replay budget");
  const stale = await head(work);
  await git(work, ["checkout", "-q", "-b", names.conflict, base]);
  await write(work, { "src/budget.ts": "export const CAP = 40_000;\n" });
  await commit(work, "Raise the cap");
  const conflict = await head(work);
  await git(work, ["checkout", "-q", base]);
  await write(work, {
    "src/budget.ts": "export const CAP = 2_200;\n",
    "src/budget_test.ts": CAP_TEST("2_200"),
  });
  await commit(work, "Deliver the cap fix (Issue #1)");
  const baseTip = await head(work);
  await git(bare, ["init", "-q", "--bare"]);
  await git(work, ["remote", "add", "origin", bare]);
  await git(work, [
    "push",
    "-q",
    "origin",
    base,
    names.feature,
    names.stale,
    names.conflict,
  ]);

  const cloneDirs: string[] = [];
  const gh =
    (otherwise: (args: string[]) => Promise<string>) =>
    async (args: string[]): Promise<string> => {
      if (args[0] !== "repo" || args[1] !== "clone") {
        return await otherwise(args);
      }
      // The contract production relies on: `gh repo clone <repo> <dir> --
      // --no-checkout --quiet`. Anything else fails as gh would.
      const [, , target, dirArg, ...rest] = args;
      if (
        args.length !== 7 || rest[0] !== "--" ||
        rest[1] !== "--no-checkout" || rest[2] !== "--quiet" ||
        dirArg === undefined || dirArg.startsWith("-")
      ) {
        throw new Error(`unknown argument in: gh ${args.join(" ")}`);
      }
      if (target !== repo) {
        throw new Error(
          `GraphQL: Could not resolve to a Repository with the name '${target}'.`,
        );
      }
      const dir = dirArg;
      cloneDirs.push(dir);
      const out = await new Deno.Command("git", {
        args: ["clone", "--no-checkout", "--quiet", bare, dir],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: NO_HOST_GIT_CONFIG,
      }).output();
      if (out.code !== 0) throw new Error(new TextDecoder().decode(out.stderr));
      return "";
    };
  return {
    bare,
    tips: { feature, stale, conflict },
    baseTip,
    cloneDirs,
    gh,
    dispose: () => Deno.remove(root, { recursive: true }),
  };
}
