/**
 * Git operation timeout management (Issue #619, #912).
 *
 * Wraps git commands with AbortController-based timeout protection to prevent
 * indefinite hangs when a git operation stalls (network issues, SSH prompts,
 * remote unresponsive).
 *
 * Migrated from worker/shared/git_timeout.sh.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import {
  ensureUsableGhConfigDir,
  gitGlobalConfigEntries,
  isGitAuthMissingFailure,
  mountedGitLogin,
} from "./gh_credential_stage.ts";
import {
  CONTAINER_IMAGE_STAMP_ENV,
  runningInContainerImage,
} from "./container_stamp.ts";
import { incrementCounter } from "./fault_tolerance_counters.ts";
import { auditGitMutation, isAuditJournalEnabled } from "./audit_hook.ts";
import {
  gitSubcommandIndex,
  redactGitMessageArgs,
  UnredactableMessageError,
} from "./git_message_redaction.ts";

/** Default timeout in seconds for standard git operations. */
const DEFAULT_GIT_COMMAND_TIMEOUT = 60;

/** Default timeout in seconds for merge/rebase/pull operations. */
const DEFAULT_GIT_MERGE_TIMEOUT = 120;

/** Exit code returned when a git operation times out. */
import { noteGitOutputForVolumeFault } from "./work_volume_fault.ts";
import {
  clampTimeoutToRunTimeline,
  formatTimeoutSeconds,
  subprocessCommandLabel,
  waitForChildExit,
} from "./subprocess_timeout.ts";
import {
  planProcessStart,
  readStarterOutcome,
  usingRustProcessStarter,
} from "./process_start.ts";

export const TIMEOUT_EXIT_CODE = 124;

