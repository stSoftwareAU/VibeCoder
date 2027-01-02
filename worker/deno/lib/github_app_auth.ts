/**
 * GitHub App JWT and installation token generation.
 *
 * Issue #958: Creates short-lived installation access tokens from the
 * GitHub App private key. Tokens auto-rotate — no manual refresh needed.
 *
 * Issue #1391: a token may also be **scoped to a set of repositories**. An
 * installation token minted with no body carries the App's permissions on
 * *every* repository the installation covers — a whole organisation, for a
 * run that is only ever meant to write to one repo. `write_repo_allowlist.ts`
 * contains that blast radius in code; the repository scope contains it in the
 * credential itself, so a write that slips past the code layer is refused by
 * GitHub rather than performed. Callers pass `owner/repo` slugs; the API takes
 * bare names resolved against the installation's account, and
 * {@link installationRepoNames} is the one place that conversion happens.
 *
 * Issue #4572: a token may also be **limited to a set of permissions**. The
 * `permissions` field caps what the token can do (e.g. read-only), so a
 * credential given to an agent that only reads cannot write, even inside its
 * repository. Its request body is built from whichever of the two fields are
 * present.
 *
 * Uses Deno's built-in Web Crypto API (RS256) — no external dependencies.
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import type { Logger } from "../types.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { defaultLogger } from "./logger.ts";
import { fetchWithTimeout } from "./subprocess_timeout.ts";
import { isTransientNetworkFailure } from "./transient_network_failure.ts";

/** The ambient variables `gh` and GitHub clients take a token from. */
export const GITHUB_TOKEN_ENV_VARS: readonly string[] = Object.freeze([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
]);

/** Timeout for GitHub API fetch calls: 30 seconds. */
const GITHUB_API_TIMEOUT_MS = 30_000;

/** Headers GitHub's REST API expects on every call (Accept and API version). */
export const GITHUB_API_HEADERS: Readonly<Record<string, string>> = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

/**
 * Send one request to GitHub. The timeout applies only to the real `fetch`; an
 * injected function is called as given.
 */
export function githubApiRequest(
  fetchFn: FetchFn,
  url: string,
  init: RequestInit,
): Promise<Response> {
  return fetchFn === globalThis.fetch
    ? fetchWithTimeout(url, init, GITHUB_API_TIMEOUT_MS)
    : fetchFn(url, init);
}

/** Max characters of a token-exchange error body kept in the thrown message. */
const TOKEN_EXCHANGE_ERROR_BODY_LIMIT = 400;

/** Marker appended when a token-exchange error body is truncated. */
const TOKEN_EXCHANGE_ERROR_BODY_ELISION = "…[truncated]";

/** Function signature for fetch — injectable for testing. */
export type FetchFn = (
  url: string | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Cached installation token with its expiry.
 *
 * Issue #38 (SEC-0f7d3c9a4e21): the identity is part of the cache *key* so a
 * request for a different App or installation can never be served another
 * identity's credential — a cross-tenant leak that would fail silently.
 * Issue #1391 puts the repository scope in that key for the same reason: a
 * narrowly-scoped run must never be handed the wider token a previous claim
 * minted.
 */
interface CachedToken {
  token: string;
  expiresAt: Date;
}

/**
 * In-memory token cache, keyed by minting identity **and** repository scope.
 *
 * A map rather than a single entry because concurrent slots (Issue #4175) each
 * hold their own write-repo allowlist, so two live claims legitimately need two
 * differently-scoped tokens; a single entry would be re-minted on every `gh`
 * call as the slots alternated.
 */
const tokenCache = new Map<string, CachedToken>();

/**
 * Distinct (identity, scope) tokens kept in memory at once.
 *
 * Bounded so a long-lived process cannot accumulate credentials: well above
 * the handful of concurrent slots a host runs, far below unbounded growth.
 */
const TOKEN_CACHE_LIMIT = 16;

/** Refresh buffer — refresh token if it expires within this many ms. */
const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Reset the in-memory token cache.
 *
 * Discards every entry — token, expiry, minting identity and scope — so a
 * reset can never leave a stale identity behind. Exposed for testing only.
 */
export function resetTokenCache(): void {
  tokenCache.clear();
}

/**
 * The cache key for one minting identity and repository scope.
 *
 * `null`/`undefined` scope is the unscoped token and gets its own key, so an
 * unscoped entry can never satisfy a scoped request (or the reverse).
 */
function tokenCacheKey(
  appId: string,
  installationId: string,
  repositories: RepositoryScope,
): string {
  const scope = repositories === null || repositories === undefined
    ? "*"
    : JSON.stringify(installationRepoNames(repositories));
  return JSON.stringify([appId, installationId, scope]);
}

/** Drop expired entries, then evict the soonest-expiring while over the cap. */
function pruneTokenCache(): void {
  const now = Date.now();
  for (const [key, entry] of tokenCache) {
    if (entry.expiresAt.getTime() <= now) tokenCache.delete(key);
  }
  while (tokenCache.size > TOKEN_CACHE_LIMIT) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, entry] of tokenCache) {
      const at = entry.expiresAt.getTime();
      if (at < oldestAt) {
        oldestAt = at;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) return;
    tokenCache.delete(oldestKey);
  }
}

