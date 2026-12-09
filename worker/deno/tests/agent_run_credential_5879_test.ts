/**
 * Tests for agent_run_credential.ts, the per-run GitHub credential (Issue #5879).
 *
 * Time is a fake clock that the test fires by hand. GitHub is a fake fetch that
 * answers the installation, token and revocation endpoints with synthetic
 * `ghs_test_*` tokens. The App private key is generated per process, so no real
 * credential is involved. The only yield to the event loop is to let file I/O
 * finish (`settle`); no test waits on the wall clock.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  AGENT_GH_TOKEN_FILE_ENV,
  AGENT_GH_TOKEN_FILE_NAME,
  AGENT_ISSUE_ROLE_PERMISSIONS,
  capRolePermissions,
  type MintedRunToken,
  productionRunTokenMinter,
  provisionAgentGhCredential,
  revokeInstallationToken,
  type RunCredentialClock,
  startRunCredential,
  verifyRunToken,
} from "../lib/agent_run_credential.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";

const OWNER = "acme";
const REPO = "acme/widgets";
const OTHER_REPO = "acme/gadgets";
const APP_ID = "42";
const INSTALLATION_ID = "7";
const API = "https://api.github.com";
const INSTALLATION_URL = `${API}/app/installations/${INSTALLATION_ID}`;
const TOKENS_URL = `${INSTALLATION_URL}/access_tokens`;
const REVOKE_URL = `${API}/installation/token`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);

/** The permissions an issue run's token should carry for this installation. */
const CAPPED_PERMISSIONS: Record<string, string> = {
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
const INSTALLATION_PERMISSIONS: Record<string, string> = {
  ...CAPPED_PERMISSIONS,
  administration: "write",
};

// =============================================================================
// Helpers
// =============================================================================

/** A manual clock: timers fire only when the test advances time. */
class FakeClock implements RunCredentialClock {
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
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const SETTLE_LIMIT = 2_000;

/** Yield until `condition` holds; a bounded loop, never a wall-clock wait. */
async function settle(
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
async function readOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return undefined;
    throw err;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/** Run `body` in a fresh temp directory, removed afterwards. */
async function withTempDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix: "agent-run-cred-test-" });
  try {
    return await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
}

/** A throwaway PKCS#8 RSA key, generated once per test process. */
let pemPromise: Promise<string> | undefined;

function throwawayAppKeyPem(): Promise<string> {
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
async function keyFile(dir: string): Promise<string> {
  const path = `${dir}/app-key.pem`;
  await Deno.writeTextFile(path, await throwawayAppKeyPem(), { mode: 0o600 });
  return path;
}

/** The rejection an awaited promise produced, or a failure if it resolved. */
async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected the promise to reject, but it resolved");
}

/** Run `body` with `globalThis.fetch` replaced, restoring it afterwards. */
async function withStubbedFetch<T>(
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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bearerOf(authorization: string | undefined): string {
  return (authorization ?? "").replace(/^Bearer /, "");
}

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

/**
 * A GitHub stand-in. It grants what was asked, as GitHub does, with two
 * switches that make it hand back a wider token than the request.
 */
class FakeGitHub {
  readonly requests: RecordedRequest[] = [];
  /** Tokens minted, in issue order. */
  readonly minted: string[] = [];
  /** Tokens revoked, in revocation order. */
  readonly revoked: string[] = [];
  /** What the installation holds, as `GET /app/installations/:id` reports it. */
  installationPermissions: Record<string, string> = {
    ...INSTALLATION_PERMISSIONS,
  };
  /** Add `acme/other` to every token's repositories. */
  extraRepository = false;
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
      const fullNames = (requested.repositories ?? []).map((name) =>
        `${OWNER}/${name}`
      );
      if (this.extraRepository) fullNames.push(`${OWNER}/other`);
      const repositories = fullNames.map((full_name) => ({ full_name }));
      return json(201, {
        token,
        expires_at: new Date(this.#now() + HOUR).toISOString(),
        permissions: granted,
        repositories,
      });
    }
    return json(404, { message: "Not Found" });
  }
}

// =============================================================================
// Rotation, refresh and failure
// =============================================================================

Deno.test("one uninterrupted credential rotates the token across two expirations, same repository and role", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);

    const cred = await startRunCredential({ dir: credDir, repository: REPO }, {
      mint: productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository: REPO,
        fetchFn: gh.fetch,
      }),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");

    // Token 1 expires at T+60; the refresh is due 15 minutes earlier, at T+45.
    clock.advance(45 * MINUTE);
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === "ghs_test_2\n",
      "file holds ghs_test_2",
    );

    // Token 2 expires at T+105; the refresh is due at T+90.
    clock.advance(45 * MINUTE);
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n",
      "file holds ghs_test_3",
    );

    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2", "ghs_test_3"]);
    const posts = gh.requests.filter((r) => r.method === "POST");
    assertEquals(posts.length, 3);
    for (const post of posts) {
      assertEquals(post.body, {
        repositories: ["widgets"],
        permissions: CAPPED_PERMISSIONS,
      });
    }
    assertEquals(warnings, []);

    await cred.stop();
    await cred.stop(); // idempotent: the second stop revokes nothing more
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2", "ghs_test_3"]);
    assertEquals(await readOrUndefined(cred.tokenFile), undefined);
    assertEquals(cred.currentToken(), undefined);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("transient refresh failure is retried after the first delay and then succeeds", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      mint: productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository: REPO,
        fetchFn: gh.fetch,
      }),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });

    gh.failingPosts = { status: 500, remaining: 1 };
    clock.advance(45 * MINUTE);
    await settle(
      () => clock.pendingDelays().includes(30_000),
      "first retry scheduled after 30 seconds",
    );
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");

    clock.advance(30_000);
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === "ghs_test_2\n",
      "file holds ghs_test_2 after the retry",
    );
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
  });
});

