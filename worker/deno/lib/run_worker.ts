/**
 * Full worker driver — the Deno replacement for the bash `run_core.sh`
 * conductor (Issue #3504).
 *
 * `container/entrypoint.sh` `exec`s Deno on the `run-entrypoint` command
 * inside the worker container, which calls {@link runWorker} — `run.sh` and
 * `run.ps1` only launch that container. This function sequences the entire
 * every-run runtime path in a single Deno process, with no bash on the runtime
 * path:
 *
 *   PID guard → claim PID → bootstrap prelude → config validation →
 *   GitHub-user resolution → gh-scope publication → startup housekeeping
 *   (blocking steps) → memory-pressure watchdog (macOS) → run-core main loop
 *   (the GitHub startup sweeps run in the background alongside it, Issue
 *   #4822) → cleanup, which first settles those sweeps.
 *
 * The individual steps were migrated to Deno by the earlier #3484 sub-issues
 * (#3501 bootstrap, #3502 housekeeping + signal cleanup, #1124 main loop). This
 * module is the missing conductor that ties them together, letting
 * `worker/run_core.sh` and its shadow-copy be deleted.
 *
 * Because Deno compiles and loads every module at process start, the running
 * driver is immune to any mid-run change to the checkout — exactly the property
 * the old `worker/.run_core.sh` shadow-copy provided, now for free. Since Issue
 * #513 the checkout is updated on the *host* before launch and the prelude
 * writes nothing to it at all.
 *
 * Every side effect flows through {@link RunWorkerDeps} so the orchestration
 * order and fail-loud behaviour can be unit-tested without touching git, the
 * process table, or the network.
 *
 * Australian English spelling throughout (behaviour, defence, authorised).
 */

import type { WorkerConfig } from "../types.ts";
import { createLogger } from "./logger.ts";
import { validateConfig as validateWorkerConfig } from "./config.ts";
import { managedModeWarnings } from "./config_validator.ts";
import {
  DEFAULT_MAX_RUN_SECONDS,
  evaluateRunGuard as defaultEvaluateRunGuard,
  formatPidFileContent,
  readBootId,
  type RunGuardResult,
  runPidFilePath,
} from "./run_entrypoint.ts";
import {
  appendRunCoreLogLine,
  type BootstrapOptions,
  type BootstrapResult,
  runBootstrap,
} from "./run_bootstrap.ts";
import {
  DEFERRED_HOUSEKEEPING_STEP_IDS,
  type HousekeepingOptions,
  runSignalCleanup,
  runStartupHousekeeping,
} from "./run_housekeeping.ts";
import {
  type DeferredSweep,
  type DeferredSweepSink,
  settleDeferredSweeps,
  startDeferredSweep,
  type SweepTimer,
} from "./deferred_startup_sweep.ts";
import {
  skipSoftwareUpdateFromEnv,
  softwareUpdateOptionsFromEnv,
} from "./software_updates.ts";
import {
  applyProviderCredentialEnv,
  checkCredentialPreflight,
  credentialPreflightMessage,
  type EnvLookup,
  GH_CREDENTIAL_SUBDIR,
  GH_HOSTS_FILE,
  type ProviderTokenSelector,
} from "./credential_preflight.ts";
import type { AgentProviderDescriptor } from "./agent_provider.ts";
import { getPromptsDir } from "./prompt_manager.ts";
import { checkPromptsImmutable } from "./prompt_immutability.ts";
import {
  checkContainerToolchains,
  TOOLCHAIN_SELFCHECK_EXIT_STATUS,
} from "./toolchain_selfcheck.ts";
import {
  createClaudeCredentialPool,
  primeClaudePoolFromUsageSignal,
} from "./claude_credential_pool.ts";
import {
  NETWORK_UNAVAILABLE_MARKER,
  resolveGithubUserWithRetry,
} from "./github_user_resolution.ts";
import { formatRunModeRecord, resolveRunHostId } from "./run_mode_record.ts";
import {
  checkEgressPolicy,
  type EgressPolicyDecision,
} from "./egress_selfcheck.ts";
import { assertWorkerIdentity } from "./identity_guard.ts";
import { getGhTokenScopes } from "./gh_auth.ts";
import { runningInContainerImage } from "./container_stamp.ts";
import { gitGlobalConfigEntries } from "./gh_credential_stage.ts";
import { spawnGh } from "./gh_spawn.ts";
import { runGitCommand } from "./git_timeout.ts";
import {
  recordedWorkflowScopeValue,
  WORKFLOW_SCOPE_ENV,
  workflowScopeRemediation,
  workflowScopeVerdictFor,
} from "./workflow_scope.ts";
import { readAppInstallation } from "./agent_run_credential.ts";
import type { FetchFn } from "./github_app_auth.ts";
import { expandHome } from "./service_account_env.ts";
import { redactedLineTail } from "./redacted_text.ts";
import { runCoreCommand } from "../commands/run_core.ts";
import {
  CLAUDE_MAX_TURNS_ENV,
  DEFAULT_CLAUDE_MAX_TURNS,
} from "./claude_turn_limit.ts";
import { AGENT_TRANSCRIPT_ENV } from "./agent_transcript.ts";
import { applyOptionalFeatureEnv } from "./optional_feature_env.ts";
import {
  QUOTA_PAUSE_EXIT_STATUS,
  type QuotaPauseMarker,
  writeQuotaPauseMarker,
} from "./quota_pause.ts";
import {
  ROOT_FS_FAULT_EXIT_STATUS,
  type RootFilesystemFault,
} from "./root_filesystem_fault.ts";

