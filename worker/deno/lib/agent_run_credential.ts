/**
 * Per-run GitHub credential for the coding agent (Issue #5879).
 *
 * Each agent run is given its own GitHub App installation token, scoped to the
 * single repository the run works on and capped to the issue-role permissions
 * (`AGENT_ISSUE_ROLE_PERMISSIONS`). The token is written to a private file,
 * `<dir>/gh-token`, which the agent's `gh` reads through
 * `VIBE_AGENT_GH_TOKEN_FILE`. It is rotated in place before it expires, so a
 * run that outlives one token keeps working with no restart and no shared cache.
 * The held token is checked every 5 minutes with a read-only request, and a 401
 * triggers a replacement through the same bounded retry; a refresh that then
 * fails removes the revoked token's file at once.
 *
 * Why: a token minted for the whole installation carries the App's full reach
 * on every repository the installation covers. A run confined to one repository
 * should hold a credential that GitHub itself refuses to use anywhere else, and
 * that carries only the permissions an issue run needs.
 *
 * Fail closed. A token that is wider than requested (an extra repository, or a
 * permission above its ceiling) is never written, and it is revoked. When
 * refresh keeps failing, the still-valid token stays until it expires and its
 * file is then removed. Nothing falls back to a wider or ambient credential.
 *
 * Residual risk: the token file is readable by the agent, because it is the
 * agent's own scoped credential, so a prompt-injected agent can use it for as
 * long as it lives. This module does not remove the App private key (PEM) or
 * the staged hosts.yml from the agent's uid; that remains the caller's job.
 * Tokens issued by a credential are revoked when it stops.
 *
 * Uses Deno's Web Crypto through `github_app_auth.ts`, and Australian English
 * spelling throughout (behaviour, authorisation, etc.).
 */

import {
  type FetchFn,
  generateAppJWT,
  getInstallationToken,
  isGitHubAppConfigured,
} from "./github_app_auth.ts";
// The request helpers this change added to `github_app_auth.ts` are read
// through the namespace, not named imports, so this module still links against
// a `github_app_auth.ts` without them: the security-fix gate runs this module's
// tests with the base versions of the changed files, and a missing named export
// would fail every test file before any test reported (Issue #5879).
import * as githubAppAuth from "./github_app_auth.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** Environment variable that names the agent's token file (Issue #5879). */
export const AGENT_GH_TOKEN_FILE_ENV = "VIBE_AGENT_GH_TOKEN_FILE";

/** File name, inside the credential's private directory, holding the token. */
export const AGENT_GH_TOKEN_FILE_NAME = "gh-token";

/**
 * The ceiling on the permissions an agent run's token may carry (Issue #5879).
 *
 * A token is capped to the installation's own level for each name here, and
 * never above the level given here. Names outside this map (administration,
 * for one) are never granted to an agent token.
 */
export const AGENT_ISSUE_ROLE_PERMISSIONS: Readonly<
  Record<string, "read" | "write">
> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  workflows: "write",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
};

/** A minted installation token and what GitHub reports it grants. */
export interface MintedRunToken {
  token: string;
  expiresAt: Date;
  permissions?: Record<string, string>;
  repositories?: string[];
}

/** Permission levels in ascending order of reach (Issue #5879). */
const PERMISSION_LEVEL_RANK: Readonly<Record<string, number>> = {
  read: 1,
  write: 2,
  admin: 3,
};

/** Default lead time before expiry at which the token is refreshed. */
const DEFAULT_REFRESH_MARGIN_MS = 15 * 60_000;

/** Default waits between failed refresh attempts (three retries). */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000];

/** Default wait between read-only checks of the held token (Issue #5879). */
const DEFAULT_PROBE_INTERVAL_MS = 5 * 60_000;

/** Injectable clock, so tests can fire refresh timers by hand. */
export interface RunCredentialClock {
  now(): number;
  setTimer(fn: () => void, ms: number): number;
  clearTimer(id: number): void;
}

