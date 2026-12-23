/**
 * babysitter-repair command (Issue #4768).
 *
 * One fleet-babysitter repair inside the worker container. The agent works in
 * the clone at --dir, from the prompt in --prompt-file, and its final message
 * is written to --response-file for the babysitter to act on.
 *
 * Usage (inside the container):
 *   babysitter-repair --dir <clone> --prompt-file <path> --response-file <path> [--base-branch <branch>]
 *
 * `ClaudeExecutionResult.output` is the agent's FINAL message for every
 * provider: each provider's output adapter (lib/claude_output_adapter.ts for
 * Claude and DeepSeek, lib/codex_output_adapter.ts for Codex,
 * lib/gemini_output_adapter.ts for Gemini) sets the text from the final
 * result. Success requires exitCode 0 and no timeout, so partial
 * text is never written to the response file.
 *
 * A response that reports READY is first checked by the pre-push gate over the
 * agent's uncommitted tree (lib/babysitter_tree_gate.ts, Issue #4930), the checks
 * the host's push would otherwise skip. When the gate blocks or cannot run, the
 * READY line is withheld and the response says why, so the host refuses to push
 * it. That is still a success (exit 0): the response is the verdict. --base-branch
 * names the PR's base, so a deno test failure is compared with it.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { Command, CommandResult, Result, WorkerConfig } from "../types.ts";
import {
  type BabysitterProviderChoice,
  BabysitterRelaunchForCredential,
  chooseBabysitterProvider,
} from "../lib/babysitter_provider_choice.ts";
import {
  type ClaudeExecutionResult,
  type RunClaudeOptions,
  runClaudeWithTimeout,
} from "../lib/claude_runner.ts";
import {
  BABYSITTER_BASE_BRANCH_PREFIX,
  BABYSITTER_QUOTA_PARK_EXIT_CODE,
  BABYSITTER_REPAIR_TIMEOUT_MS,
  BABYSITTER_TASK_FAILURE_EXIT_CODE,
} from "../lib/fleet_babysitter_container.ts";
import {
  CLAUDE_PROVIDER_ID,
  DEEPSEEK_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";
import { createClaudeCredentialPool } from "../lib/claude_credential_pool.ts";
import { applyProviderCredentialEnv } from "../lib/credential_preflight.ts";
import { isBabysitterReady } from "../lib/babysitter_ready.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";
import { assertSafeGitRef } from "../lib/git_ref_args.ts";
import {
  type BabysitterTreeGateOutcome,
  neutraliseGateMarker,
  runBabysitterTreeGate,
  withholdReady,
} from "../lib/babysitter_tree_gate.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";

/** Redacted stderr up to this length is quoted whole in a failure message. */
const STDERR_QUOTE_CHARS = 500;

/** Characters kept from each end of longer redacted stderr. */
const STDERR_EDGE_CHARS = 250;

/** What {@link exportBabysitterSubscriptionCredentials} needs. */
export interface BabysitterCredentialExportOptions {
  readonly enabledProviderIds: readonly string[];
  readonly log: (message: string) => void;
  /** Credential directory; production resolves it from the environment. */
  readonly dir?: string;
  readonly env?: EnvLookup;
  readonly setEnv?: (name: string, value: string) => void;
}

/**
 * Exports the enabled subscription providers' logins into this process, the
 * way the worker loop and reviewer rounds do, so the automatic choice can see
 * them (Issue #5072). Without this every subscription read as billing-unknown
 * and each repair bought paid DeepSeek overflow. DeepSeek is left out: its
 * credential is exported only by the overflow choice, into an isolated env.
 *
 * @returns The variable names exported, for names-only logging.
 */
export async function exportBabysitterSubscriptionCredentials(
  options: BabysitterCredentialExportOptions,
): Promise<string[]> {
  const providers = options.enabledProviderIds
    .map((id) => id.trim())
    .filter((id) => id !== "" && id !== DEEPSEEK_PROVIDER_ID)
    .map(resolveAgentProvider);
  const pool = createClaudeCredentialPool({
    log: options.log,
    provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
  });
  return await applyProviderCredentialEnv({
    dir: options.dir,
    env: options.env,
    setEnv: options.setEnv,
    providers,
    selectToken: pool.selectToken,
  });
}