/** Distinct outcomes of a worker driver invocation. */
export type RunWorkerOutcome =
  | "blocked"
  | "bootstrap-failed"
  | "config-invalid"
  | "credentials-invalid"
  /** The worker's own prompt templates were writable (Issue #1445). */
  | "prompts-writable"
  /** The image does not provide the toolchains tools.json pins (#1956). */
  | "toolchains-unusable"
  /** An enforcing runtime did not prove its egress policy (Issue #4048). */
  | "egress-unproven"
  | "github-user-failed"
  | "identity-mismatch"
  /** A managed container could not write its git config (Issue #6566). */
  | "git-config-failed"
  | "completed"
  | "quota-paused"
  /** The container's root filesystem went read-only (Issue #3179). */
  | "root-fs-fault"
  | "failed";

/** Result of {@link runWorker}. Carries the process exit code to surface. */
export interface RunWorkerResult {
  /** What happened. */
  outcome: RunWorkerOutcome;
  /** Process exit code the launcher should surface. */
  exitCode: number;
  /** Human-readable reason. */
  reason: string;
}

/** Options controlling a worker driver invocation. */
export interface RunWorkerOptions {
  /** Repository root (the `--base-dir` passed by `run.sh`). */
  baseDir: string;
  /** Fully-loaded worker configuration. */
  config: WorkerConfig;
  /** Maximum run duration before a stale prior instance is terminated. */
  maxRunSeconds?: number;
  /** Overrides {@link Deno.pid} (tests inject a fixed PID). */
  pid?: number;
  /** Reads an environment variable (tests inject a fixed map). */
  env?: (name: string) => string | undefined;
  /**
   * Establishes an environment variable (Issue #967). Defaults to
   * `Deno.env.set`; a test hands in a recorder so a full production run
   * writes nothing every parallel worker can see.
   */
  setEnv?: (name: string, value: string) => void;
  /**
   * Timer that bounds the wait for background startup sweeps once the main
   * loop has ended (Issue #4822). Tests inject a fake; production leaves it
   * unset and gets the real timer.
   */
  deferredSweepTimer?: SweepTimer;
  /**
   * Grace, in milliseconds, the run gives a still-running background startup
   * sweep after the main loop has ended (Issue #4822). Tests inject a short
   * grace; production leaves it unset and gets the default.
   */
  deferredSweepGraceMs?: number;
}

/**
 * Injectable side effects for {@link runWorker}. Every seam defaults to a real
 * implementation via {@link createDefaultRunWorkerDeps}; tests override only
 * the seams they assert on.
 */
export interface RunWorkerDeps {
  /** Evaluate the PID guard (proceed / blocked). */
  evaluateRunGuard(
    pidFile: string,
    maxRunSeconds: number,
  ): Promise<RunGuardResult>;
  /** Claim the PID file for this process. */
  claimPidFile(pidFile: string, pid: number): Promise<void>;
  /** Run the bootstrap prelude (PATH, run-id, logging, updates). */
  bootstrap(options: BootstrapOptions): Promise<BootstrapResult>;
  /** Validate the worker configuration (throws on invalid config). */
  validateConfig(config: WorkerConfig): void;
  /**
   * Credential preflight (Issue #4064). Returns null when the worker's
   * GitHub and provider credentials are present and usable, or an actionable
   * failure message when they are not.
   */
  checkCredentials(config?: WorkerConfig): Promise<string | null>;
  /** Resolve the authenticated GitHub user, or null on failure. */
  resolveGithubUser(): Promise<string | null>;
  /**
   * Fail-loud identity guard (Issue #3528). Returns null when the resolved
   * login is an allowed service account (or the allowlist is inactive);
   * returns a reason string when it is a mismatch, so the caller aborts.
   */
  assertIdentity(githubUser: string, config: WorkerConfig): string | null;
  /**
   * With `github_app_required` in the container image, write the global git
   * transport, credential helper and App identity (Issue #6566). Returns why
   * it failed, or null.
   */
  configureGitIdentity(
    githubUser: string,
    config: WorkerConfig,
  ): Promise<string | null>;
  /** Publish the active gh token's OAuth scopes (best-effort). */
  logGhScopes(config?: WorkerConfig): Promise<void>;
  /** Run the one-time startup housekeeping sequence (best-effort). */
  runHousekeeping(
    options: HousekeepingOptions,
    config: WorkerConfig,
  ): Promise<void>;
  /**
   * The GitHub-touching startup sweeps (Issue #4822), started in the background
   * alongside the main loop so they never delay the first claim. Optional so
   * older dependency sets keep working; the production set always has it.
   */
  runDeferredHousekeeping?(
    options: HousekeepingOptions,
    config: WorkerConfig,
  ): Promise<void>;
  /** Start the macOS memory-pressure watchdog, or null when not applicable. */
  /** Run the run-core main event loop. */
  runMainLoop(
    input: {
      repoDir: string;
      workDir: string;
      githubUser: string;
      config: WorkerConfig;
    },
  ): Promise<{
    success: boolean;
    message: string;
    /** The loop stopped because the host is out of quota (Issue #342). */
    quotaPaused?: boolean;
    /** When that quota window reopens, in epoch milliseconds, when known. */
    quotaResetEpochMs?: number;
    /** The spent pool credential the run ended to relaunch past (Issue #5973). */
    spentCredential?: { label: string; resetEpochMs: number };
    /** The root filesystem stopped being writable (Issue #3179). */
    rootFilesystemFault?: RootFilesystemFault;
  }>;
  /**
   * Declare a quota pause to the host supervisor (Issue #342) by writing the
   * marker into the host-visible log directory. Best-effort: a marker that
   * cannot be written is reported loudly, and the exit status still carries
   * the declaration.
   */
  declareQuotaPause(logDir: string, marker: QuotaPauseMarker): Promise<void>;
  /**
   * Remove the PID file and terminate descendant processes (exit cleanup).
   * `liveSlots` is the configured concurrent-slot count (Issue #4182): the
   * descendant-termination wait scales with it, so a pool's abandoned
   * agent subprocesses each get the single-slot grace rather than sharing
   * one flat 5 seconds.
   */
  cleanup(pidFile: string, pid: number, liveSlots?: number): Promise<void>;
  /** Establish an environment variable in-process. */
  setEnv(name: string, value: string): void;
  /**
   * Apply the optional-feature settings in `.config.json` to the process
   * environment (Issue #535 keys). Optional so older dependency sets keep
   * working; the production set always has it.
   */
  applyOptionalFeatureEnv?(configPath: string): Promise<unknown>;
  /** Log an informational line. */
  log(message: string): void;
  /** Log a warning line for a degraded condition that can continue. */
  logWarning(message: string): void;
  /** Log an error line. */
  logError(message: string): void;
  /**
   * Record this launch's run mode durably (Issue #4189): one line in
   * `run_core.log` the green-gate report counts launches by. Optional so
   * older dependency sets keep working; the production set always has it.
   */
  recordRunMode?(record: {
    logDir: string;
    mode: string;
    host: string;
    runId: string;
  }): Promise<void>;
  /**
   * Prove the network policy before anything is claimed (Issue #4048).
   * Injectable so a test does not open a socket. The production
   * implementation probes only when the launch plan set the flag.
   */
  checkEgress(input: {
    env: (name: string) => string | undefined;
  }): Promise<EgressPolicyDecision>;
}

