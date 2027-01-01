/**
 * Per-run GitHub credentials for the coding agent (Issue #5879).
 *
 * Each agent run is given two installation tokens minted from the one
 * organisation-wide App (owner direction, 10 December 2026):
 *
 * - a **write token** scoped to the single repository the run works on, capped
 *   to the ceiling for the run's role, chosen by the runner phase
 *   (`agentWriteCeilingForPhase`): `AGENT_ISSUE_ROLE_PERMISSIONS`, or
 *   `AGENT_DISCUSSION_ROLE_PERMISSIONS` for a runner phase listed in
 *   `DISCUSSION_PHASES` (each confirmed never to push, edit workflows or open
 *   a pull request); and
 * - a **read token** covering every repository in the installation (on a
 *   `github_app_required` host, only the run's repository and its declared
 *   internal dependencies, Issue #6566), carrying
 *   only `contents: read`, `metadata: read` and `issues: read`
 *   (`AGENT_READ_ROLE_PERMISSIONS`), so an issue that needs its family of
 *   repositories cloned can read them all without holding write anywhere.
 *
 * Both tokens are written to private files, `<dir>/gh-token` (write) and
 * `<dir>/gh-read-token` (read). The agent's `gh` reads the write token through
 * `VIBE_AGENT_GH_TOKEN_FILE`, and git's credential helper (the `gh` guard
 * shim, with `credential.https://github.com.useHttpPath true`) answers the
 * write token for the run's own repository and the read token for every other
 * path. The pair is rotated in place before it expires, so a run that outlives
 * one token keeps working with no restart and no shared cache. The held tokens
 * are checked every 5 minutes with a read-only request, and a 401 triggers a
 * replacement through the same bounded retry; a refresh that then fails
 * removes the revoked token's file at once. When GitHub refuses a token git
 * was given, git's credential `erase` makes the shim touch
 * `<dir>/gh-token-rejected`, as does a gh call that exits non-zero; the worker
 * looks for that marker every 15 seconds and, when it is there, runs the same
 * check at once, at most once per interval.
 *
 * Why: a token minted for the whole installation carries the App's full reach
 * on every repository the installation covers. A run confined to one
 * repository should hold a credential that GitHub itself refuses to use
 * anywhere else, and that carries only the permissions an issue run needs.
 * Outside managed mode the read token is deliberately installation-wide: it grants no write
 * anywhere, so GitHub — not this module — is what refuses an other-repository
 * push.
 *
 * Fail closed. A token that is wider than requested (a repository the write
 * token did not ask for, or one whose immutable ID is not the run's first, a
 * read token whose repositories differ from the scope asked for, or a permission above its
 * ceiling) is never written, and it is revoked.
 * When refresh keeps failing, the still-valid tokens stay until they expire
 * and their files are then removed. The worker does not give up there: it
 * starts another refresh series 5 minutes after each failed one, and a
 * verified pair that arrives is written at once. Nothing falls back to a wider
 * or ambient credential.
 *
 * Residual risk: the token files are readable by the agent, because they are
 * the agent's own scoped credentials, so a prompt-injected agent can use them
 * for as long as they live. This module does not remove the App private key
 * (PEM) or the staged hosts.yml from the agent's uid; that remains the
 * caller's job. Tokens issued by a credential are revoked when it stops.
 *
 * Uses Deno's Web Crypto through `github_app_auth.ts`, and Australian English
 * spelling throughout (behaviour, authorisation, etc.).
 */

import {
  type FetchFn,
  generateAppJWT,
  getInstallationToken,
  GITHUB_TOKEN_ENV_VARS,
  isGitHubAppConfigured,
} from "./github_app_auth.ts";
// The request helpers this change added to `github_app_auth.ts` are read
// through the namespace, not named imports, so this module still links against
// a `github_app_auth.ts` without them: the security-fix gate runs this module's
// tests with the base versions of the changed files, and a missing named export
// would fail every test file before any test reported (Issue #5879).
import * as githubAppAuth from "./github_app_auth.ts";
import { hardenStateDir, sharedTmpStateDir } from "./private_cache_dir.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** Environment variable that names the agent's token file (Issue #5879). */
export const AGENT_GH_TOKEN_FILE_ENV = "VIBE_AGENT_GH_TOKEN_FILE";

/** File name, inside the credential's private directory, holding the token. */
export const AGENT_GH_TOKEN_FILE_NAME = "gh-token";

/** File name, inside the credential's private directory, holding the read token. */
export const AGENT_GH_READ_TOKEN_FILE_NAME = "gh-read-token";

/**
 * File name, inside the credential's private directory, of the marker git's
 * credential helper touches when GitHub refuses a token (Issue #5879).
 */
export const AGENT_GH_TOKEN_REJECTED_FILE_NAME = "gh-token-rejected";

/**
 * The ceiling on the permissions an agent run's write token may carry
 * (Issue #5879) for every runner phase not in {@link DISCUSSION_PHASES} (see
 * {@link agentWriteCeilingForPhase}).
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

/**
 * The write-token ceiling for a runner phase that never pushes (Issue #5879),
 * one in {@link DISCUSSION_PHASES}. It may still comment, file sub-issues and
 * edit the issue body (a security scan files its findings as issues), but
 * cannot push, edit workflows or open a pull request.
 */
export const AGENT_DISCUSSION_ROLE_PERMISSIONS: Readonly<
  Record<string, "read" | "write">
> = {
  contents: "read",
  pull_requests: "read",
  issues: "write",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
};

/**
 * Runner phases that never push, edit workflows or open a pull request
 * (Issue #5879), so they take the discussion ceiling:
 *
 * - the discussion roles (`question`, `planning`, `grill_me`), whose prompts
 *   forbid branches, commits and pull requests;
 * - the clarity assessment (`clarification`), whose output the worker parses;
 * - the security scan (`security_scan`), whose prompt is read-only and which
 *   runs with Write and Edit disabled;
 * - summarisation (`summarise`), which is text-in/text-out with Bash, Write and
 *   Edit disabled;
 * - the health and Fable probes (`health`), whose only prompt is "Respond with
 *   exactly: OK";
 * - the duplicated-knowledge scan (`duplicated_knowledge`), whose batch review
 *   returns a JSON array with Bash, Write and Edit disabled, and whose filing
 *   run's prompt is read-only and files issues, never a pull request;
 * - the idle-task scans (`best_practices`, `dead_code`, `deprecated_api`,
 *   `doc_coverage`, `documentation_audit`, `format_drift`, `orphan_deps`,
 *   `private_repo_reference_audit`, `retro`, `test_audit`,
 *   `github_actions_audit`, `supply_chain_readiness`), whose prompts are
 *   read-only and file findings as issues, never a pull request, and which run
 *   with Write and Edit disabled.
 */