/**
 * The repositories a token may reach: `owner/repo` slugs, or `null`/`undefined`
 * for an unscoped token carrying the installation's full reach.
 */
export type RepositoryScope = readonly string[] | null | undefined;

/**
 * Convert `owner/repo` slugs to the bare repository names the API expects.
 *
 * GitHub resolves the `repositories` field against the installation's own
 * account, so only the name after the owner is sent. The result is
 * de-duplicated and sorted, which also makes it a stable cache key.
 *
 * Fails loud on anything that is not exactly `owner/repo` (Issue #1391): a
 * malformed slug silently dropped from the scope would widen — or wrongly
 * narrow — the credential, and neither may pass as success.
 *
 * @param repositories - `owner/repo` slugs the token may reach.
 * @throws Error when a slug is blank or is not of the form `owner/repo`.
 */
export function installationRepoNames(
  repositories: readonly string[],
): string[] {
  const names = new Set<string>();
  for (const slug of repositories) {
    const parts = slug.trim().split("/");
    if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
      throw new Error(
        `Cannot scope an installation token to '${slug}': expected owner/repo`,
      );
    }
    names.add(parts[1]!);
  }
  return [...names].sort();
}

/**
 * Generate a JWT from the App private key (RS256).
 *
 * Uses Deno's built-in Web Crypto API — no external dependencies.
 *
 * @param appId - The GitHub App ID (issuer)
 * @param privateKeyPem - PEM-encoded RSA private key string
 * @returns Signed JWT string
 */
export async function generateAppJWT(
  appId: string,
  privateKeyPem: string,
): Promise<string> {
  if (!appId || appId.trim() === "") {
    throw new Error("appId must not be empty");
  }

  const cryptoKey = await importPrivateKey(privateKeyPem);

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: appId,
    iat: now - 60,
    exp: now + 600,
  };

  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );

  const encodedSignature = arrayBufferToBase64url(signature);
  return `${signingInput}.${encodedSignature}`;
}

/** A GitHub API refusal with the status a caller needs to classify it (Issue #6566). */
export class GitHubApiError extends Error {
  status: number;
  rateLimited: boolean;
  retryAfterMs?: number;
  constructor(
    message: string,
    status: number,
    opts: { rateLimited?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.status = status;
    this.rateLimited = opts.rateLimited ?? false;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}

/** Rate-limit facts from a refusal; a malformed `retry-after` is ignored. */
function rateLimitFacts(
  response: Response,
  body: string,
): { rateLimited: boolean; retryAfterMs?: number } {
  const retryAfter = response.headers.get("retry-after");
  const rateLimited = response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        retryAfter !== null ||
        /rate limit/i.test(summariseTokenExchangeErrorBody(body))));
  return {
    rateLimited,
    ...(retryAfter !== null && /^\d+$/.test(retryAfter.trim())
      ? { retryAfterMs: Number(retryAfter.trim()) * 1000 }
      : {}),
  };
}

/** A refusal carrying the status and rate-limit facts (Issue #6566). */
export function githubApiError(
  message: string,
  response: Response,
  body = "",
): GitHubApiError {
  return new GitHubApiError(
    message,
    response.status,
    rateLimitFacts(response, body),
  );
}

