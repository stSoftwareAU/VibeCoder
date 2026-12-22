/** Selected-provider material and private invocation state (Issue #5973). */
import { posix } from "node:path";
import {
  type AgentProviderDescriptor,
  agentProviderIds,
  resolveAgentProvider,
} from "./agent_provider.ts";
import { type EnvLookup } from "./env_lookup.ts";
import { resolveAgentStateDir } from "./agent_state_dir.ts";
import { resolveCredentialDir } from "./credential_preflight.ts";
import {
  provisionSubscriptionLogin,
  readCredentialInput,
} from "./provider_credential_stage.ts";
import { canonicalLaunchPath } from "./provider_launch_mounts.ts";
import {
  type AgentCredentialRootMask,
  agentCredentialRootMask,
} from "./agent_credential_mask.ts";
import { copyDirectory } from "./session_manager.ts";
import { withFileLock } from "./file_lock.ts";
import { atomicWrite } from "./file_utils.ts";
import { isPersistableSessionId } from "./session_resume.ts";

const contains = (parent: string, child: string) =>
  parent === child || child.startsWith(`${parent}/`);

function providerStateHome(id: string, home: string): string {
  return id === "gemini" ? `${home}/.gemini` : home;
}

function providerLoginFile(id: string): string {
  return id === "codex"
    ? "auth.json"
    : id === "gemini"
    ? "oauth_creds.json"
    : ".credentials.json";
}

function providerHomes(
  env: Record<string, string | undefined>,
): Array<readonly [string, string | undefined]> {
  return [["claude", env.CLAUDE_CONFIG_DIR], ["codex", env.CODEX_HOME], [
    "gemini",
    env.GEMINI_CLI_HOME,
  ]];
}

const SESSION_INDEX_DIR = "sessions-v1";
const PRIVATE_STATE_NAME = /^(?:invocation|session)-[A-Za-z0-9_-]+$/;

/** How long an unused session snapshot stays resumable. */
export const PROVIDER_SESSION_MAX_AGE_DAYS = 7;

/** The private state directory a session index names, or null when invalid. */
function parseSessionIndex(text: string): string | null {
  try {
    const saved: unknown = JSON.parse(text);
    return typeof saved === "string" && PRIVATE_STATE_NAME.test(saved)
      ? saved
      : null;
  } catch {
    return null;
  }
}