/** Seams for {@link checkWorkerCredentials} — every one injectable. */
export interface CheckWorkerCredentialsOptions {
  /** Credential directory to inspect (defaults to the resolved one). */
  dir?: string;
  /** Environment lookup (defaults to the process environment). */
  env?: EnvLookup;
  /** Environment setter (defaults to `Deno.env.set`). */
  setEnv?: (name: string, value: string) => void;
  /** Providers to check (defaults to the enabled set). */
  providers?: readonly AgentProviderDescriptor[];
  /**
   * Which of a provider's token files is exported (Issues #917, #919). The
   * production set passes the budget-based selector; omitting it keeps
   * #917's discovery-order default.
   */
  selectToken?: ProviderTokenSelector;
  /** Where informational lines go; defaults to discarding them. */
  log?: (message: string) => void;
  /** Set with `github_app_required` (Issue #6566). */
  githubApp?: { privateKeyPath: string };
}

/**
 * The credential preflight step of worker start (Issue #4064), with the
 * budget-based token selection of Issue #919 wired in.
 *
 * Proves the credential material exists, then exports exactly one of each
 * provider's token files into the run environment — agent child environments
 * are built FROM this process's env, so the parent must actually carry the
 * variables. Which token is exported is the {@link ProviderTokenSelector}'s
 * decision, taken once here at startup and unchanged for the rest of the run.
 *
 * Names only in the log, never values.
 *
 * @param options - Injected directory, environment, providers, selector, log.
 * @returns Null when the credentials are usable, or the operator-facing
 *   failure message when they are not.
 */
export async function checkWorkerCredentials(
  options: CheckWorkerCredentialsOptions = {},
): Promise<string | null> {
  const log = options.log ?? (() => {});
  const result = await checkCredentialPreflight({
    dir: options.dir,
    env: options.env,
    providers: options.providers,
    githubApp: options.githubApp,
  });
  const message = credentialPreflightMessage(result);
  if (!result.ok) return message;
  log(`[SECURITY] ${message}`);
  if (options.githubApp) {
    const hostsPath = `${result.dir}/${GH_CREDENTIAL_SUBDIR}/${GH_HOSTS_FILE}`;
    if (await Deno.stat(hostsPath).then(() => true, () => false)) {
      log(
        `[SECURITY] github_app_required is true, so the shared login ` +
          `${hostsPath} is no longer used and can be removed`,
      );
    }
  }
  const exported = await applyProviderCredentialEnv({
    dir: options.dir,
    env: options.env,
    setEnv: options.setEnv,
    providers: options.providers,
    selectToken: options.selectToken,
  });
  if (exported.length > 0) {
    log(
      `[SECURITY] provider credentials exported to the run ` +
        `environment: ${exported.join(", ")}`,
    );
  }
  return null;
}

/** Establish one variable in this process, tolerating a permission denial. */
function processSetEnv(name: string, value: string): void {
  try {
    Deno.env.set(name, value);
  } catch {
    // Best-effort — a permission denial must not abort the run.
  }
}

/** Write the managed container's git config; returns why it failed, or null. */
async function applyManagedGitConfig(
  login: string,
  warn: (message: string) => void,
): Promise<string | null> {
  // The id form ties commits to the App's bot account on GitHub.
  let id = "";
  let cause = "";
  try {
    const result = await spawnGh([
      "api",
      `users/${encodeURIComponent(login)}`,
      "--jq",
      ".id",
    ]);
    if (result.code === 0) id = result.stdout.trim();
    else cause = result.stderr;
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
  }
  if (!/^[1-9]\d*$/.test(id)) {
    const detail = redactedLineTail(cause.trim(), 3).replaceAll("\n", " | ");
    warn(
      `[run-worker] could not read the user id of ${login}` +
        `${detail ? ` (${detail})` : ""}; commits use ` +
        `${login}@users.noreply.github.com`,
    );
    id = "";
  }
  const email = `${id ? `${id}+` : ""}${login}@users.noreply.github.com`;
  for (const entry of gitGlobalConfigEntries(login, email)) {
    const result = await runGitCommand(["config", ...entry.args]);
    if (!result.ok || result.value.code !== 0) {
      const cause = result.ok
        ? result.value.stderr.trim()
        : result.error.message;
      return `could not write the git config for ${login}: ${cause}`;
    }
  }
  return null;
}

/**
 * Build the production dependency set for {@link runWorker}.
 *
 * @param setEnv - Establishes a variable in the run environment; defaults to
 *   `Deno.env.set`. It is the ONE place the driver writes the environment —
 *   the prelude, the optional-feature settings and the token-scope summary
 *   all route through it — so a caller that hands in a recorder drives the
 *   whole run without mutating an environment every parallel worker shares
 *   (Issue #967).
 * @param fetchFn - Reads the App installation on a managed host (Issue #6566).
 */
