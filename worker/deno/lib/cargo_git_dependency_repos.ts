/**
 * The GitHub repositories a checkout's Cargo projects fetch as git
 * dependencies (Issue #5704).
 *
 * The babysitter agent's read-only token is scoped to the PR's repository
 * (Issue #4572), so cargo in the repair container could not fetch a private
 * sibling crate, and the pre-push gate's `cargo clippy --locked` failed every
 * repair of such a PR. The caller widens the token to these repositories, but
 * only those the App installation already reaches.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { findProjectManifests } from "./project_manifests.ts";

/** `source = "git+https://github.com/owner/repo…"` lines in a Cargo.lock. */
const LOCK_SOURCE =
  /^source = "git\+(?:https:\/\/|ssh:\/\/git@)github\.com\/([\w.-]+)\/([\w.-]+)/gm;
/** `git = "https://github.com/owner/repo"` entries in a Cargo.toml. */
const TOML_GIT =
  /\bgit\s*=\s*"(?:https:\/\/|ssh:\/\/git@)github\.com\/([\w.-]+)\/([\w.-]+)/g;

/**
 * Same-owner `owner/repo` slugs named as git sources in Cargo manifest or
 * lock texts, deduplicated case-insensitively and sorted.
 *
 * @param texts - Contents of `Cargo.toml` and `Cargo.lock` files.
 * @param owner - Only repositories of this owner (any case) are returned.
 */
export function cargoGitDependencyRepos(
  texts: readonly string[],
  owner: string,
): string[] {
  const found = new Map<string, string>();
  for (const text of texts) {
    for (const pattern of [LOCK_SOURCE, TOML_GIT]) {
      for (const match of text.matchAll(pattern)) {
        const depOwner = match[1]!;
        const repo = match[2]!.replace(/\.git$/, "");
        if (depOwner.toLowerCase() !== owner.toLowerCase() || !repo) continue;
        const slug = `${depOwner}/${repo}`;
        found.set(slug.toLowerCase(), found.get(slug.toLowerCase()) ?? slug);
      }
    }
  }
  return [...found.values()].sort();
}

/**
 * Read every Cargo project's `Cargo.toml` and `Cargo.lock` under `clone`
 * and return its same-owner git dependency repositories.
 */
export async function readCargoGitDependencyRepos(
  clone: string,
  owner: string,
): Promise<string[]> {
  const texts: string[] = [];
  for (const project of await findProjectManifests(clone)) {
    if (project.kind !== "cargo") continue;
    for (const name of ["Cargo.toml", "Cargo.lock"]) {
      try {
        texts.push(await Deno.readTextFile(`${project.dir}/${name}`));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  }
  return cargoGitDependencyRepos(texts, owner);
}
