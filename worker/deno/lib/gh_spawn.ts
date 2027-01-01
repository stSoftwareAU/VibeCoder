/**
 * The single `gh` subprocess chokepoint for the worker process (Issue #3703).
 *
 * `write_repo_allowlist.ts` documents `runGhCommandRaw` as the one place every
 * worker `gh` write flows through, but ~20 modules spawned `gh` with their own
 * `new Deno.Command("gh", …)`, so remote branch deletion, PR merge, issue
 * close and branch-protection rewrites skipped both the write-repo allowlist
 * and the audit journal. This module is that chokepoint made real: it is the
 * only place in `worker/deno/` permitted to spawn `gh`, and it always
 *
 *   1. enforces the per-run write-repo allowlist (`enforceGhWriteAllowlist`)
 *      *before* the process starts,
 *   2. refuses retargeting a milestone PR's base branch
 *      (`enforcePrBaseChangeGuard`, Issue #3433), then
 *   3. redacts secrets from the published body arguments
 *      (`redactGhBodyArgs`, Issue #3707), then
 *   4. journals the mutation to the tamper-evident audit log
 *      (`auditGhMutation`) once the exit code is known, and
 *   5. notes an issue close/reopen (`noteGhIssueClose`, Issue #181) so the
 *      stale scan-cache entries are dropped and the run never re-claims an
 *      issue it just closed.
 *
 * A quality-gate check (`gh_spawn_chokepoint_check.ts`) fails the build on any
 * direct `new Deno.Command("gh", …)` outside this file, so the invariant
 * cannot silently rot again.
 *
 * ```mermaid
 * flowchart LR
 *     C["~20 caller modules"] --> S["spawnGh()"]
 *     S --> A["enforceGhWriteAllowlist<br/>(allowlist, fail closed)"]
 *     A -->|allowed| B["enforcePrBaseChangeGuard<br/>(milestone base, fail closed)"]
 *     B -->|allowed| R["redactGhBodyArgs<br/>(public body args)"]
 *     B -->|refused| E
 *     R --> P["gh subprocess"]
 *     A -->|refused| E["throw — no subprocess"]
 *     P --> J["auditGhMutation<br/>(audit journal)"]
 *     J --> N["noteGhIssueClose<br/>(cache + run registry)"]
 * ```
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  getGhTokenForSubprocess,
  GITHUB_TOKEN_ENV_VARS,
  GitHubAppAuthRequiredError,
  isGitHubAppRequired,
} from "./github_app_auth.ts";
import { mintManagedCoordinatorToken } from "./managed_credential.ts";
import {
  type EnsureGhConfigDirOptions,
  ensureUsableGhConfigDir,
  isGhAuthMissingFailure,
  MAX_RESTAGE_ATTEMPTS,
} from "./gh_credential_stage.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import {
  enforceGhWriteAllowlist,
  installationTokenRepoScope,
} from "./write_repo_allowlist.ts";
import {
  enforcePrBaseChangeGuard,
  type PrBaseChange,
} from "./pr_base_change_guard.ts";
import { auditGhMutation } from "./audit_hook.ts";
import {
  type BodyFileWriter,
  redactGhBodyArgs,
  redactGhBodyText,
} from "./gh_body_redaction.ts";
// The same reader/writer pair the agent's guard child supplies (Issue #1254),
// so the two chokepoints cannot drift on which body classes get scanned.
import { bodyFileWriterIn, denoBodyFileReader } from "./gh_body_file_io.ts";
import {
  answerAppUser,
  appWorkerIdentity,
  withAppLogin,
  withClaimAssignee,
} from "./github_app_identity.ts";
import { noteGhIssueClose } from "./issue_close_notifier.ts";
import { recordGhCall } from "./gh_call_metrics.ts";
import {
  isPrimaryQuotaLatched,
  isPrimaryRateLimitMessage,
  isQuotaExemptGhCall,
  primaryQuotaSkipMessage,
} from "./primary_quota_latch.ts";
import { isSecondaryOnlyRateLimitMessage } from "./secondary_rate_limit.ts";
import {
  getGhTimeoutForOperation,
  GH_TIMEOUT_EXIT_CODE,
} from "./gh_timeout.ts";
import {
  clampTimeoutToRunTimeline,
  formatTimeoutSeconds,
  subprocessCommandLabel,
  waitForChildExit,
} from "./subprocess_timeout.ts";
import { getRunTimeline } from "./run_timeline.ts";
import { planProcessStart, readStarterOutcome } from "./process_start.ts";
import { managedGhGitEnv } from "./git_timeout.ts";

/** Options for a single `gh` invocation. */
export interface GhSpawnOptions {
  /** Text piped to the process's stdin (for `gh api --input -`). */
  stdin?: string;
  /** Capture stdout (default) or discard it. */
  stdout?: "piped" | "null";
  /** Capture stderr (default) or discard it. */
  stderr?: "piped" | "null";
  /** Working directory for the subprocess. */
  cwd?: string;
  /** Extra environment variables, merged over the resolved `gh` environment. */
  env?: Record<string, string>;
  /** Abort signal — used by the timeout wrapper in `gh_wrapper.ts`. */
  signal?: AbortSignal;
  /**
   * Budget in milliseconds. When omitted, and {@link signal} is also omitted,
   * the chokepoint applies {@link getGhTimeoutForOperation}. Either way the
   * budget is clamped to the run timeline (Issue #4247).
   */
  timeoutMs?: number;
  /**
   * Host roots the credential re-stage reads (Issue #967) — `GH_CONFIG_DIR`,
   * `HOME`, `VIBE_STATE_DIR`, `VIBE_SCRATCH_DIR` and `TMPDIR`. Defaults to the
   * process environment, so production callers pass nothing; a test hands in a
   * fixed map rather than moving the roots every parallel worker shares.
   *
   * Unrelated to {@link GhSpawnOptions.env}, which is the subprocess's own
   * environment.
   */
  hostEnv?: EnvLookup;
  /**
   * Establishes the re-staged `GH_CONFIG_DIR` in the run environment;
   * defaults to `Deno.env.set`, which is what every later `gh` and `git`
   * child inherits.
   */
  setHostEnv?: (name: string, value: string) => void;
  /**
   * Re-stage missing ambient auth and retry (default true). Agent hook reads
   * pass false: they must retain the run's scoped credential rather than copy
   * the worker's broader hosts.yml into the agent's reach.
   */
  recoverAuth?: boolean;
  /**
   * Run even while the primary GraphQL quota is latched (Issue #1485).
   * Only the quota probe that learns the reset may set this — it is the
   * one GraphQL call that lifts the latch rather than burning against it.
   */
  bypassQuotaLatch?: boolean;
  /**
   * Where the shared rate-limit signal is written when this call discovers a
   * GraphQL primary-quota or secondary-limit refusal (Issue #1540). Defaults to
   * the `WORK_DIR` the run driver exports; `runGhCommandRaw` threads its own
   * override through here.
   */
  workDir?: string;
}

