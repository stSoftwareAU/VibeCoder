/**
 * The worker's own GitHub credential in managed mode (`github_app_required`,
 * Issue #6566): capped to a role, verified, renewed with bounded retry, and
 * never replaced by another login.
 *
 * Uses Australian English throughout (behaviour, authorisation, etc.).
 */

import {
  capRolePermissions,
  findTokenWidening,
  type MintedRunToken,
  readAppInstallation,
  revokeInstallationToken,
} from "./agent_run_credential.ts";
import type { EnvLookup } from "./env_lookup.ts";
import { listBabysitterRepositories } from "./fleet_babysitter_repositories.ts";
import {
  APP_AUTH_REQUIRED_EVENT,
  type AuthEventLogger,
  type FetchFn,
  getInstallationToken,
  GitHubApiError,
  githubApiError,
  githubApiRequest,
  GitHubAppAuthRequiredError,
  type GitHubAppConfig,
  installationRepoNames,
  isGitHubAppConfigured,
  isTransientGitHubFailure,
  type RepositoryScope,
} from "./github_app_auth.ts";
import { defaultLogger } from "./logger.ts";
import {
  type CredentialFailureClass,
  recordCredentialFailure,
  recordCredentialSuccess,
} from "./managed_credential_health.ts";
import { redactSecrets } from "./secret_redaction.ts";

/**
 * The most the worker's own token may hold for the repositories it works on.
 * Administration is never above read: the worker only reads rulesets and
 * branch rules; changing them is an operator's `repo-settings-harden` run.
 */
export const COORDINATOR_ROLE_PERMISSIONS: Readonly<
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
  administration: "read",
  security_events: "read",
  vulnerability_alerts: "read",
  secret_scanning_alerts: "read",
  deployments: "read",
  environments: "read",
  members: "read",
});

/** The ceiling for a token that must never write. */
export const COORDINATOR_READ_PERMISSIONS: Readonly<Record<string, "read">> =
  Object.freeze({
    contents: "read",
    metadata: "read",
    issues: "read",
    pull_requests: "read",
  });

/** A token with less life than this is renewed. */
const REFRESH_MARGIN_MS = 10 * 60_000;
/** A held token is only handed out after a failed renewal with this much left. */
const MINIMUM_LIFE_MS = 30_000;
/** Waits between the attempts of one series (so three attempts). */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];
/** Longest `retry-after` a series waits out. */
const RETRY_AFTER_CAP_MS = 10_000;
/** Quiet time after a failed series. */
const COOL_DOWN_MS: Readonly<Record<CredentialFailureClass, number>> = {
  transient: 60_000,
  permanent: 5 * 60_000,
};
/** Distinct (identity, scope, role) entries held at once. */
const CACHE_LIMIT = 16;

/** What managed mode knows about this host. */
export interface ManagedCredentialPolicy {
  /** Repositories an unclaimed run coordinates across. */
  coordinationRepositories: readonly string[];
  /** Health ledger path; no ledger when omitted. */
  healthFile?: string;
}

/** Injectable effects. */
export interface ManagedCredentialDeps {
  fetchFn?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: AuthEventLogger;
}

interface KeyState {
  token?: { value: string; expiresAtMs: number };
  coolUntilMs: number;
  cause?: string;
  /** Events already logged in this cool-down. */
  logged: Set<string>;
}

let policy: ManagedCredentialPolicy | undefined;
const states = new Map<string, KeyState>();
const inFlight = new Map<string, Promise<string>>();

/**
 * Set (or clear) the process-wide managed credential policy.
 *
 * Also forgets every held token, cool-down and mint in progress, so a new
 * policy never serves a token minted under the old one. A mint still in flight
 * keeps writing only to its own, now orphaned, state.
 */
export function setManagedCredentialPolicy(
  next: ManagedCredentialPolicy | undefined,
): void {
  policy = next;
  states.clear();
  inFlight.clear();
}

/** Transient failures are worth retrying; everything else needs an operator. */
export function classifyCredentialFailure(
  err: unknown,
): CredentialFailureClass {
  return isTransientGitHubFailure(err) ? "transient" : "permanent";
}

/** Revoke, logging a failure: it must never hide the original outcome. */
export async function revokeOrReport(
  token: string,
  what: string,
  fetchFn: FetchFn,
  logger: AuthEventLogger = defaultLogger,
): Promise<void> {
  try {
    await revokeInstallationToken(token, fetchFn);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    logger.security(
      "GITHUB_APP_TOKEN_REVOKE_FAILED",
      `could not revoke ${what}: ${
        redactSecrets(cause.split(token).join("<redacted token>"))
      }`,
    );
  }
}

