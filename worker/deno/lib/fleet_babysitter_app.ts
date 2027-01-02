/** Mandatory GitHub App authentication for the fleet babysitter. */
import {
  type FetchFn,
  generateAppJWT,
  getInstallationToken,
} from "./github_app_auth.ts";
import { setRequiredGitToken } from "./git_timeout.ts";
import { setAppWorkerIdentity } from "./github_app_identity.ts";
import { mintRoleToken, revokeOrReport } from "./managed_credential.ts";
import { findTokenWidening } from "./agent_run_credential.ts";
import { fetchWithTimeout } from "./subprocess_timeout.ts";
import { listBabysitterRepositories } from "./fleet_babysitter_repositories.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** Discover access with a metadata-only token, never installed as the write token. */
export async function accessibleBabysitterRepositories(
  config: BabysitterAppConfig,
  fetchFn: FetchFn = globalThis.fetch,
): Promise<Set<string>> {
  const jwt = await generateAppJWT(
    config.appId,
    await Deno.readTextFile(config.privateKeyPath),
  );
  const minted = await getInstallationToken(
    jwt,
    config.installationId,
    fetchFn,
    undefined,
    { metadata: "read" },
  );
  return await listBabysitterRepositories(
    minted.token,
    fetchFn === globalThis.fetch ? fetchWithTimeout : fetchFn,
  );
}

export interface BabysitterAppConfig {
  appId: string;
  installationId: string;
  privateKeyPath: string;
}

export function appConfigPath(home: string): string {
  return `${home}/.vibe-coder/fleet-pr-babysitter/app.json`;
}

export function parseBabysitterAppConfig(value: unknown): BabysitterAppConfig {
  if (typeof value !== "object" || value === null) {
    throw new Error("Invalid babysitter App configuration");
  }
  const config = value as Record<string, unknown>;
  if (
    typeof config.appId !== "string" || !/^[1-9]\d*$/.test(config.appId) ||
    typeof config.installationId !== "string" ||
    !/^[1-9]\d*$/.test(config.installationId) ||
    typeof config.privateKeyPath !== "string" ||
    !config.privateKeyPath.startsWith("/")
  ) {
    throw new Error(
      "Invalid babysitter App configuration: expected App ID, installation ID and absolute private-key path",
    );
  }
  return {
    appId: config.appId,
    installationId: config.installationId,
    privateKeyPath: config.privateKeyPath,
  };
}

export async function readBabysitterAppConfig(
  home: string,
): Promise<BabysitterAppConfig> {
  const path = appConfigPath(home);
  try {
    return parseBabysitterAppConfig(JSON.parse(await Deno.readTextFile(path)));
  } catch (error) {
    throw new Error(
      `Cannot read babysitter App configuration at ${path}; run fleet-pr-babysitter/setup.sh: ${error}`,
    );
  }
}

/** Save non-secret App settings after setup verifies the installation. */
export async function writeBabysitterAppConfig(
  home: string,
  config: BabysitterAppConfig,
): Promise<void> {
  const verified = parseBabysitterAppConfig(config);
  const dir = `${home}/.vibe-coder/fleet-pr-babysitter`;
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = await Deno.makeTempFile({ dir, prefix: ".app-config-" });
  try {
    await Deno.writeTextFile(
      temporary,
      `${JSON.stringify(verified, null, 2)}\n`,
      { mode: 0o600 },
    );
    await Deno.rename(temporary, appConfigPath(home));
  } finally {
    await Deno.remove(temporary).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) {
        console.error(`Could not remove temporary App configuration: ${error}`);
      }
    });
  }
}

/** Add the verified bot locally without replacing existing fleet identities. */
export function addBabysitterLockTrust(
  config: Record<string, unknown>,
  bot: string,
): boolean {
  let changed = false;
  for (const key of ["fleet_pr_authors", "service_accounts"]) {
    const original = config[key];
    if (
      original !== undefined && original !== null &&
      (!Array.isArray(original) ||
        original.some((entry) => typeof entry !== "string"))
    ) {
      throw new Error(`${key} must be an array of login strings`);
    }
    const list = (original ?? []) as string[];
    // An empty service account list leaves the worker identity guard inactive.
    if (key === "service_accounts" && list.length === 0) continue;
    if (!list.some((entry) => entry.toLowerCase() === bot.toLowerCase())) {
      config[key] = [...list, bot];
      changed = true;
    }
  }
  return changed;
}