/**
 * What the chokepoint reports when a GraphQL-backed call is refused for a
 * primary quota or secondary limit (Issue #1540).
 */
export interface PrimaryQuotaRefusal {
  /** The `gh` arguments that were refused. */
  args: readonly string[];
  /** The refusal as `gh` printed it. */
  stderr: string;
  /** The caller's signal directory override, when it gave one. */
  workDir?: string;
}

/**
 * Registered by `github.ts` at load: classifies quota refusals, probes the
 * primary reset when needed, latches the process and writes the shared signal
 * (Issue #42). A hook rather than an
 * import because `github.ts` imports this module. Null until registered, so
 * a tool or test that never loads `github.ts` spawns exactly as before.
 */
export type PrimaryQuotaExhaustionHook = (
  refusal: PrimaryQuotaRefusal,
) => Promise<void>;

let quotaExhaustionHook: PrimaryQuotaExhaustionHook | null = null;

/**
 * Install the rate-limit hook the chokepoint calls on the first refusal
 * (Issue #1540). `github.ts` registers the production one at module load.
 */
export function setPrimaryQuotaExhaustionHook(
  hook: PrimaryQuotaExhaustionHook | null,
): void {
  quotaExhaustionHook = hook;
}

/** Outcome of a `gh` invocation. */
export interface GhSpawnResult {
  /** Process exit code. */
  code: number;
  /** Whether the process exited zero. */
  success: boolean;
  /** Decoded stdout (empty when discarded). */
  stdout: string;
  /** Decoded stderr (empty when discarded). */
  stderr: string;
}