/** Why a minted token is wider than asked for, or `undefined` when it is not. */
function widerThanRequested(
  minted: MintedRunToken,
  repositories: RepositoryScope,
  requested: Readonly<Record<string, string>>,
  nowMs: number,
): string | undefined {
  const widening = findTokenWidening(minted, {
    ceiling: requested,
    ...(repositories ? { repositories } : {}),
    nowMs,
  });
  switch (widening?.kind) {
    case "expired":
      return "the token has already expired";
    case "permissions-unreported":
      return "GitHub did not report the token's permissions";
    case "unrequested":
      return `it grants ${widening.name}: ${widening.level}, which was not requested`;
    case "unknown-level":
      return `it grants an unknown permission level '${widening.level}'`;
    case "above":
      return `it grants ${widening.name}: ${widening.level}, above the requested ${widening.ceilingLevel}`;
    case "outside":
      return `it also reaches ${
        widening.repositories.join(", ")
      }, which was not requested`;
  }
  return repositories && minted.repositories === undefined
    ? "GitHub did not report the repositories the token reaches"
    : undefined;
}

/** Mint and verify against an installation already read. */
async function mintFor(
  cfg: GitHubAppConfig,
  installation: Awaited<ReturnType<typeof readAppInstallation>>,
  repositories: RepositoryScope,
  ceiling: Readonly<Record<string, string>>,
  fetchFn: FetchFn,
  now: () => number,
  logger: AuthEventLogger,
): Promise<MintedRunToken> {
  const permissions = capRolePermissions(ceiling, installation.installed);
  const minted = await getInstallationToken(
    installation.jwt,
    cfg.installationId,
    fetchFn,
    repositories,
    permissions,
  );
  const wider = widerThanRequested(minted, repositories, permissions, now());
  if (wider !== undefined) {
    await revokeOrReport(minted.token, "a refused token", fetchFn, logger);
    throw new Error(`Refusing the installation token GitHub issued: ${wider}`);
  }
  return minted;
}

/** Mint a token capped to `ceiling` for `repositories`, and verify it. */
export async function mintRoleToken(
  cfg: GitHubAppConfig,
  repositories: RepositoryScope,
  ceiling: Readonly<Record<string, string>>,
  fetchFn: FetchFn = globalThis.fetch,
  now: () => number = Date.now,
  logger: AuthEventLogger = defaultLogger,
): Promise<MintedRunToken> {
  const installation = await readAppInstallation(cfg, fetchFn);
  return await mintFor(
    cfg,
    installation,
    repositories,
    ceiling,
    fetchFn,
    now,
    logger,
  );
}

/** The installation's repositories, read with a throwaway metadata token. */
async function installedRepositories(
  cfg: GitHubAppConfig,
  jwt: string,
  fetchFn: FetchFn,
  logger: AuthEventLogger,
): Promise<ReadonlySet<string>> {
  const discovery = await getInstallationToken(
    jwt,
    cfg.installationId,
    fetchFn,
    undefined,
    { metadata: "read" },
  );
  try {
    return await listBabysitterRepositories(
      discovery.token,
      async (url, init) => {
        const response = await githubApiRequest(fetchFn, String(url), init!);
        if (response.ok) return response;
        const body = await response.text().catch(() => "");
        throw githubApiError(
          `App repository access check failed: HTTP ${response.status}`,
          response,
          body,
        );
      },
    );
  } finally {
    await revokeOrReport(
      discovery.token,
      "the repository listing token",
      fetchFn,
      logger,
    );
  }
}

/**
 * Mint over the coordination repositories, dropping any the App cannot reach:
 * GitHub refuses the whole mint when one named repository is not installed.
 */
async function mintCoordination(
  cfg: GitHubAppConfig,
  repositories: readonly string[],
  ceiling: Readonly<Record<string, string>>,
  fetchFn: FetchFn,
  now: () => number,
  logger: AuthEventLogger,
): Promise<MintedRunToken> {
  const installation = await readAppInstallation(cfg, fetchFn);
  const account = installation.accountLogin?.toLowerCase();
  const owned = (slug: string) =>
    account === undefined || slug.split("/")[0]!.toLowerCase() === account;
  let kept = repositories.filter(owned);
  const dropped = repositories.filter((slug) => !owned(slug));
  const reportDropped = () => {
    if (dropped.length === 0) return;
    logger.security(
      "GITHUB_APP_REPOSITORY_NOT_INSTALLED",
      `The GitHub App is not installed on ${
        dropped.join(", ")
      }; left out of the token.`,
    );
  };
  const nothingLeft = () => {
    reportDropped();
    return new Error(
      `the GitHub App is installed on none of the coordination repositories (${
        repositories.join(", ")
      })`,
    );
  };
  const mint = () =>
    mintFor(cfg, installation, kept, ceiling, fetchFn, now, logger);
  if (kept.length === 0) throw nothingLeft();
  let minted: MintedRunToken;
  try {
    minted = await mint();
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.status !== 422) throw err;
    const installed = await installedRepositories(
      cfg,
      installation.jwt,
      fetchFn,
      logger,
    );
    const reachable = (slug: string) => installed.has(slug.toLowerCase());
    const narrowed = kept.filter(reachable);
    // The 422 was about something else.
    if (narrowed.length === kept.length) throw err;
    dropped.push(...kept.filter((slug) => !reachable(slug)));
    kept = narrowed;
    if (kept.length === 0) throw nothingLeft();
    minted = await mint();
  }
  reportDropped();
  return minted;
}