/** Result of running a git command. */
export interface GitCommandOutput {
  /** Exit code from the git process. */
  code: number;
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

/** Options for running a git command. */
export interface GitCommandOptions {
  /** Working directory for the git command. */
  cwd?: string;
  /** Override the default timeout in seconds. */
  timeoutSeconds?: number;
  /** Environment variables to pass to the git process. */
  env?: Record<string, string>;
}

/**
 * Determine the appropriate timeout for a git subcommand.
 *
 * Merge and rebase operations get a longer timeout because they involve more
 * computation. All other operations use the default command timeout.
 *
 * @param gitSubcommand - The first argument to git (e.g., fetch, push, merge)
 * @returns Timeout duration in seconds
 */
export function getTimeoutForOperation(gitSubcommand: string): number {
  const gitCommandTimeout = Number(
    Deno.env.get("GIT_COMMAND_TIMEOUT") ?? DEFAULT_GIT_COMMAND_TIMEOUT,
  );
  const gitMergeTimeout = Number(
    Deno.env.get("GIT_MERGE_TIMEOUT") ?? DEFAULT_GIT_MERGE_TIMEOUT,
  );

  switch (gitSubcommand) {
    case "merge":
    case "rebase":
    case "pull":
      return gitMergeTimeout;
    default:
      return gitCommandTimeout;
  }
}

/**
 * Check if an exit code indicates a timeout.
 *
 * @param exitCode - The exit code to check
 * @returns True if the exit code indicates a timeout
 */
export function isGitTimeout(exitCode: number): boolean {
  return exitCode === TIMEOUT_EXIT_CODE;
}

/**
 * Run a git command with timeout protection using AbortController.
 *
 * @param args - Arguments to pass to git (e.g., ["fetch", "origin"])
 * @param options - Options for the command execution
 * @returns Result containing the command output or an error
 */
/**
 * Git-auth repairs this process will perform (Issue #564).
 *
 * Bounded for the same reason as the `gh` re-stage: a credential that keeps
 * vanishing is a fault to report, and a genuinely revoked one must fail
 * rather than be rebuilt on every call for the rest of the run.
 */
export const MAX_GIT_AUTH_REPAIRS = 3;

let gitAuthRepairs = 0;

/** Reset the git-auth repair budget. Tests only. */
export function resetGitAuthRepairs(): void {
  gitAuthRepairs = 0;
}

/**
 * Run one `git config` repair step. Only the Rust starter puts a limit on it
 * (Issue #6242); a direct start has none.
 */
async function runGitRepairConfig(
  args: string[],
  env: Record<string, string> | undefined,
  stdout: "piped" | "null",
): Promise<Deno.CommandOutput> {
  const start = planProcessStart(
    "git",
    ["config", ...args],
    usingRustProcessStarter()
      ? getTimeoutForOperation("config") * 1000
      : undefined,
    env,
  );
  const controller = new AbortController();
  const timer = start.backstopMs === undefined
    ? undefined
    : setTimeout(() => controller.abort(), start.backstopMs);
  try {
    const output = await new Deno.Command(start.executable, {
      args: start.args,
      env,
      stdout,
      // Piped only to read the starter's own outcome.
      stderr: start.viaStarter ? "piped" : "null",
      signal: controller.signal,
    }).output();
    // Throws the reason when the starter did not run git.
    if (start.viaStarter) {
      readStarterOutcome(
        start,
        output.code,
        new TextDecoder().decode(output.stderr),
      );
    }
    return output;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rebuild the credential helper, HTTPS transport and identity from the mount.
 *
 * Writes through `git config --global`, so it lands wherever
 * `GIT_CONFIG_GLOBAL` points — the staged copy the container owns. On a host
 * run that file is the operator's own `~/.gitconfig`, and the rebuild would
 * move all their SSH remotes to HTTPS and replace their identity. There, only
 * the `gh` configuration is re-staged and the global config is left alone.
 *
 * @returns True when something was repaired and a retry is worth making.
 */
async function repairGitAuthEnvironment(): Promise<boolean> {
  // The helper shells out to `gh`, so its configuration has to be sound too.
  const ghConfigDir = Deno.env.get("GH_CONFIG_DIR");
  ensureUsableGhConfigDir();
  if (!runningInContainerImage()) {
    return Deno.env.get("GH_CONFIG_DIR") !== ghConfigDir;
  }

  const home = Deno.env.get("HOME") ?? "";
  const login = mountedGitLogin(home);
  let wrote = false;
  for (const entry of gitGlobalConfigEntries(login)) {
    try {
      const result = await runGitRepairConfig(entry.args, undefined, "null");
      if (result.code === 0) wrote = true;
    } catch {
      // Best-effort: the caller's own failure stays the loud one.
    }
  }
  if (wrote) {
    console.error(
      "[SECURITY] git lost its credential helper or identity — rebuilt from " +
        "the read-only credential mount (Issue #564)",
    );
  }
  return wrote;
}

/**
 * `safe.directory` repairs this process will attempt (Issue #2825), bounded
 * like the Issue #564 auth repair.
 */
export const MAX_SAFE_DIRECTORY_REPAIRS = 3;

let safeDirectoryRepairs = 0;

/** Reset the `safe.directory` repair budget. Tests only. */
export function resetSafeDirectoryRepairs(): void {
  safeDirectoryRepairs = 0;
}

/** True when a finished git call was refused for dubious ownership. */
export function isDubiousOwnershipFailure(
  result: { code: number; stderr: string },
): boolean {
  return result.code !== 0 &&
    result.stderr.toLowerCase().includes("detected dubious ownership");
}

/**
 * Restore the `safe.directory = *` line the container entrypoint stages
 * (Issue #2825). Without it git refuses the clone, and `git config` refuses
 * quietly — `--add` says only "not in a git directory" — so setup died in the
 * first minute. Runs with the failed call's `env`, so it writes wherever that
 * call's `GIT_CONFIG_GLOBAL` points. Container runs only: on a host that file
 * is the operator's own, and trusting every repository is not ours to decide.
 *
 * @returns True when the line was written and a retry is worth making.
 */
async function repairSafeDirectory(
  env?: Record<string, string>,
): Promise<boolean> {
  const stamp = env?.[CONTAINER_IMAGE_STAMP_ENV] ??
    Deno.env.get(CONTAINER_IMAGE_STAMP_ENV);
  if (!runningInContainerImage(() => stamp)) return false;
  if (safeDirectoryRepairs >= MAX_SAFE_DIRECTORY_REPAIRS) return false;
  safeDirectoryRepairs++;
  const config = (args: string[]) =>
    runGitRepairConfig(["--global", ...args], env, "piped");
  try {
    const existing = new TextDecoder().decode(
      (await config(["--get-all", "safe.directory"])).stdout,
    );
    // Already present: the repair cannot help, so the caller's failure stands.
    if (existing.split("\n").some((line) => line.trim() === "*")) return false;
    if ((await config(["--add", "safe.directory", "*"])).code !== 0) {
      return false;
    }
  } catch {
    // Best-effort: the caller's own dubious-ownership failure stays loud.
    return false;
  }
  console.error(
    "[SECURITY] git refused a clone as dubious ownership — restored the " +
      "staged safe.directory line (Issue #2825)",
  );
  return true;
}

/**
 * Reader the message redaction uses for `-F <path>` bodies (Issue #1284).
 *
 * Throws when the file cannot be read, which the caller turns into a loud
 * refusal rather than an unscanned commit.
 */
function readMessageFileSync(path: string): string {
  return Deno.readTextFileSync(path);
}

/**
 * Capture the commits a single explicit branch push would add to its remote.
 * Read an existing destination from the remote itself, never a possibly stale
 * tracking ref. For a new destination, exclude this remote's tracked history.
 * Unsupported push forms and unavailable/shallow history leave provenance unknown.
 */
export async function capturePushCommits(
  args: string[],
  options: GitCommandOptions = {},
): Promise<string[] | undefined> {
  if (args[0] !== "push") return undefined;
  const positional = args.slice(1);
  while (positional[0] === "-u" || positional[0] === "--set-upstream") {
    positional.shift();
  }
  if (positional[0] === "--end-of-options") positional.shift();
  if (positional.length !== 2) return undefined;
  const [remote, refspec] = positional;
  if (!remote || !refspec) return undefined;
  // Restrict routing to explicit branch names; flags, deletion, force,
  // matching/multiple refs and HEAD shorthand remain unknown.
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(remote) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/:-]*$/.test(refspec)
  ) return undefined;
  const parts = refspec.split(":");
  if (parts.length > 2 || parts.some((p) => !p || p === "HEAD")) {
    return undefined;
  }
  const [source, destination = source] = parts;
  if (!source || !destination) return undefined;
  const branch = destination.startsWith("refs/heads/")
    ? destination
    : `refs/heads/${destination}`;
  const remoteHead = await runGitCommand([
    "ls-remote",
    "--heads",
    "--end-of-options",
    remote,
    branch,
  ], options);
  if (!remoteHead.ok || remoteHead.value.code !== 0) return undefined;
  const lines = remoteHead.value.stdout.trim().split("\n").filter(Boolean);
  if (lines.length > 1) return undefined;
  const old = lines[0]?.split(/\s+/)[0];
  if (old !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(old)) {
    return undefined;
  }
  const shallow = await runGitCommand(
    ["rev-parse", "--is-shallow-repository"],
    options,
  );
  if (
    !shallow.ok || shallow.value.code !== 0 ||
    shallow.value.stdout.trim() !== "false"
  ) return undefined;
  const commits = await runGitCommand([
    "rev-list",
    // A new destination must not journal history already on this remote.
    ...(old ? [] : ["--not", `--remotes=${remote}`, "--not"]),
    "--end-of-options",
    ...(old ? [`${old}..${source}`] : [source]),
  ], options);
  if (!commits.ok || commits.value.code !== 0) return undefined;
  return commits.value.stdout.trim().split("\n").filter(Boolean);
}

/** Git subcommands that may contact a remote. */
const NETWORK_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "clone",
  "fetch",
  "ls-remote",
  "pull",
  "push",
  "remote",
  "submodule",
]);