/** The low-level runner — replaceable in tests via {@link _setGhSpawnRunner}. */
export type GhSpawnRunner = (
  args: readonly string[],
  options: GhSpawnOptions,
) => Promise<GhSpawnResult>;

/**
 * Build the environment for a `gh` subprocess.
 *
 * When GitHub App authentication is configured, injects `GH_TOKEN` for this
 * subprocess only (Issue #959); otherwise returns `undefined` so the process
 * inherits ambient OAuth auth.
 *
 * The token is minted **scoped to the run's write-repo allowlist**
 * (Issue #1391) — the credential handed to the subprocess cannot reach a repo
 * this run may not write to, so a write that gets past
 * `enforceGhWriteAllowlist` is still refused by GitHub. Before a run seeds an
 * allowlist the scope is `null` and the token keeps the installation's full
 * reach, matching the allowlist's own fail-open-until-seeded rule.
 *
 * With `github_app_required` the token is the managed, role-capped one
 * (Issue #6566) and no other GitHub token is passed beside it.
 */
export async function buildGhEnv(): Promise<
  Record<string, string> | undefined
> {
  const token = await mintRunScopedGhToken();
  if (!token) return undefined;

  const env: Record<string, string> = { ...Deno.env.toObject() };
  env["GH_TOKEN"] = token;
  // Issue #6566: an ambient token must not sit beside the managed one.
  if (isGitHubAppRequired()) {
    for (const name of GITHUB_TOKEN_ENV_VARS) {
      if (name !== "GH_TOKEN") delete env[name];
    }
  }
  return env;
}

/** Mints the credential a subprocess authenticates with. Injectable for tests. */
export type GhTokenMinter = () => Promise<string | undefined>;

/**
 * Mint an installation token scoped to the run's write-repo allowlist.
 *
 * The one place that decides how a run-scoped credential is obtained, shared
 * by {@link buildGhEnv} (the worker's own `gh` calls) and
 * {@link withRunScopedGhToken} (the coding agent's). Two copies of this would
 * be two scopes to keep in step, and the one that drifted would be the one
 * handed to the agent.
 *
 * With `github_app_required` the managed coordinator credential is used
 * (Issue #6566): role-capped, renewed with bounded retry, and never a
 * fallback. Otherwise the legacy best-effort mint applies.
 *
 * @throws GitHubAppAuthRequiredError when the operator requires App
 *   authentication and no token can be minted (Issue #5861).
 */
export function mintRunScopedGhToken(
  env: EnvLookup = processEnvLookup,
): Promise<string | undefined> {
  if (isGitHubAppRequired(env)) {
    return mintManagedCoordinatorToken(env, installationTokenRepoScope());
  }
  return getGhTokenForSubprocess(
    env("GITHUB_APP_ID"),
    env("GITHUB_APP_INSTALLATION_ID"),
    env("GITHUB_APP_PRIVATE_KEY_PATH"),
    undefined,
    installationTokenRepoScope(),
  );
}