export const DISCUSSION_PHASES: ReadonlySet<string> = new Set([
  "question",
  "planning",
  "grill_me",
  "clarification",
  "security_scan",
  "summarise",
  "health",
  "duplicated_knowledge",
  "best_practices",
  "dead_code",
  "deprecated_api",
  "doc_coverage",
  "documentation_audit",
  "format_drift",
  "orphan_deps",
  "private_repo_reference_audit",
  "retro",
  "test_audit",
  "github_actions_audit",
  "supply_chain_readiness",
]);

/**
 * The write-token ceiling for a run's phase (Issue #5879): the discussion
 * ceiling for a phase listed in {@link DISCUSSION_PHASES}, otherwise the
 * issue-role ceiling, which is the only one carrying `workflows: write`. The
 * list is closed: a no-push phase not on it still gets the issue-role ceiling.
 */
export function agentWriteCeilingForPhase(
  phase: string | undefined,
): Readonly<Record<string, string>> {
  return phase !== undefined && DISCUSSION_PHASES.has(phase)
    ? AGENT_DISCUSSION_ROLE_PERMISSIONS
    : AGENT_ISSUE_ROLE_PERMISSIONS;
}

/**
 * The ceiling on the permissions an agent run's read token may carry
 * (owner direction, 10 December 2026): read-only, no write permission on any
 * repository.
 */
export const AGENT_READ_ROLE_PERMISSIONS: Readonly<
  Record<string, "read">
> = {
  contents: "read",
  metadata: "read",
  issues: "read",
};

/** A minted installation token and what GitHub reports it grants. */
export interface MintedRunToken {
  token: string;
  expiresAt: Date;
  permissions?: Record<string, string>;
  repositories?: string[];
  /** The immutable IDs GitHub reports for the repositories above (Issue #5879). */
  repositoryIds?: number[];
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

/** Default wait between checks for the "token rejected" marker (Issue #5879). */
const DEFAULT_REJECTED_CHECK_INTERVAL_MS = 15_000;

/** Default wait before another refresh series after one fails (Issue #5879). */
const DEFAULT_CONTINUED_RETRY_MS = 5 * 60_000;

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
  /** Mints the run's write token: the one repository, write permissions. */
  mintWrite(): Promise<MintedRunToken>;
  /** Mints the run's read token: read permissions only. */
  mintRead(): Promise<MintedRunToken>;
  revoke(token: string): Promise<void>;
  clock?: RunCredentialClock;
  warn(message: string): void;
  /**
   * Read-only check of the token the run holds; absent means no probing. A
   * "revoked" answer makes the run mint replacements at once.
   */
  probe?(token: string): Promise<TokenProbeResult>;
  /** Writes one token file atomically; defaults to the 0600 atomic writer. */
  writeTokenFile?(path: string, token: string): Promise<void>;
}

