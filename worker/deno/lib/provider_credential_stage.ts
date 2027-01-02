/**
 * Per-container staging of the selected provider credential (Issue #5973).
 *
 * Each enabled provider receives recognised selected token entries or its
 * supported Codex or Gemini subscription login seed. Arbitrary files, backups
 * and unrelated state are never copied into the launch's provider directory.
 * The trusted worker keeps these inputs; provider_invocation.ts hides them
 * from agent children, exposing selected access and private state instead.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { AgentProviderDescriptor } from "./agent_provider.ts";
import { askHostProgram, refusal } from "./host_program.ts";
import {
  CLAUDE_POOL_STATE_FILE,
  type ClaudePoolState,
  MAX_CREDENTIAL_INPUT_BYTES,
  readCredentialInput,
} from "./claude_pool_state.ts";

export { MAX_CREDENTIAL_INPUT_BYTES, readCredentialInput };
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

async function writePrivateFile(to: string, text: string): Promise<void> {
  await Deno.writeTextFile(to, text);
  if (Deno.build.os !== "windows") await Deno.chmod(to, 0o600);
}

/**
 * Read one required token file within {@link MAX_CREDENTIAL_INPUT_BYTES},
 * refusing a link or non-regular file and an oversized one. The refusal names
 * the path and the cap, never the contents (Issue #5973).
 */
async function readRequiredTokenInput(
  providerId: string,
  path: string,
): Promise<string> {
  let text: string | null;
  try {
    text = await readCredentialInput(path);
  } catch (error) {
    throw new Error(
      `Refusing to launch: the ${providerId} credential file ${path} is not ` +
        `a regular file within the ${MAX_CREDENTIAL_INPUT_BYTES}-byte cap ` +
        `for a token file: ${
          error instanceof Error ? error.message : String(error)
        } (Issue #5973)`,
    );
  }
  if (text === null) {
    throw new Error(
      `Refusing to launch: the ${providerId} credential file ${path} ` +
        `vanished while staging (Issue #5973).`,
    );
  }
  return text;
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

/** Project a supported subscription login onto its single-account schema. */
export function provisionSubscriptionLogin(
  providerId: string,
  text: string,
): string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(
      `Refusing to launch: ${providerId} subscription login is not valid JSON (Issue #5973).`,
    );
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `Refusing to launch: ${providerId} subscription login must be an object (Issue #5973).`,
    );
  }
  const record = raw as Record<string, unknown>;
  const fields = providerId === "codex"
    ? ["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"]
    : providerId === "gemini"
    ? [
      "access_token",
      "refresh_token",
      "scope",
      "token_type",
      "id_token",
      "expiry_date",
    ]
    : [];
  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    const value = record[field];
    if (value === undefined) continue;
    if (providerId === "codex" && field === "tokens") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(
          "Refusing to launch: codex subscription tokens must be an object (Issue #5973).",
        );
      }
      const tokens = value as Record<string, unknown>;
      const selected: Record<string, string> = {};
      for (
        const key of ["id_token", "access_token", "refresh_token", "account_id"]
      ) {
        if (typeof tokens[key] === "string") selected[key] = tokens[key];
      }
      projected[field] = selected;
    } else if (
      typeof value === "string" ||
      (field === "OPENAI_API_KEY" && value === null) ||
      (field === "expiry_date" && typeof value === "number" &&
        Number.isFinite(value) && value >= 0)
    ) {
      projected[field] = value;
    } else {
      throw new Error(
        `Refusing to launch: ${providerId} subscription field ${field} has an invalid type (Issue #5973).`,
      );
    }
  }
  if (providerId === "codex") {
    const tokens = projected.tokens as Record<string, unknown> | undefined;
    if (
      !tokens || typeof tokens.access_token !== "string" ||
      !tokens.access_token.trim() ||
      typeof tokens.refresh_token !== "string" ||
      !tokens.refresh_token.trim() ||
      (projected.auth_mode !== undefined &&
        projected.auth_mode !== "chatgpt") ||
      (typeof projected.OPENAI_API_KEY === "string" &&
        projected.OPENAI_API_KEY.trim())
    ) {
      throw new Error(
        "Refusing to launch: codex login must hold one ChatGPT account without an API key (Issue #5973).",
      );
    }
  } else if (providerId === "gemini") {
    if (
      typeof projected.refresh_token !== "string" ||
      !projected.refresh_token.trim()
    ) {
      throw new Error(
        "Refusing to launch: gemini login must hold one Google account refresh token (Issue #5973).",
      );
    }
  } else {
    throw new Error(
      "Refusing to launch: unsupported subscription login provider (Issue #5973).",
    );
  }
  // Serialise the projection so duplicate JSON keys cannot retain another token.
  return JSON.stringify(projected);
}

