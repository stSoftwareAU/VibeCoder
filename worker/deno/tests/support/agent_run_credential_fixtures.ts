/**
 * Shared fixtures for the agent run credential suites (Issue #5879).
 *
 * `agent_run_credential_5879_test.ts` and `agent_run_credential_spawn_5879_test.ts`
 * both need a scratch directory, a throwaway App key, a stubbed `fetch` and a
 * JSON response. They were copied between the two files until the second suite
 * arrived; they live here now so neither copy can drift. The fake clock, fake
 * GitHub and settle helper are shared by the run credential suites, and
 * `gh_guard_shim_test.ts` uses the fake clock and settle helper too.
 *
 * Uses Australian English throughout (behaviour, authorisation, etc.).
 */

import type { FetchFn } from "../../lib/github_app_auth.ts";
import type { RunCredentialClock } from "../../lib/agent_run_credential.ts";

/**
 * Run `body` in a fresh temp directory, removed afterwards.
 *
 * `prefix` names the directory, so a suite's leftovers are easy to tell apart.
 */
export async function withTempDir<T>(
  body: (dir: string) => Promise<T>,
  prefix = "agent-run-cred-test-",
): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix });
  try {
    return await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
}

/** A throwaway PKCS#8 RSA key, generated once per test process. */
let pemPromise: Promise<string> | undefined;

export function throwawayAppKeyPem(): Promise<string> {
  pemPromise ??= (async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    ) as CryptoKeyPair;
    const der = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    );
    let binary = "";
    for (const byte of der) binary += String.fromCharCode(byte);
    const lines = btoa(binary).match(/.{1,64}/g) ?? [];
    return [
      "-----BEGIN PRIVATE KEY-----",
      ...lines,
      "-----END PRIVATE KEY-----",
      "",
    ].join("\n");
  })();
  return pemPromise;
}

/** Write the throwaway key into `dir` and return its path. */
export async function keyFile(dir: string): Promise<string> {
  const path = `${dir}/app-key.pem`;
  await Deno.writeTextFile(path, await throwawayAppKeyPem(), { mode: 0o600 });
  return path;
}

/** Run `body` with `globalThis.fetch` replaced, restoring it afterwards. */
export async function withStubbedFetch<T>(
  fake: FetchFn,
  body: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fake as typeof globalThis.fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

/** A JSON response with the given status. */
export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Whether a path exists, without throwing on absence. */
export async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/** One minute in milliseconds. */
export const MINUTE = 60_000;
/** One hour in milliseconds. */
export const HOUR = 60 * MINUTE;
/** The App identifier the synthetic provisioning uses. */
export const APP_ID = "42";
/** The installation the synthetic provisioning uses. */
export const INSTALLATION_ID = "7";
/** The account that owns the synthetic repositories. */
export const OWNER = "acme";
const API = "https://api.github.com";

/**
 * A stable positive integer standing in for a synthetic repository's immutable
 * ID (Issue #5879), so every mint that reaches `fullName` reports the same ID.
 */
export function repositoryIdFor(fullName: string): number {
  let hash = 0;
  for (const ch of fullName) {
    hash = (hash * 31 + ch.charCodeAt(0)) % 2_000_000_011;
  }
  return hash + 1;
}

export const INSTALLATION_URL = `${API}/app/installations/${INSTALLATION_ID}`;
export const TOKENS_URL = `${INSTALLATION_URL}/access_tokens`;
export const REVOKE_URL = `${API}/installation/token`;

/** The permissions an issue run's token should carry for this installation. */
export const CAPPED_PERMISSIONS: Record<string, string> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  workflows: "write",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
};

/** What the installation itself holds: the capped set plus administration. */
export const INSTALLATION_PERMISSIONS: Record<string, string> = {
  ...CAPPED_PERMISSIONS,
  administration: "write",
};

/**
 * The permissions an issue run's read token should carry for this
 * installation (owner direction, 10 December 2026): read-only, no write.
 */
export const READ_PERMISSIONS: Record<string, string> = {
  contents: "read",
  metadata: "read",
  issues: "read",
};

/** A manual clock: timers fire only when the test advances time. */
export class FakeClock implements RunCredentialClock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, { due: number; fn: () => void }>();

  constructor(start: number) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimer(fn: () => void, ms: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, { due: this.#now + ms, fn });
    return id;
  }

  clearTimer(id: number): void {
    this.#timers.delete(id);
  }

  /** Delays, in ms from now, of every pending timer. */
  pendingDelays(): number[] {
    return [...this.#timers.values()].map((t) => t.due - this.#now);
  }

  pendingCount(): number {
    return this.#timers.size;
  }

  /** Fire every timer due within `ms`, in due order, then land on the target. */
  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      let next: [number, { due: number; fn: () => void }] | undefined;
      for (const entry of this.#timers) {
        if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) {
          next = entry;
        }
      }
      if (next === undefined) break;
      this.#timers.delete(next[0]);
      this.#now = next[1].due;
      next[1].fn();
    }
    this.#now = target;
  }
}