/**
 * Whether a failure may pass on its own: a network fault, a timeout, a 408,
 * 425, 5xx or rate limit. Every other refusal is permanent (Issue #6566).
 */
export function isTransientGitHubFailure(err: unknown): boolean {
  if (err instanceof GitHubApiError) {
    return err.rateLimited || [408, 425, 429].includes(err.status) ||
      err.status >= 500;
  }
  // `fetch` raises TypeError for a network fault.
  if (err instanceof TypeError) return true;
  if (
    (err instanceof Error || err instanceof DOMException) &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  // The first form is what `fetchWithTimeout` throws.
  return message.startsWith("Request timed out after ") ||
    isTransientNetworkFailure(message);
}

/**
 * Exchange the JWT for an installation access token.
 *
 * Makes a single API call to GitHub:
 *   POST /app/installations/{id}/access_tokens
 *
 * @param jwt - Signed JWT from generateAppJWT
 * @param installationId - GitHub App installation ID
 * @param fetchFn - Optional fetch function (injectable for testing)
 * @param repositories - `owner/repo` slugs the token may reach (Issue #1391).
 *   Omitted or `null` mints the installation's full, unscoped reach.
 * @param permissions - Permissions to cap the token at, as GitHub names them
 *   (e.g. `{ contents: "read" }`) (Issue #4572). Omitted keeps GitHub's default
 *   of the App's full permissions. An empty object is refused, because GitHub
 *   would then mint the full-permission token.
 * @returns Token string, expiry timestamp, and the permissions GitHub granted
 *   the token (Issue #2892: callers that need specific scopes check these
 *   rather than discovering a gap only when a later API call is refused).
 *   `repositories` is the `full_name` (`owner/repo`) of each repository GitHub
 *   reports the token reaches (Issue #5879). It is present only when the
 *   response carries a `repositories` array, so callers that must confirm a
 *   single-repository scope check it and refuse when it is absent.
 *   `repositoryIds` holds the immutable repository IDs, present only when every
 *   entry reports one (Issue #5879).
 * @throws Error when the repository or permission scope is present but empty,
 *   or holds a malformed slug
 */
export async function getInstallationToken(
  jwt: string,
  installationId: string,
  fetchFn: FetchFn = globalThis.fetch,
  repositories: RepositoryScope = undefined,
  permissions?: Readonly<Record<string, string>>,
): Promise<
  {
    token: string;
    expiresAt: Date;
    permissions?: Record<string, string>;
    repositories?: string[];
    repositoryIds?: number[];
  }
> {
  if (!installationId || installationId.trim() === "") {
    throw new Error("installationId must not be empty");
  }

  const url =
    `https://api.github.com/app/installations/${installationId}/access_tokens`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${jwt}`,
    ...GITHUB_API_HEADERS,
  };

  // A caller that asked for a scope but named no repository wants a token that
  // may write nowhere. GitHub has no spelling for that, and minting the
  // unscoped token instead would hand back the widest credential in answer to
  // the narrowest request — so refuse rather than silently widen.
  const requestFields: Record<string, unknown> = {};
  if (repositories !== null && repositories !== undefined) {
    const names = installationRepoNames(repositories);
    if (names.length === 0) {
      throw new Error(
        "Refusing to mint an installation token for an empty repository scope",
      );
    }
    requestFields.repositories = names;
  }
  // Issue #4572: an empty permission object would make GitHub mint the
  // full-permission token, so it is refused for the same reason as above.
  if (permissions !== undefined) {
    if (Object.keys(permissions).length === 0) {
      throw new Error(
        "Refusing to mint an installation token for an empty permission scope",
      );
    }
    requestFields.permissions = permissions;
  }
  let body: string | undefined;
  if (Object.keys(requestFields).length > 0) {
    body = JSON.stringify(requestFields);
    headers["Content-Type"] = "application/json";
  }

  const fetchInit: RequestInit = {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body }),
  };

  const response = await githubApiRequest(fetchFn, url, fetchInit);

  if (response.status !== 201) {
    const body = await response.text();
    throw githubApiError(
      `GitHub API returned ${response.status} exchanging JWT for installation token: ` +
        summariseTokenExchangeErrorBody(body),
      response,
      body,
    );
  }

  const data = await response.json();
  if (!data.token || typeof data.token !== "string") {
    throw new Error(
      "GitHub API response missing token field in installation token exchange",
    );
  }
  if (!data.expires_at) {
    throw new Error(
      "GitHub API response missing expires_at field in installation token exchange",
    );
  }

  // Issue #5879: the repositories the token reaches, by `full_name`. Included
  // only when GitHub sent the array, so existing callers see the same shape.
  // A malformed entry is refused rather than dropped: a shorter list could pass
  // a single-repository check that the full response would fail.
  // Issue #5879: each reached repository's immutable `id` is read alongside its
  // name, so a run can be pinned to the repository it first reached rather than
  // to whatever later holds the same name. The IDs are returned only when every
  // entry carries a valid one, so a partial list never passes for a full one.
  let reachedRepositories: string[] | undefined;
  let reachedRepositoryIds: number[] | undefined;
  if (data.repositories !== undefined) {
    if (!Array.isArray(data.repositories)) {
      throw new Error(
        "GitHub API response has a non-array repositories field in installation token exchange",
      );
    }
    const reached: Array<{ fullName: string; id: number | undefined }> = data
      .repositories.map(
        (
          repo: unknown,
          index: number,
        ): { fullName: string; id: number | undefined } => {
          const fullName = repo !== null && typeof repo === "object"
            ? (repo as { full_name?: unknown }).full_name
            : undefined;
          if (typeof fullName !== "string") {
            throw new Error(
              `GitHub API response has no string repositories[${index}].full_name in installation token exchange`,
            );
          }
          const id = repo !== null && typeof repo === "object"
            ? (repo as { id?: unknown }).id
            : undefined;
          if (
            id !== undefined &&
            (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
          ) {
            throw new Error(
              `GitHub API response has a non-integer repositories[${index}].id in installation token exchange`,
            );
          }
          return { fullName, id: id as number | undefined };
        },
      );
    reachedRepositories = reached.map((entry) => entry.fullName);
    if (reached.every((entry) => entry.id !== undefined)) {
      reachedRepositoryIds = reached.map((entry) => entry.id as number);
    }
  }

  return {
    token: data.token,
    expiresAt: new Date(data.expires_at),
    permissions: data.permissions && typeof data.permissions === "object"
      ? data.permissions
      : undefined,
    ...(reachedRepositories === undefined
      ? {}
      : { repositories: reachedRepositories }),
    ...(reachedRepositoryIds === undefined
      ? {}
      : { repositoryIds: reachedRepositoryIds }),
  };
}

/**
 * High-level: get a valid installation token, refreshing if needed.
 *
 * Caches the token in memory and only refreshes when the cached token
 * expires within 5 minutes (the refresh buffer).
 *
 * @param appId - The GitHub App ID
 * @param installationId - GitHub App installation ID
 * @param privateKeyPath - File system path to the PEM private key
 * @param fetchFn - Optional fetch function (injectable for testing)
 * @param repositories - `owner/repo` slugs the token may reach (Issue #1391).
 *   Part of the cache key, so a narrower scope never reuses a wider token.
 * @returns Valid installation access token string
 */
export async function ensureValidToken(
  appId: string,
  installationId: string,
  privateKeyPath: string,
  fetchFn: FetchFn = globalThis.fetch,
  repositories: RepositoryScope = undefined,
): Promise<string> {
  // Return cached token only when it was minted for THIS identity and THIS
  // repository scope, and is still valid (not expiring within the buffer).
  // Any mismatch is a cache miss and falls through to a fresh mint below.
  const cacheKey = tokenCacheKey(appId, installationId, repositories);
  const cachedToken = tokenCache.get(cacheKey);
  if (cachedToken !== undefined) {
    const msUntilExpiry = cachedToken.expiresAt.getTime() - Date.now();
    if (msUntilExpiry > REFRESH_BUFFER_MS) {
      return cachedToken.token;
    }
  }

  // Read private key from disk
  let pemContents: string;
  try {
    pemContents = await Deno.readTextFile(privateKeyPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to read private key file at ${privateKeyPath}: ${message}`,
    );
  }

  if (!pemContents || pemContents.trim() === "") {
    throw new Error(
      `private key file at ${privateKeyPath} is empty`,
    );
  }

  // Generate JWT and exchange for installation token
  const jwt = await generateAppJWT(appId, pemContents);
  const result = await getInstallationToken(
    jwt,
    installationId,
    fetchFn,
    repositories,
  );

  // Cache the new token under the identity and scope it was minted for
  tokenCache.set(cacheKey, {
    token: result.token,
    expiresAt: result.expiresAt,
  });
  pruneTokenCache();

  return result.token;
}

