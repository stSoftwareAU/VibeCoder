/** Refuse Rust changes without a stable version above main; never edit versions. */
import { parse } from "@iarna/toml";
import { installConsoleRedaction } from "./console_redaction.ts";
import { compareVersions, packageVersion } from "./host_vibecoder_metadata.ts";
import { runGitCommand } from "./git_timeout.ts";

async function git(...args: string[]): Promise<string> {
  const result = await runGitCommand(args, { timeoutSeconds: 60 });
  if (!result.ok) throw result.error;
  if (result.value.code !== 0) {
    throw new Error(`git failed: ${result.value.stderr.trim()}`);
  }
  return result.value.stdout;
}

/** The merge base of `ref` and HEAD, or null when history does not reach one. */
async function mergeBase(ref: string): Promise<string | null> {
  const result = await runGitCommand(["merge-base", ref, "HEAD"], {
    timeoutSeconds: 60,
  });
  if (!result.ok) throw result.error;
  // Exit 1 with no output is git's "no common ancestor in reachable history".
  if (result.value.code === 1 && result.value.stdout.trim() === "") return null;
  if (result.value.code !== 0) {
    throw new Error(`git failed: ${result.value.stderr.trim()}`);
  }
  return result.value.stdout.trim();
}

async function check(): Promise<void> {
  // Fetch explicitly: the worker and CI may have only one reachable commit.
  const ref = "refs/remotes/origin/vibecoder-version-main";
  await git("fetch", "--no-tags", "origin", `+refs/heads/main:${ref}`);
  const manifest = "container/vibecoder/Cargo.toml";
  const version = packageVersion(await Deno.readTextFile(manifest));
  const previous = packageVersion(await git("show", `${ref}:${manifest}`));
  const lock = parse(await Deno.readTextFile("container/vibecoder/Cargo.lock"));
  const versions: unknown[] = [];
  if (Array.isArray(lock.package)) {
    for (const entry of lock.package) {
      if (
        entry && typeof entry === "object" && !Array.isArray(entry) &&
        !(entry instanceof Date) && entry.name === "vibecoder"
      ) {
        versions.push(entry.version);
      }
    }
  }
  if (versions.length !== 1 || versions[0] !== version) {
    throw new Error("Cargo.lock must record the Cargo.toml package version");
  }
  // Only what this branch changed counts: a Rust change that landed on main
  // after the branch point is not the branch's (PR #6321 review), so diff from
  // the merge base, not main's tip. The version is still compared with the tip.
  // A shallow checkout that cannot reach the merge base falls back to the tip,
  // which can only refuse more, never pass a Rust change it cannot see; CI's
  // validate job checks out full history, so it always has the merge base.
  let from = await mergeBase(ref);
  if (from === null) {
    console.error(
      "Rust version gate: no merge base with main in this checkout's history; comparing with main's tip",
    );
    from = ref;
  }
  const paths =
    (await git("diff", "--no-renames", "--name-only", "-z", from, "HEAD"))
      .split("\0");
  const changed = paths.some((p) =>
    p.startsWith("container/vibecoder/src/") ||
    p === manifest || p === "container/vibecoder/Cargo.lock"
  );
  if (changed && compareVersions(version, previous) <= 0) {
    throw new Error(
      `Rust changes require a version above main's ${previous}; found ${version}`,
    );
  }
  console.log(`version_changed=${version !== previous}`);
}

installConsoleRedaction();
try {
  await check();
} catch (error) {
  console.error(
    `Rust version gate: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  Deno.exitCode = 1;
}