/**
 * Overlay a run-scoped `GH_TOKEN` onto an ALREADY-SANITISED child environment
 * (Issue #1423).
 *
 * The write-repo allowlist defends in two layers: the argv classifier refuses
 * an off-allowlist write before `gh` is spawned, and — since Issue #1391 —
 * the credential itself cannot reach beyond the run's scope, so a write that
 * gets past the classifier is still refused by GitHub. The second layer
 * existed only for the worker's own calls. The coding agent's `gh` runs
 * through the PATH shim (`gh_guard_shim.ts`) and never reached
 * {@link buildGhEnv}, so it authenticated with whatever ambient credential
 * was staged for the container — the installation's full reach. For the one
 * component driven by untrusted issue and comment text, only layer one
 * applied.
 *
 * This is deliberately NOT `buildGhEnv` (Issue #1423). That function builds
 * its environment from `Deno.env.toObject()` — the worker's WHOLE
 * environment, `GITHUB_APP_PRIVATE_KEY_PATH` among it. Handing that to the
 * agent would undo every exclusion `agent_env.ts`/`claude_env.ts` make and
 * put the PEM that mints installation tokens in reach of a prompt-injected
 * shell: a far worse leak than the scoping gap being closed. So the caller's
 * sanitised environment is the base, and exactly one value is overlaid onto
 * it.
 *
 * `GITHUB_TOKEN` is overwritten when the base carries one, because `gh`
 * accepts it as an alternative name: leaving the ambient value in place would
 * park an unscoped credential beside the scoped one.
 *
 * Degrades rather than breaks, unless `github_app_required` is set, when a
 * missing token throws (Issue #5861). A host with no GitHub App configured mints
 * nothing, and the environment is returned untouched so the agent keeps the
 * ambient auth it has always used — the same fallback `buildGhEnv`'s callers
 * make.
 *
 * Residual risk, recorded rather than hidden: the credential
 * `gh_credential_stage.ts` stages into `GH_CONFIG_DIR`'s `hosts.yml` is still
 * on disk and still unscoped. `gh` prefers `GH_TOKEN`, so the guarded path
 * gets the scoped credential, but a process that reads that file directly
 * does not. Removing it from the agent's reach is a mount-and-staging change,
 * tracked separately.
 *
 * @param baseEnv - The sanitised child environment, secrets already dropped.
 * @param mint - How to obtain the token; defaults to
 *   {@link mintRunScopedGhToken}.
 * @returns The environment with the scoped credential overlaid, or `baseEnv`
 *   unchanged when no token could be minted.
 */
export async function withRunScopedGhToken(
  baseEnv: Record<string, string>,
  mint: GhTokenMinter = mintRunScopedGhToken,
): Promise<Record<string, string>> {
  const token = await mint();
  if (!token) return baseEnv;

  const scoped: Record<string, string> = { ...baseEnv, GH_TOKEN: token };
  if ("GITHUB_TOKEN" in baseEnv) scoped["GITHUB_TOKEN"] = token;
  return scoped;
}

/**
 * Decode a finished command's output into a {@link GhSpawnResult}.
 *
 * Deno's `CommandOutput.stdout`/`.stderr` getters THROW when the stream was
 * opened with `"null"` (Issue #3748), so a discarded stream must never be
 * read — it decodes to `""` per the `GhSpawnResult` contract.
 */
function decodeOutput(
  output: Deno.CommandOutput,
  options: GhSpawnOptions,
): GhSpawnResult {
  const decoder = new TextDecoder();
  return {
    code: output.code,
    success: output.code === 0,
    stdout: (options.stdout ?? "piped") === "piped"
      ? decoder.decode(output.stdout)
      : "",
    stderr: (options.stderr ?? "piped") === "piped"
      ? decoder.decode(output.stderr)
      : "",
  };
}

/**
 * The budget `spawnGh` will enforce, or undefined when the caller owns the
 * abort via `signal` and no timeline is set.
 *
 * Synchronous: the timeline is read here, before `spawnGh` awaits, so a test
 * can install a timeline for this call and clear it before the first yield.
 */
export function resolveGhSpawnBudget(
  args: readonly string[],
  options: GhSpawnOptions,
): number | undefined {
  const command = subprocessCommandLabel("gh", args);
  if (options.timeoutMs !== undefined) {
    return clampTimeoutToRunTimeline(options.timeoutMs, command);
  }
  if (options.signal) {
    if (getRunTimeline() === undefined) return undefined;
    // No numeric budget of our own. A finite clamp is the timeline's cap;
    // a non-finite result means no hard kill is known past the finish, so
    // the caller's signal stays the only abort and wrap-up still runs.
    const clamped = clampTimeoutToRunTimeline(
      Number.POSITIVE_INFINITY,
      command,
    );
    return Number.isFinite(clamped) ? clamped : undefined;
  }
  return clampTimeoutToRunTimeline(
    getGhTimeoutForOperation(args) * 1000,
    command,
  );
}

/** A timed-out `gh` call, as exit 124. A timeout is a failure. */
function ghTimedOut(command: string, timeoutMs: number): GhSpawnResult {
  return {
    code: GH_TIMEOUT_EXIT_CODE,
    success: false,
    stdout: "",
    stderr: `TIMEOUT: ${command} timed out after ${
      formatTimeoutSeconds(timeoutMs)
    }s`,
  };
}

