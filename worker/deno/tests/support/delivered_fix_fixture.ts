/**
 * Real-git fixtures for the delivered-fix guard tests (Issue #5691).
 *
 * Every git call goes through the host-config shield, and callers make their
 * directories with `withTempDir`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./no_host_git_config.ts";
import type { DeliveredFixGit } from "../../lib/delivered_fix_guard.ts";

const decoder = new TextDecoder();
export const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** The real git runner the guard is handed, shielded from host config and hooks. */
export function realGit(cwd: string): DeliveredFixGit {
  return async (args) => {
    const out = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, ...args],
      cwd,
      stdout: "piped",
      stderr: "piped",
      env: NO_HOST_GIT_CONFIG,
    }).output();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  };
}

/** Fixture git: throws on failure, so a broken fixture cannot pass silently. */
export async function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...IDENTITY, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: { ...NO_HOST_GIT_CONFIG, ...env },
  }).output();
  if (out.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${decoder.decode(out.stderr)}`,
    );
  }
  return decoder.decode(out.stdout);
}

export async function head(cwd: string, rev = "HEAD"): Promise<string> {
  return (await git(cwd, ["rev-parse", rev])).trim();
}

export async function write(
  cwd: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = `${cwd}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, content);
  }
}

export async function commit(
  cwd: string,
  subject: string,
  date?: string,
): Promise<void> {
  await git(cwd, ["add", "-A"]);
  const dates: Record<string, string> = date === undefined
    ? {}
    : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  await git(cwd, ["commit", "-q", "-m", subject], dates);
}

export async function withTempDir(
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "delivered-fix-5691-" });
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** One commit on either `main` or the milestone branch, applied in order. */
export interface Step {
  onMain: boolean;
  subject: string;
  files: Record<string, string>;
  date?: string;
}

export const CAP_SEED = "export const SAFETY_CAP = 30_840;\n";
export const CAP_FIXED = "export const SAFETY_CAP = 2_200;\n";
export const CAPS_TEST_SEED = `import { assertEquals } from "@std/assert";
import { SAFETY_CAP } from "./caps.ts";

assertEquals(SAFETY_CAP, 30_840);
`;
export const CAPS_TEST_FIXED = CAPS_TEST_SEED.replace("30_840", "2_200");

export const CAP_SEED_FILES: Record<string, string> = {
  "src/caps.ts": CAP_SEED,
  "src/caps_test.ts": CAPS_TEST_SEED,
};

/** The fix the base branch delivers: the cap drops to 2_200, test and all. */
export const CAP_FIX_STEP: Step = {
  onMain: true,
  subject: "Cap the safety limit (Issue #1)",
  date: "2026-01-10T09:00:00Z",
  files: { "src/caps.ts": CAP_FIXED, "src/caps_test.ts": CAPS_TEST_FIXED },
};

/**
 * The milestone's replay consumer of the cap, with the obsolete cap copied into
 * its budget and its test. Both name `caps.ts`, so both depend on the fix.
 */
export const REPLAY_FILES: Record<string, string> = {
  "src/replay.ts": `import { SAFETY_CAP } from "./caps.ts";

export const REPLAY_BUDGET = 30_840;
export const REPLAY_LIMIT = Math.min(REPLAY_BUDGET, SAFETY_CAP);
`,
  "src/replay_test.ts": `import { assertEquals } from "@std/assert";
import { SAFETY_CAP } from "./caps.ts";
import { REPLAY_BUDGET } from "./replay.ts";

assertEquals(REPLAY_BUDGET, SAFETY_CAP);
assertEquals(REPLAY_BUDGET, 30_840);
`,
  "src/feature.ts": "export const FEATURE_ENABLED = true;\n",
};

export const REPLAY_STEP: Step = {
  onMain: false,
  subject: "Add the replay milestone",
  files: REPLAY_FILES,
};

/** A repair that reads the delivered cap instead of restoring the old number. */
export const GOOD_REPLAY_FILES: Record<string, string> = {
  "src/replay.ts": `import { SAFETY_CAP } from "./caps.ts";

const REPLAY_BUDGET = SAFETY_CAP;
`,
  "src/replay_test.ts": `import { assertEquals } from "@std/assert";
import { REPLAY_BUDGET } from "./replay.ts";

assertEquals(REPLAY_BUDGET, 2_200);
`,
};

export const FEATURE_ONLY_STEP: Step = {
  onMain: false,
  subject: "Add the feature flag",
  files: { "src/feature.ts": "export const FEATURE_ENABLED = true;\n" },
};

/**
 * Builds `main` with the cap seed and a milestone off it with `steps` applied
 * in order, leaving the milestone checked out and unmerged. Returns the
 * milestone's pre-merge head, which is the `sinceRef` the guard is given.
 */
export async function buildMilestoneHistory(
  dir: string,
  steps: readonly Step[],
  seed: Record<string, string> = CAP_SEED_FILES,
): Promise<string> {
  await git(dir, ["init", "-q"]);
  await git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await write(dir, seed);
  await commit(dir, "Seed the safety cap");
  await git(dir, ["branch", "milestone/replay"]);
  for (const step of steps) {
    await git(dir, [
      "checkout",
      "-q",
      step.onMain ? "main" : "milestone/replay",
    ]);
    await write(dir, step.files);
    await commit(dir, step.subject, step.date);
  }
  await git(dir, ["checkout", "-q", "milestone/replay"]);
  return await head(dir);
}

/** {@link buildMilestoneHistory}, then merges main into the milestone. */
export async function buildMilestone(
  dir: string,
  steps: readonly Step[],
  seed: Record<string, string> = CAP_SEED_FILES,
): Promise<string> {
  const sinceRef = await buildMilestoneHistory(dir, steps, seed);
  await git(dir, ["merge", "-q", "--no-edit", "main"]);
  return sinceRef;
}
