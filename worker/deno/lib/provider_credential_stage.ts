/**
 * Per-container staging of the selected provider credential (Issue #5973).
 *
 * A provider's credential sub-directory can hold a whole token pool
 * (`provider.env`, `provider-2.env`, ...), yet the worker exports exactly one
 * token. Mounting the whole sub-directory made every unselected token readable
 * inside the container. The host launch-plan command therefore selects one
 * token at launch and mounts a per-container staged copy of the sub-directory
 * holding only that token file (plus any non-token provider files), so the
 * unselected pool files never leave the host.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { AgentProviderDescriptor } from "./agent_provider.ts";
import {
  CLAUDE_POOL_STATE_FILE,
  type ClaudePoolState,
  POOL_LABEL_PATTERN,
} from "./claude_pool_state.ts";
import {
  checkProviderTokenFiles,
  type CredentialFailure,
  discoverProviderTokenFiles,
  parseProviderCredentialEntries,
  type ProviderTokenSelector,
} from "./credential_preflight.ts";

/** Where the staged copies live, relative to the host home directory. */
export const PROVIDER_CREDENTIAL_STAGE_SUFFIX = ".vibe-coder/run-credentials";

/** The staging root under a host home directory. */
export function providerCredentialStageRoot(homeDir: string): string {
  return `${homeDir}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}`;
}

/**
 * One container's staging directory. The name becomes a path segment, so it is
 * checked against an allow-list rather than sanitised.
 */
export function providerCredentialStageDir(
  stageRoot: string,
  containerName: string,
): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(containerName) ||
    containerName === "." || containerName === ".."
  ) {
    throw new Error(
      `Refusing to stage credentials: container name ` +
        `${JSON.stringify(containerName)} is not a safe path segment ` +
        `(Issue #5973).`,
    );
  }
  return `${stageRoot}/${containerName}`;
}