/**
 * What a read-only check says about the token it was asked about (Issue #5879).
 * `unknown` carries the cause, which never contains the token text.
 */
export type TokenProbeResult =
  | { kind: "valid" }
  | { kind: "revoked" }
  | { kind: "unknown"; cause: string };

/** The effects a run credential needs: minting, revoking and logging. */
export interface RunCredentialDeps {
  mint(): Promise<MintedRunToken>;
  revoke(token: string): Promise<void>;
  clock?: RunCredentialClock;
  warn(message: string): void;
  /**
   * Read-only check of the token the run holds; absent means no probing. A
   * "revoked" answer makes the run mint a replacement at once.
   */
  probe?(token: string): Promise<TokenProbeResult>;
}

/** Options for one run's credential. */
export interface RunCredentialOptions {
  /** Private directory the token file is written into. */
  dir: string;
  /** The one `owner/repo` the token must reach. */
  repository: string;
  /** Permission ceiling; defaults to {@link AGENT_ISSUE_ROLE_PERMISSIONS}. */
  ceiling?: Readonly<Record<string, string>>;
  /** Lead time before expiry at which to refresh; default 15 minutes. */
  refreshMarginMs?: number;
  /** Wait before each retry of a failed refresh; three retries by default. */
  retryDelaysMs?: readonly number[];
  /** Wait between read-only checks of the held token; default 5 minutes. */
  probeIntervalMs?: number;
}

/** The default clock: wall time and real timers that never hold the process. */
function defaultClock(): RunCredentialClock {
  return {
    now: () => Date.now(),
    setTimer(fn: () => void, ms: number): number {
      // Deno's timers are numeric at runtime; the Node typings in scope type
      // them as `Timeout`, so the id is narrowed to the interface's `number`.
      const id = setTimeout(fn, ms) as unknown as number;
      Deno.unrefTimer(id);
      return id;
    },
    clearTimer: (id: number) => clearTimeout(id),
  };
}

/** Rank a permission level, refusing any level this module does not know. */
function permissionRank(level: string): number {
  const rank = Object.hasOwn(PERMISSION_LEVEL_RANK, level)
    ? PERMISSION_LEVEL_RANK[level]
    : undefined;
  if (rank === undefined) {
    throw new Error(`Unknown GitHub permission level '${level}'`);
  }
  return rank;
}

/**
 * Cap an installation's permissions to a role ceiling (Issue #5879).
 *
 * Keeps only the names present in both maps, each at the lower of its two
 * levels. Throws when nothing survives: an empty permission object would make
 * GitHub mint a full-permission token.
 */
export function capRolePermissions(
  ceiling: Readonly<Record<string, string>>,
  installationPermissions: Record<string, string>,
): Record<string, string> {
  const capped: Record<string, string> = {};
  for (const [name, ceilingLevel] of Object.entries(ceiling)) {
    if (!Object.hasOwn(installationPermissions, name)) continue;
    const installedLevel = installationPermissions[name];
    if (installedLevel === undefined) continue;
    capped[name] =
      permissionRank(installedLevel) <= permissionRank(ceilingLevel)
        ? installedLevel
        : ceilingLevel;
  }
  if (Object.keys(capped).length === 0) {
    throw new Error(
      "The installation holds none of the agent's permissions; refusing to mint a token with an empty permission scope",
    );
  }
  return capped;
}

/**
 * Check a minted token is no wider than the run asked for (Issue #5879).
 *
 * Throws when the token has expired, when GitHub did not report its
 * permissions or repositories, when a granted permission is outside the
 * ceiling, or when it reaches anything other than exactly the requested
 * repository. The error never contains the token.
 */
