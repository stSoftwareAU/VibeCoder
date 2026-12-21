/**
 * Per-container staging of the selected provider credential (Issue #5973).
 *
 * Only recognised launch inputs are provisioned: the selected token file,
 * Codex auth.json or Gemini oauth_creds.json for subscription login, and the
 * host-written pool metadata. Backups and unrelated state stay on the host.
 * Provider selection belongs to trusted launch orchestration.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { canonicalLaunchPath } from "./provider_launch_mounts.ts";
import type { AgentProviderDescriptor } from "./agent_provider.ts";
import {
  CLAUDE_POOL_STATE_FILE,
  type ClaudePoolState,
  MAX_CREDENTIAL_INPUT_BYTES,
  POOL_LABEL_PATTERN,
  readCredentialInput,
} from "./claude_pool_state.ts";

export { MAX_CREDENTIAL_INPUT_BYTES, readCredentialInput };
import {
  checkProviderTokenFiles,
  type CredentialFailure,
  discoverProviderTokenFiles,
  parseProviderCredentialEntries,
  type ProviderTokenSelector,
  type ProviderTokenFile,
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

interface StagedSubscription {
  provider: string;
  source: string;
  staged: string;
  runtime: string;
}

/** Save refreshed selected login material, then remove only this launch. */
export async function finaliseStagedProviderCredentials(
  stageRoot: string,
  containerName: string,
): Promise<void> {
  const dir = providerCredentialStageDir(stageRoot, containerName);
  const root = await canonicalLaunchPath(stageRoot);
  const own = await canonicalLaunchPath(dir);
  if (own !== `${root}/${containerName}` && own !== `${root}\\${containerName}`) {
    throw new Error("Refusing provider cleanup: launch directory is a symlink; state retained");
  }
  const manifest = await readCredentialInput(`${dir}/.subscriptions.json`);
  if (manifest !== null) {
    const subscriptions = JSON.parse(manifest) as StagedSubscription[];
    for (const subscription of subscriptions) {
      const runtime = await canonicalLaunchPath(`${dir}/${subscription.runtime}`);
      const state = `${own}/state`;
      if (!runtime.startsWith(`${state}/`) && !runtime.startsWith(`${own}\\state\\`)) {
        throw new Error("Refusing provider cleanup: runtime login escapes this launch; state retained");
      }
      const refreshed = await readCredentialInput(runtime);
      if (refreshed === null) continue; // The CLI never initialised this login.
      const original = await readCredentialInput(`${dir}/${subscription.staged}`);
      const current = await readCredentialInput(subscription.source);
      if (original === null || current === null) throw new Error("Cannot preserve refreshed provider login: selected source vanished; launch state retained");
      const project = (text: string) => provisionSubscriptionLogin(subscription.provider, text);
      // A concurrent launch or operator update owns a changed source.
      if (project(current) !== original) {
        throw new Error("Cannot preserve refreshed provider login: selected source changed concurrently; launch state retained");
      }
      const safe = project(refreshed);
      if (safe !== original) await writePrivateFile(subscription.source, safe);
    }
  }
  await removeStagedProviderCredentials(stageRoot, containerName);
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
export function provisionSubscriptionLogin(providerId: string, text: string): string {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    throw new Error(`Refusing to launch: ${providerId} subscription login is not valid JSON (Issue #5973).`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Refusing to launch: ${providerId} subscription login must be an object (Issue #5973).`);
  }
  const record = raw as Record<string, unknown>;
  const fields = providerId === "codex"
    ? ["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"]
    : providerId === "gemini"
    ? ["access_token", "refresh_token", "scope", "token_type", "id_token", "expiry_date"]
    : [];
  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    const value = record[field];
    if (value === undefined) continue;
    if (providerId === "codex" && field === "tokens") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Refusing to launch: codex subscription tokens must be an object (Issue #5973).");
      }
      const tokens = value as Record<string, unknown>;
      const selected: Record<string, string> = {};
      for (const key of ["id_token", "access_token", "refresh_token", "account_id"]) {
        if (typeof tokens[key] === "string") selected[key] = tokens[key];
      }
      projected[field] = selected;
    } else if (value === null || typeof value === "string" || typeof value === "number") {
      projected[field] = value;
    } else {
      throw new Error(`Refusing to launch: ${providerId} subscription field ${field} has an invalid type (Issue #5973).`);
    }
  }
  if (providerId === "codex") {
    const tokens = projected.tokens as Record<string, unknown> | undefined;
    if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token ||
      typeof tokens.refresh_token !== "string" || !tokens.refresh_token ||
      (typeof projected.OPENAI_API_KEY === "string" && projected.OPENAI_API_KEY.trim())) {
      throw new Error("Refusing to launch: codex login must hold one ChatGPT account without an API key (Issue #5973).");
    }
  } else if (providerId === "gemini") {
    if (typeof projected.refresh_token !== "string" || !projected.refresh_token) {
      throw new Error("Refusing to launch: gemini login must hold one Google account refresh token (Issue #5973).");
    }
  } else throw new Error("Refusing to launch: unsupported subscription login provider (Issue #5973).");
  // Preserve recognised seeds byte for byte, including the CLI's formatting.
  const sameFields = Object.keys(projected).length === Object.keys(record).length &&
    (providerId !== "codex" || Object.keys(projected.tokens as object).length === Object.keys(record.tokens as object).length);
  return sameFields ? text : JSON.stringify(projected);
}