export function createDefaultRunWorkerDeps(
  setEnv: (name: string, value: string) => void = processSetEnv,
  fetchFn: FetchFn = globalThis.fetch,
): RunWorkerDeps {
  const logger = createLogger({ debug: Deno.env.get("DEBUG") === "true" });
  // Built ONCE per process (Issue #1668): start-up and every later selection
  // share this pool's one budget snapshot per token and one ranking rule, so
  // a mid-run switch is decided on the same figures — and logged in the same
  // shape — as the choice the run started on.
  const claudePool = createClaudeCredentialPool({
    log: (message) => logger.info(message),
  });
  /** A failed read records nothing, so GitHub decides at the push. */
  const recordAppWorkflowScope = async (
    app: NonNullable<WorkerConfig["requiredGithubApp"]>,
  ): Promise<void> => {
    try {
      const { installed } = await readAppInstallation({
        ...app,
        privateKeyPath: expandHome(
          app.privateKeyPath,
          Deno.env.get("HOME") ?? "",
        ),
      }, fetchFn);
      const granted = installed.workflows === "write";
      setEnv(WORKFLOW_SCOPE_ENV, String(granted));
      if (!granted) {
        logger.warn(
          "[SECURITY] the GitHub App installation lacks `workflows: write`: " +
            "pushes that change .github/workflows/ will be rejected. Fix: " +
            workflowScopeRemediation(() => "true"),
        );
      }
    } catch (err) {
      logger.warn(
        `[SECURITY] could not read the GitHub App installation: ${
          redactedLineTail(err instanceof Error ? err.message : String(err), 3)
        } — no ${WORKFLOW_SCOPE_ENV} verdict recorded, so GitHub decides at ` +
          `the push (Issue #6566)`,
      );
    }
  };
  return {
    evaluateRunGuard: (pidFile, maxRunSeconds) =>
      defaultEvaluateRunGuard(pidFile, maxRunSeconds),
    claimPidFile: async (pidFile, pid) => {
      // The PID file lives in the log directory (Issue #514), which a
      // first-ever host run has not created yet — the bootstrap's log init
      // does that at step 3, after this claim.
      const parent = pidFile.slice(0, pidFile.lastIndexOf("/"));
      if (parent !== "") await Deno.mkdir(parent, { recursive: true });
      // Boot id beside the PID: inside a container the worker is always
      // PID 1, so the guard needs the boot to tell a live claim from a
      // stale file left by a dead VM (see evaluateRunGuard).
      await Deno.writeTextFile(
        pidFile,
        formatPidFileContent(pid, await readBootId()),
      );
    },
    bootstrap: (options) => runBootstrap(options, { setEnv }),
    recordRunMode: ({ logDir, mode, host, runId }) =>
      appendRunCoreLogLine(logDir, formatRunModeRecord({ mode, host, runId })),
    checkEgress: ({ env }) => checkEgressPolicy({ env }),
    validateConfig: (config) => validateWorkerConfig(config),
    checkCredentials: async (config) => {
      // Issue #2002: a usage-limit signal left by the previous run names the
      // subscription that ran out. Record it as spent before start-up ranks
      // the pool, so a start whose probes fail cannot export it again while
      // another candidate exists. WORK_DIR was established above, at step 2.
      await primeClaudePoolFromUsageSignal(
        claudePool,
        Deno.env.get("WORK_DIR"),
        { log: (message) => logger.info(message) },
      );
      return await checkWorkerCredentials({
        log: (message) => logger.info(message),
        selectToken: claudePool.selectToken,
        setEnv,
        githubApp: config?.requiredGithubApp,
      });
    },
    resolveGithubUser: async () => {
      // Issue #949: retry a network-class failure before giving up. This is
      // the first GitHub call of the run, made seconds after the container
      // comes up, and it used to end the run on one dropped packet — which
      // on a host behind an intermittent link cost sixteen minutes of
      // backoff per blip. An auth failure still fails on the first attempt,
      // because only a human can fix that one.
      const outcome = await resolveGithubUserWithRetry({
        onRetry: (attempt, attempts, reason, delayMs) => {
          logger.warn(
            `[run-worker] could not resolve the authenticated GitHub user ` +
              `(attempt ${attempt}/${attempts}): ${reason} — retrying in ` +
              `${Math.round(delayMs / 1000)}s`,
          );
        },
      });
      if (outcome.ok) {
        if (outcome.attempts > 1) {
          logger.info(
            `[run-worker] resolved the authenticated GitHub user on attempt ` +
              `${outcome.attempts}`,
          );
        }
        return outcome.login;
      }
      // Say WHY, with the configuration that produced it (Issue #509): the
      // read-only-root milestone moved the staged gh config and every run
      // died here reporting only "could not resolve authenticated GitHub
      // user" — gh's own "failed to write config after migration: … read-only
      // file system" reached no log at all.
      //
      // Issue #949: name the class too. `network` tells the supervisor to
      // re-probe soon rather than serve the long backoff meant for a host
      // that needs a human.
      logger.error(
        `[run-worker] gh could not resolve the authenticated user ` +
          `(${outcome.kind}, ${outcome.attempts} attempt(s)): ` +
          `${outcome.reason} ` +
          `(GH_CONFIG_DIR=${Deno.env.get("GH_CONFIG_DIR") ?? "<unset>"})`,
      );
      if (outcome.kind === "network") {
        // Read by the supervisor's backoff off the launch log: this host is
        // not broken, its link is, so the next attempt is due at the base
        // cadence rather than up the failure ladder.
        logger.error(
          `[run-worker] ${NETWORK_UNAVAILABLE_MARKER} — GitHub was ` +
            `unreachable for every attempt; not a host fault`,
        );
      }
      return null;
    },
    assertIdentity: (githubUser, config) => {
      try {
        assertWorkerIdentity(githubUser, config.serviceAccounts ?? [], {
          log: (message) => logger.info(message),
          logError: (message) => logger.error(message),
        });
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    configureGitIdentity: async (githubUser, config) => {
      // On a native host the global config is the operator's own.
      if (!config.requiredGithubApp || !runningInContainerImage()) return null;
      return await applyManagedGitConfig(
        githubUser,
        (message) => logger.warn(message),
      );
    },
    logGhScopes: async (config) => {
      // Issue #6566: an App token has no OAuth scopes; its workflow access is
      // the installation's `workflows` permission, read and recorded here.
      if (config?.requiredGithubApp) {
        const summary = "scopes=<github-app> (OAuth scopes not applicable)";
        logger.info(`[SECURITY] gh token: ${summary}`);
        setEnv("GH_TOKEN_SCOPE_SUMMARY", summary);
        await recordAppWorkflowScope(config.requiredGithubApp);
        return;
      }
      try {
        const result = await getGhTokenScopes();
        if (!result.ok) {
          // Issue #1952: an unrecorded verdict is not a pass. Say at WARN
          // that nothing was recorded and what the run loses by it, rather
          // than leaving an INFO line nobody reads.
          logger.warn(
            `[SECURITY] gh token scope detection failed: ` +
              `${result.error.message} — no ${WORKFLOW_SCOPE_ENV} verdict ` +
              `recorded, so the pre-push workflow-scope check cannot run ` +
              `and GitHub decides at the push (Issue #1952)`,
          );
          return;
        }
        const { scopes, hasWorkflowScope, hasRepoScope, isAppAuth } =
          result.value;
        const summary = isAppAuth
          ? "scopes=<github-app> (OAuth scopes not applicable)"
          : `scopes=${scopes.join(",") || "<none>"} workflow=${
            hasWorkflowScope ? "yes" : "NO"
          } repo=${hasRepoScope ? "yes" : "NO"}`;
        // Issue #2382 (Rule of Two): tag with [SECURITY] so the worker's true
        // capability footprint is greppable in every run log.
        logger.info(`[SECURITY] gh token: ${summary}`);
        setEnv("GH_TOKEN_SCOPE_SUMMARY", summary);
        // Issue #1952: record the verdict whenever detection established
        // one, so "unset" means only "nobody could look" — a failed
        // detection, or a GitHub App token whose `workflows` permission
        // `gh auth status` does not report.
        const recorded = recordedWorkflowScopeValue(
          workflowScopeVerdictFor({ ok: true, hasWorkflowScope, isAppAuth }),
        );
        if (recorded !== undefined) {
          setEnv(WORKFLOW_SCOPE_ENV, recorded);
        }
        if (!isAppAuth) {
          if (!hasWorkflowScope) {
            // Issue #1475: this used to be an INFO line the operator never
            // saw, and the worker then claimed two workflow issues and lost
            // both at push. Say it at WARN, with the fix in the line.
            logger.warn(
              "[SECURITY] gh token lacks the 'workflow' scope: pushes that " +
                "create or update .github/workflows/ will be rejected, so " +
                "issues that are workflow work are skipped and a run whose " +
                "diff touches a workflow fails before the push (Issue " +
                "#1475). Fix: `gh auth refresh -s workflow` for the worker " +
                "account, then re-provision gh/hosts.yml and restart.",
            );
          }
        }
      } catch (err) {
        // Issue #1952: as above — nothing recorded, said out loud.
        logger.warn(
          `[SECURITY] gh token scope detection threw (continuing): ${
            err instanceof Error ? err.message : String(err)
          } — no ${WORKFLOW_SCOPE_ENV} verdict recorded, so the pre-push ` +
            `workflow-scope check cannot run (Issue #1952)`,
        );
      }
    },
    runHousekeeping: async (options, config) => {
      await runStartupHousekeeping(options, config, {}, "blocking");
    },
    runDeferredHousekeeping: async (options, config) => {
      await runStartupHousekeeping(options, config, {}, "deferred");
    },
    runMainLoop: async ({ repoDir, workDir, githubUser, config }) => {
      const result = await runCoreCommand.execute({
        operation: "run",
        "repo-dir": repoDir,
        "work-dir": workDir,
        "github-user": githubUser,
      }, config);
      const data = result.data as
        | {
          quotaPaused?: boolean;
          quotaResetEpochMs?: number;
          spentCredential?: { label: string; resetEpochMs: number };
          rootFilesystemFault?: RootFilesystemFault;
        }
        | undefined;
      return {
        success: result.success,
        message: result.message,
        quotaPaused: data?.quotaPaused === true,
        quotaResetEpochMs: data?.quotaResetEpochMs,
        ...(data?.spentCredential
          ? { spentCredential: data.spentCredential }
          : {}),
        ...(data?.rootFilesystemFault
          ? { rootFilesystemFault: data.rootFilesystemFault }
          : {}),
      };
    },
    declareQuotaPause: async (dir, marker) => {
      const written = await writeQuotaPauseMarker(dir, marker);
      if (!written.ok) {
        // Loud, never silent: without the marker a runtime that loses the
        // container's exit status leaves the supervisor reading this pause
        // as a crash — the exact misclassification Issue #342 is about.
        logger.error(`[run-worker] ${written.error.message}`);
      }
    },
    cleanup: async (pidFile, pid, liveSlots) => {
      await runSignalCleanup({
        selfPid: pid,
        pidFile,
        maxWaitSeconds: cleanupWaitSeconds(liveSlots),
      });
    },
    setEnv,
    applyOptionalFeatureEnv: (configPath) =>
      applyOptionalFeatureEnv(configPath, setEnv),
    log: (message) => logger.info(message),
    logWarning: (message) => logger.warn(message),
    logError: (message) => logger.error(message),
  };
}

/** Single-slot descendant-termination wait, seconds (today's flat value). */
export const CLEANUP_WAIT_SECONDS_PER_SLOT = 5;

/**
 * Descendant-termination wait for the exit cleanup (Issue #4182): the
 * single-slot 5 s multiplied by the live slot count, so N abandoned agent
 * subprocesses are each given the same grace one used to get. Capped so a
 * misconfigured slot count cannot stall the exit for minutes.
 */
export function cleanupWaitSeconds(liveSlots: number | undefined): number {
  const slots = Math.max(1, Math.floor(liveSlots ?? 1));
  return Math.min(60, CLEANUP_WAIT_SECONDS_PER_SLOT * slots);
}

/**
 * Drive one full worker run in a single Deno process.
 *
 * Fail-loud (Issue #3234): a bootstrap failure, invalid configuration, or an
 * unresolvable GitHub user aborts with a non-zero exit code rather than running
 * on stale code or degraded state. A blocked PID guard is a normal, expected
 * outcome (another instance is active) and exits cleanly (0) without claiming
 * the PID file or running any further step.
 *
 * @param options - Driver inputs (base dir, config, optional PID/env seams).
 * @param depsOverride - Partial dependency overrides (production defaults fill
 *   the rest).
 * @returns The outcome plus the process exit code to surface.
 */
export async function runWorker(
  options: RunWorkerOptions,
  depsOverride: Partial<RunWorkerDeps> = {},
): Promise<RunWorkerResult> {
  const deps: RunWorkerDeps = {
    ...createDefaultRunWorkerDeps(options.setEnv),
    ...depsOverride,
  };

  const pid = options.pid ?? Deno.pid;
  const maxRunSeconds = options.maxRunSeconds ?? DEFAULT_MAX_RUN_SECONDS;
  const repoDir = options.baseDir;
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const home = env("HOME") ?? env("USERPROFILE") ?? "";
  const logDir = `${home}/logs`;
  // In the log directory, never the checkout (Issue #514): /workspace is
  // mounted read-only, so a PID file there is an EROFS failure on every
  // containerised launch. One log directory per host keeps the guard's
  // one-driver-per-host meaning unchanged.
  const pidFile = runPidFilePath(logDir);
  const workDir = env("WORK_DIR") ?? `${home}/auto-issue-work`;
  const tmpDir = env("TMPDIR") ?? "/tmp";

  // Step 1: PID guard. A blocked guard means another instance is active — exit
  // cleanly without claiming the PID file or doing any work.
  //
  // ONE PID file per checkout stays correct with concurrent issue slots
  // (Issue #4182, part of #4168): the slot pool lives INSIDE this single
  // process, so exactly one driver holds the file however many slots it
  // runs. Do not "fix" this into N PID files — the guard bounds drivers,
  // not work items, and `maxRunSeconds` bounds the whole pool because the
  // pool drains every slot before the driver returns.
  const guard = await deps.evaluateRunGuard(pidFile, maxRunSeconds);
  if (guard.action === "blocked") {
    deps.log(`[run-worker] blocked: ${guard.reason}`);
    return { outcome: "blocked", exitCode: 0, reason: guard.reason };
  }
  deps.log(`[run-worker] proceeding: ${guard.reason}`);

  // Step 2: Claim the PID file for this Deno process.
  await deps.claimPidFile(pidFile, pid);

  // Baseline environment the bash conductor established at the top of
  // run_core.sh (colourless output, no interactive git prompts, absolute
  // config path so Deno commands find .config.json from any working directory).
  deps.setEnv("NO_COLOR", "true");
  deps.setEnv("GIT_TERMINAL_PROMPT", "0");
  // Export the resolved work dir (Issue #4370) so every `workerCacheDir()`
  // consumer — the per-run MCP config, the caches — agrees with this run's
  // work dir instead of relying on the `$HOME/auto-issue-work` default.
  deps.setEnv("WORK_DIR", workDir);
  if (!env("CONFIG_PATH")) {
    deps.setEnv("CONFIG_PATH", `${repoDir}/.config.json`);
  }
  // Optional-feature settings from .config.json (imgbb key, GitHub status)
  // become the environment variables their consumers read — the step the
  // bash conductor's `eval "$(load-config)"` used to be. Environment wins.
  await deps.applyOptionalFeatureEnv?.(
    env("CONFIG_PATH") ?? `${repoDir}/.config.json`,
  );
  deps.setEnv(
    CLAUDE_MAX_TURNS_ENV,
    String(options.config.claudeMaxTurns ?? DEFAULT_CLAUDE_MAX_TURNS),
  );
  // The agent transcript tee (Issue #1141). `.config.json` is the only
  // operator switch, so the decision is settled here, once, from the loaded
  // configuration and carried to every consumer in this process and every
  // child it spawns — the tee itself lives deep inside `claude_runner.ts` and
  // the callback context reads it back at the far end of the run.
  //
  // Written **unconditionally**, unlike the optional-feature step above: an
  // ambient value must not decide whether the raw agent stream is captured,
  // so `false` is exported just as deliberately as `true`.
  deps.setEnv(
    AGENT_TRANSCRIPT_ENV,
    String(options.config.agentTranscriptEnabled === true),
  );

  // Issue #4822: the GitHub-touching startup sweeps run in the background
  // alongside the main loop. The handle is declared out here so the `finally`
  // below settles it on every exit path, before cleanup.
  let deferredSweep: DeferredSweep | undefined;
  const sweepSink: DeferredSweepSink = {
    log: (message) => deps.log(message),
    logError: (message) => deps.logError(message),
  };

  try {
    // Step 3: Bootstrap prelude — PATH, run-id, logging, updates. It writes
    // nothing to the checkout (Issue #513): the host updated it before launch.
    // Issue #3655: the software-update options and the whole-step opt-out must
    // be forwarded here. Omitting them meant the documented SKIP_CLAUDE_UPDATE
    // / SKIP_GH_UPDATE / SKIP_DENO_UPDATE / SKIP_SOFTWARE_UPDATE variables were
    // never consulted on this — the primary — path.
    const bootstrap = await deps.bootstrap({
      repoDir,
      logDir,
      home,
      currentPath: env("PATH") ?? "",
      fallbackPaths: env("VIBE_FALLBACK_PATHS"),
      // Resolved from the checkout's own origin/HEAD — no assumed name.
      pid,
      skipSoftwareUpdate: skipSoftwareUpdateFromEnv(env),
      softwareUpdate: softwareUpdateOptionsFromEnv(options.config, env),
    });
    if (!bootstrap.ok) {
      deps.logError(
        `[run-worker] bootstrap failed: ${bootstrap.error ?? "unknown error"}`,
      );
      return {
        outcome: "bootstrap-failed",
        exitCode: 1,
        reason: bootstrap.error ?? "bootstrap failed",
      };
    }

    // Step 4: Validate configuration — fail-loud on misconfiguration.
    try {
      deps.validateConfig(options.config);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      deps.logError(`[run-worker] configuration invalid: ${reason}`);
      return { outcome: "config-invalid", exitCode: 1, reason };
    }
    if (options.config.requiredGithubApp) {
      // Issue #6566: said on every run, where the operator reads it.
      for (
        const warning of managedModeWarnings({
          repositories:
            options.config.requiredGithubApp.coordinationRepositories,
          sshKeyPath: options.config.sshKeyPath,
        })
      ) deps.log(`[run-worker] WARNING: ${warning}`);
    }

    // Where this run is executing (Issue #4146). Container is the default and
    // native is an explicit opt-in, so logging the resolved mode is what tells
    // a host that asked for native apart from one that launched contained
    // anyway.
    deps.log(`[run-worker] run mode: ${options.config.runMode}`);
    // ...and durably, for the green-gate evidence report (Issue #4189): the
    // stderr line above does not survive the run, `run_core.log` does.
    if (deps.recordRunMode) {
      await deps.recordRunMode({
        logDir,
        mode: options.config.runMode,
        host: resolveRunHostId(env),
        runId: bootstrap.env.VIBE_RUN_ID,
      });
    }

    // Which agent vendors this run carries credentials for (Issue #4108) —
    // logged before the preflight so a credential failure is read against the
    // set that was actually enabled.
    deps.log(
      `[run-worker] coding-agent providers: active=${options.config.agentProvider}, ` +
        `enabled=${options.config.enabledAgentProviders.join(", ")}`,
    );

    // Step 4.5: Credential preflight (Issue #4064). Unattended operation
    // forbids an interactive login mid-run, so absent or unusable credential
    // material must abort here — with a message the worker can escalate to
    // GitHub — rather than degrading into an auth error hours into the run.
    const credentialFailure = await deps.checkCredentials(options.config);
    if (credentialFailure) {
      deps.logError(`[run-worker] credential preflight failed:
${credentialFailure}`);
      return {
        outcome: "credentials-invalid",
        exitCode: 1,
        reason: credentialFailure,
      };
    }

    // Step 4.55: The image must provide the toolchains `container/tools.json`
    // pins (Issue #1956). Two tooling faults in one week cost whole runs —
    // an `actionlint` that would not execute on the host's architecture, and
    // a `python3` that could not import `yaml` — and both were discovered by
    // the agent mid-run, after the claim. Probed here, before anything is
    // claimed, so a mismatched image costs a launch rather than a run; the
    // status the worker exits with is what tells the launcher to rebuild the
    // image instead of reusing the cached tag.
    //
    // Ahead of the prompt-immutability probe below because that probe reads
    // an arrangement this same image makes (a read-only mount, an entrypoint
    // that stages only `worker/deno`): an image that is not the one the
    // checkout describes must be reported as the wrong image, not as a
    // security fault in the mount it laid out.
    const toolchainVerdict = await checkContainerToolchains({
      repoRoot: repoDir,
      env,
    });
    for (const line of toolchainVerdict.lines) deps.log(`[run-worker] ${line}`);
    if (!toolchainVerdict.ok) {
      const reason = toolchainVerdict.reason ??
        "the container toolchain self-check failed";
      deps.logError(`[run-worker] toolchain self-check failed: ${reason}`);
      // The marker goes to the ERROR sink as well as the log above: the
      // launchers read it out of the container's captured stderr to name the
      // toolchain in the host log, and at LOG_LEVEL=WARNING the informational
      // copy never leaves the process.
      if (toolchainVerdict.marker) {
        deps.logError(`[run-worker] ${toolchainVerdict.marker}`);
      }
      return {
        outcome: "toolchains-unusable",
        // Only an image fault is worth a rebuild, and the status is what the
        // launchers act on: a manifest this checkout cannot supply is an
        // ordinary loud bootstrap failure, because removing the image would
        // cost a multi-gigabyte rebuild that meets the same manifest.
        exitCode: toolchainVerdict.fault === "manifest"
          ? 1
          : TOOLCHAIN_SELFCHECK_EXIT_STATUS,
        reason,
      };
    }

    // Step 4.56: Prove egress before the first claim (Issue #4048). An
    // enforcing runtime that cannot show the policy is holding exits before
    // the prompt check and before GitHub user resolution, so nothing is
    // claimed. Apple enforces its selected partial promises and reports accepted
    // host/DNS gaps separately (Issue #4051).
    const egress = await deps.checkEgress({ env });
    await appendRunCoreLogLine(logDir, egress.record, egress.requireRecord);
    for (const line of egress.diagnostics ?? []) {
      deps.log(`[run-worker] ${line}`);
    }
    if (egress.warning) deps.logWarning(`[run-worker] ${egress.warning}`);
    if (egress.exitCode !== 0) {
      const reason = egress.marker ??
        `egress self-check failed: ${egress.verdict}`;
      deps.logError(`[run-worker] ${reason}`);
      return {
        outcome: "egress-unproven",
        exitCode: egress.exitCode,
        reason,
      };
    }

    // Step 4.6: The worker's own prompts must be unwritable (Issue #1445).
    // The container arranges this — a read-only checkout mount (Issue #514)
    // and an entrypoint that stages only `worker/deno` — but that is three
    // decisions in two files lining up, not a guarantee. Checked here so a
    // staging change or a mis-set PROMPTS_DIR fails the launch loudly rather
    // than leaving the instructions the worker follows editable by the agent
    // it is instructing. Prompts change through a reviewed PR, never in place.
    const promptsVerdict = await checkPromptsImmutable(
      getPromptsDir(`${repoDir}/worker/deno`, env),
      env,
    );
    if (!promptsVerdict.ok) {
      deps.logError(
        `[run-worker] prompt immutability check failed: ${promptsVerdict.reason}`,
      );
      return {
        outcome: "prompts-writable",
        exitCode: 1,
        reason: promptsVerdict.reason ?? "prompts are writable",
      };
    }

    // Step 5: Resolve the authenticated GitHub user (required by the loop).
    const githubUser = await deps.resolveGithubUser();
    if (!githubUser) {
      deps.logError("[run-worker] could not resolve authenticated GitHub user");
      return {
        outcome: "github-user-failed",
        exitCode: 1,
        reason: "Could not resolve authenticated GitHub user",
      };
    }
    deps.log(`[run-worker] authenticated as ${githubUser}`);

    // Step 5.5: Identity guard — fail loud if the resolved login is not an
    // allowed service account (Issue #3528). Prevents a host whose `gh` auth
    // has drifted to a human personal token from operating with that human's
    // elevated permissions.
    const identityReason = deps.assertIdentity(githubUser, options.config);
    if (identityReason) {
      deps.logError(
        `[run-worker] identity guard rejected startup: ${identityReason}`,
      );
      return {
        outcome: "identity-mismatch",
        exitCode: 1,
        reason: identityReason,
      };
    }

    const gitConfigFailure = await deps.configureGitIdentity(
      githubUser,
      options.config,
    );
    if (gitConfigFailure) {
      deps.logError(`[run-worker] ${gitConfigFailure}`);
      return {
        outcome: "git-config-failed",
        exitCode: 1,
        reason: gitConfigFailure,
      };
    }

    // Step 6: Publish gh token scopes (best-effort, security visibility).
    await deps.logGhScopes(options.config);

    // Step 7: One-time startup housekeeping, blocking steps (best-effort —
    // never aborts).
    const housekeepingOptions: HousekeepingOptions = {
      workDir,
      logDir,
      tmpDir,
      defaultBranch: bootstrap.defaultBranch,
      githubUser,
    };
    await deps.runHousekeeping(housekeepingOptions, options.config);

    // Step 7.5: The GitHub-touching sweeps (Issue #4822) start now, in the
    // background, and are NOT awaited here: a long branch cleanup must not
    // delay the first claim. The `finally` below settles them, with a bounded
    // grace, so they are never silently dropped.
    if (deps.runDeferredHousekeeping) {
      const runDeferred = deps.runDeferredHousekeeping;
      deps.log(
        `[run-worker] startup sweeps (${
          DEFERRED_HOUSEKEEPING_STEP_IDS.join(", ")
        }) running in the background alongside the main loop (Issue #4822)`,
      );
      deferredSweep = startDeferredSweep(
        "startup-housekeeping",
        () => runDeferred(housekeepingOptions, options.config),
        sweepSink,
      );
    }

    // Step 8: Run the main event loop.
    const loop = await deps.runMainLoop({
      repoDir,
      workDir,
      githubUser,
      config: options.config,
    });
    // Issue #3179: a read-only or I/O-faulted root filesystem cannot recover
    // inside this container. Its own status tells the supervisor to relaunch
    // promptly into a fresh one and to record a host fault, not a crash of
    // the worker or a failure of whatever issue was in flight.
    if (loop.rootFilesystemFault) {
      return {
        outcome: "root-fs-fault",
        exitCode: ROOT_FS_FAULT_EXIT_STATUS,
        reason: `${loop.rootFilesystemFault.path} is not writable: ` +
          loop.rootFilesystemFault.detail,
      };
    }

    // Issue #342: an out-of-quota run ends on purpose. It says so twice — in
    // a marker under the host-visible log directory, and in an exit status no
    // crash produces — so the supervisor re-probes at its fixed cadence
    // instead of backing off, escalating and rebuilding a healthy container.
    if (loop.quotaPaused) {
      await deps.declareQuotaPause(logDir, {
        declaredAtMs: Date.now(),
        ...(loop.quotaResetEpochMs !== undefined
          ? { resetEpochMs: loop.quotaResetEpochMs }
          : {}),
        reason: loop.message,
        // Issue #5973: a run that ended so the host selects another pool
        // token names the one it found spent, and when that one reopens.
        ...(loop.spentCredential
          ? { spentCredential: loop.spentCredential }
          : {}),
      });
      return {
        outcome: "quota-paused",
        exitCode: QUOTA_PAUSE_EXIT_STATUS,
        reason: loop.message,
      };
    }

    return {
      outcome: loop.success ? "completed" : "failed",
      exitCode: loop.success ? 0 : 1,
      reason: loop.message,
    };
  } finally {
    // Issue #4822: give any background startup sweep still running a bounded
    // grace before cleanup. It is abandoned, not killed, if the grace expires,
    // and it never throws, so this cannot hold up or wedge the exit.
    if (deferredSweep) {
      await settleDeferredSweeps([deferredSweep], sweepSink, {
        graceMs: options.deferredSweepGraceMs,
        timer: options.deferredSweepTimer,
      });
    }
    // Exit cleanup — the bash `cleanup_on_exit` trap replacement. Removes the
    // PID file and tears down orphan-prone descendants (`claude`, `deno test`).
    // The wait scales with the configured slot count (Issue #4182).
    await deps.cleanup(
      pidFile,
      pid,
      Math.max(1, options.config.maxConcurrentIssues ?? 1),
    );
  }
}