export function verifyRunToken(
  minted: MintedRunToken,
  opts: {
    repository: string;
    ceiling: Readonly<Record<string, string>>;
    nowMs: number;
  },
): void {
  if (!(minted.expiresAt.getTime() > opts.nowMs)) {
    throw new Error(
      "GitHub returned an agent token that has already expired; refusing it",
    );
  }
  if (minted.permissions === undefined) {
    throw new Error(
      "GitHub did not report the permissions granted to the agent token; cannot confirm it is capped",
    );
  }
  for (const [name, level] of Object.entries(minted.permissions)) {
    if (!Object.hasOwn(opts.ceiling, name)) {
      throw new Error(
        `GitHub granted the agent token ${name}: ${level}, which the run's permission ceiling does not include`,
      );
    }
    const ceilingLevel = opts.ceiling[name] ?? "";
    if (permissionRank(level) > permissionRank(ceilingLevel)) {
      throw new Error(
        `GitHub granted the agent token ${name}: ${level}, above its ceiling of ${ceilingLevel}`,
      );
    }
  }
  const reaches = minted.repositories;
  if (reaches === undefined) {
    throw new Error(
      `GitHub did not report the repositories the agent token reaches; cannot confirm it is scoped to ${opts.repository}`,
    );
  }
  const wanted = opts.repository.trim().toLowerCase();
  const exact = reaches.length === 1 && reaches[0]?.toLowerCase() === wanted;
  if (!exact) {
    const described = reaches.length === 0
      ? "no repository"
      : reaches.join(", ");
    throw new Error(
      `The agent token reaches ${described}, not exactly ${opts.repository}; refusing it`,
    );
  }
}

/** Write the token atomically: a 0600 temporary file, then a rename. */
async function writeTokenFileAtomic(
  tokenFile: string,
  token: string,
): Promise<void> {
  const tmp = `${tokenFile}.tmp`;
  try {
    await Deno.writeTextFile(tmp, `${token}\n`, { mode: 0o600 });
    await Deno.rename(tmp, tokenFile);
  } catch (err) {
    await Deno.remove(tmp).catch(() => undefined);
    throw err;
  }
}

/** Outcome of one mint-verify-write attempt. */
type AttemptResult = { ok: true } | { ok: false; cause: string };

/**
 * A live run credential: the rotation state machine behind
 * {@link startRunCredential}.
 */
export class RunCredential {
  /** Absolute path of the token file the agent reads. */
  readonly tokenFile: string;
  readonly #repository: string;
  readonly #ceiling: Readonly<Record<string, string>>;
  readonly #refreshMarginMs: number;
  readonly #retryDelaysMs: readonly number[];
  readonly #probeIntervalMs: number;
  readonly #deps: RunCredentialDeps;
  readonly #clock: RunCredentialClock;
  /** Every token minted here, so log lines can be scrubbed of their text. */
  readonly #minted = new Set<string>();
  /** Accepted tokens, revoked when the credential stops. */
  readonly #issued: string[] = [];
  /** Permissions of the first accepted token: the ceiling for every later one. */
  #firstGranted: Readonly<Record<string, string>> | undefined;
  #current: { token: string; expiresAt: Date; revoked?: boolean } | undefined;
  #refreshTimer: number | undefined;
  #removalTimer: number | undefined;
  #probeTimer: number | undefined;
  #pendingWait: { id: number; resolve: () => void } | undefined;
  #inFlight: Promise<boolean> | undefined;
  #stopping: Promise<void> | undefined;
  #stopped = false;