/** The seams the repair touches, injected so tests need no real agent. */
export interface BabysitterRepairDeps {
  readTextFile: (path: string) => Promise<string>;
  writeTextFile: (path: string, text: string) => Promise<void>;
  removeFile: (path: string) => Promise<void>;
  exportSubscriptionCredentials: (
    options: BabysitterCredentialExportOptions,
  ) => Promise<string[]>;
  chooseProvider: typeof chooseBabysitterProvider;
  runClaude: typeof runClaudeWithTimeout;
  /** The pre-push gate over the agent's uncommitted tree (Issue #4930). */
  treeGate: (
    dir: string,
    baseBranch: string | undefined,
  ) => Promise<BabysitterTreeGateOutcome>;
  log: (message: string) => void;
}

/** Production seams: real files, real provider choice, real runner. */
export const productionBabysitterRepairDeps: BabysitterRepairDeps = {
  readTextFile: (path) => Deno.readTextFile(path),
  writeTextFile: (path, text) => Deno.writeTextFile(path, text),
  removeFile: (path) => Deno.remove(path),
  exportSubscriptionCredentials: exportBabysitterSubscriptionCredentials,
  chooseProvider: chooseBabysitterProvider,
  runClaude: runClaudeWithTimeout,
  treeGate: runBabysitterTreeGate,
  log: (message) => console.error(message),
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(message: string, exitCode = 1): CommandResult {
  return { success: false, message, exitCode };
}

/** A required flag must carry a real value; a bare flag parses as "true". */
function hasValue(value: unknown): boolean {
  const text = String(value ?? "");
  return text.trim() !== "" && text !== "true";
}

/**
 * Removes the response file at `path`. Returns undefined when it was removed
 * or was already absent; otherwise the cause, for the caller to report.
 */
async function clearResponse(
  path: string,
  deps: BabysitterRepairDeps,
): Promise<string | undefined> {
  try {
    await deps.removeFile(path);
    return undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    return errorMessage(error);
  }
}

/**
 * The pre-push gate over the agent's tree. A throw from the gate becomes an
 * infrastructure outcome, so a READY response is never written unchecked.
 */
async function runTreeGate(
  dir: string,
  baseBranch: string | undefined,
  deps: BabysitterRepairDeps,
): Promise<BabysitterTreeGateOutcome> {
  try {
    return await deps.treeGate(dir, baseBranch);
  } catch (error) {
    return { kind: "infrastructure", message: errorMessage(error) };
  }
}

/**
 * Redacts stderr first, then cuts it: whole when short, otherwise its first
 * and last STDERR_EDGE_CHARS so a cause at either end survives.
 */
function quoteStderr(stderr: string): string {
  const redacted = redactSecrets(stderr.trim());
  if (redacted.length <= STDERR_QUOTE_CHARS) return redacted;
  return `${redacted.slice(0, STDERR_EDGE_CHARS)} … ${
    redacted.slice(-STDERR_EDGE_CHARS)
  }`;
}

export const babysitterRepairCommand: Command = {
  name: "babysitter-repair",
  description:
    "Run one fleet babysitter repair in the worker container and write its final message (Issue #4768)",

  execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
  ): Promise<CommandResult> {
    return runBabysitterRepair(args, config);
  },
};

/**
 * The repair body. Once --response-file is known, every failure result returns
 * non-zero and leaves no response file: the stale response is cleared first, and
 * any failure afterwards clears the path again, which also removes a file the
 * agent (run in the clone, where the path may sit) wrote itself.
 */