/** Atomically update only the local fleet-lock trust configuration. */
export async function configureBabysitterLockTrust(
  path: string,
  bot: string,
): Promise<boolean> {
  const actual = await Deno.realPath(path);
  const before = await Deno.readTextFile(actual);
  const config = JSON.parse(before);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Fleet configuration must be an object");
  }
  if (!addBabysitterLockTrust(config, bot)) return false;
  const mode = (await Deno.stat(actual)).mode;
  const dir = actual.slice(0, actual.lastIndexOf("/")) || "/";
  const temporary = await Deno.makeTempFile({
    dir,
    prefix: ".babysitter-config-",
  });
  try {
    await Deno.writeTextFile(temporary, `${JSON.stringify(config, null, 2)}\n`);
    if (mode !== null) await Deno.chmod(temporary, mode & 0o777);
    if (await Deno.readTextFile(actual) !== before) {
      throw new Error("Fleet configuration changed during setup; retry");
    }
    await Deno.rename(temporary, actual);
  } finally {
    await Deno.remove(temporary).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) {
        console.error(
          `Could not remove temporary fleet configuration: ${error}`,
        );
      }
    });
  }
  return true;
}

/** Verify the signing key's actual App identity before trusting its bot name. */
export async function babysitterAppIdentity(
  config: BabysitterAppConfig,
): Promise<string> {
  const info = await Deno.stat(config.privateKeyPath);
  if (!info.isFile || (info.mode !== null && (info.mode & 0o077) !== 0)) {
    throw new Error(
      "Babysitter App private key must be a file readable only by its owner",
    );
  }
  const jwt = await generateAppJWT(
    config.appId,
    await Deno.readTextFile(config.privateKeyPath),
  );
  const response = await fetchWithTimeout("https://api.github.com/app", {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "fleet-pr-babysitter",
    },
  });
  if (!response.ok) {
    throw new Error(
      `GitHub App identity check failed: HTTP ${response.status}`,
    );
  }
  const app = await response.json();
  if (
    String(app.id) !== config.appId || typeof app.slug !== "string" ||
    !/^[a-zA-Z0-9-]+$/.test(app.slug)
  ) {
    throw new Error("GitHub returned an invalid babysitter App identity");
  }
  return `${app.slug}[bot]`;
}

/**
 * The ceiling on the babysitter runner's write token (Issue #6566): it pushes,
 * merges, comments, labels, files issues and re-runs CI, and reads check runs
 * and commit statuses.
 */
export const BABYSITTER_RUNNER_PERMISSIONS: Readonly<
  Record<string, "read" | "write">
> = Object.freeze({
  contents: "write",
  pull_requests: "write",
  issues: "write",
  workflows: "write",
  actions: "write",
  checks: "read",
  statuses: "read",
  metadata: "read",
});

/** A held token with less life than this is renewed. */
const RENEWAL_MARGIN_MS = 10 * 60_000;
const UNAVAILABLE = "babysitter-app-auth-unavailable";

/** What a mint answers; a bare string has no known expiry. */
export type BabysitterToken = string | { token: string; expiresAt: Date };

/**
 * Start fail-closed, refreshing the installation token before it expires.
 *
 * The token this sets is the runner's write token, used for the runner's own
 * writes. It is NOT given to the babysitter agent, which gets its own read-only
 * token from {@link mintBabysitterAgentToken} (Issue #4572).
 */
export async function startBabysitterAppAuth(
  config: BabysitterAppConfig,
  mint?: () => Promise<BabysitterToken>,
  refreshMs = 5 * 60_000,
  repositories?: readonly string[],
  env: Pick<typeof Deno.env, "set" | "delete"> = Deno.env,
  deps: {
    fetchFn?: FetchFn;
    now?: () => number;
    setTimer?: (tick: () => Promise<void>, ms: number) => number;
    clearTimer?: (id: number) => void;
  } = {},
): Promise<() => void> {
  const now = deps.now ?? Date.now;
  // Do not let the generic gh wrapper replace this token or fall back to a
  // signed-in user when its own best-effort App minting fails.
  for (
    const name of [
      "GITHUB_APP_ID",
      "GITHUB_APP_INSTALLATION_ID",
      "GITHUB_APP_PRIVATE_KEY_PATH",
      "GITHUB_APP_REQUIRED",
      "GITHUB_TOKEN",
    ]
  ) env.delete(name);
  env.set("GH_TOKEN", UNAVAILABLE);

  let held: { token: string; expiresAtMs?: number } | undefined;
  const usable = () =>
    held !== undefined &&
    (held.expiresAtMs === undefined || held.expiresAtMs > now());
  // Replace any process-wide App state, which the deleted env can no longer
  // serve: git takes this token or nothing, and gh answers for no other App.
  setRequiredGitToken(() =>
    usable()
      ? Promise.resolve(held!.token)
      : Promise.reject(new Error("Babysitter App token is unavailable"))
  );
  setAppWorkerIdentity(undefined);

  const mintToken = mint ??
    (() =>
      mintRoleToken(
        config,
        repositories ?? null,
        BABYSITTER_RUNNER_PERMISSIONS,
        deps.fetchFn,
        now,
      ));
  const refresh = async () => {
    const expiresAtMs = held?.expiresAtMs;
    if (expiresAtMs !== undefined && expiresAtMs - now() > RENEWAL_MARGIN_MS) {
      return;
    }
    try {
      const minted = await mintToken();
      const next = typeof minted === "string"
        ? { token: minted }
        : { token: minted.token, expiresAtMs: minted.expiresAt.getTime() };
      if (!next.token) throw new Error("GitHub App token was empty");
      held = next;
      env.set("GH_TOKEN", next.token);
    } catch (error) {
      // A token of unknown expiry is not assumed to be still valid.
      if (held?.expiresAtMs !== undefined && usable()) {
        console.error(
          `Babysitter App token renewal failed; keeping the current token: ${
            redactSecrets(String(error))
          }`,
        );
        return;
      }
      held = undefined;
      env.set("GH_TOKEN", UNAVAILABLE);
      throw error;
    }
  };
  await refresh();
  const setTimer = deps.setTimer ??
    ((tick, ms) => setInterval(tick, ms) as unknown as number);
  const clearTimer = deps.clearTimer ?? ((id) => clearInterval(id));
  const timer = setTimer(
    () =>
      refresh().catch((error) =>
        console.error(`Babysitter App authentication refresh failed: ${error}`)
      ),
    refreshMs,
  );
  return () => {
    clearTimer(timer);
    setRequiredGitToken(undefined);
  };
}