// =============================================================================
// Configuration Check and Subprocess Token Helper
// =============================================================================

/**
 * Fully-configured GitHub App credentials — all three values present.
 *
 * The narrowed result of {@link isGitHubAppConfigured}: callers that pass the
 * guard can read these fields as `string` without non-null assertions.
 */
export interface GitHubAppConfig {
  appId: string;
  installationId: string;
  privateKeyPath: string;
}

/** Possibly-incomplete GitHub App credentials, as read from args/env. */
export interface MaybeGitHubAppConfig {
  appId?: string | null;
  installationId?: string | null;
  privateKeyPath?: string | null;
}

/**
 * Check whether GitHub App authentication is configured.
 *
 * Returns true only if all three required values are non-empty strings.
 * Issue #959: Used by gh_auth.ts and commands/github_app_auth.ts.
 *
 * Issue #2795: This is a type predicate (`config is GitHubAppConfig`), so a
 * caller inside the `true` branch reads `config.appId` etc. as `string`
 * without non-null assertions — the invariant is verified by the compiler
 * rather than asserted away.
 */
export function isGitHubAppConfigured(
  config: MaybeGitHubAppConfig,
): config is GitHubAppConfig {
  return !!(
    config.appId && config.appId.trim() !== "" &&
    config.installationId && config.installationId.trim() !== "" &&
    config.privateKeyPath && config.privateKeyPath.trim() !== ""
  );
}

