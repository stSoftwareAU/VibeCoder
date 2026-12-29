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
  const paths =
    (await git("diff", "--no-renames", "--name-only", "-z", ref, "HEAD")).split(
      "\0",
    );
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