/**
 * Subcommands that read objects and so may download missing ones in a partial
 * clone (`--filter=blob:none`), and reach the remote only there.
 */
const LAZY_FETCH_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "am",
  "apply",
  "archive",
  "bisect",
  "blame",
  "cat-file",
  "checkout",
  "cherry-pick",
  "commit",
  "describe",
  "diff",
  "diff-tree",
  "format-patch",
  "gc",
  "grep",
  "log",
  "ls-tree",
  "merge",
  "merge-tree",
  "range-diff",
  "read-tree",
  "rebase",
  "repack",
  "reset",
  "restore",
  "rev-list",
  "revert",
  "shortlog",
  "show",
  "sparse-checkout",
  "stash",
  "status",
  "switch",
  "whatchanged",
  "worktree",
]);

/** Mints the token a git call to a remote authenticates with. */
export type GitTokenMinter = () => Promise<string | undefined>;

let requiredGitToken: GitTokenMinter | undefined;

/**
 * Require every git call to a remote to use the token this mints
 * (Issue #5861). The worker registers it at start-up when the operator set
 * `github_app_required`. It is passed in rather than read here so a process
 * that never requires an App needs no extra permission to run git.
 */
export function setRequiredGitToken(mint: GitTokenMinter | undefined): void {
  requiredGitToken = mint;
}

/**
 * `GIT_CONFIG_*` entries added after those `lookup` already holds.
 *
 * @throws Error when `GIT_CONFIG_COUNT` is not a number.
 */
