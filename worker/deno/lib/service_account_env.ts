/**
 * Service-account environment application (Issue #3530).
 *
 * The bash-era launcher applied the operator's service-account auth by
 * `eval`-ing the `load-config` export script, which set `GH_CONFIG_DIR`
 * (from `.config.json` `gh_config_dir`) and `GIT_SSH_COMMAND` (from
 * `ssh_key_path`). The pure-Deno driver (`run.sh` → `run-entrypoint`,
 * Issue #3504) dropped that step, so every `gh`/`git` child process
 * inherited the ambient (human) credentials. Downstream, the #3416
 * fleet-login trust gate then treated the human operator as a fleet worker
 * and silently rejected every label they applied — the host claimed no
 * labelled work at all.
 *
 * This module applies the same two variables in-process, on the shared
 * command path in `mod.ts`, so every command — including `run-entrypoint`
 * — authenticates as the service account before its first `gh` call.
 * Configured values win over ambient env, matching the bash-era
 * `eval "$(load-config)"` behaviour.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { WorkerConfig } from "../types.ts";
import { buildGitSshCommand } from "./shell_quote.ts";
import {
  DEFAULT_CREDENTIAL_DIR_SUFFIX,
  GH_CREDENTIAL_SUBDIR,
  GH_HOSTS_FILE,
  GH_RUNTIME_CONFIG_SUFFIX,
  resolveCredentialDir,
  SCRATCH_DIR_ENV,
} from "./credential_preflight.ts";
import {
  isGhConfigDirUsable,
  mountedHostsPath,
  restageGhConfigDir,
} from "./gh_credential_stage.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { runningInContainerImage } from "./container_stamp.ts";
import { mintRunScopedGhToken } from "./gh_spawn.ts";
import { registerManagedReadiness } from "./managed_credential_readiness.ts";
import { setRequiredGitToken } from "./git_timeout.ts";
import { setManagedCredentialPolicy } from "./managed_credential.ts";
import { managedCredentialHealthFile } from "./managed_credential_health.ts";
import { resolveOwnUid, sharedTmpStateDir } from "./private_cache_dir.ts";
import {
  getGitHubAppBotLogin,
  GITHUB_APP_REQUIRED_ENV,
  GITHUB_TOKEN_ENV_VARS,
} from "./github_app_auth.ts";
import { setAppWorkerIdentity } from "./github_app_identity.ts";

/** Resolved env entries; absent when the operator did not configure them. */
export interface ServiceAccountEnv {
  GH_CONFIG_DIR?: string;
  GIT_SSH_COMMAND?: string;
  /** Set together, only with `github_app_required` (Issue #5861). */
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY_PATH?: string;
  GITHUB_APP_REQUIRED?: string;
}

/** The operator values the service-account environment is built from. */
export type ServiceAccountConfig =
  & Pick<WorkerConfig, "ghConfigDir" | "sshKeyPath" | "requiredGithubApp">
  & Partial<Pick<WorkerConfig, "repos" | "serviceAccounts">>
  & { workDir?: string };

/**
 * Container commands whose only credential is the `GH_TOKEN` their host
 * launcher hands them (Issue #6566).
 */
export const HANDED_TOKEN_COMMANDS: ReadonlySet<string> = new Set([
  "review-round",
  "babysitter-repair",
]);

/** The App settings a handed-token process must not hold. */
const GITHUB_APP_SETTING_ENV_VARS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  GITHUB_APP_REQUIRED_ENV,
];

/** A `GH_CONFIG_DIR` that can never hold a login: it is under a device. */
export const UNUSABLE_GH_CONFIG_DIR = "/dev/null/vibe-managed-gh";

/**
 * `GIT_SSH_COMMAND` under `github_app_required` (Issue #6566): it always
 * fails, so no ambient SSH key or agent can answer for GitHub. Git runs it
 * through `sh` and appends its own arguments, which are ignored.
 */
export const SSH_REFUSED_COMMAND =
  `sh -c 'echo "github_app_required: SSH is refused; git reaches GitHub ` +
  `over HTTPS as the GitHub App" >&2; exit 255' vibe-ssh-refused`;