/** Remove one container's staged credentials; an absent directory is fine. */
export async function removeStagedProviderCredentials(
  stageRoot: string,
  containerName: string,
): Promise<void> {
  try {
    await Deno.remove(providerCredentialStageDir(stageRoot, containerName), {
      recursive: true,
    });
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
}

async function makePrivateDir(path: string): Promise<void> {
  await Deno.mkdir(path, { recursive: true });
  if (Deno.build.os !== "windows") await Deno.chmod(path, 0o700);
}

async function copyPrivateFile(from: string, to: string): Promise<void> {
  await Deno.copyFile(from, to);
  if (Deno.build.os !== "windows") await Deno.chmod(to, 0o600);
}

/**
 * The refusal for a pool that fails the preflight's token-file rule. Names
 * each failure's code and path, never a credential value.
 */
function refusalForFailures(
  providerId: string,
  failures: readonly CredentialFailure[],
): string {
  return [
    `Refusing to launch: the ${providerId} credential pool fails the ` +
    `credential preflight on the host (Issue #5973):`,
    ...failures.map((failure) => `  - [${failure.code}] ${failure.message}`),
  ].join("\n");
}

/**
 * Stage, per pooled provider, a copy of its credential sub-directory holding
 * only the selected token file and the provider's non-token regular files.
 *
 * @returns Provider `credentials.subdir` to staged host directory, for
 *   providers with a token pool only; other providers keep their own mount.
 */
export async function stageSelectedProviderCredentials(options: {
  credentialDir: string;
  stageRoot: string;
  containerName: string;
  providers: readonly AgentProviderDescriptor[];
  selectToken: ProviderTokenSelector;
  /**
   * The non-secret pool state (labels and budget figures, never a value) to
   * write beside the selected token, so in-container code that judges the
   * whole pool still can (Issue #5973). Null or absent writes nothing.
   */
  poolState?: (
    provider: AgentProviderDescriptor,
    selectedLabel: string,
  ) => Promise<ClaudePoolState | null>;
  log?: (message: string) => void;
}): Promise<Record<string, string>> {
  const log = options.log ?? (() => {});
  const containerDir = providerCredentialStageDir(
    options.stageRoot,
    options.containerName,
  );
  const staged: Record<string, string> = {};

  await removeStagedProviderCredentials(
    options.stageRoot,
    options.containerName,
  );
  await Deno.mkdir(options.stageRoot, { recursive: true });
  try {
    await makePrivateDir(containerDir);
    for (const provider of options.providers) {
      const pool = provider.credentials.tokenPool;
      if (!pool) continue;
      const subdir = provider.credentials.subdir;
      const sourceDir = `${options.credentialDir}/${subdir}`;
      let isDirectory = false;
      try {
        isDirectory = (await Deno.stat(sourceDir)).isDirectory;
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        throw new Error(
          `Cannot launch: ${sourceDir} is not a directory. Run ./setup.sh ` +
            `to provision the ${provider.id} credentials.`,
        );
      }

      // The worker's preflight inside the container sees only the staged
      // copy, forced to owner-only, so the host judges the whole pool with
      // the preflight's own rule before anything is copied.
      const checked = await checkProviderTokenFiles(
        options.credentialDir,
        provider,
      );
      if (checked.failures.length > 0) {
        throw new Error(refusalForFailures(provider.id, checked.failures));
      }
      const tokens = await discoverProviderTokenFiles(
        options.credentialDir,
        provider,
      );
      const usable = tokens.some((token) => token.name !== null);
      let selectedPath: string | null = null;
      let selectedLabel = "";
      if (usable) {
        const selected = await options.selectToken(tokens, provider);
        if (selected === null) {
          throw new Error(
            `Refusing to launch: no ${provider.id} credential could be ` +
              `selected from ${
                tokens.map((token) => token.label).join(", ")
              } (Issue #5973)`,
          );
        }
        selectedPath = selected.path;
        selectedLabel = selected.label;
      }

      const stagedSub = `${containerDir}/${subdir}`;
      await makePrivateDir(stagedSub);
      if (selectedPath !== null) {
        const base = selectedPath.split(/[\\/]/).pop()!;
        await copyPrivateFile(selectedPath, `${stagedSub}/${base}`);
      }

      for await (const entry of Deno.readDir(sourceDir)) {
        const isTokenName = entry.name === provider.credentials.file ||
          pool.fileMatch.test(entry.name);
        if (isTokenName) continue;
        if (!entry.isFile) {
          log(
            `skipping ${provider.id} credential entry ${entry.name}: not a ` +
              `regular file`,
          );
          continue;
        }
        // A credential kept under a non-token name (`provider.env.bak`) is
        // still a second credential: judged by content, never staged.
        const text = await Deno.readTextFile(`${sourceDir}/${entry.name}`);
        const holdsCredential =
          parseProviderCredentialEntries(text, provider.credentials.envVars)
              .length > 0 ||
          tokens.some((token) =>
            (token.value ?? "").trim().length > 0 &&
            text.includes(token.value!.trim())
          );
        if (holdsCredential) {
          log(
            `skipping ${provider.id} credential entry ${entry.name}: it ` +
              `holds a credential under a non-token name (Issue #5973)`,
          );
          continue;
        }
        await copyPrivateFile(
          `${sourceDir}/${entry.name}`,
          `${stagedSub}/${entry.name}`,
        );
      }

      // Written last, so a host file of the same name is never what lands.
      const state = selectedPath !== null && options.poolState
        ? await options.poolState(provider, selectedLabel)
        : null;
      if (state !== null) {
        const statePath = `${stagedSub}/${CLAUDE_POOL_STATE_FILE}`;
        await Deno.writeTextFile(statePath, JSON.stringify(state));
        if (Deno.build.os !== "windows") await Deno.chmod(statePath, 0o600);
      }

      const left = tokens.filter((token) => token.path !== selectedPath)
        .length;
      log(
        `${provider.id}: staged ${selectedLabel || "no token"}; ${left} pool ` +
          `file(s) left on the host (Issue #5973)`,
      );
      staged[subdir] = stagedSub;
    }
  } catch (error) {
    await removeStagedProviderCredentials(
      options.stageRoot,
      options.containerName,
    );
    throw error;
  }
  return staged;
}

/**
 * The host-only record of the Claude pool label the last run found spent
 * (Issue #5973). It lives in the staging root, never in a per-container
 * directory, so no container mounts it. Its name starts with a dot, which no
 * container name accepted by {@link providerCredentialStageDir} can.
 */
export const HOST_SPENT_CREDENTIAL_FILE = ".claude-spent.json";

/** A pool label the host leaves out of its next selection until it reopens. */
export interface HostSpentCredential {
  /** The token's file stem, never its value. */
  label: string;
  /** When its spent window reopens, in epoch milliseconds. */
  resetEpochMs: number;
}

/** The longest a spent window can run: Claude's seven-day usage window. */
const HOST_SPENT_MAX_RESET_MS = 7 * 24 * 3_600_000;

/**
 * Record on the host the pool label a run ended on as spent (Issue #5973):
 * the run's usage-limit signal lives in the work volume, which the host
 * cannot read, so the host launcher's restart-backoff writes this from the
 * quota-pause marker and the next launch plan reads it before selecting.
 */
export async function recordHostSpentCredential(
  stageRoot: string,
  spent: HostSpentCredential,
): Promise<void> {
  if (!POOL_LABEL_PATTERN.test(spent.label)) {
    throw new Error(
      `Refusing to record spent credential label ` +
        `${JSON.stringify(spent.label)}: not a credential file stem ` +
        `(Issue #5973).`,
    );
  }
  await makePrivateDir(stageRoot);
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  await Deno.writeTextFile(
    path,
    JSON.stringify({ label: spent.label, resetEpochMs: spent.resetEpochMs }),
  );
  if (Deno.build.os !== "windows") await Deno.chmod(path, 0o600);
}

/**
 * The spent pool label the host recorded, while its window is still closed
 * (Issue #5973). An absent file, or an expired record, answers null silently;
 * an unreadable file or a malformed record writes one warning line to stderr
 * (path and error kind only, never contents) and answers null. Selection then
 * runs on the budget probe alone, as before. The reset is clamped to seven
 * days past `nowMs`, so a forged record cannot exclude a label indefinitely.
 */
export async function readHostSpentCredential(
  stageRoot: string,
  nowMs: number,
): Promise<HostSpentCredential | null> {
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    console.error(
      `host-spent-credential: ${path} unreadable, selecting on the budget ` +
        `probe alone: ${
          error instanceof Error ? error.name : "unknown error"
        } (Issue #5973)`,
    );
    return null;
  }
  let parsed: Partial<HostSpentCredential>;
  try {
    parsed = JSON.parse(text) as Partial<HostSpentCredential>;
  } catch (error) {
    console.error(
      `host-spent-credential: ${path} is not valid JSON, selecting on the ` +
        `budget probe alone: ${
          error instanceof Error ? error.name : "unknown error"
        } (Issue #5973)`,
    );
    return null;
  }
  if (
    typeof parsed !== "object" || parsed === null ||
    typeof parsed.label !== "string" ||
    !POOL_LABEL_PATTERN.test(parsed.label) ||
    typeof parsed.resetEpochMs !== "number" ||
    !Number.isFinite(parsed.resetEpochMs)
  ) {
    console.error(
      `host-spent-credential: ${path} is not a valid spent record, ` +
        `selecting on the budget probe alone (Issue #5973)`,
    );
    return null;
  }
  if (parsed.resetEpochMs <= nowMs) return null;
  return {
    label: parsed.label,
    resetEpochMs: Math.min(
      parsed.resetEpochMs,
      nowMs + HOST_SPENT_MAX_RESET_MS,
    ),
  };
}