function appendedGitConfig(
  lookup: (name: string) => string | undefined,
  entries: readonly (readonly [string, string])[],
): Record<string, string> {
  const raw = lookup("GIT_CONFIG_COUNT") || "0";
  if (!/^\d+$/.test(raw)) {
    throw new Error("GIT_CONFIG_COUNT is malformed; refusing to run git");
  }
  const start = Number(raw);
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(start + entries.length),
  };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${start + index}`] = key;
    env[`GIT_CONFIG_VALUE_${start + index}`] = value;
  });
  return env;
}

/**
 * Git configuration, passed through the environment, that leaves only `gh`
 * (and so `GH_TOKEN`) able to answer for GitHub (Issue #6566). The empty
 * `credential.helper` clears every inherited helper, and SSH remotes are
 * rewritten to HTTPS. Inherited HTTP auth headers set for every site or for
 * `https://github.com/` are cleared here, and `runGitCommand` clears those
 * scoped to any other URL. An inherited `GIT_CONFIG_PARAMETERS` is emptied,
 * because git reads it after these entries.
 *
 * @param lookup - The environment the git call will see, so entries already
 *   passed this way are kept.
 * @throws Error when `GIT_CONFIG_COUNT` is not a number.
 */
export function appOnlyGitEnv(
  lookup: (name: string) => string | undefined,
): Record<string, string> {
  const appended = appendedGitConfig(lookup, [
    ["credential.helper", ""],
    ["credential.helper", "!gh auth git-credential"],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    // An empty value clears inherited auth headers, which git sends first.
    ["http.extraheader", ""],
    ["http.https://github.com/.extraheader", ""],
  ]);
  return {
    ...appended,
    GIT_CONFIG_PARAMETERS: "",
    GIT_TERMINAL_PROMPT: "0",
    // `GIT_TERMINAL_PROMPT` does not stop an askpass program. An empty value
    // overrides `core.askPass` and `SSH_ASKPASS` too.
    GIT_ASKPASS: "",
  };
}

/**
 * The environment a git call runs with (Issue #5861).
 *
 * Git over HTTPS asks `gh auth git-credential` for its login, and that helper
 * answers from `hosts.yml` unless `GH_TOKEN` is set. A call that may contact a
 * remote is therefore given the required token, so the shared login cannot
 * answer for it. A caller that brings its own `GH_TOKEN` keeps it. Either way
 * the call gets {@link appOnlyGitEnv}. Logins stored in git configuration
 * under a URL are dealt with by `runGitCommand`, which can read that
 * configuration.
 *
 * @throws Error when the required token cannot be minted.
 */
export async function gitCredentialEnv(
  subcommand: string,
  callerEnv: Record<string, string> | undefined,
  mint: GitTokenMinter | undefined = requiredGitToken,
): Promise<Record<string, string> | undefined> {
  if (!mint || !NETWORK_SUBCOMMANDS.has(subcommand)) return callerEnv;
  const token = callerEnv?.["GH_TOKEN"] || await mint();
  if (!token) {
    throw new Error("The required GitHub App token was not minted");
  }
  return {
    ...callerEnv,
    ...appOnlyGitEnv((name) => callerEnv?.[name] ?? Deno.env.get(name)),
    GH_TOKEN: token,
  };
}

/**
 * The coding agent's environment on a managed host (Issue #6566): the
 * worker's own git rule, plus `useHttpPath`, without which the `gh` guard shim
 * cannot tell the target repository and answers a push with the read token.
 *
 * @throws Error as {@link appOnlyGitEnv}, or when stored logins cannot be
 *   ruled out.
 */
export async function managedAgentGitEnv(
  env: Record<string, string>,
  cwd: string | undefined,
): Promise<Record<string, string>> {
  const appOnly = { ...env, ...appOnlyGitEnv((name) => env[name]) };
  const withPath = {
    ...appOnly,
    ...appendedGitConfig((name) => appOnly[name], [
      ["credential.https://github.com.useHttpPath", "true"],
    ]),
  };
  return await withoutStoredGitLogins(["fetch"], withPath, cwd);
}

/**
 * True when `text` holds an http(s) URL with a login for GitHub. In a
 * `rewriteBase`, which git matches by prefix, a host not closed by `/` also
 * counts when it could be the start of `github.com`.
 */