function managedGhConfigDirFor(env: EnvLookup): string {
  return sharedTmpStateDir("vibe-managed-gh", env);
}

/** Whether a file is there. Any failure other than absence is thrown. */
function isFilePresent(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/**
 * Delete the login the container entrypoint staged at the ambient
 * `GH_CONFIG_DIR` (Issue #6566): once that variable is replaced, the agents'
 * credential mask no longer covers the copy. Container only; on a native host
 * it is the operator's own login. The mount is read-only and already masked.
 * Only a proven copy is deleted: one whose mounted source is there.
 *
 * @throws Error when a staged login is there and cannot be deleted, or no
 *   mounted source proves it is a copy.
 */
function removeStagedLogin(home: string, env: EnvLookup): void {
  const dir = env("GH_CONFIG_DIR")?.replace(/\/+$/, "");
  if (!dir || dir === managedGhConfigDirFor(env)) return;
  const mounts = [
    `${home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}`,
    resolveCredentialDir(env),
  ];
  if (mounts.some((mount) => dir === `${mount}/${GH_CREDENTIAL_SUBDIR}`)) {
    return;
  }
  try {
    Deno.lstatSync(`${dir}/${GH_HOSTS_FILE}`);
    const sources = [
      mountedHostsPath(home),
      `${resolveCredentialDir(env)}/${GH_CREDENTIAL_SUBDIR}/${GH_HOSTS_FILE}`,
    ];
    if (!sources.some(isFilePresent)) {
      throw new Error(
        `no mounted login proves it is a copy (looked for ${
          sources.join(", ")
        }); an operator must remove it`,
      );
    }
    Deno.removeSync(`${dir}/${GH_HOSTS_FILE}`);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw new Error(
      `github_app_required: the staged login ${dir}/${GH_HOSTS_FILE} cannot ` +
        `be deleted (${
          error instanceof Error ? error.message : String(error)
        })`,
    );
  }
}

/**
 * Preparation failed, and some commands carry on regardless: leave them no
 * login, no SSH and no App settings, so every GitHub call is refused.
 */
function refuseAllGitHubAccess(): void {
  for (
    const [name, value] of Object.entries({
      [GITHUB_APP_REQUIRED_ENV]: "true",
      GITHUB_APP_ID: "",
      GITHUB_APP_INSTALLATION_ID: "",
      GITHUB_APP_PRIVATE_KEY_PATH: "",
      GIT_SSH_COMMAND: SSH_REFUSED_COMMAND,
      GH_CONFIG_DIR: UNUSABLE_GH_CONFIG_DIR,
    })
  ) {
    Deno.env.set(name, value);
  }
  // Git's remote calls must mint, and with no App settings they cannot.
  setRequiredGitToken(mintRunScopedGhToken);
}

/**
 * For a config that could not be read or loaded, or that loaded as unmanaged:
 * when its text still asks for `github_app_required`, remove the ambient tokens
 * and refuse all GitHub access (Issue #6566).
 *
 * @param configPath - The resolved `.config.json`.
 * @returns True when access was refused. A file that is not there is not
 *   managed; one that cannot be read is (fail closed).
 */
export function refuseGitHubIfManagedConfigUnusable(
  configPath: string,
): boolean {
  try {
    const text = Deno.readTextFileSync(configPath);
    // The same strict text match as loop.sh and loop.ps1.
    if (!text.replace(/\s/g, "").includes('"github_app_required":true')) {
      return false;
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    // Deliberately launched without config access; env deletes would throw.
    if (error instanceof Deno.errors.NotCapable) return false;
  }
  for (const name of GITHUB_TOKEN_ENV_VARS) Deno.env.delete(name);
  refuseAllGitHubAccess();
  return true;
}

/**
 * The empty, owner-only `GH_CONFIG_DIR` of a `github_app_required` host
 * (Issue #6566). Synchronous twin of `hardenStateDir`, as this module is.
 *
 * A command launched without permission to write it gets
 * {@link UNUSABLE_GH_CONFIG_DIR}: gh still has no login, and such a command
 * needs none.
 *
 * @throws Error when the directory cannot be made or trusted, or still holds
 *   a login.
 */
function prepareManagedGhConfigDir(dir: string): string {
  try {
    Deno.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // lstat: a symlink planted in a shared temp root is not our directory.
    const info = Deno.lstatSync(dir);
    if (!info.isDirectory) throw new Error("not a directory");
    const uid = resolveOwnUid();
    if (uid !== null && info.uid !== null && info.uid !== uid) {
      throw new Error(`owned by uid ${info.uid}`);
    }
    if (info.mode !== null) {
      if ((info.mode & 0o022) !== 0) throw new Error("writable by others");
      if ((info.mode & 0o077) !== 0) Deno.chmodSync(dir, 0o700);
    }
    try {
      Deno.removeSync(`${dir}/${GH_HOSTS_FILE}`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotCapable) return UNUSABLE_GH_CONFIG_DIR;
    throw new Error(
      `github_app_required: the private gh directory ${dir} cannot be used ` +
        `(${error instanceof Error ? error.message : String(error)})`,
    );
  }
  return dir;
}

/**
 * Filesystem probe for the container-aware fallback (Issue #4060).
 *
 * Inside the container the operator's configured paths do not exist —
 * `~/.config/gh-vibe` and the SSH key are host paths that are deliberately
 * never mounted. What IS mounted is the Vibe credential directory
 * (Issue #4064). With a probe supplied, an absent `gh_config_dir` falls back
 * to the mounted `…/credentials/gh` material, and an absent SSH key omits
 * `GIT_SSH_COMMAND` entirely so git uses the entrypoint's HTTPS+token
 * transport instead. Without a probe the resolution stays pure and applies
 * the configured values unconditionally (host-era semantics).
 */
export interface ServiceAccountEnvProbe {
  exists(path: string): boolean;
}

/** Options for {@link resolveServiceAccountEnv}. */
export interface ServiceAccountEnvOptions {
  probe?: ServiceAccountEnvProbe;
  /**
   * True when running inside the worker container. The fallback applies ONLY
   * there: on the host a configured-but-missing path must keep failing
   * loudly (a silent fall-through to ambient credentials is exactly the
   * Issue #3530 leak). The container stamps VIBE_IMAGE_AGENT_PROVIDERS into
   * the image environment, which {@link applyServiceAccountEnv} reads through
   * {@link runningInContainerImage} — a non-blank stamp, never mere presence
   * (Issue #1262).
   */
  inContainer?: boolean;
  /**
   * Directories to try before the legacy `~/.config/gh-runtime` copy when the
   * configured path is absent — the entrypoint's own staged copy, wherever
   * this launch put it (Issue #515: it moved to `${VIBE_SCRATCH_DIR}/gh` when
   * the container root filesystem became read-only). Highest priority first.
   * Candidates without a `hosts.yml` are skipped.
   */
  stagedGhConfigDirs?: string[];
}

/**
 * Git sends a `~/.netrc` login ahead of any credential helper, so a managed
 * host must not hold one for GitHub (Issue #6566). The content is never
 * reported.
 *
 * @throws Error when a netrc file holds such a login or cannot be read.
 */
export function refuseNetrcLogin(home: string): void {
  for (const name of [".netrc", "_netrc"]) {
    const path = `${home}/${name}`;
    let text: string;
    try {
      text = Deno.readTextFileSync(path);
    } catch (error) {
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
      ) continue;
      throw new Error(
        `github_app_required: ${path} cannot be read, so git may send a ` +
          "login from it ahead of the App token",
        { cause: error },
      );
    }
    // libcurl compares netrc keywords and hosts without case.
    if (
      /(^|\s)(machine\s+(?:\S+\.)?github\.com|default)(\s|$)/i.test(text)
    ) {
      throw new Error(
        `github_app_required: ${path} holds a GitHub login, which git would ` +
          "send ahead of the App token; an operator must remove it",
      );
    }
  }
}

/** Real filesystem probe used by {@link applyServiceAccountEnv}. */
const fsProbe: ServiceAccountEnvProbe = {
  exists(path: string): boolean {
    try {
      Deno.statSync(path);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Expand a leading `~` to the supplied home directory, mirroring the
 * `load-config` export script (`commands/load_config.ts`).
 */
export function expandHome(path: string, home: string): string {
  return path.replace(/^~/, home);
}

/**
 * Resolve the service-account env entries from the loaded config.
 *
 * Pure — no I/O. `home` is injected so tests need not touch `$HOME`.
 *
 * @param config - The `ghConfigDir` / `sshKeyPath` operator values.
 * @param home - Home directory used to expand a leading `~`.
 * @returns Entries to set; empty object when nothing is configured.
 */
export function resolveServiceAccountEnv(
  config: Pick<WorkerConfig, "ghConfigDir" | "sshKeyPath">,
  home: string,
  options: ServiceAccountEnvOptions = {},
): ServiceAccountEnv {
  const probe = options.inContainer ? options.probe : undefined;
  const env: ServiceAccountEnv = {};
  if (config.ghConfigDir) {
    const expanded = expandHome(config.ghConfigDir, home);
    if (!probe || probe.exists(expanded)) {
      env.GH_CONFIG_DIR = expanded;
    } else {
      // Container fallback (Issue #4060): the configured directory is a host
      // path that was never mounted. Prefer the WRITABLE runtime copy the
      // entrypoint staged (gh needs to write a config migration on every
      // fresh VM), then the read-only mount, then the configured value so
      // the failure stays loud and names the operator's own setting.
      const runtime = `${home}/${GH_RUNTIME_CONFIG_SUFFIX}`;
      const mounted = `${home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}/` +
        GH_CREDENTIAL_SUBDIR;
      // The staged copies this launch actually made come first (Issue #515):
      // the entrypoint no longer writes ${runtime} — that path is the image
      // layer — so a resolver that only knows the legacy location silently
      // falls through to the READ-ONLY mount, and gh's first-use config
      // migration then dies with "failed to write config after migration:
      // … read-only file system" (observed live, Issue #509 milestone).
      const staged = (options.stagedGhConfigDirs ?? []).find((candidate) =>
        candidate.length > 0 && probe.exists(`${candidate}/${GH_HOSTS_FILE}`)
      );
      if (staged) {
        env.GH_CONFIG_DIR = staged;
      } else if (probe.exists(`${runtime}/${GH_HOSTS_FILE}`)) {
        env.GH_CONFIG_DIR = runtime;
      } else if (probe.exists(`${mounted}/${GH_HOSTS_FILE}`)) {
        env.GH_CONFIG_DIR = mounted;
      } else {
        env.GH_CONFIG_DIR = expanded;
      }
    }
  }
  if (config.sshKeyPath) {
    const keyPath = expandHome(config.sshKeyPath, home);
    if (!probe || probe.exists(keyPath)) {
      // Git parses GIT_SSH_COMMAND with /bin/sh, so the key path must be
      // quoted (Issue #3661, SEC-a228ff008ed4) — an unquoted path with a
      // space picks up the wrong identity, and one with `;`/`$(…)` executes
      // on every git call.
      env.GIT_SSH_COMMAND = buildGitSshCommand(keyPath);
    }
    // Absent key: the contained worker has no SSH material by design — omit
    // the variable so git falls back to the entrypoint's HTTPS rewrite with
    // the mounted gh token.
  }
  return env;
}

/**
 * Build the service-account environment **without writing the process**
 * (Issue #967).
 *
 * The staging half still touches the filesystem — an unwritable
 * `GH_CONFIG_DIR` is rebuilt from the read-only mount, which is the whole
 * point of it — but the resulting variables are returned rather than applied,
 * so a test can assert on the map without mutating an environment every
 * parallel worker shares. {@link applyServiceAccountEnv} is this function
 * plus the application step.
 *
 * @param config - The `ghConfigDir` / `sshKeyPath` operator values.
 * @param home - Home directory override (defaults to the environment's `HOME`).
 * @param env - Reads `HOME`, the container stamp and the staged `gh` roots;
 *   defaults to the process environment.
 * @param managedGhConfigDir - Overrides the private `gh` directory used with
 *   `github_app_required`; tests only.
 * @returns The entries to establish; empty when nothing is configured.
 */
export function buildServiceAccountEnv(
  config: ServiceAccountConfig,
  home?: string,
  env: EnvLookup = processEnvLookup,
  managedGhConfigDir?: string,
): ServiceAccountEnv {
  const app = config.requiredGithubApp;
  if (app) {
    // Issue #6566: the operator's gh login and SSH key are neither staged nor
    // exported. Issue #5861: a field the operator left out is exported blank,
    // so an ambient value cannot stand in for it and every call is refused.
    return {
      GH_CONFIG_DIR: prepareManagedGhConfigDir(
        managedGhConfigDir ?? managedGhConfigDirFor(env),
      ),
      GIT_SSH_COMMAND: SSH_REFUSED_COMMAND,
      GITHUB_APP_ID: app.appId,
      GITHUB_APP_INSTALLATION_ID: app.installationId,
      GITHUB_APP_PRIVATE_KEY_PATH: expandHome(
        app.privateKeyPath,
        home ?? env("HOME") ?? "",
      ),
      [GITHUB_APP_REQUIRED_ENV]: "true",
    };
  }
  // Value, not presence (Issue #1262): a blank stamp is a host run, where a
  // configured-but-missing path must keep failing loudly rather than falling
  // through to the ambient credential (the Issue #3530 leak).
  const inContainer = runningInContainerImage(env);
  const homeDir = home ?? env("HOME") ?? "";
  const resolved = resolveServiceAccountEnv(config, homeDir, {
    probe: fsProbe,
    inContainer,
    stagedGhConfigDirs: stagedGhConfigDirsFromEnv(env),
  });
  const applied: ServiceAccountEnv = {};
  if (resolved.GH_CONFIG_DIR !== undefined) {
    // gh writes its config migration on first use, so a read-only directory
    // here is a startup failure, not a degraded mode (Issue #509): stage a
    // writable copy rather than hand gh a directory it cannot write.
    applied.GH_CONFIG_DIR = inContainer
      ? ensureWritableGhConfigDir(resolved.GH_CONFIG_DIR, homeDir, env)
      : resolved.GH_CONFIG_DIR;
  }
  if (resolved.GIT_SSH_COMMAND !== undefined) {
    applied.GIT_SSH_COMMAND = resolved.GIT_SSH_COMMAND;
  }
  return applied;
}

/**
 * Apply the service-account env to the current process so child `gh` and
 * `git` processes inherit it. Configured values override ambient env
 * (config wins — parity with the bash-era behaviour); unconfigured fields
 * leave the ambient env untouched. With `github_app_required` every ambient
 * GitHub token is removed (Issue #6566), and a failure to prepare refuses all
 * GitHub access before it is rethrown.
 *
 * With `handedToken`, inside the container image, a managed process runs on the
 * App installation token in `GH_TOKEN` and holds no App settings. Any other
 * token, or none, is refused.
 *
 * @param config - The loaded worker config.
 * @param home - Home directory override (defaults to the environment's `HOME`).
 * @param env - Environment lookup (defaults to the process environment).
 * @param options.handedToken - This command's launcher hands it its token
 *   ({@link HANDED_TOKEN_COMMANDS}).
 * @throws Error when a managed config cannot be prepared.
 */
export function applyServiceAccountEnv(
  config: ServiceAccountConfig,
  home?: string,
  env: EnvLookup = processEnvLookup,
  options: { handedToken?: boolean } = {},
): void {
  const handed = config.requiredGithubApp !== undefined &&
    options.handedToken === true && runningInContainerImage(env);
  // Read before the ambient tokens are removed.
  const handedToken = handed ? env("GH_TOKEN") ?? "" : "";
  // Removed first, so a failure below leaves no ambient token behind.
  if (config.requiredGithubApp) {
    for (const name of GITHUB_TOKEN_ENV_VARS) Deno.env.delete(name);
  }
  let built: ServiceAccountEnv;
  try {
    // Installation tokens only: never a forwarded PAT or OAuth login.
    if (handed && !handedToken.startsWith("ghs_")) {
      throw new Error(
        "github_app_required: this command needs the GitHub App installation " +
          "token its launcher hands it as GH_TOKEN, and " +
          (handedToken ? "GH_TOKEN is not one" : "GH_TOKEN is not set"),
      );
    }
    if (config.requiredGithubApp && runningInContainerImage(env)) {
      removeStagedLogin(home ?? env("HOME") ?? "", env);
    }
    if (config.requiredGithubApp) {
      refuseNetrcLogin(home ?? env("HOME") ?? "");
    }
    built = buildServiceAccountEnv(config, home, env);
  } catch (error) {
    if (config.requiredGithubApp) refuseAllGitHubAccess();
    throw error;
  }
  for (const [name, value] of Object.entries(built)) {
    Deno.env.set(name, value);
  }
  if (handed) {
    // Without them nothing here can mint the worker's wider identity.
    for (const name of GITHUB_APP_SETTING_ENV_VARS) Deno.env.delete(name);
    Deno.env.set("GH_TOKEN", handedToken);
    setRequiredGitToken(() => Promise.resolve(handedToken));
    return;
  }
  if (config.requiredGithubApp) {
    // Issue #5861: git reaches GitHub through its own chokepoint.
    setRequiredGitToken(mintRunScopedGhToken);
    const app = config.requiredGithubApp;
    const homeDir = home ?? env("HOME") ?? "";
    setManagedCredentialPolicy({
      coordinationRepositories: app.coordinationRepositories ?? [],
      healthFile: config.workDir
        ? managedCredentialHealthFile(config.workDir)
        : undefined,
    });
    registerManagedReadiness(
      config,
      expandHome(app.privateKeyPath, homeDir),
    );
    setAppWorkerIdentity({
      claimAssignee: app.claimAssignee,
      login: () =>
        getGitHubAppBotLogin({
          ...app,
          privateKeyPath: expandHome(app.privateKeyPath, homeDir),
        }),
    });
  }
}

/**
 * Where THIS launch staged the writable `gh` copy, highest priority first.
 *
 * The container entrypoint exports both variables; on the host neither is set
 * and the list is empty, so nothing changes there.
 */
function stagedGhConfigDirsFromEnv(env: EnvLookup): string[] {
  const scratch = env(SCRATCH_DIR_ENV);
  return [
    env("GH_CONFIG_DIR"),
    scratch ? `${scratch}/${GH_CREDENTIAL_SUBDIR}` : undefined,
  ].filter((dir): dir is string => dir !== undefined && dir.length > 0);
}

/**
 * Return a `GH_CONFIG_DIR` gh can write to.
 *
 * The resolved directory is returned untouched when it is already writable.
 * Otherwise — the read-only credential mount is the case that reaches here —
 * its `hosts.yml` is copied to the first writable staging candidate. This is
 * the worker's own belt to the entrypoint's braces: the two encode the same
 * staging decision in different languages, and when they disagree the run
 * dies at `gh api user` with a message no log carried (Issue #509).
 */
/**
 * Return a `GH_CONFIG_DIR` gh can actually use.
 *
 * The resolved directory is returned untouched when it already holds a
 * non-empty, writable `hosts.yml`. Otherwise the copy is rebuilt **from the
 * read-only credential mount** (Issue #564) — never from the broken copy,
 * which is what the first version of this fallback tried: with its source
 * already deleted it created empty directories and gave up, while the intact
 * credential sat on the mount unread and the run died.
 */
function ensureWritableGhConfigDir(
  dir: string,
  home: string,
  env: EnvLookup,
): string {
  if (isGhConfigDirUsable(dir)) return dir;
  return restageGhConfigDir({ home, env }) ?? dir;
}