/** Options for one run's credential. */
export interface RunCredentialOptions {
  /** Private directory the token files are written into. */
  dir: string;
  /** The one `owner/repo` the write token must reach. */
  repository: string;
  /** Write-token permission ceiling; defaults to {@link AGENT_ISSUE_ROLE_PERMISSIONS}. */
  ceiling?: Readonly<Record<string, string>>;
  /** Read-token permission ceiling; defaults to {@link AGENT_READ_ROLE_PERMISSIONS}. */
  readCeiling?: Readonly<Record<string, string>>;
  /**
   * The only repositories the read token may reach (Issue #6566); absent means
   * the read token must be installation-wide. `mintRead` must ask for the same.
   */
  readRepositories?: readonly string[];
  /** Lead time before expiry at which to refresh; default 15 minutes. */
  refreshMarginMs?: number;
  /** Wait before each retry of a failed refresh; three retries by default. */
  retryDelaysMs?: readonly number[];
  /** Wait between read-only checks of the held token; default 5 minutes. */
  probeIntervalMs?: number;
  /** Wait between checks for the "token rejected" marker; default 15 seconds. */
  rejectedCheckIntervalMs?: number;
  /** Wait before another refresh series after one fails; default 5 minutes. */
  continuedRetryIntervalMs?: number;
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
/** A level's rank, or `undefined` for one this worker does not know. */
export function permissionLevelRank(level: string): number | undefined {
  return Object.hasOwn(PERMISSION_LEVEL_RANK, level)
    ? PERMISSION_LEVEL_RANK[level]
    : undefined;
}

function permissionRank(level: string): number {
  const rank = permissionLevelRank(level);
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

/** How a minted token is wider than, or unusable for, what was asked. */
export type TokenWidening =
  | { kind: "expired" }
  | { kind: "permissions-unreported" }
  | { kind: "unrequested"; name: string; level: string }
  | { kind: "unknown-level"; level: string }
  | { kind: "above"; name: string; level: string; ceilingLevel: string }
  | { kind: "outside"; repositories: string[] };

/**
 * The first way `minted` exceeds the ceiling and allowed repositories. Never
 * throws, so a caller can still revoke the token. An unreported repository
 * list is the caller's to judge.
 */
export function findTokenWidening(
  minted: MintedRunToken,
  limits: {
    ceiling: Readonly<Record<string, string>>;
    repositories?: readonly string[];
    nowMs: number;
  },
): TokenWidening | undefined {
  if (!(minted.expiresAt.getTime() > limits.nowMs)) return { kind: "expired" };
  if (minted.permissions === undefined) {
    return { kind: "permissions-unreported" };
  }
  for (const [name, level] of Object.entries(minted.permissions)) {
    if (!Object.hasOwn(limits.ceiling, name)) {
      return { kind: "unrequested", name, level };
    }
    const ceilingLevel = limits.ceiling[name] ?? "";
    const granted = permissionLevelRank(level);
    const allowed = permissionLevelRank(ceilingLevel);
    if (granted === undefined) return { kind: "unknown-level", level };
    if (allowed === undefined) {
      return { kind: "unknown-level", level: ceilingLevel };
    }
    if (granted > allowed) {
      return { kind: "above", name, level, ceilingLevel };
    }
  }
  if (limits.repositories === undefined || minted.repositories === undefined) {
    return undefined;
  }
  const wanted = new Set(
    limits.repositories.map((slug) => slug.trim().toLowerCase()),
  );
  const outside = minted.repositories.filter((name) =>
    !wanted.has(name.toLowerCase())
  );
  return outside.length === 0
    ? undefined
    : { kind: "outside", repositories: outside };
}

/**
 * Check a minted token is no wider than the run asked for (Issue #5879).
 *
 * Throws when the token has expired, when GitHub did not report its
 * permissions, when a granted permission is outside the ceiling, or when the
 * reported repositories do not match the scope the mint asked for: exactly the
 * requested repository for the write token, and no repository list at all for
 * the installation-wide read token (GitHub reports none for a token minted
 * without `repositories`, so any list means the token was narrowed). A
 * repository-limited read token (Issue #6566) must report repositories, every
 * one in `repositories`, with the run's repository among them. The
 * write token must also report the immutable ID of its one repository, and
 * that ID must be `repositoryId` when the run already has one (Issue #5879).
 * The error never contains the token.
 */
export function verifyRunToken(
  minted: MintedRunToken,
  opts: {
    repository: string;
    ceiling: Readonly<Record<string, string>>;
    scope: "repository" | "installation" | "repository-list";
    /** The only repositories a `repository-list` token may reach. */
    repositories?: readonly string[];
    nowMs: number;
    /** The pinned ID of the run's first accepted write token (Issue #5879). */
    repositoryId?: number;
  },
): void {
  const widening = findTokenWidening(minted, {
    ceiling: opts.ceiling,
    nowMs: opts.nowMs,
    ...(opts.scope === "repository-list"
      ? { repositories: opts.repositories ?? [] }
      : {}),
  });
  switch (widening?.kind) {
    case "expired":
      throw new Error(
        "GitHub returned an agent token that has already expired; refusing it",
      );
    case "permissions-unreported":
      throw new Error(
        "GitHub did not report the permissions granted to the agent token; cannot confirm it is capped",
      );
    case "unrequested":
      throw new Error(
        `GitHub granted the agent token ${widening.name}: ${widening.level}, which the run's permission ceiling does not include`,
      );
    case "unknown-level":
      throw new Error(`Unknown GitHub permission level '${widening.level}'`);
    case "above":
      throw new Error(
        `GitHub granted the agent token ${widening.name}: ${widening.level}, above its ceiling of ${widening.ceilingLevel}`,
      );
    case "outside":
      throw new Error(
        `The read token reaches ${
          widening.repositories.join(", ")
        }, outside the repositories requested for ${opts.repository}; refusing it`,
      );
  }
  const reaches = minted.repositories;
  if (opts.scope === "installation") {
    if (reaches !== undefined) {
      const described = reaches.length === 0
        ? "an empty repository list"
        : reaches.join(", ");
      throw new Error(
        `The read token was narrowed to ${described} instead of covering the whole installation; refusing it`,
      );
    }
    return;
  }
  if (reaches === undefined) {
    throw new Error(
      `GitHub did not report the repositories the agent token reaches; cannot confirm it is scoped to ${opts.repository}`,
    );
  }
  const wanted = opts.repository.trim().toLowerCase();
  if (opts.scope === "repository-list") {
    if (!reaches.some((name) => name.toLowerCase() === wanted)) {
      throw new Error(
        `The read token does not reach ${opts.repository}; refusing it`,
      );
    }
    return;
  }
  const exact = reaches.length === 1 && reaches[0]?.toLowerCase() === wanted;
  if (!exact) {
    const described = reaches.length === 0
      ? "no repository"
      : reaches.join(", ");
    throw new Error(
      `The agent token reaches ${described}, not exactly ${opts.repository}; refusing it`,
    );
  }
  // Issue #5879: a name can be re-created or renamed onto another repository,
  // so the immutable ID GitHub reports is what pins the repository.
  const reachedIds = minted.repositoryIds;
  if (reachedIds === undefined || reachedIds.length !== 1) {
    throw new Error(
      `GitHub did not report the immutable ID of the repository the agent token reaches; cannot confirm it is ${opts.repository}`,
    );
  }
  if (opts.repositoryId !== undefined && reachedIds[0] !== opts.repositoryId) {
    throw new Error(
      `The agent token reaches ${opts.repository} with repository ID ${
        reachedIds[0]
      }, not the ID ${opts.repositoryId} this run was first issued for; refusing it`,
    );
  }
}

/** Write the token atomically: a 0600 temporary file, then a rename. */
export async function writeTokenFileAtomic(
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

/** Mask each non-empty token's text as `<redacted token>`, then apply `redactSecrets`. */
function scrubTokens(text: string, tokens: Iterable<string>): string {
  let out = text;
  for (const token of tokens) {
    if (token.length > 0) out = out.split(token).join("<redacted token>");
  }
  return redactSecrets(out);
}

/** Outcome of one mint-verify-write attempt. */
type AttemptResult =
  | { ok: true }
  | { ok: false; cause: string; transient?: boolean };

/** A first mint that may succeed if tried again (Issue #6566). */
class TransientMintError extends Error {}

/**
 * A live run credential: the rotation state machine behind
 * {@link startRunCredential}. It manages the write/read token pair as one
 * unit: every attempt mints and verifies both, and any failure revokes both.
 */
export class RunCredential {
  /** Absolute path of the write-token file the agent reads. */
  readonly tokenFile: string;
  /** Absolute path of the read-token file git's credential helper reads. */
  readonly readTokenFile: string;
  /**
   * Absolute path of the marker touched by git's credential `erase` and by a gh
   * call that exits non-zero (Issue #5879).
   */
  readonly rejectedMarkerFile: string;
  readonly #repository: string;
  readonly #ceiling: Readonly<Record<string, string>>;
  readonly #readCeiling: Readonly<Record<string, string>>;
  readonly #readRepositories: readonly string[] | undefined;
  readonly #refreshMarginMs: number;
  readonly #retryDelaysMs: readonly number[];
  readonly #probeIntervalMs: number;
  readonly #rejectedCheckIntervalMs: number;
  readonly #continuedRetryIntervalMs: number;
  readonly #deps: RunCredentialDeps;
  readonly #clock: RunCredentialClock;
  /** Every token minted here, so log lines can be scrubbed of their text. */
  readonly #minted = new Set<string>();
  /** Accepted tokens, revoked when the credential stops. */
  readonly #issued: string[] = [];
  /** Write-token permissions of the first accepted token: the ceiling for every later one. */
  #firstGranted: Readonly<Record<string, string>> | undefined;
  /** Immutable repository ID of the first accepted write token (Issue #5879). */
  #repositoryId: number | undefined;
  /** Read-token permissions of the first accepted read token, likewise. */
  #firstGrantedRead: Readonly<Record<string, string>> | undefined;
  #current:
    | {
      write: { token: string; expiresAt: Date; revoked?: boolean };
      read: { token: string; expiresAt: Date; revoked?: boolean };
    }
    | undefined;
  #refreshTimer: number | undefined;
  #removalTimer: number | undefined;
  #probeTimer: number | undefined;
  #rejectedCheckTimer: number | undefined;
  /** True while {@link #probeHeld} awaits an answer, so no second probe runs. */
  #probing = false;
  /**
   * True once a marker removal failure was reported: the agent can keep the
   * marker unremovable for the whole run, so it is reported once, not every
   * check (Issue #5879).
   */
  #markerFailureWarned = false;
  #pendingWait: { id: number; resolve: () => void } | undefined;
  #inFlight: Promise<boolean> | undefined;
  #stopping: Promise<void> | undefined;
  #stopped = false;
  /** Token-file operations run one after another; the chain never rejects. */
  #fileChain: Promise<void> = Promise.resolve();

  constructor(opts: RunCredentialOptions, deps: RunCredentialDeps) {
    const dir = opts.dir.replace(/[\\/]+$/, "");
    this.tokenFile = `${dir}/${AGENT_GH_TOKEN_FILE_NAME}`;
    this.readTokenFile = `${dir}/${AGENT_GH_READ_TOKEN_FILE_NAME}`;
    this.rejectedMarkerFile = `${dir}/${AGENT_GH_TOKEN_REJECTED_FILE_NAME}`;
    this.#repository = opts.repository;
    this.#ceiling = opts.ceiling ?? AGENT_ISSUE_ROLE_PERMISSIONS;
    this.#readCeiling = opts.readCeiling ?? AGENT_READ_ROLE_PERMISSIONS;
    // Copied, so no later change to the caller's array can widen a refresh.
    this.#readRepositories = opts.readRepositories &&
      [...opts.readRepositories];
    this.#refreshMarginMs = Math.max(
      0,
      opts.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS,
    );
    this.#retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.#probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.#rejectedCheckIntervalMs = opts.rejectedCheckIntervalMs ??
      DEFAULT_REJECTED_CHECK_INTERVAL_MS;
    this.#continuedRetryIntervalMs = opts.continuedRetryIntervalMs ??
      DEFAULT_CONTINUED_RETRY_MS;
    this.#deps = deps;
    this.#clock = deps.clock ?? defaultClock();
  }

  /** Mint the first token pair: throws on failure, leaving no file behind. */
  async start(): Promise<void> {
    const result = await this.#attemptOnce();
    if (!result.ok) {
      throw result.transient
        ? new TransientMintError(result.cause)
        : new Error(result.cause);
    }
  }

  /** The write token currently in the file, or undefined once none is held. */
  currentToken(): string | undefined {
    return this.#current?.write.token;
  }

  /** The permissions GitHub granted the first accepted write token, if any. */
  grantedWritePermissions(): Readonly<Record<string, string>> | undefined {
    return this.#firstGranted;
  }

  /** The read token currently in the file, or undefined once none is held. */
  currentReadToken(): string | undefined {
    return this.#current?.read.token;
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
   * One series: an attempt, then up to one retry per delay. When the series is
   * exhausted it warns, schedules the fail-closed removal, and schedules another
   * series after the continued retry interval, so a verified pair that arrives
   * later is still written. Never rejects, so a timer that starts it cannot
   * produce an unhandled rejection.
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
    this.#scheduleContinuedRetry();
    return false;
  }

  /**
   * Run `fn` once every earlier token-file operation has finished, so the expiry
   * removal never interleaves with a refresh's write (Issue #5879). A rejection
   * reaches only the caller that awaits `fn`; it never breaks the chain.
   */
  #serialFiles<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#fileChain.then(fn);
    this.#fileChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Mint, verify and write the token pair; schedule the next refresh on success.
   * The file writes and the state they set run serialised with the expiry
   * removal (Issue #5879).
   */
  async #attemptOnce(): Promise<AttemptResult> {
    let writeMinted: MintedRunToken | undefined;
    let readMinted: MintedRunToken | undefined;
    const revokeBoth = async (): Promise<void> => {
      if (writeMinted !== undefined) {
        await this.#revokeQuietly(writeMinted.token);
      }
      if (readMinted !== undefined) await this.#revokeQuietly(readMinted.token);
    };
    try {
      writeMinted = await this.#deps.mintWrite();
      readMinted = await this.#deps.mintRead();
    } catch (err) {
      await revokeBoth();
      return {
        ok: false,
        cause: this.#describe(err),
        transient: githubAppAuth.isTransientGitHubFailure(err),
      };
    }
    this.#minted.add(writeMinted.token);
    this.#minted.add(readMinted.token);

    if (this.#stopped) {
      await revokeBoth();
      return { ok: false, cause: "the run stopped during the refresh" };
    }

    try {
      verifyRunToken(writeMinted, {
        repository: this.#repository,
        // Once a token is accepted, no later one may be wider than it, even
        // if the installation has since gained permissions the role allows.
        ceiling: this.#firstGranted ?? this.#ceiling,
        scope: "repository",
        nowMs: this.#clock.now(),
        repositoryId: this.#repositoryId,
      });
      verifyRunToken(readMinted, {
        repository: this.#repository,
        ceiling: this.#firstGrantedRead ?? this.#readCeiling,
        scope: this.#readRepositories === undefined
          ? "installation"
          : "repository-list",
        repositories: this.#readRepositories,
        nowMs: this.#clock.now(),
      });
    } catch (err) {
      await revokeBoth();
      return { ok: false, cause: this.#describe(err) };
    }

    const write = writeMinted;
    const read = readMinted;
    return await this.#serialFiles(async (): Promise<AttemptResult> => {
      try {
        const writeFile = this.#deps.writeTokenFile ?? writeTokenFileAtomic;
        await writeFile(this.tokenFile, write.token);
        await writeFile(this.readTokenFile, read.token);
      } catch (err) {
        await revokeBoth();
        return {
          ok: false,
          cause: `could not write the token files: ${this.#describe(err)}`,
        };
      }

      if (this.#stopped) {
        // stop() ran while the files were being written, so it has already
        // cleared them. Remove the ones this write created, and revoke.
        await this.#removeTokenFiles();
        await revokeBoth();
        return { ok: false, cause: "the run stopped during the refresh" };
      }

      this.#current = {
        write: { token: write.token, expiresAt: write.expiresAt },
        read: { token: read.token, expiresAt: read.expiresAt },
      };
      this.#firstGranted ??= { ...write.permissions };
      // A refresh must reach the same repository, not a repository later created
      // or renamed into the same name, so the first token's ID is kept.
      this.#repositoryId ??= write.repositoryIds?.[0];
      this.#firstGrantedRead ??= { ...read.permissions };
      this.#issued.push(write.token, read.token);
      this.#clearRemoval();
      this.#scheduleRefresh();
      this.#scheduleProbe();
      this.#scheduleRejectedCheck();
      return { ok: true };
    });
  }