/** Name of the security event emitted when App auth degrades to ambient auth. */
export const APP_AUTH_FALLBACK_EVENT = "GITHUB_APP_AUTH_FALLBACK";

/** Name of the security event emitted when a required App token is refused. */
export const APP_AUTH_REQUIRED_EVENT = "GITHUB_APP_AUTH_REQUIRED";

/**
 * Set to `true` when the operator chose `github_app_required` (Issue #5861).
 * Worker-only: an agent child never holds the App key, so it must not inherit
 * a flag that would refuse the scoped token it was given.
 */
export const GITHUB_APP_REQUIRED_ENV = "GITHUB_APP_REQUIRED";

/** Whether the operator requires App authentication (Issue #5861). */
export function isGitHubAppRequired(
  env: EnvLookup = processEnvLookup,
): boolean {
  return env(GITHUB_APP_REQUIRED_ENV) === "true";
}

/**
 * App authentication is required and no token could be minted (Issue #5861).
 * There is no fallback: the call that needed the token must not run.
 */
export class GitHubAppAuthRequiredError extends Error {
  override name = "GitHubAppAuthRequiredError";
  constructor(cause: string) {
    super(
      "GitHub App authentication is required (github_app_required) but no " +
        `installation token is available: ${cause}. Refusing to use any other ` +
        "GitHub login.",
    );
  }
}

/** Minimal logger surface needed to announce an authentication degradation. */
export type AuthEventLogger = Pick<Logger, "security">;