export async function runBabysitterRepair(
  args: Record<string, unknown>,
  config: WorkerConfig,
  deps: BabysitterRepairDeps = productionBabysitterRepairDeps,
): Promise<CommandResult> {
  const reportFailure = (message: string, exitCode = 1): CommandResult => {
    const redacted = redactSecrets(message);
    deps.log(redacted);
    return fail(redacted, exitCode);
  };
  // a. The response path comes first, so every later failure can clear it.
  if (!hasValue(args["response-file"])) {
    return reportFailure("--response-file <value> is required");
  }
  const responseFile = String(args["response-file"]);

  // b. Clear any stale response so a failed run cannot leave an old one behind.
  const staleError = await clearResponse(responseFile, deps);
  if (staleError !== undefined) {
    return reportFailure(
      `cannot remove stale response file ${responseFile}: ${staleError}`,
    );
  }

  // c. Run the rest; a failed result clears the response file before returning.
  // A dep that throws outside its own try must still reach the clear below.
  let result: CommandResult;
  try {
    result = await repairResponse(args, config, responseFile, deps);
  } catch (error) {
    result = fail(`unexpected error: ${errorMessage(error)}`);
  }
  if (result.success) return result;
  const clearError = await clearResponse(responseFile, deps);
  return reportFailure(
    clearError === undefined
      ? result.message
      : `${result.message}; also could not remove ${responseFile}: ${clearError}`,
    result.exitCode,
  );
}

