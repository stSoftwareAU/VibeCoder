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
  AGENT_GH_READ_TOKEN_FILE_NAME,
  AGENT_GH_TOKEN_FILE_ENV,
  AGENT_GH_TOKEN_FILE_NAME,
  AGENT_ISSUE_ROLE_PERMISSIONS,
  capRolePermissions,
  type MintedRunToken,
  productionRunReadTokenMinter,
  productionRunTokenMinter,
  provisionAgentGhCredential,
  revokeInstallationToken,
  startRunCredential,
  verifyRunToken,
} from "../lib/agent_run_credential.ts";
// Read through the namespace so the file still links against a lib that lacks the export.
import * as runCredentialModule from "../lib/agent_run_credential.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";
import {
  APP_ID,
  bearerOf,
  CAPPED_PERMISSIONS,
  captureError,
  exists,
  FakeClock,
  FakeGitHub,
  HOUR,
  INSTALLATION_ID,
  INSTALLATION_URL,
  json,
  keyFile,
  MINUTE,
  READ_PERMISSIONS,
  readOrUndefined,
  REVOKE_URL,
  settle,
  TOKENS_URL,
  withStubbedFetch,
  withTempDir,
  yieldToEventLoop,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
const OTHER_REPO = "acme/gadgets";

/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);

/**
 * The production mint pair for one run: the write minter scoped to
 * `repository` and the installation-wide read minter, both against the fake.
 */
function pairMinters(
  gh: FakeGitHub,
  keyPath: string,
  repository: string = REPO,
) {
  return {
    mintWrite: productionRunTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      repository,
      fetchFn: gh.fetch,
    }),
    mintRead: productionRunReadTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      fetchFn: gh.fetch,
    }),
  };
}

// =============================================================================
// Rotation, refresh and failure
// =============================================================================

Deno.test("one uninterrupted credential rotates the token pair across two expirations, same repository and role", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);

    const cred = await startRunCredential({ dir: credDir, repository: REPO }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");

    // Pair 1 expires at T+60; the refresh is due 15 minutes earlier, at T+45.
    // Each file is its own atomic write, so the pair is awaited together.
    clock.advance(45 * MINUTE);
    // The write file is written first, so wait for the read file, memory and the next timer.
    await settle(
      async () =>
        (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n" &&
        (await readOrUndefined(cred.readTokenFile)) === "ghs_test_4\n" &&
        cred.currentToken() === "ghs_test_3" &&
        cred.currentReadToken() === "ghs_test_4" &&
        clock.pendingDelays().includes(45 * MINUTE),
      "both files and memory hold the new pair, with the next refresh scheduled",
    );

    // Pair 2 expires at T+105; the refresh is due at T+90.
    clock.advance(45 * MINUTE);
    // The write file is written first, so wait for the read file and memory too.
    await settle(
      async () =>
        (await readOrUndefined(cred.tokenFile)) === "ghs_test_5\n" &&
        (await readOrUndefined(cred.readTokenFile)) === "ghs_test_6\n" &&
        cred.currentToken() === "ghs_test_5" &&
        cred.currentReadToken() === "ghs_test_6",
      "both files and memory hold ghs_test_5 and ghs_test_6",
    );
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_6\n");
    assertEquals(cred.currentToken(), "ghs_test_5");
    assertEquals(cred.currentReadToken(), "ghs_test_6");

    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
      "ghs_test_5",
      "ghs_test_6",
    ]);
    const posts = gh.requests.filter((r) => r.method === "POST");
    assertEquals(posts.length, 6);
    for (const [i, post] of posts.entries()) {
      // Each refresh mints the write token first, then the read token.
      if (i % 2 === 0) {
        assertEquals(post.body, {
          repositories: ["widgets"],
          permissions: CAPPED_PERMISSIONS,
        });
      } else {
        assertEquals(post.body, {
          permissions: READ_PERMISSIONS,
        });
      }
    }
    assertEquals(warnings, []);

    await cred.stop();
    await cred.stop(); // idempotent: the second stop revokes nothing more
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
      "ghs_test_5",
      "ghs_test_6",
    ]);
    assertEquals(await readOrUndefined(cred.tokenFile), undefined);
    assertEquals(await readOrUndefined(cred.readTokenFile), undefined);
    assertEquals(cred.currentToken(), undefined);
    assertEquals(cred.currentReadToken(), undefined);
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
      ...pairMinters(gh, keyPath),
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
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_2\n");

    clock.advance(30_000);
    // Both files are written by the same attempt, but each write is its own
    // atomic rename: wait for the pair and the in-memory read token, so the
    // assertion never races the second write.
    await settle(
      async () =>
        (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n" &&
        (await readOrUndefined(cred.readTokenFile)) === "ghs_test_4\n" &&
        cred.currentReadToken() === "ghs_test_4",
      "both files and the in-memory read token hold the retried pair",
    );
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_4\n");
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
  });
});