/** Yield once to the event loop so pending file I/O can complete. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// Real file writes and RSA JWT signing take wall time; under the quality gate's
// parallel pass 2,000 yields ran out before a rotation landed. Still a bounded
// loop, never a wall-clock wait.
const SETTLE_LIMIT = 20_000;

/** Yield until `condition` holds; a bounded loop, never a wall-clock wait. */
export async function settle(
  condition: () => boolean | Promise<boolean>,
  description: string,
): Promise<void> {
  for (let i = 0; i < SETTLE_LIMIT; i++) {
    if (await condition()) return;
    await yieldToEventLoop();
  }
  throw new Error(`condition never reached: ${description}`);
}

/** The file's text, or undefined when it does not exist. */
export async function readOrUndefined(
  path: string,
): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return undefined;
    throw err;
  }
}

/** The rejection an awaited promise produced, or a failure if it resolved. */
export async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected the promise to reject, but it resolved");
}

export function bearerOf(authorization: string | undefined): string {
  return (authorization ?? "").replace(/^Bearer /, "");
}

export interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

/**
 * A GitHub stand-in. It grants what was asked, as GitHub does, with two
 * switches that make it hand back a wider token than the request.
 */
export class FakeGitHub {
  readonly requests: RecordedRequest[] = [];
  /** Tokens minted, in issue order. */
  readonly minted: string[] = [];
  /** Tokens revoked, in revocation order. */
  readonly revoked: string[] = [];
  /** What the installation holds, as `GET /app/installations/:id` reports it. */
  installationPermissions: Record<string, string> = {
    ...INSTALLATION_PERMISSIONS,
  };
  /** Add `acme/other` to every narrowed token's repositories. */
  extraRepository = false;
  /**
   * Narrow an installation-wide (no `repositories`) mint to `acme/other`, as
   * a GitHub that misread the request would.
   */
  narrowReadToken = false;
  /** Add `administration: write` to every token's permissions. */
  grantAdministration = false;
  /** Answer the next `remaining` token requests with `status`. */
  failingPosts: { status: number; remaining: number } | undefined;

  readonly #now: () => number;
  #counter = 0;

  constructor(now: () => number) {
    this.#now = now;
  }

  readonly fetch: FetchFn = (input, init) => this.#handle(input, init);

  async #handle(input: string | URL, init?: RequestInit): Promise<Response> {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const authorization = new Headers(init?.headers).get("Authorization") ??
      undefined;
    const body: unknown = typeof init?.body === "string"
      ? JSON.parse(init.body)
      : undefined;
    this.requests.push({ method, url, authorization, body });

    if (method === "DELETE" && url === REVOKE_URL) {
      this.revoked.push(bearerOf(authorization));
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url === INSTALLATION_URL) {
      return json(200, {
        id: Number(INSTALLATION_ID),
        permissions: this.installationPermissions,
      });
    }
    if (method === "POST" && url === TOKENS_URL) {
      if (this.failingPosts !== undefined && this.failingPosts.remaining > 0) {
        this.failingPosts.remaining -= 1;
        return json(this.failingPosts.status, { message: "Injected failure" });
      }
      const requested = (body ?? {}) as {
        repositories?: string[];
        permissions?: Record<string, string>;
      };
      this.#counter += 1;
      const token = `ghs_test_${this.#counter}`;
      this.minted.push(token);
      const granted: Record<string, string> = {
        ...(requested.permissions ?? this.installationPermissions),
      };
      if (this.grantAdministration) granted.administration = "write";
      // GitHub reports each reached repository as an object carrying full_name.
      const narrowed = requested.repositories;
      let fullNames = (narrowed ?? []).map((name) => `${OWNER}/${name}`);
      if (this.extraRepository && narrowed !== undefined) {
        fullNames = [...fullNames, `${OWNER}/other`];
      }
      if (this.narrowReadToken && narrowed === undefined) {
        fullNames = [`${OWNER}/other`];
      }
      const answer: Record<string, unknown> = {
        token,
        expires_at: new Date(this.#now() + HOUR).toISOString(),
        permissions: granted,
      };
      // An installation-wide mint reports no repository list at all; only a
      // narrowed mint carries `repositories`, exactly as GitHub answers it.
      if (narrowed !== undefined || this.narrowReadToken) {
        answer.repositories = fullNames.map((full_name) => ({
          id: repositoryIdFor(full_name),
          full_name,
        }));
      }
      return json(201, answer);
    }
    return json(404, { message: "Not Found" });
  }
}