  constructor(opts: RunCredentialOptions, deps: RunCredentialDeps) {
    this.tokenFile = `${
      opts.dir.replace(/[\\/]+$/, "")
    }/${AGENT_GH_TOKEN_FILE_NAME}`;
    this.#repository = opts.repository;
    this.#ceiling = opts.ceiling ?? AGENT_ISSUE_ROLE_PERMISSIONS;
    this.#refreshMarginMs = Math.max(
      0,
      opts.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS,
    );
    this.#retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.#probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.#deps = deps;
    this.#clock = deps.clock ?? defaultClock();
  }

  /** Mint the first token: throws on failure, leaving no file behind. */
  async start(): Promise<void> {
    const result = await this.#attemptOnce();
    if (!result.ok) throw new Error(result.cause);
  }

  /** The token currently in the file, or undefined once none is held. */
  currentToken(): string | undefined {
    return this.#current?.token;
  }

  /** Run one refresh attempt-series now; true when a fresh token is in place. */
  refresh(): Promise<boolean> {
    if (this.#stopped) return Promise.resolve(false);
    this.#inFlight ??= this.#runSeries().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  /** Stop refreshing, remove the file and revoke every token issued. */
  stop(): Promise<void> {
    this.#stopping ??= this.#stopNow();
    return this.#stopping;
  }

  /**
   * One series: an attempt, then up to one retry per delay. Never rejects, so
   * a timer that starts it cannot produce an unhandled rejection.
   */
  async #runSeries(): Promise<boolean> {
    const attempts = this.#retryDelaysMs.length + 1;
    let cause = "";
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await this.#wait(this.#retryDelaysMs[attempt - 1] ?? 0);
      }
      if (this.#stopped) return false;
      const result = await this.#attemptOnce();
      if (result.ok) return true;
      cause = result.cause;
      if (this.#stopped) return false;
    }
    this.#warnRefreshExhausted(cause, attempts);
    this.#scheduleRemoval();
    return false;
  }

  /** Mint, verify and write one token; schedule the next refresh on success. */
  async #attemptOnce(): Promise<AttemptResult> {
    let minted: MintedRunToken;
    try {
      minted = await this.#deps.mint();
    } catch (err) {
      return { ok: false, cause: this.#describe(err) };
    }
    this.#minted.add(minted.token);

    if (this.#stopped) {
      await this.#revokeQuietly(minted.token);
      return { ok: false, cause: "the run stopped during the refresh" };
    }

    try {
      verifyRunToken(minted, {
        repository: this.#repository,
        // Once a token is accepted, no later one may be wider than it, even
        // if the installation has since gained permissions the role allows.
        ceiling: this.#firstGranted ?? this.#ceiling,
        nowMs: this.#clock.now(),
      });
    } catch (err) {
      await this.#revokeQuietly(minted.token);
      return { ok: false, cause: this.#describe(err) };
    }

    try {
      await writeTokenFileAtomic(this.tokenFile, minted.token);
    } catch (err) {
      await this.#revokeQuietly(minted.token);
      return {
        ok: false,
        cause: `could not write the token file: ${this.#describe(err)}`,
      };
    }

    if (this.#stopped) {
      // stop() ran while the file was being written, so it has already
      // cleared the file. Remove the one this write created, and revoke.
      await this.#removeTokenFile();
      await this.#revokeQuietly(minted.token);
      return { ok: false, cause: "the run stopped during the refresh" };
    }

    this.#current = { token: minted.token, expiresAt: minted.expiresAt };
    this.#firstGranted ??= { ...minted.permissions };
    this.#issued.push(minted.token);
    this.#clearRemoval();
    this.#scheduleRefresh(minted.expiresAt);
    this.#scheduleProbe();
    return { ok: true };
  }

  /** Refresh at expiry minus the margin, never before now. */
  #scheduleRefresh(expiresAt: Date): void {
    this.#clearRefresh();
    const dueMs = expiresAt.getTime() - this.#refreshMarginMs;
    const delay = Math.max(0, dueMs - this.#clock.now());
    this.#refreshTimer = this.#clock.setTimer(() => {
      this.#refreshTimer = undefined;
      this.#refreshInBackground();
    }, delay);
  }

  /** Start a refresh series without awaiting it; a failure is warned, never thrown. */
  #refreshInBackground(): void {
    this.refresh().catch((err: unknown) => {
      this.#deps.warn(this.#scrub(
        `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED] refresh for ${this.#repository} raised: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ));
    });
  }

  /**
   * After the last failed attempt, remove the file when the held token expires,
   * or at once when GitHub revoked it. The held token stays usable until then;
   * nothing replaces it with a wider one.
   */
  #scheduleRemoval(): void {
    const current = this.#current;
    if (current === undefined) return;
    this.#clearRemoval();
    if (current.revoked === true) {
      this.#current = undefined;
      void this.#removeTokenFile();
      return;
    }
    const delay = Math.max(0, current.expiresAt.getTime() - this.#clock.now());
    this.#removalTimer = this.#clock.setTimer(() => {
      this.#removalTimer = undefined;
      this.#current = undefined;
      void this.#removeTokenFile();
    }, delay);
  }

  /** Wait `ms` on the clock; returns early when the credential stops. */
  #wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const id = this.#clock.setTimer(() => {
        this.#pendingWait = undefined;
        resolve();
      }, ms);
      this.#pendingWait = { id, resolve };
    });
  }

  #warnRefreshExhausted(cause: string, attempts: number): void {
    const current = this.#current;
    const tail = current === undefined
      ? "No token is held, so the agent has no GitHub credential from this run."
      : current.revoked === true
      ? "The current token was revoked, so its file is removed now. Nothing falls back to a wider or ambient credential."
      : `The current token stays valid until ${current.expiresAt.toISOString()}, when its file is removed. Nothing falls back to a wider or ambient credential.`;
    this.#deps.warn(this.#scrub(
      `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED] could not refresh the agent GitHub token scoped to ${this.#repository} after ${attempts} attempts. Cause: ${cause}. ${tail}`,
    ));
  }

  async #stopNow(): Promise<void> {
    this.#stopped = true;
    this.#clearRefresh();
    this.#clearRemoval();
    this.#clearProbe();
    const pending = this.#pendingWait;
    if (pending !== undefined) {
      this.#clock.clearTimer(pending.id);
      pending.resolve();
      this.#pendingWait = undefined;
    }
    this.#current = undefined;
    await this.#removeTokenFile();
    for (const token of this.#issued.splice(0)) {
      await this.#revokeQuietly(token);
    }
  }

  /** Remove the token file and any temporary sibling; never throws. */
  async #removeTokenFile(): Promise<void> {
    for (const path of [this.tokenFile, `${this.tokenFile}.tmp`]) {
      try {
        await Deno.remove(path);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        this.#deps.warn(this.#scrub(
          `[SECURITY] [AGENT_GH_TOKEN_REMOVE_FAILED] could not remove the agent token file for ${this.#repository}: ${
            this.#describe(err)
          }`,
        ));
      }
    }
  }

  /** Revoke one token; a failure is logged, never thrown. */
  async #revokeQuietly(token: string): Promise<void> {
    try {
      await this.#deps.revoke(token);
    } catch (err) {
      this.#deps.warn(this.#scrub(
        `[SECURITY] [AGENT_GH_TOKEN_REVOKE_FAILED] could not revoke an agent GitHub token for ${this.#repository}: ${
          this.#describe(err)
        }`,
      ));
    }
  }

  #clearRefresh(): void {
    if (this.#refreshTimer !== undefined) {
      this.#clock.clearTimer(this.#refreshTimer);
      this.#refreshTimer = undefined;
    }
  }

  #clearRemoval(): void {
    if (this.#removalTimer !== undefined) {
      this.#clock.clearTimer(this.#removalTimer);
      this.#removalTimer = undefined;
    }
  }

  #clearProbe(): void {
    if (this.#probeTimer !== undefined) {
      this.#clock.clearTimer(this.#probeTimer);
      this.#probeTimer = undefined;
    }
  }

  /** Check the held token once per probe interval; absent probe means none. */
  #scheduleProbe(): void {
    this.#clearProbe();
    if (this.#deps.probe === undefined) return;
    this.#probeTimer = this.#clock.setTimer(() => {
      this.#probeTimer = undefined;
      void this.#probeHeld();
    }, this.#probeIntervalMs);
  }

  /**
   * Probe the held token. A 401 marks it revoked and starts a refresh series,
   * which replaces it through the bounded retry. Any other answer, or a probe
   * that rejects, warns with the cause, leaves the token alone and schedules
   * the next check.
   */
  async #probeHeld(): Promise<void> {
    const deps = this.#deps;
    const held = this.#current;
    if (this.#stopped || held === undefined || deps.probe === undefined) return;
    if (this.#inFlight !== undefined) {
      this.#scheduleProbe();
      return;
    }
    const probed = held.token;
    let result: TokenProbeResult;
    try {
      result = await deps.probe(probed);
    } catch (err) {
      result = { kind: "unknown", cause: this.#describe(err) };
    }
    if (this.#stopped || this.#current?.token !== probed) return;
    if (result.kind === "unknown") {
      this.#deps.warn(this.#scrub(
        `[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub token scoped to ${this.#repository}: ${result.cause}. The token stays in use and is checked again in ${this.#probeIntervalPhrase()}.`,
      ));
    }
    if (result.kind !== "revoked") {
      this.#scheduleProbe();
      return;
    }
    this.#deps.warn(this.#scrub(
      `[SECURITY] [AGENT_GH_TOKEN_REVOKED] GitHub rejected the agent token scoped to ${this.#repository} with 401; minting a replacement.`,
    ));
    // Already revoked, so stop() must not revoke it again.
    const at = this.#issued.indexOf(probed);
    if (at !== -1) this.#issued.splice(at, 1);
    // The scheduled refresh for this token is no longer needed. Left pending,
    // it would mint and write again after a revoked token's file was removed.
    this.#clearRefresh();
    this.#current = { ...held, revoked: true };
    this.#refreshInBackground();
  }

  /** The probe interval as words for a warning, e.g. "5 minutes". */
  #probeIntervalPhrase(): string {
    const minutes = Math.max(1, Math.round(this.#probeIntervalMs / 60_000));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }

  /** Error text, with every token this credential has seen removed. */
  #describe(err: unknown): string {
    return this.#scrub(err instanceof Error ? err.message : String(err));
  }

  /** Mask known token text, then the repository's generic secret shapes. */
  #scrub(text: string): string {
    let out = text;
    for (const token of this.#minted) {
      if (token.length > 0) out = out.split(token).join("<redacted token>");
    }
    return redactSecrets(out);
  }
}