  /** Refresh at the earlier expiry minus the margin, never before now. */
  #scheduleRefresh(): void {
    this.#clearRefresh();
    const current = this.#current;
    if (current === undefined) return;
    const earliestExpiry = current.write.expiresAt.getTime() <=
        current.read.expiresAt.getTime()
      ? current.write.expiresAt
      : current.read.expiresAt;
    const dueMs = earliestExpiry.getTime() - this.#refreshMarginMs;
    const delay = Math.max(0, dueMs - this.#clock.now());
    this.#refreshTimer = this.#clock.setTimer(() => {
      this.#refreshTimer = undefined;
      this.#refreshWhenDue();
    }, delay);
  }

  /**
   * Start the refresh a timer made due. The series that wrote the pair sets
   * this timer before it settles, so the timer can fire while that series is
   * still in flight; refresh() would then hand back the settling series and
   * the due refresh would be lost (Issue #6276). In that case the refresh
   * runs once the series settles, unless the series scheduled a newer timer.
   */
  #refreshWhenDue(): void {
    const settling = this.#inFlight;
    if (settling === undefined) {
      this.#refreshInBackground();
      return;
    }
    void settling.then(() => {
      if (this.#refreshTimer === undefined) this.#refreshInBackground();
    });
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
   * After the last failed attempt, remove the files when the later of the two
   * held tokens expires, or at once when either was revoked. Until then the
   * held tokens stay usable. The continued retry may still replace them with a
   * verified pair, and the probe replaces a revoked token within its interval;
   * nothing replaces them with wider ones. The expiry removal runs serialised
   * with token-file writes, and only while the pair it was set for is still held
   * (Issue #5879).
   */
  #scheduleRemoval(): void {
    const current = this.#current;
    if (current === undefined) return;
    this.#clearRemoval();
    if (current.write.revoked === true || current.read.revoked === true) {
      this.#current = undefined;
      this.#clearRejectedCheck();
      void this.#removeTokenFiles();
      return;
    }
    const laterExpiry = current.write.expiresAt.getTime() >=
        current.read.expiresAt.getTime()
      ? current.write.expiresAt
      : current.read.expiresAt;
    const delay = Math.max(0, laterExpiry.getTime() - this.#clock.now());
    const held = current;
    this.#removalTimer = this.#clock.setTimer(() => {
      this.#removalTimer = undefined;
      void this.#serialFiles(async () => {
        if (this.#current !== held) return;
        this.#current = undefined;
        this.#clearRejectedCheck();
        await this.#removeTokenFiles();
      });
    }, delay);
  }

  /**
   * Start another refresh series after the continued retry interval. It reuses
   * the refresh timer, so stop() and a probe's revoked path cancel it, and it is
   * never scheduled once the credential has stopped.
   */
  #scheduleContinuedRetry(): void {
    if (this.#stopped) return;
    this.#clearRefresh();
    this.#refreshTimer = this.#clock.setTimer(() => {
      this.#refreshTimer = undefined;
      this.#refreshWhenDue();
    }, this.#continuedRetryIntervalMs);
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
    const again = `The worker tries again in ${
      this.#minutesPhrase(this.#continuedRetryIntervalMs)
    } and rewrites the files as soon as a verified pair arrives.`;
    const tail = current === undefined
      ? `No token is held, so the agent has no GitHub credential from this run. ${again}`
      : current.write.revoked === true || current.read.revoked === true
      ? `A current token was revoked, so its file is removed now. Nothing falls back to a wider or ambient credential. ${again}`
      : `The current tokens stay valid until ${current.read.expiresAt.toISOString()} at the latest, when their files are removed. Nothing falls back to a wider or ambient credential. ${again}`;
    this.#deps.warn(this.#scrub(
      `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED] could not refresh the agent GitHub tokens scoped to ${this.#repository} after ${attempts} attempts. Cause: ${cause}. ${tail}`,
    ));
  }

  async #stopNow(): Promise<void> {
    this.#stopped = true;
    this.#clearRefresh();
    this.#clearRemoval();
    this.#clearProbe();
    this.#clearRejectedCheck();
    const pending = this.#pendingWait;
    if (pending !== undefined) {
      this.#clock.clearTimer(pending.id);
      pending.resolve();
      this.#pendingWait = undefined;
    }
    this.#current = undefined;
    await this.#removeTokenFiles();
    for (const token of this.#issued.splice(0)) {
      await this.#revokeQuietly(token);
    }
  }

  /** Remove the token files and any temporary siblings; never throws. */
  async #removeTokenFiles(): Promise<void> {
    for (
      const path of [
        this.tokenFile,
        this.readTokenFile,
        `${this.tokenFile}.tmp`,
        `${this.readTokenFile}.tmp`,
      ]
    ) {
      try {
        await Deno.remove(path);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        this.#deps.warn(this.#scrub(
          `[SECURITY] [AGENT_GH_TOKEN_REMOVE_FAILED] could not remove an agent token file for ${this.#repository}: ${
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

  #clearRejectedCheck(): void {
    if (this.#rejectedCheckTimer !== undefined) {
      this.#clock.clearTimer(this.#rejectedCheckTimer);
      this.#rejectedCheckTimer = undefined;
    }
  }

  /** Look for the "token rejected" marker once per interval; needs a probe. */
  #scheduleRejectedCheck(): void {
    this.#clearRejectedCheck();
    if (this.#stopped || this.#deps.probe === undefined) return;
    this.#rejectedCheckTimer = this.#clock.setTimer(() => {
      this.#rejectedCheckTimer = undefined;
      void this.#checkRejected();
    }, this.#rejectedCheckIntervalMs);
  }

  /**
   * Take the marker and, when it was there, probe the held tokens at once
   * (Issue #5879). Only the probe's 401 replaces them, through the bounded
   * refresh series; a refresh already in flight replaces them anyway, and a
   * probe already running checks them anyway, so no probe runs then. With no
   * pair held there is nothing to check, and the next written pair starts the
   * checks again. Never rejects.
   */
  async #checkRejected(): Promise<void> {
    if (this.#stopped || this.#current === undefined) return;
    const marked = await this.#removeRejectedMarker(this.rejectedMarkerFile);
    if (this.#stopped || this.#current === undefined) return;
    if (marked && this.#inFlight === undefined && !this.#probing) {
      this.#clearProbe();
      await this.#probeHeld();
      if (this.#stopped || this.#current === undefined) return;
    }
    this.#scheduleRejectedCheck();
  }

  /** Remove the marker; true when it existed. A failure warns, never throws. */
  async #removeRejectedMarker(path: string): Promise<boolean> {
    try {
      await Deno.remove(path);
      return true;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) this.#warnMarkerFailed(err);
      return false;
    }
  }

  #warnMarkerFailed(err: unknown): void {
    if (this.#markerFailureWarned) return;
    this.#markerFailureWarned = true;
    this.#deps.warn(this.#scrub(
      `[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not remove the rejected-token marker for ${this.#repository}: ${
        this.#describe(err)
      }. The tokens are still checked every ${
        this.#minutesPhrase(this.#probeIntervalMs)
      }.`,
    ));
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
   * Probe the held tokens. A 401 on either marks that token revoked and starts
   * a refresh series, which replaces the pair through the bounded retry. Any
   * other answer, or a probe that rejects, warns with the cause, leaves the
   * tokens alone and schedules the next check.
   */
  async #probeHeld(): Promise<void> {
    const deps = this.#deps;
    const held = this.#current;
    if (this.#stopped || held === undefined || deps.probe === undefined) return;
    if (this.#inFlight !== undefined) {
      this.#scheduleProbe();
      return;
    }
    this.#probing = true;
    try {
      for (const kind of ["write", "read"] as const) {
        const probed = held[kind].token;
        let result: TokenProbeResult;
        try {
          result = await deps.probe(probed);
        } catch (err) {
          result = { kind: "unknown", cause: this.#describe(err) };
        }
        if (this.#stopped || this.#current?.[kind].token !== probed) continue;
        if (result.kind === "unknown") {
          this.#deps.warn(this.#scrub(
            `[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub ${kind} token scoped to ${this.#repository}: ${result.cause}. The tokens stay in use and are checked again in ${
              this.#minutesPhrase(this.#probeIntervalMs)
            }.`,
          ));
        }
        if (result.kind !== "revoked") continue;
        this.#deps.warn(this.#scrub(
          `[SECURITY] [AGENT_GH_TOKEN_REVOKED] GitHub rejected the agent GitHub ${kind} token scoped to ${this.#repository} with 401; minting replacements.`,
        ));
        // Already revoked, so stop() must not revoke it again.
        const at = this.#issued.indexOf(probed);
        if (at !== -1) this.#issued.splice(at, 1);
        // The pending refresh for this pair is cancelled: the series started
        // below replaces the pair now, and if that series fails it schedules its
        // own continued retry.
        this.#clearRefresh();
        held[kind] = { ...held[kind], revoked: true };
        this.#refreshInBackground();
        return;
      }
      this.#scheduleProbe();
    } finally {
      this.#probing = false;
    }
  }

  /** A duration in whole minutes, as words for a warning, e.g. "5 minutes". */
  #minutesPhrase(ms: number): string {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }

  /** Error text, with every token this credential has seen removed. */
  #describe(err: unknown): string {
    return this.#scrub(err instanceof Error ? err.message : String(err));
  }

  /** Mask known token text, then the repository's generic secret shapes. */
  #scrub(text: string): string {
    return scrubTokens(text, this.#minted);
  }
}

