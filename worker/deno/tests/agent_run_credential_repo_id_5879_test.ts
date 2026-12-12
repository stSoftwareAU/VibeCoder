/**
 * Tests that a run's write token is bound to the target repository's immutable
 * ID as well as its name (Issue #5879).
 *
 * A repository name can be renamed away or re-created, so the name alone does
 * not pin the repository a run first reached. GitHub answers with each
 * reached repository's immutable `id`, and a refresh must reach that same ID.
 * Every token here is synthetic and GitHub is a fake: time is a fake clock
 * that the test fires by hand, and no test waits on the wall clock.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  AGENT_ISSUE_ROLE_PERMISSIONS,
  type MintedRunToken,
  startRunCredential,
  verifyRunToken,
} from "../lib/agent_run_credential.ts";
import { type FetchFn, getInstallationToken } from "../lib/github_app_auth.ts";
import {
  FakeClock,
  HOUR,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";

/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);

const READ_PERMISSIONS: Record<string, string> = {
  contents: "read",
  metadata: "read",
  issues: "read",
};

/**
 * Mint functions that answer the n-th write mint with `writes[n]` and every
 * read mint with a read token, recording each revoked token.
 */
function mintsAnswering(
  clock: FakeClock,
  writes: Array<{ repositories: string[]; repositoryIds?: number[] }>,
  revoked: string[],
): {
  mintWrite: () => Promise<MintedRunToken>;
  mintRead: () => Promise<MintedRunToken>;
  revoke: (token: string) => Promise<void>;
} {
  let writeMinted = 0;
  let readMinted = 0;
  return {
    mintWrite: () => {
      const n = writeMinted++;
      const write = writes[n]!;
      return Promise.resolve({
        token: `ghs_test_${n + 1}`,
        expiresAt: new Date(clock.now() + HOUR),
        permissions: { contents: "write" },
        repositories: write.repositories,
        ...(write.repositoryIds === undefined
          ? {}
          : { repositoryIds: write.repositoryIds }),
      });
    },
    mintRead: () => {
      const n = readMinted++;
      return Promise.resolve({
        token: `ghs_read_${n + 1}`,
        expiresAt: new Date(clock.now() + HOUR),
        permissions: READ_PERMISSIONS,
      });
    },
    revoke: (token) => {
      revoked.push(token);
      return Promise.resolve();
    },
  };
}

Deno.test("a refresh whose write token reaches a different repository ID under the same name is refused and revoked, and the first token stays in use (Issue #5879)", async () => {
  await withTempDir(async (dir) => {
    const clock = new FakeClock(START);
    const revoked: string[] = [];
    const warnings: string[] = [];

    const cred = await startRunCredential({
      dir,
      repository: REPO,
      retryDelaysMs: [],
    }, {
      ...mintsAnswering(clock, [
        { repositories: [REPO], repositoryIds: [101] },
        { repositories: [REPO], repositoryIds: [202] },
      ], revoked),
      clock,
      warn: (message) => warnings.push(message),
    });
    assertEquals(cred.currentToken(), "ghs_test_1");

    const refreshed = await cred.refresh();
    assertEquals(refreshed, false);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_read_1\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_read_1");
    assertEquals(revoked, ["ghs_test_2", "ghs_read_2"]);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "not the ID 101");
    assert(!warnings[0]!.includes("ghs_test_"));
    assert(!warnings[0]!.includes("ghs_read_"));

    await cred.stop();
  });
});

Deno.test("a refresh whose write token reaches the same repository ID under the same name is accepted (Issue #5879 control)", async () => {
  await withTempDir(async (dir) => {
    const clock = new FakeClock(START);
    const revoked: string[] = [];
    const warnings: string[] = [];

    const cred = await startRunCredential({
      dir,
      repository: REPO,
      retryDelaysMs: [],
    }, {
      ...mintsAnswering(clock, [
        { repositories: [REPO], repositoryIds: [101] },
        { repositories: [REPO], repositoryIds: [101] },
      ], revoked),
      clock,
      warn: (message) => warnings.push(message),
    });

    const refreshed = await cred.refresh();
    assertEquals(refreshed, true);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_2");
    assertEquals(warnings, []);
    assert(!revoked.includes("ghs_test_2"));

    await cred.stop();
  });
});

Deno.test("verifyRunToken refuses a write token that reports no repository ID (Issue #5879)", () => {
  const base: MintedRunToken = {
    token: "ghs_test_noid",
    expiresAt: new Date(START + HOUR),
    permissions: { contents: "read" },
    repositories: [REPO],
  };
  const verify = (minted: MintedRunToken) =>
    verifyRunToken(minted, {
      repository: REPO,
      ceiling: AGENT_ISSUE_ROLE_PERMISSIONS,
      scope: "repository",
      nowMs: START,
    });

  assertThrows(
    () => verify(base),
    Error,
    "did not report the immutable ID",
  );

  // Control: the same token, with its repository ID reported, is accepted.
  verify({ ...base, repositoryIds: [101] });
});

Deno.test("getInstallationToken reports repositoryIds from the access_tokens response (Issue #5879)", async () => {
  const exchange = (response: Record<string, unknown>) => {
    const fetchFn: FetchFn = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            token: "ghs_synthetic",
            expires_at: "2099-01-01T00:00:00Z",
            permissions: { contents: "write" },
            ...response,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
      );
    return getInstallationToken(
      "fake.jwt",
      "67890",
      fetchFn,
      [REPO],
    );
  };

  const bound = await exchange({
    repositories: [{ id: 101, full_name: REPO }],
  });
  assertEquals(bound.repositoryIds, [101]);
  assertEquals(bound.repositories, [REPO]);

  const error = await assertRejects(
    () => exchange({ repositories: [{ id: "101", full_name: REPO }] }),
    Error,
  );
  assertStringIncludes(error.message, "non-integer repositories[0].id");
  assertEquals(error.message.includes("ghs_synthetic"), false);

  const unbound = await exchange({
    repositories: [{ full_name: REPO }],
  });
  assertEquals("repositoryIds" in unbound, false);
  assertEquals(unbound.repositories, [REPO]);
});
