/**
 * Cargo git dependencies for the milestone gates (Issue #5994).
 *
 * A gate's cargo command runs as the untrusted `agent` account with no GitHub
 * credential. A private same-owner git dependency that Cargo.lock pins then
 * cannot be fetched: git asks for a username and cargo fails. The worker,
 * which holds its own git credentials, fetches each locked revision into a
 * bare mirror under the clone's `.git/vibe/`. The command gets git config that
 * rewrites the dependency URL to that mirror, so no token reaches it.
 *
 * Australian English spelling used throughout.
 */

import { findProjectManifests } from "./project_manifests.ts";
import { runGitArgv } from "./git_timeout.ts";

/** One locked git source in a Cargo.lock. */
export interface LockedGitSource {
  url: string;
  owner: string;
  repo: string;
  rev: string;
}

/** A `git+https://github.com/...#<rev>` source line, with its URL and revision. */
const GIT_SOURCE_LINE =
  /^source\s*=\s*"git\+(https:\/\/github\.com\/[^"?#]*)(?:\?[^"#]*)?#([^"#]*)"$/;

/** `https://github.com/<owner>/<repo>`, with nothing after the repo. */
const GITHUB_PATH = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/;

/** The owner or repo name characters git and GitHub accept here. */
const NAME = /^[A-Za-z0-9_.-]+$/;

/** A full commit id, lower-case. */
const REV = /^[0-9a-f]{40}$/;

/** Whether `name` is a usable owner or repo name. */
function isName(name: string): boolean {
  return NAME.test(name) && name !== "." && name !== "..";
}

/**
 * `source = "git+https://github.com/<owner>/<repo>[.git][?query]#<40-hex>"`
 * entries whose owner equals `owner` (case-insensitive); deduplicated on
 * url+rev; sorted. `url` is the text between `git+` and the first `?` or `#`
 * exactly as written (cargo fetches that URL). Owner and repo must match
 * {@link NAME} and must not be `.` or `..` (repo with a trailing `.git`
 * stripped for `repo`); rev must be 40 lower-case hex; anything else is
 * skipped. Only `https://github.com/` sources.
 */
export function lockedGitSources(
  lockText: string,
  owner: string,
): LockedGitSource[] {
  const wanted = owner.toLowerCase();
  const found = new Map<string, LockedGitSource>();
  for (const raw of lockText.split("\n")) {
    const source = GIT_SOURCE_LINE.exec(raw.trim());
    if (!source) continue;
    const url = source[1] ?? "";
    const rev = source[2] ?? "";
    const path = GITHUB_PATH.exec(url);
    if (!path) continue;
    const sourceOwner = path[1] ?? "";
    const repo = (path[2] ?? "").replace(/\.git$/, "");
    if (
      sourceOwner.toLowerCase() !== wanted || !isName(sourceOwner) ||
      !isName(repo) || !REV.test(rev)
    ) {
      continue;
    }
    found.set(`${url}\n${rev}`, { url, owner: sourceOwner, repo, rev });
  }
  return [...found.values()].sort((a, b) =>
    a.url !== b.url
      ? (a.url < b.url ? -1 : 1)
      : (a.rev < b.rev ? -1 : a.rev > b.rev ? 1 : 0)
  );
}

export interface CargoGitMirrorDeps {
  /** Base the worker fetches from; default "https://github.com/". Tests pass a file:// base. */
  fetchBase?: string;
  /** Runs git as the worker; default runGitArgv from ./git_timeout.ts. */
  git?: (
    argv: readonly string[],
    options: { cwd?: string },
  ) => Promise<{ success: boolean; stdout: string; stderr: string }>;
}

/** What {@link prepareCargoGitMirrors} hands a cargo command. */
export interface CargoGitMirrors {
  /** Git config entries that rewrite each dependency URL to its mirror. */
  entries: [string, string][];
  /** One line for each revision that could not be mirrored. */
  failures: string[];
  /** Git config file that trusts the mirrors; absent when none is used. */
  trustFile?: string;
}

/** The default base the worker fetches a dependency from. */
const DEFAULT_FETCH_BASE = "https://github.com/";

/** The first non-empty line of git's stderr, with URL credentials redacted. */
function causeOf(stderr: string): string {
  const line = stderr.split("\n").find((text) => text.trim() !== "") ??
    "git failed without output";
  return line.trim().replace(/https:\/\/[^\s@/]+@/g, "https://***@");
}

/** The owner of a github.com origin URL, or undefined when it has none. */
function originOwner(remote: string): string | undefined {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\//
      .exec(remote.trim());
  const owner = match?.[1];
  return owner !== undefined && isName(owner) ? owner : undefined;
}

/** Whether `path` exists and is a directory. */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/** The file under the mirrors directory that trusts them for git. */
const TRUST_FILE = "trusted.gitconfig";