/** `gh`'s own "authentication required" exit code. */
const GH_AUTH_REQUIRED_EXIT_CODE = 4;

/** A call refused here, with no `gh` process started. */
function refusedGhCall(error: unknown): GhSpawnResult {
  return {
    code: 1,
    success: false,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
  };
}

/** Production runner — the only `gh` spawn in the worker process. */
const productionRunner: GhSpawnRunner = async (args, options) => {
  let baseEnv: Record<string, string> | undefined;
  try {
    // A caller that brings its own credential does not need the run's.
    baseEnv = options.env?.["GH_TOKEN"] ? undefined : await buildGhEnv();
  } catch (error) {
    if (!(error instanceof GitHubAppAuthRequiredError)) throw error;
    // Issue #5861: no process starts, so no other login can answer the call.
    return {
      code: GH_AUTH_REQUIRED_EXIT_CODE,
      success: false,
      stdout: "",
      stderr: error.message,
    };
  }
  let env = options.env
    ? { ...(baseEnv ?? Deno.env.toObject()), ...options.env }
    : baseEnv;
  // Issue #6566: `gh` runs git itself, which must use the App or nothing.
  if (isGitHubAppRequired()) {
    try {
      env = await managedGhGitEnv(
        args,
        env ?? Deno.env.toObject(),
        options.cwd,
      );
    } catch (error) {
      return refusedGhCall(error);
    }
  }
  const commandLabel = subprocessCommandLabel("gh", args);
  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.signal) {
    if (options.signal.aborted) onCallerAbort();
    else {
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  try {
    if (callerAborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }
    if (options.timeoutMs !== undefined && !(options.timeoutMs > 0)) {
      return ghTimedOut(commandLabel, options.timeoutMs);
    }
    // Issue #6242: in the container the Rust starter runs `gh` and owns the
    // limit; our timer is then only a backstop.
    const start = planProcessStart(
      "gh",
      args,
      options.timeoutMs,
      options.env,
    );
    const limitMs = start.limitMs ?? 0;
    if (start.backstopMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, start.backstopMs);
    }
    const command = new Deno.Command(start.executable, {
      args: start.args,
      stdin: options.stdin !== undefined ? "piped" : "null",
      stdout: options.stdout ?? "piped",
      // The starter's outcome is on stderr, so always pipe it;
      // `decodeOutput` blanks it for a caller that asked for "null".
      stderr: start.viaStarter ? "piped" : options.stderr ?? "piped",
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(env ? { env } : {}),
    });
    const child = command.spawn();
    if (options.stdin !== undefined) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(options.stdin));
      await writer.close();
    }
    const outcome = await waitForChildExit(
      child,
      controller.signal,
      commandLabel,
    );
    if (timer !== undefined) clearTimeout(timer);
    if (outcome.kind === "kill-incomplete") {
      return ghTimedOut(commandLabel, limitMs);
    }
    if (timedOut || outcome.kind === "aborted") {
      if (callerAborted && !timedOut) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      return ghTimedOut(commandLabel, limitMs);
    }
    if (controller.signal.aborted) {
      if (callerAborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      return ghTimedOut(commandLabel, limitMs);
    }
    if (outcome.kind !== "output") {
      return ghTimedOut(commandLabel, limitMs);
    }
    const result = decodeOutput(outcome.output, options);
    const starterOutcome = readStarterOutcome(
      start,
      result.code,
      // Deno throws on reading a "null" stream.
      start.viaStarter ? new TextDecoder().decode(outcome.output.stderr) : "",
    );
    return starterOutcome === "timeout"
      ? ghTimedOut(commandLabel, limitMs)
      : result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
};

let runner: GhSpawnRunner = productionRunner;

/**
 * The most `gh` processes this worker runs at once (Issue #5743).
 *
 * The startup sweeps (`pr-body-reconcile`, `close-merged-pr`, the milestone
 * scans) walk every monitored repository, and with the startup background
 * passes, the maintenance lane and the issue slots all issuing calls at the
 * same moment, about twenty `gh` processes reached GitHub in one second. That
 * trips the secondary (burst) limit with most of the hourly quota unspent.
 * Bounding the processes here, where every `gh` spawn passes, paces every
 * fan-out at once. A queued call waits for a finished one; the wait is not
 * charged to its own timeout, which starts when its process does.
 *
 * `gh repo clone` is not counted: it is a git transfer that can run for
 * minutes, not an API request, and holding a place for that long would stall
 * every other call.
 */