/** Validate bounded host token inputs before selection or probing. */
export async function validatedProviderTokens(
  credentialDir: string,
  provider: AgentProviderDescriptor,
): Promise<ProviderTokenFile[]> {
      const pool = provider.credentials.tokenPool;
  const subdir = provider.credentials.subdir;
      const sourceDir = `${credentialDir}/${subdir}`;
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
        credentialDir,
        provider,
      );
      if (checked.failures.length > 0) {
        throw new Error(refusalForFailures(provider.id, checked.failures));
      }
      const tokens = await discoverProviderTokenFiles(
        credentialDir,
        provider,
      );
  return tokens;
}

/**
 * Provision selected provider inputs into one launch's private directory.
 * @returns Provider sub-directory to staged host directory.
 */
export async function stageSelectedProviderCredentials(options: {
  credentialDir: string;
  stageRoot: string;
  containerName: string;
  providers: readonly AgentProviderDescriptor[];
  selectToken: ProviderTokenSelector;
  /** Per-launch in-container homes; provisioned login pointers are rebuilt. */
  stateHomes?: Readonly<Record<string, string>>;
  /** Trusted host login homes, including migrated reviewer subscription state. */
  subscriptionHomes?: Readonly<Record<string, string>>;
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
  const subscriptions: StagedSubscription[] = [];

  await removeStagedProviderCredentials(
    options.stageRoot,
    options.containerName,
  );
  await Deno.mkdir(options.stageRoot, { recursive: true });
  try {
    await makePrivateDir(containerDir);
    for (const provider of options.providers) {
      const subdir = provider.credentials.subdir;
      const sourceDir = `${options.credentialDir}/${subdir}`;
      const tokens = await validatedProviderTokens(options.credentialDir, provider);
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
        if (!tokens.some(token => token.path === selected.path)) {
          throw new Error("Refusing to launch: selected credential is outside the configured pool (Issue #5973).");
        }
        selectedPath = selected.path;
        selectedLabel = selected.label;
      }

      const stagedSub = `${containerDir}/${subdir}`;
      await makePrivateDir(stagedSub);
      const selectedEntries = selectedPath === null ? [] :
        parseProviderCredentialEntries(
          await readRequiredTokenInput(provider.id, selectedPath),
          provider.credentials.envVars,
        );
      const pointers = new Set(["CODEX_HOME", "GEMINI_CLI_HOME"]);
      const secrets = selectedEntries.filter(entry => !pointers.has(entry.name));
      if (new Set(secrets.map(entry => entry.value)).size > 1) {
        throw new Error(`Refusing to launch: ${provider.id} selected file holds multiple credentials (Issue #5973).`);
      }
      const launchEntries = selectedEntries.filter(entry => !options.stateHomes || !pointers.has(entry.name));
      // A provider-specific allowlist excludes JSON and bare-key backups.
      let provisionedLogin = false;
      if (secrets.length === 0) {
        const loginFile = provider.id === "codex" ? "auth.json" :
          provider.id === "gemini" ? "oauth_creds.json" : null;
        if (loginFile !== null) {
          const pointerName = provider.id === "codex" ? "CODEX_HOME" : "GEMINI_CLI_HOME";
          const pointer = options.subscriptionHomes?.[provider.id] ?? selectedEntries.find(entry => entry.name === pointerName)?.value;
          const livePath = pointer ? `${pointer}/${provider.id === "gemini" ? ".gemini/" : ""}${loginFile}` : null;
          let source = `${sourceDir}/${loginFile}`;
          let login = livePath ? await readCredentialInput(livePath) : null;
          if (login !== null) source = livePath!;
          else login = await readCredentialInput(source);
          if (login !== null) {
            const provisioned = provisionSubscriptionLogin(provider.id, login);
            provisionedLogin = true;
            await writePrivateFile(`${stagedSub}/${loginFile}`, provisioned);
            const home = options.stateHomes?.[provider.id];
            if (home) {
              launchEntries.push({ name: pointerName, value: home });
              subscriptions.push({
                provider: provider.id,
                source,
                staged: `${subdir}/${loginFile}`,
                runtime: `state/${provider.id}/${provider.id === "gemini" ? ".gemini/" : ""}${loginFile}`,
              });
            }
          }
        }
      }
      if (secrets.length === 0 && !provisionedLogin) {
        throw new Error(`Cannot launch: ${provider.id} has no provisioned selected credential or subscription login (Issue #5973).`);
      }
      if (selectedPath !== null || launchEntries.length > 0) {
        const base = selectedPath?.split(/[\\/]/).pop() ?? provider.credentials.file;
        await writePrivateFile(`${stagedSub}/${base}`, launchEntries.map(entry => `${entry.name}=${entry.value}\n`).join(""));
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
    if (subscriptions.length > 0) {
      await writePrivateFile(`${containerDir}/.subscriptions.json`, JSON.stringify(subscriptions));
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
 * The record as persisted: the reset already clamped, and when the host
 * accepted it, so the seven-day bound is fixed at acceptance rather than
 * sliding with each read (Issue #5973).
 */
interface PersistedHostSpentCredential extends HostSpentCredential {
  /** When the host accepted the marker, in epoch milliseconds. */
  recordedEpochMs: number;
}

/** The longest a spent window can run: Claude's seven-day usage window. */
const HOST_SPENT_MAX_RESET_MS = 7 * 24 * 3_600_000;

/** How many spent entries the host keeps; the newest win beyond this. */
const HOST_SPENT_MAX_ENTRIES = 16;

/** The persisted shape: a versioned list of accepted records. */
interface PersistedHostSpentList {
  version: 2;
  entries: PersistedHostSpentCredential[];
}

const spentWarning = (path: string, what: string): void =>
  console.error(
    `host-spent-credential: ${path} ${what}, selecting on the budget probe ` +
      `alone (Issue #5973)`,
  );

function asPersistedEntry(
  value: unknown,
): PersistedHostSpentCredential | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Partial<PersistedHostSpentCredential>;
  if (
    typeof entry.label !== "string" ||
    !POOL_LABEL_PATTERN.test(entry.label) ||
    typeof entry.resetEpochMs !== "number" ||
    !Number.isFinite(entry.resetEpochMs) ||
    typeof entry.recordedEpochMs !== "number" ||
    !Number.isFinite(entry.recordedEpochMs)
  ) {
    return null;
  }
  return {
    label: entry.label,
    resetEpochMs: entry.resetEpochMs,
    recordedEpochMs: entry.recordedEpochMs,
  };
}

/** The persisted-record expiry: its reset, or seven days after acceptance. */
function expiryOf(entry: PersistedHostSpentCredential): number {
  return Math.min(
    entry.resetEpochMs,
    entry.recordedEpochMs + HOST_SPENT_MAX_RESET_MS,
  );
}

/**
 * Read the persisted entries, in the new list shape or the previous
 * release's single record (an existing host file must still be honoured).
 * Warns once per problem; never throws.
 */
async function readPersistedSpent(
  stageRoot: string,
): Promise<PersistedHostSpentCredential[]> {
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  let text: string | null;
  try {
    text = await readCredentialInput(path);
  } catch (error) {
    console.error(
      `host-spent-credential: ${path} unreadable or over the ` +
        `${MAX_CREDENTIAL_INPUT_BYTES}-byte cap, selecting on the budget ` +
        `probe alone: ${
          error instanceof Error ? error.name : "unknown error"
        } (Issue #5973)`,
    );
    return [];
  }
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.error(
      `host-spent-credential: ${path} is not valid JSON, selecting on the ` +
        `budget probe alone: ${
          error instanceof Error ? error.name : "unknown error"
        } (Issue #5973)`,
    );
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    spentWarning(path, "is not a valid spent record");
    return [];
  }
  const list = parsed as Partial<PersistedHostSpentList>;
  if (list.version === 2 || "entries" in list) {
    if (list.version !== 2 || !Array.isArray(list.entries)) {
      spentWarning(path, "is not a valid spent list");
      return [];
    }
    const entries: PersistedHostSpentCredential[] = [];
    for (const raw of list.entries) {
      const entry = asPersistedEntry(raw);
      if (entry === null) {
        console.error(
          `host-spent-credential: ${path} holds an invalid spent entry, ` +
            `skipping it (Issue #5973)`,
        );
        continue;
      }
      entries.push(entry);
    }
    return entries;
  }
  const single = asPersistedEntry(parsed);
  if (single === null) {
    spentWarning(path, "is not a valid spent record");
    return [];
  }
  return [single];
}

/**
 * Record on the host the pool label a run ended on as spent (Issue #5973):
 * the run's usage-limit signal lives in the work volume, which the host
 * cannot read, so the host launcher's restart-backoff writes this from the
 * quota-pause marker and the next launch plan reads it before selecting.
 *
 * The host keeps a list, so several spent labels are all remembered: expired
 * entries are dropped, a re-recorded label replaces its entry, and the list is
 * capped at 16, keeping the newest.
 *
 * The marker is container-writable, so its reset is clamped here, at
 * acceptance, to seven days past `nowMs`, and that fixed expiry is what is
 * persisted with the acceptance time: no later read can extend it.
 */
export async function recordHostSpentCredential(
  stageRoot: string,
  spent: HostSpentCredential,
  nowMs: number = Date.now(),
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
  const kept = (await readPersistedSpent(stageRoot)).filter((entry) =>
    entry.label !== spent.label && expiryOf(entry) > nowMs
  );
  kept.push({
    label: spent.label,
    resetEpochMs: Math.min(spent.resetEpochMs, nowMs + HOST_SPENT_MAX_RESET_MS),
    recordedEpochMs: nowMs,
  });
  const list: PersistedHostSpentList = {
    version: 2,
    entries: kept.slice(-HOST_SPENT_MAX_ENTRIES),
  };
  await Deno.writeTextFile(path, JSON.stringify(list));
  if (Deno.build.os !== "windows") await Deno.chmod(path, 0o600);
}

/**
 * The spent pool labels the host recorded, while their windows are still
 * closed (Issue #5973). An absent file, or only expired records, answers []
 * silently; an unreadable file or a malformed list writes one warning line to
 * stderr (path and error kind only, never contents) and answers []; one
 * invalid entry inside a valid list is warned about and skipped alone.
 * Selection then runs on the budget probe alone, as before. Each record
 * expires at its reset or seven days after the host accepted it, whichever
 * is sooner, so a forged or overlong reset cannot exclude a label beyond that
 * bound however often it is read. The read is capped at
 * {@link MAX_CREDENTIAL_INPUT_BYTES}. The previous release's single-record
 * file is read as a list of one.
 */
export async function readHostSpentCredentials(
  stageRoot: string,
  nowMs: number,
): Promise<HostSpentCredential[]> {
  const out: HostSpentCredential[] = [];
  for (const entry of await readPersistedSpent(stageRoot)) {
    const expiresAt = expiryOf(entry);
    if (expiresAt <= nowMs) continue;
    out.push({ label: entry.label, resetEpochMs: expiresAt });
  }
  return out;
}