/**
 * Start a run's credential: mint and verify the first token, write it to
 * `<dir>/gh-token`, and schedule rotation (Issue #5879).
 *
 * @throws Error when the first mint or verification fails. No file is written
 *   and a token that failed verification is revoked.
 */
export async function startRunCredential(
  opts: RunCredentialOptions,
  deps: RunCredentialDeps,
): Promise<RunCredential> {
  const credential = new RunCredential(opts, deps);
  await credential.start();
  return credential;
}

/**
 * Revoke one installation token (Issue #5879).
 *
 * @throws Error carrying the HTTP status when GitHub does not answer 204. The
 *   message never contains the token.
 */
export async function revokeInstallationToken(
  token: string,
  fetchFn: FetchFn = globalThis.fetch,
): Promise<void> {
  const init: RequestInit = {
    method: "DELETE",
    headers: {
      ...githubAppAuth.GITHUB_API_HEADERS,
      Authorization: `Bearer ${token}`,
    },
  };
  const response = await githubAppAuth.githubApiRequest(
    fetchFn,
    "https://api.github.com/installation/token",
    init,
  );
  if (response.status !== 204) {
    await response.text().catch(() => "");
    throw new Error(
      `GitHub API returned ${response.status} revoking an installation token`,
    );
  }
}

/**
 * Ask GitHub whether an installation token still works (Issue #5879).
 *
 * A read-only request: 200 is `valid`, 401 is `revoked`, and any other answer,
 * or a request that fails, is `unknown` with a cause. The token never appears
 * in a cause.
 */