Deno.test("permanent refresh failure warns redacted, keeps the old token to its expiry, then removes the file", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      mint: productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository: REPO,
        fetchFn: gh.fetch,
      }),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    const file = cred.tokenFile;

    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(45 * MINUTE);
    // The default schedule is three retries: after 30s, 60s and 120s.
    for (const delay of [30_000, 60_000, 120_000]) {
      await settle(
        () => clock.pendingDelays().includes(delay),
        `retry wait of ${delay}ms`,
      );
      clock.advance(delay);
    }
    await settle(() => warnings.length === 1, "refresh failure warned");

    assert(
      warnings[0]!.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]",
      ),
    );
    assertStringIncludes(warnings[0]!, REPO);
    assertStringIncludes(warnings[0]!, "after 4 attempts");
    assert(!warnings[0]!.includes("ghs_test_"));

    // The still-valid token stays in place until its expiry at T+60.
    assertEquals(await Deno.readTextFile(file), "ghs_test_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    clock.advance(5 * MINUTE);
    assertEquals(await Deno.readTextFile(file), "ghs_test_1\n");

    clock.advance(10 * MINUTE);
    await settle(
      async () => (await readOrUndefined(file)) === undefined,
      "token file removed at expiry",
    );
    assertEquals(cred.currentToken(), undefined);
    assertEquals(gh.minted, ["ghs_test_1"]);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1"]);
  });
});

Deno.test("a wider token is refused at start: it throws, writes no file, and is revoked", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    gh.extraRepository = true;
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);

    const error = await captureError(
      startRunCredential({ dir: credDir, repository: REPO }, {
        mint: productionRunTokenMinter({
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: keyPath,
          repository: REPO,
          fetchFn: gh.fetch,
        }),
        revoke: (token) => revokeInstallationToken(token, gh.fetch),
        clock,
        warn: () => undefined,
      }),
    );
    assertStringIncludes(error.message, "reaches");
    assert(!error.message.includes("ghs_test_"));
    assertEquals(
      await readOrUndefined(`${credDir}/${AGENT_GH_TOKEN_FILE_NAME}`),
      undefined,
    );
    assertEquals(gh.revoked, ["ghs_test_1"]);
  });
});