/**
 * Start a run's credentials: mint and verify the write/read token pair, write
 * them to `<dir>/gh-token` and `<dir>/gh-read-token`, and schedule rotation
 * (Issue #5879).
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

/** The warning logged when the default branch has no `pull_request` rule (Issue #5879). */
export const AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER =
  "[SECURITY] [AGENT_DEFAULT_BRANCH_UNPROTECTED]";

/** The warning logged when the default branch's rules cannot be read (Issue #5879). */
export const AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER =
  "[SECURITY] [AGENT_DEFAULT_BRANCH_UNCHECKED]";

/**
 * What the default branch's rules say about a `pull_request` rule (Issue #5879).
 * `unknown` carries the cause, which never contains the token text.
 */
export type DefaultBranchRuleResult =
  | { kind: "protected" }
  | { kind: "unprotected"; branch: string }
  | { kind: "unknown"; cause: string };

/**
 * Ask GitHub whether the repository's default branch has a `pull_request` rule,
 * using the run's installation-wide read token (Issue #5879). The rules
 * endpoint reports rulesets, not classic branch protection, so a branch
 * protected only by classic protection reads as unprotected; bypass actors are
 * not checked. A failed or partial read is `unknown`, never `protected`.
 */
export async function checkDefaultBranchPullRequestRule(
  repository: string,
  token: string,
  fetchFn: FetchFn = globalThis.fetch,
): Promise<DefaultBranchRuleResult> {
  const get = (url: string): Promise<Response> =>
    githubAppAuth.githubApiRequest(fetchFn, url, {
      method: "GET",
      headers: {
        ...githubAppAuth.GITHUB_API_HEADERS,
        Authorization: `Bearer ${token}`,
      },
    });
  try {
    const repoResponse = await get(
      `https://api.github.com/repos/${repository}`,
    );
    if (repoResponse.status !== 200) {
      await repoResponse.text().catch(() => "");
      return {
        kind: "unknown",
        cause:
          `GitHub API returned ${repoResponse.status} reading ${repository}`,
      };
    }
    const repoBody: unknown = await repoResponse.json();
    const branch = typeof repoBody === "object" && repoBody !== null
      ? (repoBody as { default_branch?: unknown }).default_branch
      : undefined;
    if (typeof branch !== "string" || branch === "") {
      return {
        kind: "unknown",
        cause: "the repository response named no default branch",
      };
    }
    const rulesResponse = await get(
      `https://api.github.com/repos/${repository}/rules/branches/${
        encodeURIComponent(branch)
      }?per_page=100`,
    );
    if (rulesResponse.status !== 200) {
      await rulesResponse.text().catch(() => "");
      return {
        kind: "unknown",
        cause:
          `GitHub API returned ${rulesResponse.status} reading the rules for ${branch}`,
      };
    }
    const rules: unknown = await rulesResponse.json();
    if (!Array.isArray(rules)) {
      return {
        kind: "unknown",
        cause: `the rules response for ${branch} was not a list`,
      };
    }
    const malformed = rules.some((rule: unknown) =>
      typeof rule !== "object" || rule === null ||
      typeof (rule as { type?: unknown }).type !== "string"
    );
    if (malformed) {
      return {
        kind: "unknown",
        cause: `a rule in the rules response for ${branch} has no type`,
      };
    }
    const hasPullRequestRule = rules.some((rule: unknown) =>
      typeof rule === "object" && rule !== null &&
      (rule as { type?: unknown }).type === "pull_request"
    );
    if (hasPullRequestRule) return { kind: "protected" };
    if (rules.length >= 100) {
      return {
        kind: "unknown",
        cause:
          `100 or more rules apply to ${branch}; not every rule may have been read`,
      };
    }
    return { kind: "unprotected", branch };
  } catch (err) {
    const detail = err instanceof Error ? err.message || err.name : String(err);
    return {
      kind: "unknown",
      cause: `the rules request failed: ${scrubTokens(detail, [token])}`,
    };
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
      cause: `the check request failed: ${scrubTokens(detail, [token])}`,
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
 * Build the write-token mint function for a run: a fresh single-repository,
 * capped token per call (Issue #5879).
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
    const { jwt, installed } = await readAppInstallation(cfg, fetchFn);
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
      ...(minted.repositoryIds === undefined
        ? {}
        : { repositoryIds: minted.repositoryIds }),
    };
  };
}