/** Log the refusal once per cool-down and build it. */
function refusal(
  state: KeyState,
  logger: AuthEventLogger,
): GitHubAppAuthRequiredError {
  const error = new GitHubAppAuthRequiredError(state.cause ?? "unknown cause");
  if (!state.logged.has(APP_AUTH_REQUIRED_EVENT)) {
    state.logged.add(APP_AUTH_REQUIRED_EVENT);
    logger.security(APP_AUTH_REQUIRED_EVENT, error.message);
  }
  return error;
}

/** After a failure: the held token while it still works, else the refusal. */
function heldTokenOrRefuse(
  state: KeyState,
  nowMs: number,
  logger: AuthEventLogger,
): string {
  const held = state.token;
  if (held === undefined || held.expiresAtMs - nowMs <= MINIMUM_LIFE_MS) {
    throw refusal(state, logger);
  }
  const event = "GITHUB_APP_RENEWAL_DEFERRED";
  if (!state.logged.has(event)) {
    state.logged.add(event);
    logger.security(
      event,
      `Token renewal failed; using the current token until ${
        new Date(held.expiresAtMs).toISOString()
      }. Cause: ${state.cause}`,
    );
  }
  return held.value;
}

/** Record a finished series in the health ledger and log what it says. */
async function recordSeries(
  scope: string,
  outcome: { expiresAtMs: number } | {
    failureClass: CredentialFailureClass;
    cause: string;
  },
  nowMs: number,
  logger: AuthEventLogger,
): Promise<void> {
  const path = policy?.healthFile;
  if (path === undefined) return;
  let writeError: string | undefined;
  if ("expiresAtMs" in outcome) {
    const result = await recordCredentialSuccess(path, {
      scope,
      nowMs,
      expiresAtMs: outcome.expiresAtMs,
    });
    writeError = result.writeError;
    if (result.recovered) {
      logger.security(
        "GITHUB_APP_CREDENTIAL_RECOVERED",
        `The GitHub App credential for ${scope} is being issued again.`,
      );
    }
  } else {
    const result = await recordCredentialFailure(path, {
      ...outcome,
      scope,
      nowMs,
    });
    writeError = result.writeError;
    if (result.alert) {
      const { record } = result;
      const action = outcome.failureClass === "permanent"
        ? "Check the App ID, installation ID and key file, that the App is " +
          "installed on the repositories and its permissions, then run " +
          "`github-app-auth --operation readiness`."
        : "GitHub or the network has been failing; the worker keeps retrying " +
          "by itself.";
      logger.security(
        "GITHUB_APP_CREDENTIAL_ALERT",
        `${scope}: ${record.failureClass} failure, ` +
          `${record.consecutiveFailures} in a ` +
          `row since ${record.firstFailureAt}. Cause: ${record.cause}. ` +
          action,
      );
    }
  }
  if (writeError !== undefined) {
    logger.security("GITHUB_APP_CREDENTIAL_HEALTH_UNWRITTEN", writeError);
  }
}

/**
 * While over the cap, evict the soonest-expiring entry (expired ones first).
 * Never the one in use or one with a mint in flight: losing it would re-mint on
 * every call and forget its cool-down and held token.
 */
function pruneStates(current: string): void {
  while (states.size > CACHE_LIMIT) {
    let oldest: string | undefined;
    let oldestAt = Infinity;
    for (const [key, state] of states) {
      if (key === current || inFlight.has(key)) continue;
      const at = state.token?.expiresAtMs ?? state.coolUntilMs;
      if (at < oldestAt) {
        oldest = key;
        oldestAt = at;
      }
    }
    if (oldest === undefined) return;
    states.delete(oldest);
  }
}