Deno.test("permanent refresh failure warns redacted, keeps the old pair to its expiry, then removes the files", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    const file = cred.tokenFile;
    const readFile = cred.readTokenFile;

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

    // The still-valid pair stays in place until its expiry at T+60.
    assertEquals(await Deno.readTextFile(file), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(readFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");
    clock.advance(5 * MINUTE);
    assertEquals(await Deno.readTextFile(file), "ghs_test_1\n");

    clock.advance(10 * MINUTE);
    await settle(
      async () =>
        (await readOrUndefined(file)) === undefined &&
        (await readOrUndefined(readFile)) === undefined,
      "token files removed at expiry",
    );
    assertEquals(await readOrUndefined(readFile), undefined);
    assertEquals(cred.currentToken(), undefined);
    assertEquals(cred.currentReadToken(), undefined);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
  });
});

/**
 * Drive one refresh series that fails on every attempt, firing each of the
 * three default waits (30s, 60s, 120s) in turn. The last attempt runs after
 * this returns, so the caller settles on the warning.
 */
async function driveFailingSeries(clock: FakeClock): Promise<void> {
  for (const delay of [30_000, 60_000, 120_000]) {
    await settle(
      () => clock.pendingDelays().includes(delay),
      `retry wait of ${delay}ms`,
    );
    clock.advance(delay);
  }
}

Deno.test("a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    const file = cred.tokenFile;
    const readFile = cred.readTokenFile;

    // GitHub refuses every token request from T+45 through the T+60 expiry.
    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(45 * MINUTE);
    await driveFailingSeries(clock);
    await settle(() => warnings.length === 1, "first series warned");
    assertStringIncludes(warnings[0]!, "after 4 attempts");
    assertStringIncludes(
      warnings[0]!,
      "The worker tries again in 5 minutes and rewrites the files as soon as a verified pair arrives.",
    );
    // The series ended at T+48.5; the held pair stays until its T+60 expiry.
    assertEquals(await Deno.readTextFile(file), "ghs_test_1\n");
    assert(clock.pendingDelays().includes(5 * MINUTE));

    // The continued retry at T+53.5 fails too; its series ends at T+57.
    clock.advance(5 * MINUTE);
    await driveFailingSeries(clock);
    await settle(() => warnings.length === 2, "second series warned");

    // The files are removed at the T+60 expiry, and nothing is held.
    clock.advance(3 * MINUTE);
    await settle(
      async () =>
        (await readOrUndefined(file)) === undefined &&
        (await readOrUndefined(readFile)) === undefined,
      "token files removed at expiry",
    );
    assertEquals(cred.currentToken(), undefined);
    assertEquals(cred.currentReadToken(), undefined);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);

    // GitHub recovers. The next continued retry is due 5 minutes after T+57.
    gh.failingPosts = undefined;
    await settle(
      () => clock.pendingDelays().includes(2 * MINUTE),
      "next continued retry due in 2 minutes",
    );
    clock.advance(2 * MINUTE);
    // The write file is written first, so wait for both files of the pair.
    await settle(
      async () =>
        (await readOrUndefined(file)) === "ghs_test_3\n" &&
        (await readOrUndefined(readFile)) === "ghs_test_4\n",
      "files hold ghs_test_3 and ghs_test_4",
    );
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(cred.currentReadToken(), "ghs_test_4");
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assert(warnings.every((warning) => !warning.includes("ghs_test_")));

    await cred.stop();
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
  });
});