export async function probeInstallationToken(
  token: string,
  fetchFn: FetchFn = globalThis.fetch,
): Promise<TokenProbeResult> {
  let response: Response;
  try {
    response = await githubAppAuth.githubApiRequest(
      fetchFn,
      "https://api.github.com/installation/repositories?per_page=1",
      {
        method: "GET",
        headers: {
          ...githubAppAuth.GITHUB_API_HEADERS,
          Authorization: `Bearer ${token}`,
        },
      },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message || err.name : String(err);
    return {
      kind: "unknown",
      cause: `the check request failed: ${
        redactSecrets(detail.split(token).join("<redacted token>"))
      }`,
    };
  }
  await response.text().catch(() => "");
  if (response.status === 200) return { kind: "valid" };
  if (response.status === 401) return { kind: "revoked" };
  return {
    kind: "unknown",
    cause: `GitHub API returned ${response.status} checking the agent token`,
  };
}

/**
 * Build the mint function for a run: a fresh single-repository, capped token
 * per call (Issue #5879).
 *
 * Each call reads the App private key, signs a JWT, reads the installation's
 * permissions, caps the ceiling to them, and asks GitHub for a token limited to
 * `repository` at those permissions.
 */
export function productionRunTokenMinter(cfg: {
  appId: string;
  installationId: string;
  privateKeyPath: string;
  repository: string;
  ceiling?: Readonly<Record<string, string>>;
  fetchFn?: FetchFn;
}): () => Promise<MintedRunToken> {
  const fetchFn = cfg.fetchFn ?? globalThis.fetch;
  const ceiling = cfg.ceiling ?? AGENT_ISSUE_ROLE_PERMISSIONS;
  return async () => {
    let pem: string;
    try {
      pem = await Deno.readTextFile(cfg.privateKeyPath);
    } catch (err) {
      const cause = err instanceof Error ? err.name : "unknown error";
      throw new Error(
        `could not read the GitHub App private key file (${cause})`,
      );
    }
    const jwt = await generateAppJWT(cfg.appId, pem);

    const installation = await githubAppAuth.githubApiRequest(
      fetchFn,
      `https://api.github.com/app/installations/${cfg.installationId}`,
      {
        method: "GET",
        headers: {
          ...githubAppAuth.GITHUB_API_HEADERS,
          Authorization: `Bearer ${jwt}`,
        },
      },
    );
    if (installation.status !== 200) {
      await installation.text().catch(() => "");
      throw new Error(
        `GitHub API returned ${installation.status} reading installation ${cfg.installationId}`,
      );
    }
    const installationData: unknown = await installation.json();
    const installed = installationPermissionsOf(installationData);

    const capped = capRolePermissions(ceiling, installed);
    const minted = await getInstallationToken(
      jwt,
      cfg.installationId,
      fetchFn,
      [cfg.repository],
      capped,
    );
    return {
      token: minted.token,
      expiresAt: minted.expiresAt,
      permissions: minted.permissions,
      repositories: minted.repositories,
    };
  };
}

/** The `permissions` map of an installation object, or a refusal. */
function installationPermissionsOf(data: unknown): Record<string, string> {
  const permissions = data !== null && typeof data === "object" &&
      "permissions" in data
    ? (data as { permissions: unknown }).permissions
    : undefined;
  if (permissions === null || typeof permissions !== "object") {
    throw new Error(
      "GitHub did not report the installation's permissions; cannot cap the agent token",
    );
  }
  return permissions as Record<string, string>;
}

/** Outcome of {@link provisionAgentGhCredential}. */
export type AgentGhCredentialOutcome =
  | { kind: "unconfigured" } // no GitHub App configured: caller keeps its existing path
  | { kind: "no-target" } // App configured but no target repository known: caller keeps its existing path
  | {
    kind: "provisioned";
    env: Record<string, string>;
    tokenFile: string;
    stop(): Promise<void>;
  }
  | { kind: "failed"; reason: string }; // caller must refuse to launch the agent

/** A fresh private directory for one run's credential. */
async function makePrivateDir(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-agent-cred-" });
  await Deno.chmod(dir, 0o700);
  return dir;
}

/** Remove a credential directory; a failure is logged, never thrown. */
async function removeDirQuietly(
  dir: string,
  warn: (message: string) => void,
): Promise<void> {
  try {
    await Deno.remove(dir, { recursive: true });
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return;
    const message = err instanceof Error ? err.message : String(err);
    warn(
      `[SECURITY] [AGENT_GH_TOKEN_REMOVE_FAILED] could not remove the agent credential directory: ${
        redactSecrets(message)
      }`,
    );
  }
}

/** The refusal reason for a run whose token could not be provisioned. */
function mintFailedReason(repository: string, err: unknown): string {
  const cause = redactSecrets(err instanceof Error ? err.message : String(err));
  return `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED] could not mint a GitHub token scoped to ${repository} for the agent, so the agent was not launched. Cause: ${cause}. Check that the GitHub App is installed on ${repository} with the agent's permissions, then re-run.`;
}

/**
 * Provision a run's GitHub credential for the coding agent (Issue #5879).
 *
 * `unconfigured` and `no-target` leave the caller's existing path in charge.
 * `failed` means the caller must refuse to launch the agent. On success `env`
 * carries `GH_TOKEN` and the token-file variable; `GITHUB_TOKEN` is overwritten
 * only when `baseEnv` already has it, so no unscoped value is left beside the
 * scoped one. `stop()` stops the credential and removes its directory.
 */
export async function provisionAgentGhCredential(input: {
  baseEnv: Record<string, string>;
  repository: string | undefined;
  appConfig: {
    appId?: string;
    installationId?: string;
    privateKeyPath?: string;
  };
  warn(message: string): void;
  makeDir?: () => Promise<string>;
  deps?: Partial<
    Pick<RunCredentialDeps, "mint" | "revoke" | "clock" | "probe">
  >;
}): Promise<AgentGhCredentialOutcome> {
  const appConfig = input.appConfig;
  if (!isGitHubAppConfigured(appConfig)) return { kind: "unconfigured" };
  const repository = input.repository?.trim() ?? "";
  if (repository === "") return { kind: "no-target" };

  let dir: string;
  try {
    dir = await (input.makeDir ?? makePrivateDir)();
  } catch (err) {
    return { kind: "failed", reason: mintFailedReason(repository, err) };
  }

  const mint = input.deps?.mint ?? productionRunTokenMinter({
    appId: appConfig.appId,
    installationId: appConfig.installationId,
    privateKeyPath: appConfig.privateKeyPath,
    repository,
  });
  const revoke = input.deps?.revoke ?? revokeInstallationToken;

  let credential: RunCredential;
  try {
    credential = await startRunCredential({ dir, repository }, {
      mint,
      revoke,
      clock: input.deps?.clock,
      probe: input.deps?.probe ?? probeInstallationToken,
      warn: input.warn,
    });
  } catch (err) {
    await removeDirQuietly(dir, input.warn);
    return { kind: "failed", reason: mintFailedReason(repository, err) };
  }

  const token = credential.currentToken();
  if (token === undefined) {
    await credential.stop();
    await removeDirQuietly(dir, input.warn);
    return {
      kind: "failed",
      reason: mintFailedReason(
        repository,
        new Error("no token was held after minting"),
      ),
    };
  }

  const env: Record<string, string> = {
    ...input.baseEnv,
    GH_TOKEN: token,
    [AGENT_GH_TOKEN_FILE_ENV]: credential.tokenFile,
  };
  if ("GITHUB_TOKEN" in input.baseEnv) env.GITHUB_TOKEN = token;

  let stopping: Promise<void> | undefined;
  return {
    kind: "provisioned",
    env,
    tokenFile: credential.tokenFile,
    stop: () => {
      stopping ??= (async () => {
        await credential.stop();
        await removeDirQuietly(dir, input.warn);
      })();
      return stopping;
    },
  };
}