export const MAX_CONCURRENT_GH_PROCESSES = 4;

/** `gh` processes running now, counted against the bound. */
let ghProcessesRunning = 0;

/** Calls waiting for a place, first come first served. */
const ghProcessQueue: Array<() => void> = [];

/** Wait for a place under {@link MAX_CONCURRENT_GH_PROCESSES}. */
async function acquireGhProcessPlace(): Promise<void> {
  if (ghProcessesRunning < MAX_CONCURRENT_GH_PROCESSES) {
    ghProcessesRunning++;
    return;
  }
  // The releasing call hands its place straight to this waiter, so the count
  // is not decremented and re-incremented in between.
  await new Promise<void>((resolve) => ghProcessQueue.push(resolve));
}

/** Give the place back, handing it to the next waiter if there is one. */
function releaseGhProcessPlace(): void {
  const next = ghProcessQueue.shift();
  if (next) next();
  else ghProcessesRunning--;
}

/**
 * Run one `gh` process through {@link runner} inside the bound (Issue #5743).
 */
async function runBounded(
  args: readonly string[],
  options: GhSpawnOptions,
): Promise<GhSpawnResult> {
  if (args[0] === "repo" && args[1] === "clone") {
    return await runner(args, options);
  }
  await acquireGhProcessPlace();
  try {
    return await runner(args, options);
  } finally {
    releaseGhProcessPlace();
  }
}

/**
 * Re-stagings this process has performed (Issue #564).
 *
 * Bounded by {@link MAX_RESTAGE_ATTEMPTS}: a credential that keeps vanishing
 * is a fault to report, and a revoked token must fail rather than re-stage on
 * every call for the rest of the run.
 */
let restageAttempts = 0;

/** Reset the re-stage budget. Tests only. */
export function resetGhRestageAttempts(): void {
  restageAttempts = 0;
}

/**
 * The retry's options, with any explicit `GH_CONFIG_DIR` refreshed.
 *
 * Callers that pin the directory per call (`setup/*`, the escalation paths)
 * would otherwise retry against the same broken copy the re-stage replaced.
 */
function withStagedGhConfigDir(
  options: GhSpawnOptions,
  hostEnv: EnvLookup,
): GhSpawnOptions {
  if (options.env?.GH_CONFIG_DIR === undefined) return options;
  const staged = hostEnv("GH_CONFIG_DIR");
  if (staged === undefined) return options;
  return { ...options, env: { ...options.env, GH_CONFIG_DIR: staged } };
}

/** Read the PR's head and base for the base-change guard; throws on failure. */
async function lookupPrHeadAndBase(
  change: PrBaseChange,
  options: GhSpawnOptions,
): Promise<{ headRefName: string; baseRefName: string }> {
  const result = await spawnGh([
    "pr",
    "view",
    ...(change.prSelector ? [change.prSelector] : []),
    ...(change.repo ? ["--repo", change.repo] : []),
    "--json",
    "headRefName,baseRefName",
  ], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
    ...(options.bypassQuotaLatch ? { bypassQuotaLatch: true } : {}),
  });
  if (!result.success) {
    throw new Error(`gh pr view failed (exit ${result.code})`);
  }
  const doc = JSON.parse(result.stdout) as {
    headRefName?: unknown;
    baseRefName?: unknown;
  };
  if (
    typeof doc.headRefName !== "string" || typeof doc.baseRefName !== "string"
  ) {
    throw new Error("gh pr view returned no head/base");
  }
  return { headRefName: doc.headRefName, baseRefName: doc.baseRefName };
}

/**
 * Run `gh` through the worker's chokepoint.
 *
 * Enforces the write-repo allowlist before the process starts (so a refused
 * write never reaches GitHub) and journals the mutation afterwards. Never
 * throws on a non-zero exit — inspect {@link GhSpawnResult.success}.
 *
 * @param args - Arguments passed to the `gh` binary.
 * @param options - Subprocess options.
 * @throws WriteRepoBlockedError | WriteTargetUndeterminableError when the
 *   write is refused by the allowlist.
 * @throws PrBaseChangeRefusedError when a PR base change is refused.
 */