async function namesIn(dir: string): Promise<string[]> {
  try {
    return (await Array.fromAsync(Deno.readDir(dir))).map((entry) =>
      entry.name
    );
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

/**
 * Remove private state no later run can use: session indexes unused for
 * {@link PROVIDER_SESSION_MAX_AGE_DAYS}, then every invocation or snapshot
 * directory no remaining index names, such as the login material of an
 * invocation that was killed before its own cleanup.
 *
 * Only for container start, before any agent is spawned: one worker owns the
 * state volume, so every invocation directory then belongs to a dead run.
 */
export async function sweepProviderInvocationState(
  workDir: string,
  nowMs: number = Date.now(),
): Promise<string> {
  const root = resolveAgentStateDir(workDir);
  if (!root) return "no provider state directory";
  const kept = new Set<string>();
  let removed = 0;
  for (const name of await namesIn(`${root}/${SESSION_INDEX_DIR}`)) {
    const path = `${root}/${SESSION_INDEX_DIR}/${name}`;
    const info = await Deno.lstat(path);
    const text = info.isFile ? await readCredentialInput(path) : null;
    const saved = text === null ? null : parseSessionIndex(text);
    const ageMs = nowMs - (info.mtime?.getTime() ?? nowMs);
    if (
      saved !== null && ageMs <= PROVIDER_SESSION_MAX_AGE_DAYS * 86_400_000
    ) {
      kept.add(saved);
      continue;
    }
    // Recursive removal does not follow symlinks.
    await Deno.remove(path, { recursive: true });
    removed++;
  }
  for (const name of await namesIn(root)) {
    if (!PRIVATE_STATE_NAME.test(name) || kept.has(name)) continue;
    await Deno.remove(`${root}/${name}`, { recursive: true });
    removed++;
  }
  return `removed ${removed} unused provider state entries, kept ${kept.size} resumable session(s)`;
}

/**
 * The saved session snapshots' CLI homes, for the trusted worker's own
 * transcript reads. An agent never receives this list.
 */
export async function savedSessionHomes(workDir: string): Promise<string[]> {
  const root = resolveAgentStateDir(workDir);
  if (!root) return [];
  return (await namesIn(root)).filter((name) =>
    name.startsWith("session-") && PRIVATE_STATE_NAME.test(name)
  ).map((name) => `${root}/${name}/config`);
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(bytes),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

/** The worker owns cleanup; the child sees only this invocation's directory. */
export interface ProviderInvocation {
  masks: string[];
  rootMask: AgentCredentialRootMask;
  /** Publish the recovery pointer immediately before the verified launch. */
  started(): Promise<void>;
  /** Save supported session data, persist a subscription refresh, then remove temporary material. */
  finish(sessionId?: string): Promise<void>;
}

/**
 * Prepare before probing the namespace. This does not establish enforcement:
 * callers must verify and apply these masks, and refuse when that fails.
 * Mutates only the already filtered child environment, never process state.
 */
export async function prepareProviderInvocation(input: {
  provider: AgentProviderDescriptor;
  childEnv: Record<string, string>;
  env: EnvLookup;
  workDir: string;
  cwd: string;
  sessionId?: string;
}): Promise<ProviderInvocation> {
  const { provider, childEnv, env } = input;
  const stateRoot = resolveAgentStateDir(input.workDir);
  if (!posix.isAbsolute(stateRoot) || !env("HOME")) {
    throw new Error(
      "provider isolation requires an absolute state root and HOME",
    );
  }
  await Deno.mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const root = await canonicalLaunchPath(stateRoot);
  const own = await Deno.makeTempDir({ dir: root, prefix: "invocation-" });
  const config = `${own}/config`;
  let login: { source: string; own: string; original: string } | undefined;
  let finished = false;
  let started = false;
  try {
    await Deno.mkdir(config, { mode: 0o700 });
    const credentials = provider.credentials.envVars.map((name) =>
      childEnv[name]
    ).filter((value) => value?.trim());
    if (new Set(credentials).size > 1) {
      throw new Error("selected provider has ambiguous credentials");
    }
    const stateVariable = provider.id === "codex"
      ? "CODEX_HOME"
      : provider.id === "gemini"
      ? "GEMINI_CLI_HOME"
      : "CLAUDE_CONFIG_DIR";
    const selectedHome = childEnv[stateVariable];
    if (selectedHome && !posix.isAbsolute(selectedHome)) {
      throw new Error("provider state path is not absolute");
    }
    const subscription =
      (provider.id === "codex" || provider.id === "gemini") && selectedHome;
    if (subscription) {
      const source = await canonicalLaunchPath(
        `${providerStateHome(provider.id, selectedHome)}/${
          providerLoginFile(provider.id)
        }`,
      );
      const original = await readCredentialInput(source);
      if (original === null) {
        throw new Error("selected subscription login is missing");
      }
      const ownLogin = `${providerStateHome(provider.id, config)}/${
        providerLoginFile(provider.id)
      }`;
      await Deno.mkdir(posix.dirname(ownLogin), {
        recursive: true,
        mode: 0o700,
      });
      await Deno.writeTextFile(
        ownLogin,
        provisionSubscriptionLogin(provider.id, original),
        { mode: 0o600, createNew: true },
      );
      login = { source, own: ownLogin, original };
    }
    // The account identity is never written into the index's filename or logs.
    const subscriptionAuthority = (text: string): string => {
      const record = JSON.parse(provisionSubscriptionLogin(provider.id, text));
      return provider.id === "codex"
        ? record.tokens.account_id ?? record.tokens.refresh_token
        : record.refresh_token;
    };
    let authority = subscription
      ? `${await canonicalLaunchPath(selectedHome!)}:${
        subscriptionAuthority(login!.original)
      }`
      : provider.credentials.envVars.map((name) => childEnv[name] ?? "").join(
        "\0",
      );
    const persistRefresh = async (text: string) => {
      if (!login) return;
      const projected = provisionSubscriptionLogin(provider.id, text);
      if (
        projected === provisionSubscriptionLogin(provider.id, login.original)
      ) return;
      if (provider.id === "codex") {
        const originalAccount =
          JSON.parse(provisionSubscriptionLogin(provider.id, login.original))
            .tokens.account_id;
        if (JSON.parse(projected).tokens.account_id !== originalAccount) {
          throw new Error("subscription refresh changed the selected account");
        }
      }
      await withFileLock(`${login.source}.refresh.lock`, async () => {
        if (await readCredentialInput(login!.source) !== login!.original) {
          return;
        }
        const written = await atomicWrite({
          targetFile: login!.source,
          content: projected,
        });
        if (!written.ok) throw written.error;
        login!.original = projected;
        authority = `${await canonicalLaunchPath(selectedHome!)}:${
          subscriptionAuthority(projected)
        }`;
      });
    };
    const sessionKey = async (id: string) =>
      `${root}/${SESSION_INDEX_DIR}/${await digest(
        `${provider.id}\0${await canonicalLaunchPath(
          input.cwd,
        )}\0${authority}\0${id}`,
      )}.json`;
    const selectedSession =
      input.sessionId && isPersistableSessionId(input.sessionId, provider.id)
        ? input.sessionId
        : undefined;
    const copyState = async (from: string, to: string) => {
      await Deno.mkdir(to, { recursive: true, mode: 0o700 });
      if (provider.id !== "gemini") {
        await copyDirectory(from, to);
        // Codex keeps rollouts here. Claude's CLI keeps records keyed by PID,
        // which name unrelated processes in a later run (Issue #4245).
        if (provider.id !== "codex") {
          try {
            await Deno.remove(`${to}/sessions`, { recursive: true });
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        return;
      }
      const chats = `${from}/.gemini/tmp`;
      if (await canonicalLaunchPath(chats) !== chats) {
        throw new Error("session state aliases another path");
      }
      try {
        await copyDirectory(chats, `${to}/.gemini/tmp`, "sessions");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    };
    let previousSnapshot: string | undefined;
    if (selectedSession) {
      const index = await readCredentialInput(
        await sessionKey(selectedSession),
      );
      if (index !== null) {
        const saved = parseSessionIndex(index);
        if (saved === null) throw new Error("invalid isolated session index");
        if (saved.startsWith("session-")) previousSnapshot = saved;
        const previous = `${root}/${saved}/config`;
        const actual = await canonicalLaunchPath(previous);
        if (actual !== previous) {
          throw new Error("isolated session state aliases another path");
        }
        if (login && saved.startsWith("invocation-")) {
          const previousLogin = `${providerStateHome(provider.id, previous)}/${
            providerLoginFile(provider.id)
          }`;
          if (await canonicalLaunchPath(previousLogin) !== previousLogin) {
            throw new Error("subscription state aliases another path");
          }
          const recovered = await readCredentialInput(previousLogin);
          if (recovered !== null) {
            await persistRefresh(recovered);
            await Deno.writeTextFile(
              login.own,
              provisionSubscriptionLogin(provider.id, login.original),
              { mode: 0o600 },
            );
          }
        }
        try {
          await copyState(previous, config);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
          // A missing transcript cannot grant access to another session.
        }
      }
    }
    const rootMask = agentCredentialRootMask({
      root,
      ownDir: own,
      keep: [input.cwd],
    });
    if (!rootMask) throw new Error("state isolation would hide the checkout");
    const homes: Array<readonly [string, string | undefined]> = [
      ["claude", `${env("HOME")}/.claude`],
      ["codex", `${env("HOME")}/.codex`],
      ["gemini", env("HOME")],
      ...providerHomes({
        CLAUDE_CONFIG_DIR: env("CLAUDE_CONFIG_DIR"),
        CODEX_HOME: env("CODEX_HOME"),
        GEMINI_CLI_HOME: env("GEMINI_CLI_HOME"),
      }),
      [provider.id, selectedHome],
      ...agentProviderIds().flatMap((id) =>
        providerHomes(
          resolveAgentProvider(id).buildChildEnv({
            HOME: env("HOME")!,
            WORK_DIR: input.workDir,
            VIBE_IMAGE_AGENT_PROVIDERS: "isolation",
          }),
        )
      ),
    ];
    const candidates = [
      resolveCredentialDir(env),
      `${env("HOME")}/.claude.json`,
    ];
    for (const [id, home] of homes) {
      if (!home) continue;
      if (!posix.isAbsolute(home)) {
        throw new Error("provider state path is not absolute");
      }
      const state = await canonicalLaunchPath(providerStateHome(id, home));
      const credential = await canonicalLaunchPath(
        `${state}/${providerLoginFile(id)}`,
      );
      try {
        const info = await Deno.lstat(credential);
        if (info.isFile && info.nlink !== null && info.nlink > 1) {
          throw new Error("provider login has multiple links");
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      candidates.push(state, credential);
    }
    const masks: string[] = [];
    const cwd = await canonicalLaunchPath(input.cwd);
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (!posix.isAbsolute(candidate)) {
        throw new Error("provider state path is not absolute");
      }
      const path = await canonicalLaunchPath(candidate);
      if (contains(path, cwd) || contains(path, own)) {
        throw new Error(
          "provider isolation would hide the checkout or invocation state",
        );
      }
      if (
        !contains(root, path) && !masks.some((mask) => contains(mask, path))
      ) {
        masks.push(path);
      }
    }
    // Provider selection belongs to the worker. No alternate CLI home is passed.
    for (
      const name of [
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
        "GEMINI_CLI_HOME",
        "VIBE_CREDENTIAL_DIR",
      ]
    ) delete childEnv[name];
    childEnv[stateVariable] = config;
    if (provider.id === "gemini" && subscription) {
      childEnv.GOOGLE_GENAI_USE_GCA = "true";
    }
    const saveIndex = async (id: string, directory = own) => {
      const target = await sessionKey(id);
      await Deno.mkdir(posix.dirname(target), { recursive: true, mode: 0o700 });
      const written = await atomicWrite({
        targetFile: target,
        content: JSON.stringify(posix.basename(directory)),
      });
      if (!written.ok) throw written.error;
    };
    const saveSnapshot = async (id: string) => {
      const saved = await Deno.makeTempDir({ dir: root, prefix: "session-" });
      try {
        await copyState(config, `${saved}/config`);
        await saveIndex(id, saved);
      } catch (error) {
        await Deno.remove(saved, { recursive: true });
        throw error;
      }
      // The new snapshot holds everything the resumed one did.
      if (previousSnapshot && id === selectedSession) {
        try {
          await Deno.remove(`${root}/${previousSnapshot}`, {
            recursive: true,
          });
        } catch (error) {
          // A concurrent resume of the same session already replaced it.
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
    };
    return {
      masks,
      rootMask,
      async started() {
        started = true;
        if (selectedSession) await saveIndex(selectedSession);
      },
      async finish(sessionId) {
        if (finished) return;
        finished = true;
        const failures: unknown[] = [];
        try {
          if (started) {
            if (await canonicalLaunchPath(config) !== config) {
              throw new Error("invocation state aliases another path");
            }
            if (login) {
              if (await canonicalLaunchPath(login.own) !== login.own) {
                throw new Error("subscription state aliases another path");
              }
              const refreshed = await readCredentialInput(login.own);
              if (refreshed !== null) await persistRefresh(refreshed);
            }
            // Trusted budget readers still consume the selected account's rollouts.
            if (selectedHome && subscription) {
              await copyState(config, selectedHome);
            }
          }
        } catch (error) {
          failures.push(error);
        }
        try {
          const id = sessionId && isPersistableSessionId(sessionId, provider.id)
            ? sessionId
            : selectedSession;
          if (started && id && await canonicalLaunchPath(config) === config) {
            await saveSnapshot(id);
          }
        } catch (error) {
          failures.push(error);
        }
        try {
          // Recursive removal does not follow child-written symlinks.
          await Deno.remove(own, { recursive: true });
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            failures.map((error) =>
              error instanceof Error ? error.message : String(error)
            ).join("; "),
          );
        }
      },
    };
  } catch (error) {
    await Deno.remove(own, { recursive: true });
    throw error;
  }
}