/**
 * Build the read-token mint function for a run (owner direction, 10 December
 * 2026): a fresh token per call, capped to read-only permissions. Without
 * `repositories` it covers the whole installation; with it (managed hosts,
 * Issue #6566) it reaches only those repositories.
 */
export function productionRunReadTokenMinter(cfg: {
  appId: string;
  installationId: string;
  privateKeyPath: string;
  ceiling?: Readonly<Record<string, string>>;
  fetchFn?: FetchFn;
  repositories?: readonly string[];
}): () => Promise<MintedRunToken> {
  const fetchFn = cfg.fetchFn ?? globalThis.fetch;
  const ceiling = cfg.ceiling ?? AGENT_READ_ROLE_PERMISSIONS;
  const repositories = cfg.repositories && [...cfg.repositories];
  return async () => {
    const { jwt, installed } = await readAppInstallation(cfg, fetchFn);
    const capped = capRolePermissions(ceiling, installed);
    const minted = await getInstallationToken(
      jwt,
      cfg.installationId,
      fetchFn,
      repositories,
      capped,
    );
    return {
      token: minted.token,
      expiresAt: minted.expiresAt,
      permissions: minted.permissions,
      repositories: minted.repositories,
      ...(minted.repositoryIds === undefined
        ? {}
        : { repositoryIds: minted.repositoryIds }),
    };
  };
}

