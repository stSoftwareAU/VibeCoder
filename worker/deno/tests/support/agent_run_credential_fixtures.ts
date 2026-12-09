/**
 * Shared fixtures for the agent run credential suites (Issue #5879).
 *
 * `agent_run_credential_5879_test.ts` and `agent_run_credential_spawn_5879_test.ts`
 * both need a scratch directory, a throwaway App key, a stubbed `fetch` and a
 * JSON response. They were copied between the two files until the second suite
 * arrived; they live here now so neither copy can drift. Each suite keeps its
 * own fake GitHub, because the two fakes answer different installations.
 *
 * Uses Australian English throughout (behaviour, authorisation, etc.).
 */

import type { FetchFn } from "../../lib/github_app_auth.ts";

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