Deno.test("an outage that ends before expiry is ridden out by the continued retry: the pair is rewritten and not removed at T+60, and the warning says the worker tries again", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });
    const file = cred.tokenFile;
    const readFile = cred.readTokenFile;

    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(45 * MINUTE);
    await driveFailingSeries(clock);
    await settle(() => warnings.length === 1, "first series warned");
    assertStringIncludes(warnings[0]!, "The worker tries again in 5 minutes");

    // GitHub recovers before the T+60 expiry, so the T+53.5 retry succeeds.
    gh.failingPosts = undefined;
    clock.advance(5 * MINUTE);
    // The write file is written first, so wait for both files of the pair.
    await settle(
      async () =>
        (await readOrUndefined(file)) === "ghs_test_3\n" &&
        (await readOrUndefined(readFile)) === "ghs_test_4\n",
      "files hold ghs_test_3 and ghs_test_4",
    );

    // Past the first pair's T+60 expiry: the new pair is neither removed nor
    // replaced. The in-memory check is synchronous, so it sees a removal too.
    clock.advance(10 * MINUTE);
    await yieldToEventLoop();
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(cred.currentReadToken(), "ghs_test_4");
    assertEquals(await Deno.readTextFile(file), "ghs_test_3\n");
    assertEquals(await Deno.readTextFile(readFile), "ghs_test_4\n");
    assertEquals(warnings.length, 1);

    await cred.stop();
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
  });
});

Deno.test("an expiry removal that fires while a continued retry is writing the new pair leaves the new pair's files in place", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const readFile = `${dir}/${AGENT_GH_READ_TOKEN_FILE_NAME}`;

    // The write is the production one: a 0600 temporary file, then a rename.
    // Once armed, the read token file's write blocks until the test releases it.
    let armed = false;
    let releaseRead: () => void = () => undefined;
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const writeTokenFile = async (
      path: string,
      token: string,
    ): Promise<void> => {
      if (armed && path === readFile) await readHeld;
      await runCredentialModule.writeTokenFileAtomic(path, token);
    };

    const cred = await startRunCredential({
      dir,
      repository: REPO,
      retryDelaysMs: [],
      continuedRetryIntervalMs: 14 * MINUTE,
    }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
      writeTokenFile,
    });
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");

    // The one-attempt series fails at T+45: the removal is due at T+60 and the
    // continued retry at T+59.
    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(45 * MINUTE);
    await settle(() => warnings.length === 1, "first series warned");
    assert(clock.pendingDelays().includes(15 * MINUTE));
    assert(clock.pendingDelays().includes(14 * MINUTE));

    // GitHub recovers. At T+59 the continued retry mints the new pair and
    // writes the write file; the read file's write is held back.
    gh.failingPosts = undefined;
    armed = true;
    clock.advance(14 * MINUTE);
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n",
      "the write file holds ghs_test_3, with the read file's write held back",
    );

    // T+60: the held pair's removal fires while the new pair is mid-write. Yield
    // once so a removal that is not serialised can run while the write is held.
    clock.advance(MINUTE);
    await yieldToEventLoop();
    releaseRead();
    await settle(
      () => cred.currentReadToken() === "ghs_test_4",
      "the continued retry sets the new pair in memory",
    );
    await yieldToEventLoop();

    assertEquals(await readOrUndefined(cred.tokenFile), "ghs_test_3\n");
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(cred.tokenFile)).mode! & 0o777, 0o600);
    }
    assertEquals(await readOrUndefined(cred.readTokenFile), "ghs_test_4\n");
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(cred.currentReadToken(), "ghs_test_4");
    assert(warnings.every((warning) => !warning.includes("ghs_test_")));

    await cred.stop();
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
  });
});

Deno.test("stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    const cred = await startRunCredential({ dir, repository: REPO }, {
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });

    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(45 * MINUTE);
    await driveFailingSeries(clock);
    await settle(() => warnings.length === 1, "first series warned");
    assert(clock.pendingDelays().includes(5 * MINUTE));

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
    // GitHub is healthy again, so a retry that was still scheduled would mint.
    gh.failingPosts = undefined;
    clock.advance(HOUR);
    await yieldToEventLoop();
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("a wider write token is refused at start: it throws, writes no file, and revokes the pair", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    gh.extraRepository = true;
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);

    const error = await captureError(
      startRunCredential({ dir: credDir, repository: REPO }, {
        ...pairMinters(gh, keyPath),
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
    assertEquals(
      await readOrUndefined(`${credDir}/${AGENT_GH_READ_TOKEN_FILE_NAME}`),
      undefined,
    );
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
  });
});