/** The steps after the response path is cleared; each failure is returned. */
async function repairResponse(
  args: Record<string, unknown>,
  config: WorkerConfig,
  responseFile: string,
  deps: BabysitterRepairDeps,
): Promise<CommandResult> {
  // d. Validate the other two required flags, and the optional base branch.
  for (const name of ["dir", "prompt-file"]) {
    if (!hasValue(args[name])) return fail(`--${name} <value> is required`);
  }
  const dir = String(args["dir"]);
  const promptFile = String(args["prompt-file"]);
  const baseFlag = args["base-branch"];
  let baseBranch: string | undefined;
  if (baseFlag !== undefined) {
    // The host sends `refs/heads/<name>` because the argument parser would
    // coerce a branch named like a JSON number (`7.0`) before it arrived.
    if (
      typeof baseFlag !== "string" ||
      !baseFlag.startsWith(BABYSITTER_BASE_BRANCH_PREFIX) ||
      baseFlag.slice(BABYSITTER_BASE_BRANCH_PREFIX.length).trim() === ""
    ) {
      return fail(
        `--base-branch must be a string of the form ${BABYSITTER_BASE_BRANCH_PREFIX}<name>`,
      );
    }
    baseBranch = baseFlag.slice(BABYSITTER_BASE_BRANCH_PREFIX.length);
    try {
      assertSafeGitRef(baseBranch, "--base-branch");
    } catch (error) {
      return fail(`invalid --base-branch: ${errorMessage(error)}`);
    }
  }

  // e. Read the prompt; an unreadable or blank prompt never reaches the agent.
  let prompt: string;
  try {
    prompt = await deps.readTextFile(promptFile);
  } catch (error) {
    return fail(
      `cannot read prompt file ${promptFile}: ${errorMessage(error)}`,
    );
  }
  if (prompt.trim() === "") return fail(`prompt file ${promptFile} is empty`);

  // f. Load the subscription logins first: the choice can only rank what it
  // can see, and an unseen subscription must never become paid overflow.
  try {
    const exported = await deps.exportSubscriptionCredentials({
      enabledProviderIds: config.enabledAgentProviders,
      log: deps.log,
    });
    if (exported.length > 0) {
      deps.log(
        `[babysitter-repair] subscription credentials exported: ${
          exported.join(", ")
        }`,
      );
    }
  } catch (error) {
    return fail(
      `subscription credential export failed: ${errorMessage(error)}`,
    );
  }

  // g. Choose the provider; the choice owns the subscription-or-overflow policy.
  let choice: BabysitterProviderChoice;
  try {
    choice = await deps.chooseProvider({
      workDir: config.workDir,
      enabledProviderIds: config.enabledAgentProviders,
      log: deps.log,
    });
  } catch (error) {
    // Issue #5973: another host subscription has budget; the next launch's
    // plan selects it, so park rather than fail or buy overflow.
    if (error instanceof BabysitterRelaunchForCredential) {
      return fail(
        `provider choice deferred: ${error.message}`,
        BABYSITTER_QUOTA_PARK_EXIT_CODE,
      );
    }
    return fail(`provider choice failed: ${errorMessage(error)}`);
  }
  deps.log(
    `[babysitter-repair] provider=${choice.providerId} overflow=${choice.overflow}`,
  );

  // h. Run the agent. Only the DeepSeek overflow choice carries a parent env.
  const runOptions: RunClaudeOptions = {
    prompt,
    cwd: dir,
    timeoutSeconds: BABYSITTER_REPAIR_TIMEOUT_MS / 1000,
    agentProvider: choice.providerId,
    ...(choice.overflow ? { parentEnv: choice.env } : {}),
  };
  // The worker loop names a work directory in WORK_DIR; a repair container has
  // none, and its root filesystem may be read-only. The agent's private state
  // (Issue #5973) goes beside a directory only this run has (Issue #6085).
  const stateParent = await Deno.makeTempDir({
    prefix: "vibe-babysitter-repair-",
  });
  let result: Result<ClaudeExecutionResult>;
  try {
    const workDir = `${stateParent}/work`;
    await Deno.mkdir(workDir, { mode: 0o700 });
    result = await deps.runClaude({ ...runOptions, workDir });
  } finally {
    // The container's own exit discards anything left, so the run's result
    // stands; the message says what stayed.
    await Deno.remove(stateParent, { recursive: true }).catch((error) =>
      deps.log(
        `[babysitter-repair] could not remove the private agent state: ${
          errorMessage(error)
        }`,
      )
    );
  }
  if (!result.ok) {
    return fail(`agent run failed: ${errorMessage(result.error)}`);
  }
  const run = result.value;
  if (run.timedOut) {
    return fail(
      `agent run timed out (reason: ${run.timeoutReason ?? "unknown"})`,
    );
  }
  if (run.exitCode !== 0) {
    const cause = run.agentFailure
      ? `${run.agentFailure.category}: ${
        redactSecrets(run.agentFailure.message)
      }`
      : `stderr: ${quoteStderr(run.stderr) || "(empty)"}`;
    return fail(
      `agent exited ${run.exitCode}; ${cause}`,
      run.agentFailure?.category === "task-failure"
        ? BABYSITTER_TASK_FAILURE_EXIT_CODE
        : run.agentFailure?.category === "quota-exhausted"
        ? BABYSITTER_QUOTA_PARK_EXIT_CODE
        : 1,
    );
  }
  if (run.output.trim() === "") {
    return fail("agent returned an empty final message");
  }

  // i. A response that reports READY must pass the pre-push gate over the
  // agent's uncommitted tree (Issue #4930). A blocked or unrunnable gate
  // withholds the READY line; a response that is not ready never reaches it.
  // The gate's marker is the gate's alone, so agent text carries it on no path.
  let response = neutraliseGateMarker(run.output);
  if (isBabysitterReady(run.output)) {
    const outcome = await runTreeGate(dir, baseBranch, deps);
    if (outcome.kind === "passed") {
      deps.log(
        `[babysitter-repair] pre-push checks passed: ${
          outcome.checksRun.join(", ") || "(none)"
        }`,
      );
    }
    if (outcome.kind === "blocked" || outcome.kind === "infrastructure") {
      deps.log(
        redactSecrets(
          `[babysitter-repair] pre-push gate ${outcome.kind}: ${outcome.message}`,
        ),
      );
      response = withholdReady(run.output, outcome);
    }
  }

  // j. Only a complete, successful run writes the response file. A partial
  // write is cleared by the caller's failure path.
  try {
    await deps.writeTextFile(responseFile, response);
  } catch (error) {
    return fail(
      `cannot write response file ${responseFile}: ${errorMessage(error)}`,
    );
  }
  return {
    success: true,
    message: `babysitter repair wrote ${responseFile}`,
    exitCode: 0,
  };
}