/**
 * Provision each enabled provider using its selected token and its recognised
 * subscription seed. All other files remain on the host.
 *
 * @returns Provider `credentials.subdir` to staged host directory, for
 *   every provider in `providers`.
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
  /** Told each provider's staged label, after it is copied. */
  onSelected?: (provider: AgentProviderDescriptor, label: string) => void;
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
      const subdir = provider.credentials.subdir;
      const sourceDir = `${options.credentialDir}/${subdir}`;
      let isDirectory = false;
      try {
        isDirectory = (await Deno.stat(sourceDir)).isDirectory;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          throw new Error(
            `Cannot launch: ${sourceDir} does not exist. Run ./setup.sh ` +
              `to provision the ${provider.id} credentials.`,
          );
        }
        throw new Error(
          `Cannot launch: ${sourceDir} could not be read ` +
            `(${error instanceof Error ? error.name : "unknown error"}). ` +
            `Run ./setup.sh to provision the ${provider.id} credentials.`,
        );
      }
      if (!isDirectory) {
        throw new Error(
          `Cannot launch: ${sourceDir} is not a directory. Run ./setup.sh ` +
            `to provision the ${provider.id} credentials.`,
        );
      }

      // A token file is a required input. Every token-named entry that is not
      // a directory is read through the bounded no-follow reader before
      // discovery or the preflight touch it, so a symlink, a hard link, a
      // special file or one over the cap refuses the launch rather than being
      // dereferenced into the stage (Issue #5973).
      for await (const entry of Deno.readDir(sourceDir)) {
        const isTokenName = entry.name === provider.credentials.file ||
          (pool?.fileMatch.test(entry.name) ?? false);
        if (!isTokenName || entry.isDirectory) continue;
        await readRequiredTokenInput(
          provider.id,
          `${sourceDir}/${entry.name}`,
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
        if (!tokens.some((token) => token.path === selected.path)) {
          throw new Error(
            "Refusing to launch: selected credential is outside the configured pool (Issue #5973).",
          );
        }
        selectedPath = selected.path;
        selectedLabel = selected.label;
      }

      const stagedSub = `${containerDir}/${subdir}`;
      await makePrivateDir(stagedSub);
      const entries = selectedPath === null
        ? []
        : parseProviderCredentialEntries(
          await readRequiredTokenInput(provider.id, selectedPath),
          [
            ...provider.credentials.envVars,
            ...(provider.credentials.stateEnvVars ?? []),
          ],
        );
      const pointers = new Set(provider.credentials.stateEnvVars ?? []);
      const secrets = entries.filter((entry) => !pointers.has(entry.name));
      if (new Set(secrets.map((entry) => entry.value)).size > 1) {
        throw new Error(
          `Refusing to launch: ${provider.id} selected file holds multiple credentials (Issue #5973).`,
        );
      }
      if (selectedPath !== null) {
        const base = selectedPath.split(/[\\/]/).pop()!;
        await writePrivateFile(
          `${stagedSub}/${base}`,
          entries.map((entry) => `${entry.name}=${entry.value}\n`).join(""),
        );
      }
      // An API credential and a subscription seed can represent two accounts.
      if (secrets.length === 0) {
        const loginFile = provider.id === "codex"
          ? "auth.json"
          : provider.id === "gemini"
          ? "oauth_creds.json"
          : null;
        if (loginFile !== null) {
          const login = await readCredentialInput(`${sourceDir}/${loginFile}`);
          if (login !== null) {
            await writePrivateFile(
              `${stagedSub}/${loginFile}`,
              provisionSubscriptionLogin(provider.id, login),
            );
          }
        }
      }

      for await (const entry of Deno.readDir(sourceDir)) {
        const allowed = entry.name === provider.credentials.file ||
          (provider.credentials.tokenPool?.fileMatch.test(entry.name) ??
            false) ||
          (provider.id === "codex" && entry.name === "auth.json") ||
          (provider.id === "gemini" && entry.name === "oauth_creds.json");
        if (!allowed) {
          log(
            `skipping ${provider.id} credential entry ${entry.name}: not a provisioned launch input`,
          );
        }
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

      if (selectedPath !== null) options.onSelected?.(provider, selectedLabel);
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

/**
 * Ask the host program's `host-spent-credential` for `step` (Issue #6666):
 * it is the record's one writer and one reader, on the rules below. Each
 * warning it prints goes to stderr here.
 *
 * @throws When the program cannot be started, or refuses the request
 */
async function askSpentProgram(
  step: string,
  request: Record<string, unknown>,
): Promise<unknown> {
  const question = {
    subcommand: "host-spent-credential",
    args: [step, "--request", JSON.stringify(request)],
    subject: `the host spent-credential ${step}`,
    envNames: [],
  };
  const answer = await askHostProgram(question);
  const refused = refusal(answer, question);
  if (refused) throw refused;
  for (const line of answer.output.stderr.split("\n")) {
    if (line.trim() !== "") console.error(line);
  }
  return JSON.parse(answer.output.stdout);
}

/**
 * Record on the host the pool label a run ended on as spent (Issue #5973):
 * the run's usage-limit signal lives in the work volume, which the host
 * cannot read, so the host launcher's restart-backoff writes this from the
 * quota-pause marker and the next launch plan reads it before selecting.
 *
 * The host program keeps the list (Issue #6666,
 * `container/vibecoder/src/host_spent_credential.rs`): several spent labels
 * are all remembered, expired entries are dropped, a re-recorded label
 * replaces its entry, and the list is capped at 16, keeping the newest. The
 * marker is container-writable, so its reset is clamped at acceptance to
 * seven days past `nowMs`, and that fixed expiry is what is kept: no later
 * read can extend it.
 *
 * @throws When the label is not a credential file stem, or the record cannot
 *   be written
 */
export async function recordHostSpentCredential(
  stageRoot: string,
  spent: HostSpentCredential,
  nowMs: number = Date.now(),
): Promise<void> {
  await askSpentProgram("record", {
    stageRoot,
    label: spent.label,
    resetEpochMs: spent.resetEpochMs,
    nowMs,
  });
}

/**
 * The spent pool labels the host recorded, while their windows are still
 * closed (Issue #5973), from the host program (Issue #6666). An absent file,
 * or only expired records, answers [] silently; an unreadable file, a link or
 * one over the 64 KiB cap, or a malformed list writes one warning line to
 * stderr (path and error kind only, never contents) and answers []; one
 * invalid entry inside a valid list is warned about and skipped alone.
 * Selection then runs on the budget probe alone, as before. Each record
 * expires at its reset or seven days after the host accepted it, whichever
 * is sooner. The previous release's single-record file is read as a list of
 * one. A program that cannot be started is said on stderr, and answers [].
 */
export async function readHostSpentCredentials(
  stageRoot: string,
  nowMs: number,
): Promise<HostSpentCredential[]> {
  try {
    return await askSpentProgram("read", {
      stageRoot,
      nowMs,
    }) as HostSpentCredential[];
  } catch (error) {
    // Never fail a launch over it: selection runs on the probe alone.
    console.error(
      `host-spent-credential: the spent record in ${stageRoot} could not be ` +
        `read, selecting on the budget probe alone: ${
          error instanceof Error ? error.message : String(error)
        } (Issue #5973)`,
    );
    return [];
  }
}