Deno.test("a wider token at refresh is never written, the old pair stays, and the wider pair is revoked", async () => {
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
      ...pairMinters(gh, keyPath),
      revoke: (token) => revokeInstallationToken(token, gh.fetch),
      clock,
      warn: (message) => warnings.push(message),
    });

    gh.grantAdministration = true;
    const refreshed = await cred.refresh();
    assertEquals(refreshed, false);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assertEquals(gh.revoked, ["ghs_test_3", "ghs_test_4"]);
    assertEquals(warnings.length, 1);
    assert(
      warnings[0]!.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]",
      ),
    );
    assert(!warnings[0]!.includes("ghs_test_"));

    await cred.stop();
    assertEquals(
      gh.revoked,
      ["ghs_test_3", "ghs_test_4", "ghs_test_1", "ghs_test_2"],
    );
  });
});

Deno.test("a refreshed token wider than the first, though inside the role ceiling, is never written and is revoked", async () => {
  await withTempDir(async (dir) => {
    const clock = new FakeClock(START);
    const revoked: string[] = [];
    const warnings: string[] = [];
    const grants = [
      { contents: "read", metadata: "read" },
      { contents: "write", metadata: "read" },
    ];
    let writeMinted = 0;
    let readMinted = 0;

    const cred = await startRunCredential({
      dir,
      repository: REPO,
      retryDelaysMs: [],
    }, {
      mintWrite: () => {
        const n = writeMinted++;
        return Promise.resolve({
          token: `ghs_test_${n + 1}`,
          expiresAt: new Date(clock.now() + HOUR),
          permissions: grants[n],
          repositories: [REPO],
        });
      },
      mintRead: () => {
        const n = readMinted++;
        return Promise.resolve({
          token: `ghs_read_${n + 1}`,
          expiresAt: new Date(clock.now() + HOUR),
          permissions: { contents: "read", metadata: "read", issues: "read" },
        });
      },
      revoke: (token) => {
        revoked.push(token);
        return Promise.resolve();
      },
      clock,
      warn: (message) => warnings.push(message),
    });

    const refreshed = await cred.refresh();
    assertEquals(refreshed, false);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_read_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_read_1");
    assertEquals(revoked, ["ghs_test_2", "ghs_read_2"]);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "contents: write");
    assert(!warnings[0]!.includes("ghs_test_"));
    assert(!warnings[0]!.includes("ghs_read_"));

    await cred.stop();
  });
});