Deno.test("a wider token at refresh is never written, the old token stays, and the wider one is revoked", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    // No retries, so refresh() is one attempt and resolves without the clock.
    const cred = await startRunCredential({
      dir,
      repository: REPO,
      retryDelaysMs: [],
    }, {
      mint: productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository: REPO,
        fetchFn: gh.fetch,
      }),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });

    gh.grantAdministration = true;
    const refreshed = await cred.refresh();
    assertEquals(refreshed, false);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(gh.revoked, ["ghs_test_2"]);
    assertEquals(warnings.length, 1);
    assert(
      warnings[0]!.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]",
      ),
    );
    assert(!warnings[0]!.includes("ghs_test_"));

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_2", "ghs_test_1"]);
  });
});

Deno.test("concurrent credentials: stopping one revokes only its tokens and leaves the other's file intact", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    await Deno.mkdir(`${dir}/run-a`);
    await Deno.mkdir(`${dir}/run-b`);
    const deps = (repository: string) => ({
      mint: productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository,
        fetchFn: gh.fetch,
      }),
      revoke: (token: string) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: () => undefined,
    });

    const credA = await startRunCredential(
      { dir: `${dir}/run-a`, repository: REPO },
      deps(REPO),
    );
    const credB = await startRunCredential(
      { dir: `${dir}/run-b`, repository: OTHER_REPO },
      deps(OTHER_REPO),
    );
    assertEquals(credA.currentToken(), "ghs_test_1");
    assertEquals(credB.currentToken(), "ghs_test_2");

    await credA.stop();
    assertEquals(gh.revoked, ["ghs_test_1"]);
    assertEquals(await readOrUndefined(credA.tokenFile), undefined);
    assertEquals(await Deno.readTextFile(credB.tokenFile), "ghs_test_2\n");
    assertEquals(clock.pendingCount(), 1); // only B's refresh timer remains

    await credB.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(await readOrUndefined(credB.tokenFile), undefined);
  });
});

// =============================================================================
// Pure helpers: capping and verification
// =============================================================================

Deno.test("capRolePermissions keeps names in both maps at the lower level", () => {
  const capped = capRolePermissions(AGENT_ISSUE_ROLE_PERMISSIONS, {
    contents: "read",
    issues: "admin",
    administration: "write",
  });
  assertEquals(capped, { contents: "read", issues: "write" });
});

Deno.test("capRolePermissions refuses an empty result rather than minting a full-permission token", () => {
  assertThrows(
    () =>
      capRolePermissions(AGENT_ISSUE_ROLE_PERMISSIONS, {
        administration: "write",
      }),
    Error,
    "none of the agent's permissions",
  );
});

Deno.test("verifyRunToken accepts a token scoped to exactly the requested repository, ignoring case, and refuses another", () => {
  const minted: MintedRunToken = {
    token: "ghs_test_ok",
    expiresAt: new Date(START + HOUR),
    permissions: { contents: "read" },
    repositories: ["ACME/Widgets"],
  };
  const verify = (repository: string) =>
    verifyRunToken(minted, {
      repository,
      ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
      nowMs: START,
    });

  // Accepted: the same repository in another letter case is not refused. A
  // refusal here would fail the test, so this line is the acceptance check.
  verify("ACME/WIDGETS");

  // Refused: the same token against a different repository, with the reason.
  assertThrows(
    () => verify("acme/other"),
    Error,
    "The agent token reaches ACME/Widgets, not exactly acme/other; refusing it",
  );
});

Deno.test("a case-variant repository request is written through to the token file", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    await Deno.mkdir(`${dir}/run`);
    const cred = await startRunCredential(
      { dir: `${dir}/run`, repository: "ACME/WIDGETS" },
      {
        mint: productionRunTokenMinter({
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: keyPath,
          repository: "ACME/WIDGETS",
          fetchFn: gh.fetch,
        }),
        revoke: (token: string) => revokeInstallationToken(token, gh.fetch),
        clock,
        warn: () => undefined,
      },
    );

    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    await cred.stop();
  });
});

Deno.test("verifyRunToken refuses an expired token without echoing the token", () => {
  const minted: MintedRunToken = {
    token: "ghs_test_expired",
    expiresAt: new Date(START),
    permissions: { contents: "read" },
    repositories: [REPO],
  };
  const error = (() => {
    try {
      verifyRunToken(minted, {
        repository: REPO,
        ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
        nowMs: START,
      });
    } catch (err) {
      return err as Error;
    }
    throw new Error("expected verifyRunToken to throw");
  })();
  assertStringIncludes(error.message, "already expired");
  assert(!error.message.includes("ghs_test_expired"));
});