/**
 * Get a GitHub App installation token for injection into subprocess env.
 *
 * Returns a token string if GitHub App is configured and token generation
 * succeeds, or undefined if not configured or if token generation fails.
 *
 * Issue #959: Used by gh_wrapper.ts and github.ts to inject GH_TOKEN.
 * Unmanaged hosts only: with `github_app_required` the credential comes from
 * `managed_credential.ts` (Issue #6566), which never falls back.
 *
 * Issue #3644: a minting failure is never swallowed. Both callers treat
 * `undefined` as "App not configured" and fall back to ambient `gh` auth,
 * so a failure here silently re-credentials every later call as whatever
 * token sits in `GH_CONFIG_DIR` — the exact drift `identity_guard.ts`
 * exists to catch. The degradation is therefore announced as a `[SECURITY]`
 * event so it is visible in the run log and reconstructable afterwards.
 *
 * @param logger - Sink for the fallback security event (injectable for testing)
 * @param repositories - `owner/repo` slugs the token may reach (Issue #1391).
 *   `gh_spawn.ts` derives this from the run's write-repo allowlist, so the
 *   credential the subprocess receives cannot reach a repo the run may not
 *   write to. `null`/omitted keeps the installation's full reach.
 */
export async function getGhTokenForSubprocess(
  appId?: string,
  installationId?: string,
  privateKeyPath?: string,
  logger: AuthEventLogger = defaultLogger,
  repositories: RepositoryScope = undefined,
): Promise<string | undefined> {
  const config = { appId, installationId, privateKeyPath };
  if (!isGitHubAppConfigured(config)) {
    // Not configured is a deliberate operator choice, not a failure — the
    // caller is meant to use ambient auth, so there is nothing to report.
    return undefined;
  }

  try {
    return await ensureValidToken(
      config.appId,
      config.installationId,
      config.privateKeyPath,
      globalThis.fetch,
      repositories,
    );
  } catch (err) {
    // The guard above established the App IS configured, so reaching here is
    // a genuine failure — unreadable or malformed PEM, clock skew, a 401/5xx
    // on the installation-token exchange — not "App not configured".
    const message = err instanceof Error ? err.message : String(err);
    logger.security(
      APP_AUTH_FALLBACK_EVENT,
      `GitHub App token minting failed (appId=${config.appId} ` +
        `installationId=${config.installationId} scope=${
          repositories === null || repositories === undefined
            ? "<unscoped>"
            : repositories.join(",")
        }); falling back to ambient gh ` +
        `authentication, so subsequent calls may run as a different identity ` +
        `with broader permissions. Cause: ${message}`,
    );
    return undefined;
  }
}

/**
 * The login GitHub shows for this App's own actions, `<slug>[bot]`
 * (Issue #5861). `GET /user` refuses an installation token, so the identity is
 * read from the App itself with its signed JWT.
 */
export async function getGitHubAppBotLogin(
  config: MaybeGitHubAppConfig,
  fetchFn: FetchFn = globalThis.fetch,
): Promise<string> {
  if (!isGitHubAppConfigured(config)) {
    throw new GitHubAppAuthRequiredError(
      "the App ID, installation ID and private key path are not all set",
    );
  }
  const jwt = await generateAppJWT(
    config.appId,
    await Deno.readTextFile(config.privateKeyPath),
  );
  const response = await githubApiRequest(
    fetchFn,
    "https://api.github.com/app",
    { headers: { Authorization: `Bearer ${jwt}`, ...GITHUB_API_HEADERS } },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `GitHub App identity check failed: HTTP ${response.status}`,
    );
  }
  const app = await response.json();
  if (typeof app?.slug !== "string" || app.slug === "") {
    throw new Error("GitHub App identity check returned no slug");
  }
  return `${app.slug}[bot]`;
}

// =============================================================================
// Internal Helpers
// =============================================================================

/**
 * Summarise a GitHub token-exchange error body for interpolation into a
 * thrown Error (Issue #197).
 *
 * Prefer the structured `message` field when the body is JSON and that
 * field is a string; otherwise fall back to a truncated raw snippet.
 * Never throws — a parse failure must not mask the original HTTP status.
 */
function summariseTokenExchangeErrorBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed !== "") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "message" in parsed &&
        typeof (parsed as { message: unknown }).message === "string"
      ) {
        return truncateTokenExchangeErrorBody(
          (parsed as { message: string }).message,
        );
      }
    } catch {
      // Non-JSON body — fall through to the truncated raw text.
    }
  }
  return truncateTokenExchangeErrorBody(body);
}