/** One series of up to three attempts, then the cool-down if they all fail. */
async function renew(
  state: KeyState,
  scope: string,
  mint: () => Promise<MintedRunToken>,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  logger: AuthEventLogger,
): Promise<string> {
  for (let attempt = 0;; attempt++) {
    try {
      const minted = await mint();
      const expiresAtMs = minted.expiresAt.getTime();
      state.token = { value: minted.token, expiresAtMs };
      state.coolUntilMs = 0;
      state.cause = undefined;
      state.logged.clear();
      await recordSeries(scope, { expiresAtMs }, now(), logger);
      return minted.token;
    } catch (err) {
      const failureClass = classifyCredentialFailure(err);
      const delay = RETRY_DELAYS_MS[attempt];
      if (failureClass === "transient" && delay !== undefined) {
        const asked = err instanceof GitHubApiError
          ? err.retryAfterMs
          : undefined;
        await sleep(
          asked === undefined ? delay : Math.min(asked, RETRY_AFTER_CAP_MS),
        );
        continue;
      }
      state.cause = redactSecrets(
        err instanceof Error ? err.message : String(err),
      );
      state.coolUntilMs = now() + COOL_DOWN_MS[failureClass];
      state.logged.clear();
      await recordSeries(
        scope,
        { failureClass, cause: state.cause },
        now(),
        logger,
      );
      return heldTokenOrRefuse(state, now(), logger);
    }
  }
}

/** Refuse before any request is made. */
function refuseNow(cause: string, logger: AuthEventLogger): never {
  const error = new GitHubAppAuthRequiredError(cause);
  logger.security(APP_AUTH_REQUIRED_EVENT, error.message);
  throw error;
}

/** The cached, single-flight, renewing token for one role and scope. */
async function managedToken(
  env: EnvLookup,
  request: {
    role: "coordinator" | "read";
    repositories: readonly string[] | null;
    /** The repositories are the host's list, which may be narrowed. */
    coordination: boolean;
  },
  deps: ManagedCredentialDeps,
): Promise<string> {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? defaultLogger;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const sleep = deps.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const cfg = {
    appId: env("GITHUB_APP_ID"),
    installationId: env("GITHUB_APP_INSTALLATION_ID"),
    privateKeyPath: env("GITHUB_APP_PRIVATE_KEY_PATH"),
  };
  if (!isGitHubAppConfigured(cfg)) {
    refuseNow(
      "the App ID, installation ID and private key path are not all set",
      logger,
    );
  }
  const { role, repositories, coordination } = request;
  if (repositories !== null) {
    if (repositories.length === 0) {
      refuseNow(
        "Refusing to mint an installation token for an empty repository scope",
        logger,
      );
    }
    try {
      installationRepoNames(repositories);
    } catch (err) {
      refuseNow((err as Error).message, logger);
    }
  }
  const ceiling = role === "read"
    ? COORDINATOR_READ_PERMISSIONS
    : COORDINATOR_ROLE_PERMISSIONS;
  const slugs = repositories === null
    ? null
    : [...new Set(repositories.map((r) => r.trim().toLowerCase()))].sort();
  /** Names this request's entry in the health ledger. */
  const scope = coordination
    ? "coordination"
    : slugs === null
    ? "installation"
    : slugs.join(",");
  const key = JSON.stringify([
    cfg.appId,
    cfg.installationId,
    role,
    coordination,
    slugs ?? "*",
  ]);
  const state = states.get(key) ??
    { coolUntilMs: 0, logged: new Set<string>() };
  states.set(key, state);
  pruneStates(key);
  if (state.token && state.token.expiresAtMs - now() > REFRESH_MARGIN_MS) {
    return state.token.value;
  }
  if (state.coolUntilMs > now()) {
    return heldTokenOrRefuse(state, now(), logger);
  }
  let pending = inFlight.get(key);
  if (pending === undefined) {
    const mint = coordination && repositories !== null
      ? () =>
        mintCoordination(
          cfg,
          repositories,
          ceiling,
          fetchFn,
          now,
          logger,
        )
      : () => mintRoleToken(cfg, repositories, ceiling, fetchFn, now, logger);
    const started: Promise<string> = renew(
      state,
      scope,
      mint,
      now,
      sleep,
      logger,
    ).finally(() => {
      if (inFlight.get(key) === started) inFlight.delete(key);
    });
    inFlight.set(key, pending = started);
  }
  return await pending;
}

/** The host's coordination repositories, or `null` when it names none. */
function coordinationScope(): readonly string[] | null {
  const repositories = policy?.coordinationRepositories ?? [];
  return repositories.length === 0 ? null : repositories;
}

/**
 * The worker's token: write-capable for exactly `scope`, or for the
 * coordination repositories when no run is claimed. An unscoped token never
 * writes.
 *
 * @throws GitHubAppAuthRequiredError when no such token is available.
 */
export function mintManagedCoordinatorToken(
  env: EnvLookup,
  scope: RepositoryScope,
  deps: ManagedCredentialDeps = {},
): Promise<string> {
  const claimed = scope !== null && scope !== undefined;
  const repositories = claimed ? scope : coordinationScope();
  return managedToken(env, {
    role: repositories === null ? "read" : "coordinator",
    repositories,
    coordination: !claimed && repositories !== null,
  }, deps);
}