Deno.test("verifyRunToken refuses a token with no repositories field", () => {
  const minted: MintedRunToken = {
    token: "ghs_test_unscoped",
    expiresAt: new Date(START + HOUR),
    permissions: { contents: "read" },
  };
  const error = (() => {
    try {
      verifyRunToken(minted, {
        repository: REPO,
        ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
        nowMs: START,
      });
    } catch (err) {
      return err as Error;
    }
    throw new Error("expected verifyRunToken to throw");
  })();
  assertStringIncludes(error.message, "repositories");
  assert(!error.message.includes("ghs_test_unscoped"));
});

Deno.test("verifyRunToken refuses a permission granted above its ceiling level", () => {
  const minted: MintedRunToken = {
    token: "ghs_test_above",
    expiresAt: new Date(START + HOUR),
    permissions: { contents: "admin" },
    repositories: [REPO],
  };
  assertThrows(
    () =>
      verifyRunToken(minted, {
        repository: REPO,
        ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
        nowMs: START,
      }),
    Error,
    "above its ceiling",
  );
});

// =============================================================================
// Minting and revocation over the wire
// =============================================================================

Deno.test("productionRunTokenMinter asks for exactly the repository and the capped permissions", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const gh = new FakeGitHub(() => START);
    const minter = productionRunTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      repository: REPO,
      fetchFn: gh.fetch,
    });

    const minted = await minter();
    assertEquals(minted.token, "ghs_test_1");
    assertEquals(minted.expiresAt.getTime(), START + HOUR);
    assertEquals(minted.permissions, CAPPED_PERMISSIONS);
    assertEquals(minted.repositories, [REPO]);

    const [lookup, mint] = gh.requests;
    assertEquals(lookup?.method, "GET");
    assertEquals(lookup?.url, INSTALLATION_URL);
    assertEquals(mint?.method, "POST");
    assertEquals(mint?.url, TOKENS_URL);
    assertEquals(mint?.body, {
      repositories: ["widgets"],
      permissions: CAPPED_PERMISSIONS,
    });
    // Both calls are signed with an App JWT, not a token.
    assertEquals(bearerOf(lookup?.authorization).split(".").length, 3);
    assertEquals(bearerOf(mint?.authorization).split(".").length, 3);
  });
});

Deno.test("productionRunTokenMinter caps the request to the installation's own permissions", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const gh = new FakeGitHub(() => START);
    gh.installationPermissions = { contents: "read", issues: "write" };
    const minter = productionRunTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      repository: REPO,
      fetchFn: gh.fetch,
    });

    const minted = await minter();
    assertEquals(minted.permissions, { contents: "read", issues: "write" });
    const mint = gh.requests.find((r) => r.method === "POST");
    assertEquals(mint?.body, {
      repositories: ["widgets"],
      permissions: { contents: "read", issues: "write" },
    });
  });
});

Deno.test("revokeInstallationToken resolves on 204 and sends the bearer token to the installation endpoint", async () => {
  const requests: Array<{
    method: string;
    url: string;
    authorization: string | undefined;
    accept: string | null;
    apiVersion: string | null;
  }> = [];
  const fake: FetchFn = (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? "GET",
      url: String(input),
      authorization: headers.get("Authorization") ?? undefined,
      accept: headers.get("Accept"),
      apiVersion: headers.get("X-GitHub-Api-Version"),
    });
    return Promise.resolve(new Response(null, { status: 204 }));
  };

  await revokeInstallationToken("ghs_test_revoke", fake);
  assertEquals(requests, [{
    method: "DELETE",
    url: REVOKE_URL,
    authorization: "Bearer ghs_test_revoke",
    accept: "application/vnd.github+json",
    apiVersion: "2022-11-28",
  }]);
});

Deno.test("revokeInstallationToken throws with the status and never the token text on 401", async () => {
  const fake: FetchFn = () =>
    Promise.resolve(json(401, { message: "Bad credentials" }));
  const error = await captureError(
    revokeInstallationToken("ghs_test_denied", fake),
  );
  assertStringIncludes(error.message, "401");
  assert(!error.message.includes("ghs_test_denied"));
});