function holdsGitHubUrlLogin(text: string, rewriteBase = false): boolean {
  // The authority ends at the first `/`, so each match is scanned once.
  for (const match of text.matchAll(/https?:\/\/([^/?#\s]*)/gi)) {
    const [url, authority = ""] = match;
    const at = authority.lastIndexOf("@");
    if (at <= 0) continue;
    const host = authority.slice(at + 1).split(":")[0]!.toLowerCase()
      .replace(/\.$/, "");
    if (host === "github.com" || host.endsWith(".github.com")) return true;
    const open = rewriteBase && text[match.index + url.length] !== "/";
    if (open && "github.com".startsWith(host)) return true;
  }
  return false;
}

/** {@link holdsGitHubUrlLogin} for the URL in a git configuration key. */
function keyHoldsGitHubLogin(key: string): boolean {
  // `--list` joins `.name` to the subsection URL, which may end in its host.
  const stem = key.slice(0, key.lastIndexOf("."));
  const rewrite = /^url\..*\.(push)?insteadof$/s.test(key);
  return holdsGitHubUrlLogin(stem, rewrite);
}

/**
 * Close the two ways git configuration can still send its own GitHub login
 * under a required App (Issue #6566). An HTTP header scoped to a URL is reset
 * by an empty entry under the same key. A login in a URL cannot be overridden,
 * so the call is refused. That includes one in a key's URL, such as
 * `http.<url>.*`, which git may not send: the rule is the same for every key.
 *
 * @param args - The git call about to run.
 * @param env - The environment that call will run with.
 * @param cwd - The directory it will run in.
 * @returns `env` with the header resets added.
 * @throws Error when the configuration cannot be read or a URL holds a login.
 *   The message never includes a login or a configuration value.
 */
async function withoutStoredGitLogins(
  args: string[],
  env: Record<string, string>,
  cwd: string | undefined,
): Promise<Record<string, string>> {
  return resetStoredLogins(args, env, await listGitConfig(args, env, cwd));
}

/**
 * The `config --list -z` output the git call `args` would run under.
 *
 * @throws Error when the configuration cannot be read.
 */
async function listGitConfig(
  args: string[],
  env: Record<string, string>,
  cwd: string | undefined,
): Promise<string> {
  const at = gitSubcommandIndex(args);
  const listed = await runGitCommand(
    [...args.slice(0, at), "config", "--list", "-z"],
    { env, cwd },
  );
  if (!listed.ok || listed.value.code !== 0) {
    const detail = listed.ok ? listed.value.stderr : listed.error.message;
    throw new Error(
      "github_app_required: git's configuration cannot be read, so a stored " +
        `login cannot be ruled out: ${detail.trim().split("\n")[0]}`,
    );
  }
  return listed.value.stdout;
}

/** {@link withoutStoredGitLogins} for a configuration already listed. */
function resetStoredLogins(
  args: string[],
  env: Record<string, string>,
  config: string,
): Record<string, string> {
  const at = gitSubcommandIndex(args);
  const refuse = (where: string) =>
    new Error(
      `github_app_required: ${where} holds a GitHub login in a URL, which git ` +
        "would send ahead of the App token; an operator must remove it",
    );
  if (args.slice(at + 1).some((arg) => holdsGitHubUrlLogin(arg))) {
    throw refuse("the command line");
  }
  const scopedHeaders = new Set<string>();
  // `-z`: NUL between entries, the first newline between key and value.
  for (const entry of config.split("\0")) {
    const split = entry.indexOf("\n");
    const key = split < 0 ? entry : entry.slice(0, split);
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (keyHoldsGitHubLogin(key) || holdsGitHubUrlLogin(value)) {
      const safeKey = key.replace(/(https?:\/\/)[^/?#\s]*@/gi, "$1***@");
      throw refuse(`git configuration ${safeKey}`);
    }
    if (value && /^http\..+\.extraheader$/.test(key)) scopedHeaders.add(key);
  }
  return {
    ...env,
    ...appendedGitConfig(
      (name) => env[name],
      [...scopedHeaders].map((key) => [key, ""] as const),
    ),
  };
}

/** True when the listed configuration names a promisor remote. */
function hasPromisorRemote(config: string): boolean {
  return config.split("\0").some((entry) => {
    const [key = "", value] = entry.split("\n");
    if (key === "extensions.partialclone") return true;
    // A key with no value is true to git.
    return /^remote\..+\.promisor$/.test(key) &&
      !/^(false|no|off|0|)$/i.test(value ?? "true");
  });
}

/**
 * The environment for a subcommand that may fetch lazily (Issue #6566). Only
 * in a partial clone, it gets what a network call gets. A token that cannot be
 * minted does not refuse the call, which may need no fetch: it runs with no
 * token, so a lazy fetch fails loudly. Logging is left to the minter's owner.
 *
 * @throws Error as {@link appOnlyGitEnv} or {@link withoutStoredGitLogins}.
 */
async function lazyFetchEnv(
  args: string[],
  options: GitCommandOptions,
  mint: GitTokenMinter,
): Promise<Record<string, string> | undefined> {
  const appOnly = {
    ...options.env,
    ...appOnlyGitEnv((name) => options.env?.[name] ?? Deno.env.get(name)),
  };
  const config = await listGitConfig(args, appOnly, options.cwd);
  if (!hasPromisorRemote(config)) return options.env;
  let token = options.env?.["GH_TOKEN"];
  if (!token) {
    try {
      token = await mint();
    } catch {
      // No token: a lazy fetch then fails.
    }
  }
  // Empty values also hide any token this process itself holds.
  const credential: Record<string, string> = token
    ? { GH_TOKEN: token }
    : { GH_TOKEN: "", GITHUB_TOKEN: "" };
  return resetStoredLogins(args, { ...appOnly, ...credential }, config);
}

/**
 * The environment for a `gh` call on a managed host (Issue #6566). `gh` runs
 * git itself, so it gets {@link appOnlyGitEnv}; for the commands that reach a
 * remote that way, stored logins are ruled out as for git.
 *
 * @throws Error as {@link appOnlyGitEnv} or {@link withoutStoredGitLogins}.
 */
export async function managedGhGitEnv(
  args: readonly string[],
  env: Record<string, string>,
  cwd: string | undefined,
): Promise<Record<string, string>> {
  const appOnly = { ...env, ...appOnlyGitEnv((name) => env[name]) };
  const [command, action = ""] = args;
  const runsGit =
    (command === "repo" && ["clone", "fork", "sync"].includes(action)) ||
    (command === "pr" && action === "checkout");
  // `fetch` leads so the `gh` arguments are checked as the command line.
  return runsGit
    ? await withoutStoredGitLogins(["fetch", ...args], appOnly, cwd)
    : appOnly;
}

export async function runGitCommand(
  args: string[],
  options: GitCommandOptions = {},
): Promise<Result<GitCommandOutput>> {
  const gitSubcommand = args[0] ?? "";
  const timeoutSeconds = options.timeoutSeconds ??
    getTimeoutForOperation(gitSubcommand);

  // Issue #1284: mask secrets in the message arguments before the process
  // starts. A pushed commit message is permanent public history, so this is
  // the git counterpart of `redactGhBodyArgs` at the `gh` chokepoint. Only
  // text-carrying arguments are rewritten; routing arguments are untouched.
  // Named for the log lines below: `args[0]` is `-C` for `git -C /repo commit`.
  const subcommandName = args[gitSubcommandIndex(args)] ?? gitSubcommand;
  let effectiveArgs: string[];
  try {
    effectiveArgs = redactGitMessageArgs(args, readMessageFileSync);
  } catch (error: unknown) {
    if (!(error instanceof UnredactableMessageError)) throw error;
    // Fail loud rather than commit a message no control could scan. The
    // message names the source, never the unscanned text.
    return {
      ok: false,
      error: new Error(
        `[SECURITY] [GIT_MESSAGE_UNREDACTABLE] refusing to run git ` +
          `${subcommandName}: ${error.message}`,
      ),
    };
  }
  if (effectiveArgs.some((arg, i) => arg !== args[i])) {
    console.error(
      "[SECURITY] [GIT_MESSAGE_REDACTED] a secret was masked in the message " +
        `of this git ${subcommandName} before it reached history (Issue #1284)`,
    );
  }

  // Issue #4247: the table (or the caller's override) is then clamped to the
  // run timeline. Read it before any await so a test can set the timeline
  // for this call only. A budget of 0 or less throws and does not spawn.
  const commandLabel = subprocessCommandLabel("git", effectiveArgs);
  const timeoutMs = clampTimeoutToRunTimeline(
    timeoutSeconds * 1000,
    commandLabel,
  );
  const reportedSeconds = formatTimeoutSeconds(timeoutMs);

  let childEnv: Record<string, string> | undefined;
  try {
    childEnv = await gitCredentialEnv(subcommandName, options.env);
    if (requiredGitToken && NETWORK_SUBCOMMANDS.has(subcommandName)) {
      childEnv = await withoutStoredGitLogins(
        effectiveArgs,
        childEnv!,
        options.cwd,
      );
    } else if (
      requiredGitToken && LAZY_FETCH_SUBCOMMANDS.has(subcommandName)
    ) {
      childEnv = await lazyFetchEnv(effectiveArgs, options, requiredGitToken);
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  // Audit the same effective environment as the child (env overrides inherit
  // all unspecified names). This also keeps isolated callers off host journals.
  const auditEnv = (key: string) => options.env?.[key] ?? Deno.env.get(key);
  const deliveredCommits =
    subcommandName === "push" && isAuditJournalEnabled(auditEnv)
      ? await capturePushCommits(effectiveArgs, options)
      : undefined;

  // Issue #6242: in the container the Rust starter runs git and owns the
  // limit; our timer is then only a backstop.
  const start = planProcessStart(
    "git",
    effectiveArgs,
    timeoutMs,
    childEnv,
  );
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    start.backstopMs ?? timeoutMs,
  );

  try {
    const command = new Deno.Command(start.executable, {
      args: start.args,
      cwd: options.cwd,
      env: childEnv,
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    });

    const child = command.spawn();
    const outcome = await waitForChildExit(
      child,
      controller.signal,
      commandLabel,
    );
    clearTimeout(timer);

    // Issue #1378: a timed-out call used to resolve with git's signal exit
    // code (143) and was reported as a plain failure, which hid every timeout
    // from `isGitTimeout`. The abort, including a kill that did not finish
    // inside the grace, is a timeout.
    const output = outcome.kind === "output" ? outcome.output : undefined;
    if (
      !output || controller.signal.aborted ||
      readStarterOutcome(
          start,
          output.code,
          new TextDecoder().decode(output.stderr),
        ) === "timeout"
    ) {
      incrementCounter("timeouts");
      return {
        ok: true,
        value: {
          code: TIMEOUT_EXIT_CODE,
          stdout: "",
          stderr: `TIMEOUT: git ${
            args.join(" ")
          } timed out after ${reportedSeconds}s (Issue #619)`,
        },
      };
    }

    const process = output;

    const stdout = new TextDecoder().decode(process.stdout);
    const stderr = new TextDecoder().decode(process.stderr);

    // Issue #229: a filesystem-level failure in git's output is a host
    // fault, not this call's — record it once so the claim guards stop new
    // work on the broken volume.
    if (process.code !== 0) {
      noteGitOutputForVolumeFault(effectiveArgs, stderr, stdout);
    }

    // Issue #564: git lost its credential helper and identity mid-run while
    // `gh` still worked — the staged global config had been reduced to its
    // `safe.directory` line. Rebuild both from the read-only mount and retry
    // once. A call that failed for want of credentials did nothing, so the
    // retry is safe, and every git caller inherits the recovery.
    // Issue #6566: never with a required App — the rebuild restores the
    // shared login.
    if (
      requiredGitToken === undefined &&
      isGitAuthMissingFailure({ code: process.code, stderr }) &&
      gitAuthRepairs < MAX_GIT_AUTH_REPAIRS
    ) {
      gitAuthRepairs++;
      if (await repairGitAuthEnvironment()) {
        const retry = await runGitCommand(args, options);
        if (retry.ok) {
          return retry;
        }
      }
    }

    // Issue #2825: git refused the clone as dubious ownership because the
    // staged `safe.directory` line went missing. A refused call did nothing,
    // so restoring the line and retrying once is safe.
    if (
      isDubiousOwnershipFailure({ code: process.code, stderr }) &&
      await repairSafeDirectory(options.env)
    ) {
      return await runGitCommand(args, options);
    }

    // Issue #2380: journal `git push` mutations to the audit log.
    // Best-effort — never lets journalling alter or abort the git call.
    await auditGitMutation(effectiveArgs, process.code, {
      env: auditEnv,
      deliveredCommits,
    });

    return {
      ok: true,
      value: { code: process.code, stdout, stderr },
    };
  } catch (error: unknown) {
    clearTimeout(timer);

    if (error instanceof DOMException && error.name === "AbortError") {
      incrementCounter("timeouts");
      return {
        ok: true,
        value: {
          code: TIMEOUT_EXIT_CODE,
          stdout: "",
          stderr: `TIMEOUT: git ${
            effectiveArgs.join(" ")
          } timed out after ${reportedSeconds}s (Issue #619)`,
        },
      };
    }

    return {
      ok: false,
      error: new Error(
        `Failed to execute git ${effectiveArgs.join(" ")}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    };
  }
}

/**
 * Run a git command and return success/failure based on exit code.
 *
 * Convenience wrapper around runGitCommand that checks the exit code.
 *
 * @param args - Arguments to pass to git
 * @param options - Options for the command execution
 * @returns Result with stdout on success, error message on failure
 */
export async function runGitCommandChecked(
  args: string[],
  options: GitCommandOptions = {},
): Promise<Result<string>> {
  const result = await runGitCommand(args, options);

  if (!result.ok) {
    return result;
  }

  const { code, stdout, stderr } = result.value;

  if (code !== 0) {
    if (isGitTimeout(code)) {
      return {
        ok: false,
        error: new Error(
          `TIMEOUT: git ${args.join(" ")} timed out (Issue #619)`,
        ),
      };
    }
    return {
      ok: false,
      error: new Error(
        `git ${args.join(" ")} failed (exit code ${code}): ${
          stderr.trim() || stdout.trim()
        }`,
      ),
    };
  }

  return { ok: true, value: stdout };
}

/** Output of a full-argv git call, as the worker's argv runners report it. */
export interface GitArgvOutput {
  /** True when git exited zero. */
  success: boolean;
  /** Trimmed standard output. */
  stdout: string;
  /** Trimmed standard error, or the refusal that stopped the call. */
  stderr: string;
}

/**
 * Run a full `git …` argv — binary included — through the chokepoint
 * (Issue #1553).
 *
 * The worker's generic pass-through runners are handed an argv whose head is
 * the binary (`["git", "-C", dir, "push", …]`), often built in a different
 * module. `runGitCommand` takes the arguments *after* the binary, so each
 * runner had to strip the head itself; none did, and they spawned git
 * directly instead — outside the timeout, the audit journal and the
 * work-volume fault detector. This adapter is the one-line delegation those
 * runners use, so the head-stripping is written once rather than per caller.
 *
 * A `Result` error (a redaction refusal, a spawn failure) is reported as an
 * unsuccessful call carrying the message, never swallowed.
 *
 * @param argv - Full argv with `git` as its head; a missing head is fine, the
 *   remainder is still routed.
 * @param options - Same options as {@link runGitCommand}.
 * @returns Success plus the trimmed streams.
 */
export async function runGitArgv(
  argv: readonly string[],
  options: GitCommandOptions = {},
): Promise<GitArgvOutput> {
  const args = argv[0] === "git" ? argv.slice(1) : [...argv];
  const result = await runGitCommand(args, options);
  if (!result.ok) {
    return { success: false, stdout: "", stderr: result.error.message };
  }
  const { code, stdout, stderr } = result.value;
  return { success: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Synchronous local git read (Issue #4120).
 *
 * The post-run callback context is built synchronously, so that read cannot
 * await {@link runGitCommand}. The spawn stays in this module, which is the
 * only file allowed to start `git` (Issue #1214). `outputSync` cannot take
 * the AbortController timeout the async path uses, so this is for local
 * metadata (`describe`, `rev-parse`), not for a git call that talks to a
 * remote. Through the Rust starter (Issue #6242) it does have a limit, and a
 * timed-out read returns {@link TIMEOUT_EXIT_CODE}.
 *
 * A finished process is returned even when git exits non-zero. A spawn that
 * cannot start throws, including `NotCapable` and `NotFound`. An unreadable
 * commit message throws {@link UnredactableMessageError}.
 */
export function runGitReadSync(
  args: string[],
  options: Pick<GitCommandOptions, "cwd" | "env"> = {},
): GitCommandOutput {
  const effectiveArgs = redactGitMessageArgs(args, readMessageFileSync);
  const start = planProcessStart(
    "git",
    effectiveArgs,
    usingRustProcessStarter()
      ? getTimeoutForOperation(
        effectiveArgs[gitSubcommandIndex(effectiveArgs)] ?? "",
      ) * 1000
      : undefined,
    options.env,
  );
  const process = new Deno.Command(start.executable, {
    args: start.args,
    cwd: options.cwd,
    env: options.env,
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  const stdout = new TextDecoder().decode(process.stdout);
  const stderr = new TextDecoder().decode(process.stderr);
  if (readStarterOutcome(start, process.code, stderr) === "timeout") {
    return {
      code: TIMEOUT_EXIT_CODE,
      stdout: "",
      stderr: `TIMEOUT: git ${args.join(" ")} timed out after ${
        formatTimeoutSeconds(start.limitMs ?? 0)
      }s (Issue #619)`,
    };
  }
  if (process.code !== 0) {
    noteGitOutputForVolumeFault(effectiveArgs, stderr, stdout);
  }
  return { code: process.code, stdout, stderr };
}