Deno.test("concurrent credentials: stopping one revokes only its pair and leaves the other's files intact", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    await Deno.mkdir(`${dir}/run-a`);
    await Deno.mkdir(`${dir}/run-b`);
    const deps = (repository: string) => ({
      ...pairMinters(gh, keyPath, repository),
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
    assertEquals(credB.currentToken(), "ghs_test_3");

    await credA.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(await readOrUndefined(credA.tokenFile), undefined);
    assertEquals(await Deno.readTextFile(credB.tokenFile), "ghs_test_3\n");
    assertEquals(await Deno.readTextFile(credB.readTokenFile), "ghs_test_4\n");
    assertEquals(clock.pendingCount(), 1); // only B's refresh timer remains

    await credB.stop();
    assertEquals(gh.revoked, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assertEquals(await readOrUndefined(credB.tokenFile), undefined);
    assertEquals(await readOrUndefined(credB.readTokenFile), undefined);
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
      scope: "repository",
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

Deno.test("verifyRunToken accepts an installation-wide read token only when GitHub reports no repository list", () => {
  const base = {
    token: "ghs_read_ok",
    expiresAt: new Date(START + HOUR),
    permissions: { contents: "read", metadata: "read", issues: "read" },
  };
  const verify = (minted: MintedRunToken) =>
    verifyRunToken(minted, {
      repository: REPO,
      ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
      scope: "installation",
      nowMs: START,
    });

  // Accepted: installation-wide tokens carry no `repositories` key.
  verify(base);

  // Refused: any repository list means the token was narrowed.
  assertThrows(
    () => verify({ ...base, repositories: [REPO] }),
    Error,
    "narrowed to acme/widgets",
  );
  assertThrows(
    () => verify({ ...base, repositories: [] }),
    Error,
    "narrowed to an empty repository list",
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
        ...pairMinters(gh, keyPath, "ACME/WIDGETS"),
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
        scope: "repository",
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

Deno.test("verifyRunToken refuses a write token with no repositories field", () => {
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
        scope: "repository",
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
        scope: "repository",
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

Deno.test("productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const gh = new FakeGitHub(() => START);
    const minter = productionRunReadTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      fetchFn: gh.fetch,
    });

    const minted = await minter();
    assertEquals(minted.token, "ghs_test_1");
    assertEquals(minted.expiresAt.getTime(), START + HOUR);
    assertEquals(minted.permissions, READ_PERMISSIONS);
    assertEquals(minted.repositories, undefined);

    const [lookup, mint] = gh.requests;
    assertEquals(lookup?.method, "GET");
    assertEquals(lookup?.url, INSTALLATION_URL);
    assertEquals(mint?.method, "POST");
    assertEquals(mint?.url, TOKENS_URL);
    assertEquals(mint?.body, { permissions: READ_PERMISSIONS });
    // Both calls are signed with an App JWT, not a token.
    assertEquals(bearerOf(lookup?.authorization).split(".").length, 3);
    assertEquals(bearerOf(mint?.authorization).split(".").length, 3);
  });
});

Deno.test("revokeInstallationToken resolves only when a DELETE to the installation endpoint carries the token as its bearer, and refuses another token", async () => {
  const urls: string[] = [];
  // Answers 204 only to a DELETE of the revocation URL with the accepted
  // bearer; anything else is 404, as GitHub would answer it.
  const fake: FetchFn = (input, init) => {
    urls.push(String(input));
    const isRevoke = (init?.method ?? "GET").toUpperCase() === "DELETE" &&
      String(input) === REVOKE_URL;
    const accepted = new Headers(init?.headers).get("Authorization") ===
      "Bearer ghs_test_revoke";
    return Promise.resolve(
      isRevoke && accepted
        ? new Response(null, { status: 204 })
        : json(404, { message: "Not Found" }),
    );
  };

  await revokeInstallationToken("ghs_test_revoke", fake);
  const error = await captureError(
    revokeInstallationToken("ghs_test_other", fake),
  );
  assertStringIncludes(error.message, "404");
  assert(!urls.some((url) => url.includes("ghs_test_")));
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
    phase: undefined,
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
      phase: undefined,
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
          phase: undefined,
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
          phase: undefined,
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
    const readTokenFile = `${credDir}/${AGENT_GH_READ_TOKEN_FILE_NAME}`;
    assertEquals(outcome.tokenFile, tokenFile);
    assertEquals(outcome.readTokenFile, readTokenFile);
    assertEquals(await Deno.readTextFile(tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(readTokenFile), "ghs_test_2\n");
    assertEquals(outcome.env.GH_TOKEN, "ghs_test_1");
    assertEquals(outcome.env[AGENT_GH_TOKEN_FILE_ENV], tokenFile);
    assertEquals(outcome.env.GITHUB_TOKEN, "ghs_test_1");
    assertEquals(outcome.env.PATH, "/usr/bin");

    await withStubbedFetch(gh.fetch, () => outcome.stop());
    assertEquals(await exists(credDir), false);
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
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
          phase: undefined,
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

Deno.test("provisionAgentGhCredential asks for the discussion ceiling for the discussion roles (question, planning, grill_me) and the issue-role ceiling otherwise (Issue #5879)", async () => {
  const discussion = {
    contents: "read",
    pull_requests: "read",
    issues: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const issueRole = {
    contents: "write",
    pull_requests: "write",
    issues: "write",
    workflows: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const cases: Array<[string | undefined, Record<string, string>]> = [
    ["question", discussion],
    ["planning", discussion],
    ["grill_me", discussion],
    ["execute", issueRole],
    [undefined, issueRole],
  ];
  for (const [phase, expected] of cases) {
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
            baseEnv: {},
            repository: REPO,
            phase,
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

      assertEquals(outcome.kind, "provisioned", `phase ${phase}`);
      assert(outcome.kind === "provisioned");
      const mint = gh.requests.find((r) =>
        r.method === "POST" && r.url === TOKENS_URL
      );
      assert(mint !== undefined, `phase ${phase}: a mint request was made`);
      assertEquals(
        (mint.body as { permissions: Record<string, string> }).permissions,
        expected,
        `phase ${phase}: requested permissions`,
      );
      await withStubbedFetch(gh.fetch, () => outcome.stop());
    });
  }
});

Deno.test("provisionAgentGhCredential refuses a discussion-phase launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)", async () => {
  const discussion = {
    contents: "read",
    pull_requests: "read",
    issues: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const launch = async (
    granted: Record<string, string>,
    phase: string,
  ) => {
    const revoked: string[] = [];
    const outcome = await withTempDir(async (dir) => {
      const credDir = `${dir}/run-a`;
      await Deno.mkdir(credDir);
      const clock = new FakeClock(START);
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: REPO,
        phase,
        appConfig: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: "/unused/app-key.pem",
        },
        warn: () => undefined,
        makeDir: () => Promise.resolve(credDir),
        deps: {
          clock,
          mintWrite: () =>
            Promise.resolve({
              token: "ghs_wide_write",
              expiresAt: new Date(START + HOUR),
              permissions: granted,
              repositories: [REPO],
            }),
          mintRead: () =>
            Promise.resolve({
              token: "ghs_read_ok",
              expiresAt: new Date(START + HOUR),
              permissions: READ_PERMISSIONS,
            }),
          revoke: (token: string) => {
            revoked.push(token);
            return Promise.resolve();
          },
        },
      });
      if (outcome.kind === "provisioned") await outcome.stop();
      return outcome;
    });
    return { outcome, revoked };
  };

  const push = await launch({ ...discussion, contents: "write" }, "question");
  assertEquals(push.outcome.kind, "failed");
  assert(push.outcome.kind === "failed");
  assert(
    push.outcome.reason.startsWith("[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]"),
  );
  assertStringIncludes(
    push.outcome.reason,
    "contents: write, above its ceiling of read",
  );
  assert(!push.outcome.reason.includes("ghs_wide_write"));
  assert(push.revoked.includes("ghs_wide_write"));

  const workflow = await launch(
    { ...discussion, workflows: "write" },
    "question",
  );
  assertEquals(workflow.outcome.kind, "failed");
  assert(workflow.outcome.kind === "failed");
  assertStringIncludes(workflow.outcome.reason, "workflows");
  assertStringIncludes(workflow.outcome.reason, "does not include");
  assert(!workflow.outcome.reason.includes("ghs_wide_write"));
  assert(workflow.revoked.includes("ghs_wide_write"));

  const allowed = await launch(discussion, "question");
  assertEquals(allowed.outcome.kind, "provisioned");

  const execute = await launch({ ...discussion, contents: "write" }, "execute");
  assertEquals(
    execute.outcome.kind,
    "provisioned",
    "the same wide token is allowed for a non-discussion phase",
  );
});

Deno.test("provisionAgentGhCredential refuses a no-push runner-phase launch (security_scan, clarification, summarise, health, duplicated_knowledge) when GitHub grants push or workflow permission, and revokes the token (Issue #5879)", async () => {
  const discussion = {
    contents: "read",
    pull_requests: "read",
    issues: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const launch = async (
    granted: Record<string, string>,
    phase: string,
  ) => {
    const revoked: string[] = [];
    const outcome = await withTempDir(async (dir) => {
      const credDir = `${dir}/run-a`;
      await Deno.mkdir(credDir);
      const clock = new FakeClock(START);
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: REPO,
        phase,
        appConfig: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: "/unused/app-key.pem",
        },
        warn: () => undefined,
        makeDir: () => Promise.resolve(credDir),
        deps: {
          clock,
          mintWrite: () =>
            Promise.resolve({
              token: "ghs_wide_write",
              expiresAt: new Date(START + HOUR),
              permissions: granted,
              repositories: [REPO],
            }),
          mintRead: () =>
            Promise.resolve({
              token: "ghs_read_ok",
              expiresAt: new Date(START + HOUR),
              permissions: READ_PERMISSIONS,
            }),
          revoke: (token: string) => {
            revoked.push(token);
            return Promise.resolve();
          },
        },
      });
      if (outcome.kind === "provisioned") await outcome.stop();
      return outcome;
    });
    return { outcome, revoked };
  };

  for (
    const phase of [
      "security_scan",
      "clarification",
      "summarise",
      "health",
      "duplicated_knowledge",
    ]
  ) {
    const push = await launch({ ...discussion, contents: "write" }, phase);
    assertEquals(push.outcome.kind, "failed", `phase ${phase}: push`);
    assert(push.outcome.kind === "failed");
    assert(
      push.outcome.reason.startsWith("[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]"),
      `phase ${phase}: push refusal reason`,
    );
    assertStringIncludes(
      push.outcome.reason,
      "contents: write, above its ceiling of read",
    );
    assert(!push.outcome.reason.includes("ghs_wide_write"));
    assert(push.revoked.includes("ghs_wide_write"), `phase ${phase}: revoked`);

    const workflow = await launch(
      { ...discussion, workflows: "write" },
      phase,
    );
    assertEquals(workflow.outcome.kind, "failed", `phase ${phase}: workflow`);
    assert(workflow.outcome.kind === "failed");
    assert(
      workflow.outcome.reason.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]",
      ),
      `phase ${phase}: workflow refusal reason`,
    );
    assertStringIncludes(workflow.outcome.reason, "workflows");
    assertStringIncludes(workflow.outcome.reason, "does not include");
    assert(!workflow.outcome.reason.includes("ghs_wide_write"));
    assert(
      workflow.revoked.includes("ghs_wide_write"),
      `phase ${phase}: revoked`,
    );

    // Control: a token with exactly the discussion permissions is provisioned.
    const allowed = await launch(discussion, phase);
    assertEquals(
      allowed.outcome.kind,
      "provisioned",
      `phase ${phase}: discussion-ceiling token`,
    );
  }
});

Deno.test("provisionAgentGhCredential refuses an idle-task scan launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)", async () => {
  const discussion = {
    contents: "read",
    pull_requests: "read",
    issues: "write",
    metadata: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const launch = async (
    granted: Record<string, string>,
    phase: string,
  ) => {
    const revoked: string[] = [];
    const outcome = await withTempDir(async (dir) => {
      const credDir = `${dir}/run-a`;
      await Deno.mkdir(credDir);
      const clock = new FakeClock(START);
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: REPO,
        phase,
        appConfig: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: "/unused/app-key.pem",
        },
        warn: () => undefined,
        makeDir: () => Promise.resolve(credDir),
        deps: {
          clock,
          mintWrite: () =>
            Promise.resolve({
              token: "ghs_wide_write",
              expiresAt: new Date(START + HOUR),
              permissions: granted,
              repositories: [REPO],
            }),
          mintRead: () =>
            Promise.resolve({
              token: "ghs_read_ok",
              expiresAt: new Date(START + HOUR),
              permissions: READ_PERMISSIONS,
            }),
          revoke: (token: string) => {
            revoked.push(token);
            return Promise.resolve();
          },
        },
      });
      if (outcome.kind === "provisioned") await outcome.stop();
      return outcome;
    });
    return { outcome, revoked };
  };

  const scanPhases = [
    "best_practices",
    "dead_code",
    "deprecated_api",
    "doc_coverage",
    "documentation_audit",
    "format_drift",
    "orphan_deps",
    "private_repo_reference_audit",
    "retro",
    "test_audit",
    "github_actions_audit",
    "supply_chain_readiness",
  ];
  for (const phase of scanPhases) {
    const push = await launch({ ...discussion, contents: "write" }, phase);
    assertEquals(push.outcome.kind, "failed", `phase ${phase}: push`);
    assert(push.outcome.kind === "failed");
    assert(
      push.outcome.reason.startsWith("[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]"),
      `phase ${phase}: push refusal reason`,
    );
    assertStringIncludes(
      push.outcome.reason,
      "contents: write, above its ceiling of read",
    );
    assert(!push.outcome.reason.includes("ghs_wide_write"));
    assert(push.revoked.includes("ghs_wide_write"), `phase ${phase}: revoked`);

    const workflow = await launch(
      { ...discussion, workflows: "write" },
      phase,
    );
    assertEquals(workflow.outcome.kind, "failed", `phase ${phase}: workflow`);
    assert(workflow.outcome.kind === "failed");
    assert(
      workflow.outcome.reason.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]",
      ),
      `phase ${phase}: workflow refusal reason`,
    );
    assertStringIncludes(workflow.outcome.reason, "workflows");
    assertStringIncludes(workflow.outcome.reason, "does not include");
    assert(!workflow.outcome.reason.includes("ghs_wide_write"));
    assert(
      workflow.revoked.includes("ghs_wide_write"),
      `phase ${phase}: revoked`,
    );

    // Control: a token with exactly the discussion permissions is provisioned.
    const allowed = await launch(discussion, phase);
    assertEquals(
      allowed.outcome.kind,
      "provisioned",
      `phase ${phase}: discussion-ceiling token`,
    );
  }
});