/** Truncate an error-body snippet and mark the elision explicitly. */
function truncateTokenExchangeErrorBody(text: string): string {
  if (text.length <= TOKEN_EXCHANGE_ERROR_BODY_LIMIT) {
    return text;
  }
  return text.slice(0, TOKEN_EXCHANGE_ERROR_BODY_LIMIT) +
    TOKEN_EXCHANGE_ERROR_BODY_ELISION;
}

/**
 * Import a PEM-encoded RSA private key as a CryptoKey for RS256 signing.
 */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  // Strip PEM headers/footers and whitespace
  const pemHeader = "-----BEGIN RSA PRIVATE KEY-----";
  const pemFooter = "-----END RSA PRIVATE KEY-----";

  // Support both PKCS#1 and PKCS#8 formats
  const isPkcs1 = pem.includes(pemHeader);
  const isPkcs8 = pem.includes("-----BEGIN PRIVATE KEY-----");

  if (!isPkcs1 && !isPkcs8) {
    throw new Error(
      "Invalid private key PEM format: expected RSA PRIVATE KEY or PRIVATE KEY header",
    );
  }

  let b64: string;
  let format: "pkcs1" | "pkcs8";

  if (isPkcs8) {
    b64 = pem
      .replace("-----BEGIN PRIVATE KEY-----", "")
      .replace("-----END PRIVATE KEY-----", "")
      .replace(/\s/g, "");
    format = "pkcs8";
  } else {
    b64 = pem
      .replace(pemHeader, "")
      .replace(pemFooter, "")
      .replace(/\s/g, "");
    format = "pkcs1";
  }

  const binaryString = atob(b64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  try {
    // PKCS#1 keys need to be imported as "pkcs8" isn't correct for them.
    // Deno's Web Crypto only supports PKCS#8 for importKey. We need to
    // wrap PKCS#1 in a PKCS#8 envelope.
    const keyData = format === "pkcs1" ? wrapPkcs1InPkcs8(bytes) : bytes;

    return await crypto.subtle.importKey(
      "pkcs8",
      keyData.buffer as ArrayBuffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to import private key: ${message}`);
  }
}

/**
 * Wrap a PKCS#1 RSA private key in a PKCS#8 envelope.
 *
 * PKCS#8 wraps the PKCS#1 key with an AlgorithmIdentifier for RSA.
 * This is needed because Web Crypto's importKey only accepts PKCS#8.
 */
function wrapPkcs1InPkcs8(pkcs1Bytes: Uint8Array): Uint8Array {
  // PKCS#8 header for RSA (OID 1.2.840.113549.1.1.1)
  // SEQUENCE {
  //   INTEGER 0 (version)
  //   SEQUENCE { OID rsaEncryption, NULL }
  //   OCTET STRING { <pkcs1 key bytes> }
  // }

  // The AlgorithmIdentifier for RSA
  const rsaOid = new Uint8Array([
    0x30,
    0x0d, // SEQUENCE, 13 bytes
    0x06,
    0x09, // OID, 9 bytes
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01, // 1.2.840.113549.1.1.1
    0x05,
    0x00, // NULL
  ]);

  // Version INTEGER 0
  const version = new Uint8Array([0x02, 0x01, 0x00]);

  // OCTET STRING wrapping the PKCS#1 key
  const octetString = wrapAsn1(0x04, pkcs1Bytes);

  // Inner SEQUENCE contents: version + algorithmId + octetString
  const innerContents = concatBytes(version, rsaOid, octetString);

  // Outer SEQUENCE
  return wrapAsn1(0x30, innerContents);
}

/** Wrap bytes in an ASN.1 TLV (tag-length-value). */
function wrapAsn1(tag: number, value: Uint8Array): Uint8Array {
  const length = encodeAsn1Length(value.length);
  const result = new Uint8Array(1 + length.length + value.length);
  result[0] = tag;
  result.set(length, 1);
  result.set(value, 1 + length.length);
  return result;
}

/** Encode an ASN.1 length using DER rules. */
function encodeAsn1Length(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let temp = length;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

/** Concatenate multiple Uint8Arrays. */
function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/** Base64url-encode a string (no padding). */
function base64urlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  return arrayBufferToBase64url(bytes.buffer);
}

/** Convert an ArrayBuffer to a base64url string (no padding). */
function arrayBufferToBase64url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