/**
 * Sign an App JWT and read the installation: its permissions and account.
 * Both minters and the read-scope discovery use it (Issue #6566).
 *
 * @throws GitHubApiError when GitHub does not answer 200, and a plain Error
 *   when the installation is suspended.
 */
export async function readAppInstallation(
  cfg: { appId: string; installationId: string; privateKeyPath: string },
  fetchFn: FetchFn,
): Promise<{
  jwt: string;
  installed: Record<string, string>;
  accountLogin?: string;
}> {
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
    throw githubAppAuth.githubApiError(
      `GitHub API returned ${installation.status} reading installation ${cfg.installationId}`,
      installation,
      await installation.text().catch(() => ""),
    );
  }
  const data: unknown = await installation.json();
  const fields = data !== null && typeof data === "object"
    ? data as { suspended_at?: unknown; account?: { login?: unknown } | null }
    : {};
  if (fields.suspended_at !== undefined && fields.suspended_at !== null) {
    throw new Error(
      `GitHub App installation ${cfg.installationId} is suspended`,
    );
  }
  const login = fields.account?.login;
  return {
    jwt,
    installed: installationPermissionsOf(data),
    ...(typeof login === "string" ? { accountLogin: login } : {}),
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
    readTokenFile: string;
    rejectedMarkerFile: string;
    stop(): Promise<void>;
  }
  | {
    // A managed launch that asked for no GitHub (Issue #6566): `env` carries no
    // credential and `GH_CONFIG_DIR` is an empty directory inside `dir`.
    kind: "no-github";
    env: Record<string, string>;
    dir: string;
    stop(): Promise<void>;
  }
  | { kind: "failed"; reason: string }; // caller must refuse to launch the agent

/**
 * The shared root that holds every run's private credential directory. One
 * root per account, so the Linux credential mask can hide it from an agent
 * except for that agent's own child directory (Issue #5879).
 */
export function agentCredentialRoot(): string {
  return sharedTmpStateDir("vibe-agent-creds");
}

/**
 * A fresh private directory for one run's credential, created inside
 * {@link agentCredentialRoot}. The root is hardened first and an untrusted root
 * (wrong owner, group/other writable) throws, so the mint fails closed.
 */
export async function makeAgentCredentialDir(
  root: string = agentCredentialRoot(),
): Promise<string> {
  const trust = await hardenStateDir(root, { create: true });
  if (!trust.trusted) {
    throw new Error(
      `the agent credential root ${root} is not private: ${trust.reason}`,
    );
  }
  const dir = await Deno.makeTempDir({ dir: root, prefix: "vibe-agent-cred-" });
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

/** Waits before the second and third try of a managed run's first mint. */
const MANAGED_MINT_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];

/** Run `fn`, retrying only a transient failure, once per delay (Issue #6566). */
async function withTransientRetry<T>(
  fn: () => Promise<T>,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const delay = delaysMs[attempt];
      const transient = err instanceof TransientMintError ||
        githubAppAuth.isTransientGitHubFailure(err);
      if (delay === undefined || !transient) throw err;
      await sleep(delay);
    }
  }
}

/**
 * The production read-scope resolver. Imported when first needed: its manifest
 * parsing reaches modules that import this one back.
 */
async function resolveReadRepositoriesByDefault(input: {
  appConfig: { appId: string; installationId: string; privateKeyPath: string };
  repository: string;
}): Promise<string[]> {
  const scope = await import("./agent_read_scope.ts");
  return await scope.resolveAgentReadRepositories(input);
}

/** The refusal for a managed run that cannot be given scoped tokens at all. */
function managedRefusal(cause: string): AgentGhCredentialOutcome {
  return {
    kind: "failed",
    reason:
      `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED] ${cause}, so the agent was not launched: GitHub App authentication is required (github_app_required).`,
  };
}

/** Make the run's private, empty gh config directory inside `dir`. */
async function makeEmptyGhConfigDir(dir: string): Promise<string> {
  const ghConfigDir = `${dir}/gh-config`;
  await Deno.mkdir(ghConfigDir, { mode: 0o700 });
  await Deno.chmod(ghConfigDir, 0o700);
  return ghConfigDir;
}

/** A launch with no GitHub credential at all: nothing is minted (Issue #6566). */
async function provisionNoGithub(input: {
  baseEnv: Record<string, string>;
  warn(message: string): void;
  makeDir?: () => Promise<string>;
}): Promise<AgentGhCredentialOutcome> {
  let dir: string | undefined;
  try {
    dir = await (input.makeDir ?? makeAgentCredentialDir)();
    // Built here: an import cycle leaves the constant unset at module load.
    const credentialVars = [...GITHUB_TOKEN_ENV_VARS, AGENT_GH_TOKEN_FILE_ENV];
    const env = Object.fromEntries(
      Object.entries(input.baseEnv).filter(([name]) =>
        !credentialVars.includes(name) &&
        !name.startsWith("GITHUB_APP_")
      ),
    );
    env.GH_CONFIG_DIR = await makeEmptyGhConfigDir(dir);
    const own = dir;
    return {
      kind: "no-github",
      env,
      dir: own,
      stop: () => removeDirQuietly(own, input.warn),
    };
  } catch (err) {
    if (dir !== undefined) await removeDirQuietly(dir, input.warn);
    return managedRefusal(
      `its private gh config directory could not be created (${
        redactSecrets(err instanceof Error ? err.message : String(err))
      })`,
    );
  }
}

/** The refusal reason for a run whose tokens could not be provisioned. */
function mintFailedReason(repository: string, err: unknown): string {
  const cause = redactSecrets(err instanceof Error ? err.message : String(err));
  return `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED] could not mint the agent's GitHub tokens for ${repository}, so the agent was not launched. Cause: ${cause}. Check that the GitHub App is installed on ${repository} with the agent's permissions, then re-run.`;
}

/**
 * The refusal reason when the tokens were minted and verified but the run's
 * private gh config directory could not be created. It keeps the
 * AGENT_GH_TOKEN_MINT_FAILED marker the docs and consumers key on.
 */
function ghConfigDirFailedReason(repository: string, err: unknown): string {
  const cause = redactSecrets(err instanceof Error ? err.message : String(err));
  return `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED] the agent's GitHub tokens for ${repository} were minted, but its private gh config directory could not be created, so the agent was not launched and the run's tokens were revoked. Cause: ${cause}. Check that the worker's run directory is writable and has free space, then re-run.`;
}

/**
 * Provision a run's GitHub credentials for the coding agent (Issue #5879).
 *
 * `unconfigured` and `no-target` leave the caller's existing path in charge;
 * a `managed` run (Issue #6566) gets `failed` instead of either, its read token
 * is limited to the target and its declared dependencies, and a transient
 * first-mint failure is tried up to three times.
 * A managed run with `githubAccess: "none"` gets `no-github`: no token, no
 * request, and neither a target nor an App is needed.
 * `failed` means the caller must refuse to launch the agent. On success `env`
 * carries `GH_TOKEN` (the write token), the token-file variable and
 * `GH_CONFIG_DIR` (the run's own empty gh config directory, in place of any
 * staged one; Issue #5879). `GITHUB_TOKEN` is overwritten only when `baseEnv`
 * already has it, so no unscoped value is left beside the scoped one. `stop()`
 * stops the credential and removes its directory. The write token's ceiling
 * follows the run's role
 * (`input.phase`, via {@link agentWriteCeilingForPhase}), for both the mint and
 * the verification of what GitHub granted. When GitHub granted the write token
 * `contents: write`, it also checks with the read token whether the default branch has a
 * `pull_request` rule, and warns when none applies; the check never refuses the
 * launch (Issue #5879).
 */