/**
 * Write the git config file that trusts `mirrors`, and return its path.
 *
 * git serves a `file://` URL through `git upload-pack`, and clears
 * `GIT_CONFIG_COUNT` and its entries from that child. A `safe.directory` passed
 * that way therefore never reaches it, and a mirror the worker owns is refused
 * to the `agent` account as "detected dubious ownership" (Issues #6011, #6043,
 * #6097). `GIT_CONFIG_GLOBAL` does reach the child, so the trust goes in a file.
 * The account's own global config is still read, through the include.
 */
async function writeTrustFile(
  dir: string,
  mirrors: readonly string[],
): Promise<string> {
  const path = `${dir}/${TRUST_FILE}`;
  const trusted = mirrors.map((mirror) =>
    `\tdirectory = ${JSON.stringify(mirror)}\n`
  );
  await Deno.writeTextFile(
    path,
    `[include]\n\tpath = ~/.gitconfig\n[safe]\n${trusted.join("")}`,
  );
  return path;
}

/** The text of every Cargo.lock under a cargo project in the checkout. */
async function cargoLockTexts(checkout: string): Promise<string[]> {
  const texts: string[] = [];
  for (const project of await findProjectManifests(checkout)) {
    if (project.kind !== "cargo") continue;
    try {
      texts.push(await Deno.readTextFile(`${project.dir}/Cargo.lock`));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return texts;
}

/**
 * Git config entries ([key, value]) a cargo command in `checkout` needs so its
 * locked same-owner git dependencies are fetched from worker-held mirrors
 * (Issue #5994).
 *
 * Returns `[]` when there is no matching source, when `${checkout}/.git` is
 * not a directory, or when the origin owner cannot be read. A source whose
 * fetch fails gets no entry and is named in `failures`, so cargo fails loudly
 * as before. Only the worker runs git here, and only to fetch data.
 *
 * @param checkout - The clone the cargo command runs in.
 * @param deps - Injection seams. Production omits them.
 * @returns The git config entries, the fetch failures and, when a mirror is
 *   used, `trustFile`: the git config file that lets another account read the
 *   mirrors, for `GIT_CONFIG_GLOBAL`.
 */
export async function prepareCargoGitMirrors(
  checkout: string,
  deps: CargoGitMirrorDeps = {},
): Promise<CargoGitMirrors> {
  const none = { entries: [] as [string, string][], failures: [] as string[] };
  const texts = await cargoLockTexts(checkout);
  // Read the owner only when a lock names a GitHub git source at all.
  if (!texts.some((text) => text.includes("git+https://github.com/"))) {
    return none;
  }
  // Without a `.git` of its own, git would read a parent repository instead.
  if (!await isDirectory(`${checkout}/.git`)) return none;

  const git = deps.git ?? runGitArgv;
  const fetchBase = deps.fetchBase ?? DEFAULT_FETCH_BASE;
  const remote = await git(["remote", "get-url", "origin"], {
    cwd: checkout,
  });
  const owner = remote.success ? originOwner(remote.stdout) : undefined;
  if (owner === undefined) return none;

  const sources = lockedGitSources(texts.join("\n"), owner);
  const entries: [string, string][] = [];
  const emitted = new Set<string>();
  const emit = (entry: [string, string]) => {
    const key = `${entry[0]}\n${entry[1]}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    entries.push(entry);
  };
  const failures: string[] = [];
  const mirrors = new Set<string>();
  const mirrorsDir = `${checkout}/.git/vibe/cargo-git-mirrors`;
  const mirrorRoot = `${mirrorsDir}/${owner}`;

  for (const source of sources) {
    const mirror = `${mirrorRoot}/${source.repo}.git`;
    const held = await git(
      [`--git-dir=${mirror}`, "cat-file", "-e", `${source.rev}^{commit}`],
      {},
    );
    if (!held.success) {
      await Deno.mkdir(mirrorRoot, { recursive: true });
      if (!await isDirectory(mirror)) {
        const init = await git(["init", "--bare", "--quiet", mirror], {});
        if (!init.success) {
          failures.push(
            `could not mirror ${source.url} at ${source.rev}: ${
              causeOf(init.stderr)
            }`,
          );
          continue;
        }
      }
      const fetched = await git(
        [
          `--git-dir=${mirror}`,
          "fetch",
          "--no-tags",
          "--quiet",
          `${fetchBase}${owner}/${source.repo}`,
          `+${source.rev}:refs/commit/${source.rev}`,
        ],
        {},
      );
      if (!fetched.success) {
        failures.push(
          `could not mirror ${source.url} at ${source.rev}: ${
            causeOf(fetched.stderr)
          }`,
        );
        continue;
      }
    }
    emit([`url.file://${mirror}.insteadOf`, source.url]);
    mirrors.add(mirror);
  }
  if (mirrors.size === 0) return { entries, failures };
  const trustFile = await writeTrustFile(mirrorsDir, [...mirrors]);
  return { entries, failures, trustFile };
}