/**
 * Permissions the babysitter agent's own token carries (Issue #4572).
 *
 * The agent only reads. Every write (labels, comments, pushes, merges) is made
 * by the runner with its own token, so the agent's credential cannot write.
 */
export const BABYSITTER_AGENT_PERMISSIONS: Readonly<Record<string, string>> =
  Object.freeze({
    contents: "read",
    pull_requests: "read",
    issues: "read",
    checks: "read",
    actions: "read",
  });

/**
 * Mint the babysitter agent's own read-only token, reaching the PR's
 * repository (Issue #4572) and any same-owner cargo git dependencies the
 * caller names (Issue #5704).
 *
 * The agent only reads; every write is the runner's. The token is freshly
 * minted for one repository and its expiry is returned so the caller can end
 * the session before the credential expires.
 *
 * Fails closed: GitHub must report the permissions it granted, none above
 * "read", and the repositories reached, none unrequested. A refused token is
 * revoked.
 *
 * @param config - Babysitter App credentials that sign the token request.
 * @param repo - `owner/repo` slug the token may reach.
 * @param fetchFn - Optional fetch function (injectable for testing).
 * @param dependencies - Further `owner/repo` slugs the token may read, such as
 *   private cargo git dependencies; the caller limits them to the installation.
 * @returns The read-only installation token and GitHub's expiry timestamp.
 * @throws Error when GitHub reports no permissions or repositories, or grants a
 *   wider token than requested.
 */
export async function mintBabysitterAgentToken(
  config: BabysitterAppConfig,
  repo: string,
  fetchFn: FetchFn = globalThis.fetch,
  dependencies: readonly string[] = [],
): Promise<{ token: string; expiresAt: Date }> {
  const jwt = await generateAppJWT(
    config.appId,
    await Deno.readTextFile(config.privateKeyPath),
  );
  const repositories = [repo, ...dependencies];
  const minted = await getInstallationToken(
    jwt,
    config.installationId,
    fetchFn,
    repositories,
    BABYSITTER_AGENT_PERMISSIONS,
  );
  const refusal = agentTokenRefusal(minted, repositories);
  if (refusal !== undefined) {
    await revokeOrReport(minted.token, "a refused token", fetchFn);
    throw new Error(refusal);
  }
  return { token: minted.token, expiresAt: minted.expiresAt };
}

/** Why the agent token must be refused, or `undefined` when it may be used. */
function agentTokenRefusal(
  minted: Awaited<ReturnType<typeof getInstallationToken>>,
  repositories: readonly string[],
): string | undefined {
  const widening = findTokenWidening(minted, {
    // GitHub reports `metadata: read` on every installation token.
    ceiling: { ...BABYSITTER_AGENT_PERMISSIONS, metadata: "read" },
    repositories,
    nowMs: Date.now(),
  });
  const granted = "GitHub granted the babysitter agent token";
  switch (widening?.kind) {
    case "expired":
      return "GitHub returned a babysitter agent token that has already expired";
    case "permissions-unreported":
      return "GitHub did not report the permissions granted to the babysitter agent token; cannot confirm it is read-only";
    case "unrequested":
      return `${granted} ${widening.name}: ${widening.level}, which was not requested; it must be read-only`;
    case "unknown-level":
      return `${granted} an unknown permission level '${widening.level}'`;
    case "above":
      return `${granted} ${widening.name}: ${widening.level}; it must be read-only`;
    case "outside":
      return `${granted} access to ${
        widening.repositories.join(", ")
      }, which was not requested`;
  }
  return minted.repositories === undefined
    ? "GitHub did not report the repositories the babysitter agent token reaches"
    : undefined;
}