// =============================================================================
// Provisioning
// =============================================================================

Deno.test("provisionAgentGhCredential is unconfigured without an App and no-target without a repository", async () => {
  let madeDir = false;
  const makeDir = () => {
    madeDir = true;
    return Promise.resolve("/should/not/be/used");
  };
  const warnings: string[] = [];

  const unconfigured = await provisionAgentGhCredential({
    baseEnv: {},
    repository: REPO,
    appConfig: {},
    warn: (m) => warnings.push(m),
    makeDir,
  });
  assertEquals(unconfigured, { kind: "unconfigured" });

  const app = {
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    privateKeyPath: "/nonexistent/app-key.pem",
  };
  for (const repository of [undefined, "   "]) {
    const outcome = await provisionAgentGhCredential({
      baseEnv: {},
      repository,
      appConfig: app,
      warn: (m) => warnings.push(m),
      makeDir,
    });
    assertEquals(outcome, { kind: "no-target" });
  }
  assertEquals(madeDir, false);
  assertEquals(warnings, []);
});

Deno.test("provisionAgentGhCredential fails closed on a 422 mint: marker, names the repository, no directory left", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);
    const gh = new FakeGitHub(() => START);
    gh.failingPosts = { status: 422, remaining: Number.POSITIVE_INFINITY };

    const outcome = await withStubbedFetch(
      gh.fetch,
      () =>
        provisionAgentGhCredential({
          baseEnv: {},
          repository: REPO,
          appConfig: {
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
          },
          warn: () => undefined,
          makeDir: () => Promise.resolve(credDir),
          deps: { clock: new FakeClock(START) },
        }),
    );

    assertEquals(outcome.kind, "failed");
    assert(outcome.kind === "failed");
    assert(
      outcome.reason.startsWith("[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]"),
    );
    assertStringIncludes(outcome.reason, REPO);
    assertStringIncludes(outcome.reason, "422");
    assert(!outcome.reason.includes(keyPath));
    assertEquals(await exists(credDir), false);
  });
});

Deno.test("provisionAgentGhCredential provisions GH_TOKEN and the token file, overwrites GITHUB_TOKEN only when present, and stop removes the directory", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());

    const outcome = await withStubbedFetch(
      gh.fetch,
      () =>
        provisionAgentGhCredential({
          baseEnv: { PATH: "/usr/bin", GITHUB_TOKEN: "ambient-unscoped" },
          repository: REPO,
          appConfig: {
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
          },
          warn: () => undefined,
          makeDir: () => Promise.resolve(credDir),
          deps: { clock },
        }),
    );

    assertEquals(outcome.kind, "provisioned");
    assert(outcome.kind === "provisioned");
    const tokenFile = `${credDir}/${AGENT_GH_TOKEN_FILE_NAME}`;
    assertEquals(outcome.tokenFile, tokenFile);
    assertEquals(await Deno.readTextFile(tokenFile), "ghs_test_1\n");
    assertEquals(outcome.env.GH_TOKEN, "ghs_test_1");
    assertEquals(outcome.env[AGENT_GH_TOKEN_FILE_ENV], tokenFile);
    assertEquals(outcome.env.GITHUB_TOKEN, "ghs_test_1");
    assertEquals(outcome.env.PATH, "/usr/bin");

    await withStubbedFetch(gh.fetch, () => outcome.stop());
    assertEquals(await exists(credDir), false);
    assertEquals(gh.revoked, ["ghs_test_1"]);
  });
});

Deno.test("provisionAgentGhCredential does not add GITHUB_TOKEN when the base environment has none", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());

    const outcome = await withStubbedFetch(
      gh.fetch,
      () =>
        provisionAgentGhCredential({
          baseEnv: { PATH: "/usr/bin" },
          repository: REPO,
          appConfig: {
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
          },
          warn: () => undefined,
          makeDir: () => Promise.resolve(credDir),
          deps: { clock },
        }),
    );

    assert(outcome.kind === "provisioned");
    assertEquals(outcome.env.GH_TOKEN, "ghs_test_1");
    assertEquals("GITHUB_TOKEN" in outcome.env, false);
    await withStubbedFetch(gh.fetch, () => outcome.stop());
  });
});