export async function provisionAgentGhCredential(input: {
  baseEnv: Record<string, string>;
  repository: string | undefined;
  /** `github_app_required`: a scoped token pair, or no agent (Issue #6566). */
  managed: boolean;
  /** Managed runs only: `"none"` launches with no GitHub credential. */
  githubAccess?: "none";
  /** The runner phase; it selects the write-token ceiling via agentWriteCeilingForPhase. */
  phase: string | undefined;
  appConfig: {
    appId?: string;
    installationId?: string;
    privateKeyPath?: string;
  };
  warn(message: string): void;
  makeDir?: () => Promise<string>;
  deps?:
    & Partial<
      Pick<
        RunCredentialDeps,
        "mintWrite" | "mintRead" | "revoke" | "clock" | "probe"
      >
    >
    & {
      /**
       * Reads the default branch's rules with the read token; defaults to the
       * production check. It never throws: a failed or partial read is
       * `unknown` with a redacted cause.
       */
      checkDefaultBranch?: (
        repository: string,
        readToken: string,
      ) => Promise<DefaultBranchRuleResult>;
      /** Managed runs only: the repositories the read token may reach. */
      resolveReadRepositories?: (input: {
        appConfig: {
          appId: string;
          installationId: string;
          privateKeyPath: string;
        };
        repository: string;
      }) => Promise<string[]>;
      /** Waits between tries of a managed run's first mint. */
      sleep?: (ms: number) => Promise<void>;
    };
}): Promise<AgentGhCredentialOutcome> {
  // Before the App and target checks: this launch needs neither.
  if (input.managed && input.githubAccess === "none") {
    return await provisionNoGithub(input);
  }
  const appConfig = input.appConfig;
  const repository = input.repository?.trim() ?? "";
  if (!isGitHubAppConfigured(appConfig)) {
    return input.managed
      ? managedRefusal("the GitHub App is not fully configured")
      : { kind: "unconfigured" };
  }
  if (repository === "") {
    return input.managed
      ? managedRefusal("the run named no target repository")
      : { kind: "no-target" };
  }

  let dir: string;
  try {
    dir = await (input.makeDir ?? makeAgentCredentialDir)();
  } catch (err) {
    return { kind: "failed", reason: mintFailedReason(repository, err) };
  }

  const common = {
    appId: appConfig.appId,
    installationId: appConfig.installationId,
    privateKeyPath: appConfig.privateKeyPath,
  };
  const ceiling = agentWriteCeilingForPhase(input.phase);
  const mintWrite = input.deps?.mintWrite ?? productionRunTokenMinter({
    ...common,
    repository,
    ceiling,
  });
  const revoke = input.deps?.revoke ?? revokeInstallationToken;
  const checkDefaultBranch = input.deps?.checkDefaultBranch ??
    checkDefaultBranchPullRequestRule;

  const retryDelaysMs = input.managed ? MANAGED_MINT_RETRY_DELAYS_MS : [];
  const sleep = input.deps?.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  let credential: RunCredential;
  try {
    let readRepositories: string[] | undefined;
    if (input.managed) {
      const resolve = input.deps?.resolveReadRepositories ??
        resolveReadRepositoriesByDefault;
      readRepositories = await withTransientRetry(
        () => resolve({ appConfig: common, repository }),
        retryDelaysMs,
        sleep,
      );
    }
    const mintRead = input.deps?.mintRead ?? productionRunReadTokenMinter({
      ...common,
      ...(readRepositories ? { repositories: readRepositories } : {}),
    });
    credential = await withTransientRetry(
      () =>
        startRunCredential(
          {
            dir,
            repository,
            ceiling,
            ...(readRepositories ? { readRepositories } : {}),
          },
          {
            mintWrite,
            mintRead,
            revoke,
            clock: input.deps?.clock,
            probe: input.deps?.probe ?? probeInstallationToken,
            warn: input.warn,
          },
        ),
      retryDelaysMs,
      sleep,
    );
  } catch (err) {
    await removeDirQuietly(dir, input.warn);
    return { kind: "failed", reason: mintFailedReason(repository, err) };
  }

  const token = credential.currentToken();
  const readToken = credential.currentReadToken();
  if (token === undefined || readToken === undefined) {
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

  // Issue #5879: the agent's gh gets an empty config directory, so with
  // GH_TOKEN unset it has no stored credential to fall back on, and the real
  // binary cannot return the staged installation-wide one. The staged hosts.yml
  // itself stays readable by path (R11). The directory sits inside the run's
  // directory, so stop() removes it.
  let ghConfigDir: string;
  try {
    ghConfigDir = await makeEmptyGhConfigDir(dir);
  } catch (err) {
    await credential.stop();
    await removeDirQuietly(dir, input.warn);
    return { kind: "failed", reason: ghConfigDirFailedReason(repository, err) };
  }

  const env: Record<string, string> = {
    ...input.baseEnv,
    GH_TOKEN: token,
    GH_CONFIG_DIR: ghConfigDir,
    [AGENT_GH_TOKEN_FILE_ENV]: credential.tokenFile,
  };
  if ("GITHUB_TOKEN" in input.baseEnv) env.GITHUB_TOKEN = token;

  // Issue #5879: the check is observability only. repo-settings-harden
  // deliberately skips opted-out branches, so refusing the launch here would
  // stop work on them.
  if (credential.grantedWritePermissions()?.contents === "write") {
    const rule = await checkDefaultBranch(repository, readToken);
    if (rule.kind === "unprotected") {
      input.warn(
        `${AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER} ${repository}'s default branch ${rule.branch} has no pull_request rule, so this run's write token (contents: write) can push to it directly; run \`repo-settings-harden --apply\` with an admin token to add one (Issue #5879)`,
      );
    } else if (rule.kind === "unknown") {
      input.warn(
        `${AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER} could not read ${repository}'s default-branch rules, so whether this run's write token can push to the default branch directly is unknown: ${rule.cause} (Issue #5879)`,
      );
    }
  }

  let stopping: Promise<void> | undefined;
  return {
    kind: "provisioned",
    env,
    tokenFile: credential.tokenFile,
    readTokenFile: credential.readTokenFile,
    rejectedMarkerFile: credential.rejectedMarkerFile,
    stop: () => {
      stopping ??= (async () => {
        await credential.stop();
        await removeDirQuietly(dir, input.warn);
      })();
      return stopping;
    },
  };
}