export async function spawnGh(
  args: readonly string[],
  options: GhSpawnOptions = {},
): Promise<GhSpawnResult> {
  // Before the first await, so the timeline read is synchronous (Issue #4247).
  const budgetMs = resolveGhSpawnBudget(args, options);
  const timedOptions = budgetMs === undefined
    ? options
    : { ...options, timeoutMs: budgetMs };
  // Issue #5861: a caller that brings its own credential is not the App.
  const app = options.env?.["GH_TOKEN"] ? undefined : appWorkerIdentity();
  if (app) {
    try {
      const user = await answerAppUser(args, app);
      if (user !== undefined) {
        return { code: 0, success: true, stdout: user, stderr: "" };
      }
      args = await withClaimAssignee(args, app);
    } catch (error) {
      return refusedGhCall(error);
    }
  }
  await enforceGhWriteAllowlist(args);
  // Issue #3433: a base change must not move a milestone PR off its milestone
  // branch. The lookup is a `pr view` read, so it cannot recurse into the guard.
  await enforcePrBaseChangeGuard(args, {
    lookup: (change) => lookupPrHeadAndBase(change, options),
    readBodyFile: denoBodyFileReader,
    log: (line) => console.error(line),
  });
  // Issue #42 / #1485: once the primary GraphQL quota is exhausted, every
  // further GraphQL-backed call in the window is guaranteed to fail. The
  // short-circuit used to live in `runGhCommandRaw` alone, so the thirty-odd
  // modules that call this chokepoint directly kept spawning doomed `gh`
  // processes after the latch had fired. It lives here now, at the one
  // place every `gh` spawn passes — before the spawn and before the
  // telemetry — and a REST `gh api <path>` still rides the core quota.
  if (
    !options.bypassQuotaLatch && !isQuotaExemptGhCall(args) &&
    isPrimaryQuotaLatched()
  ) {
    return {
      code: 1,
      success: false,
      stdout: "",
      stderr: primaryQuotaSkipMessage(),
    };
  }
  // Issue #1671 / #1485: per-iteration `gh` call telemetry, recorded at the
  // chokepoint so every invocation — from any module — is counted exactly
  // once per attempt.
  recordGhCall(args);
  // Mask secrets in the published body arguments (Issue #3707) — the last
  // point before a comment or PR body leaves the worker for GitHub.
  //
  // The reader and writer are the same pair the agent's guard child supplies
  // (Issue #1254): without them this call passed argv alone, so a
  // `--body-file` / `-F <path>` / `--input <file>` body was neither scanned
  // nor refused, and a module switching from `--body` to `--body-file` would
  // have published unscanned while looking like a refactor.
  //
  // Issue #1364: a masked `--input` copy needs a directory that owns it. The
  // guard child cannot clean up — it exits before its `gh` child reads the
  // file — but this chokepoint awaits the child, so it can, and does, in the
  // `finally` below. The directory is created only when a body is actually
  // masked, so an ordinary call does no filesystem work.
  let maskedBodyDir: string | undefined;
  const writeMaskedBody: BodyFileWriter = (content) => {
    maskedBodyDir ??= Deno.makeTempDirSync({ prefix: "gh-spawn-body-" });
    return bodyFileWriterIn(maskedBodyDir)(content);
  };
  const stdinScanned = options.stdin !== undefined;
  const redacted = redactGhBodyArgs(
    args,
    denoBodyFileReader,
    writeMaskedBody,
    stdinScanned,
  );
  // Issue #1421: `gh api --input -` carries its body on STDIN, where there is
  // no argument to rewrite — so it never passed through the mask above. The
  // module doc promises every public sink inherits redaction by construction;
  // that was true of the argv route only. Latent rather than live today (no
  // production caller supplies stdin), which is exactly why it should be
  // closed now rather than when one appears.
  const withStdin = options.stdin === undefined
    ? timedOptions
    : { ...timedOptions, stdin: redactGhBodyText(options.stdin) };
  const spawnOptions = budgetMs === undefined
    ? withStdin
    : { ...withStdin, timeoutMs: budgetMs };
  try {
    let result = await runBounded(redacted, spawnOptions);
    // Issue #564: a call that failed for want of authentication did nothing,
    // so retrying it is safe — and the credential is very likely recoverable.
    // The writable copy of `hosts.yml` went missing mid-run once already and
    // every later call failed with the intact original still on its mount.
    // Rebuild from the mount and try once more, here at the chokepoint, so
    // worker callers inherit recovery; a scoped agent hook explicitly refuses it.
    // Never in managed mode (Issue #6566): it would copy the shared login back.
    if (
      options.recoverAuth !== false &&
      !isGitHubAppRequired(options.hostEnv ?? processEnvLookup) &&
      isGhAuthMissingFailure(result) &&
      restageAttempts < MAX_RESTAGE_ATTEMPTS
    ) {
      restageAttempts++;
      const hostEnv = options.hostEnv ?? processEnvLookup;
      const staging: EnsureGhConfigDirOptions = {
        env: hostEnv,
        ...(options.setHostEnv ? { setEnv: options.setHostEnv } : {}),
      };
      if (ensureUsableGhConfigDir(staging)) {
        // The retry is a second real `gh` process against the same quota.
        recordGhCall(args);
        result = await runBounded(
          redacted,
          withStagedGhConfigDir(spawnOptions, hostEnv),
        );
      }
    }
    // Issue #1540: the refusal is recognised here, where it is seen, and
    // handed to the registered hook, which latches and writes the shared
    // signal. The hook probes only when the response may be primary quota;
    // a primary refusal from the quota probe must not recurse. A secondary
    // refusal needs no probe, so it also latches when the probe sees it first.
    if (
      !result.success &&
      !isQuotaExemptGhCall(args) && quotaExhaustionHook !== null &&
      ((!options.bypassQuotaLatch &&
        isPrimaryRateLimitMessage(result.stderr)) ||
        isSecondaryOnlyRateLimitMessage(
          result.stderr,
          isPrimaryRateLimitMessage,
        ))
    ) {
      try {
        await quotaExhaustionHook({
          args,
          stderr: result.stderr,
          ...(options.workDir !== undefined
            ? { workDir: options.workDir }
            : {}),
        });
      } catch {
        // Best-effort bookkeeping: the caller still sees its own failure.
      }
    }
    // Best-effort — never lets journalling alter or abort the gh call.
    await auditGhMutation(args, result.code);
    // Issue #181: a close the worker just performed invalidates the scan-cache
    // entries that still describe the issue as open, and marks it finished for
    // the rest of the run so no slot re-claims it. Also best-effort.
    await noteGhIssueClose(args, result.code);
    if (!app || !result.success) return result;
    try {
      return { ...result, stdout: await withAppLogin(result.stdout, app) };
    } catch (error) {
      return refusedGhCall(error);
    }
  } finally {
    // The `gh` child has exited by the time the call above resolves, so the
    // masked copy it read is safe to remove (Issue #1364). Best-effort: a
    // cleanup failure must never turn a completed `gh` call into a thrown one.
    if (maskedBodyDir !== undefined) {
      try {
        Deno.removeSync(maskedBodyDir, { recursive: true });
      } catch {
        // Nothing to do — the directory is under TMPDIR either way.
      }
    }
  }
}

/**
 * Run `gh` through the chokepoint and return stdout, throwing on failure.
 *
 * The convenience form used by the callers that previously had their own
 * `defaultGhCommand`.
 *
 * @param args - Arguments passed to the `gh` binary.
 * @param options - Subprocess options.
 * @returns Decoded stdout.
 * @throws Error on a non-zero exit, carrying the exit code and stderr.
 */
export async function runGhOrThrow(
  args: readonly string[],
  options: GhSpawnOptions = {},
): Promise<string> {
  const { code, success, stdout, stderr } = await spawnGh(args, options);
  if (!success) {
    throw new Error(
      `gh command failed (exit ${code}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout;
}

/** Replace the low-level runner. Test-only. */
export function _setGhSpawnRunner(fn: GhSpawnRunner): void {
  runner = fn;
}

/** Restore the production runner. Test-only. */
export function _resetGhSpawnRunner(): void {
  runner = productionRunner;
}
