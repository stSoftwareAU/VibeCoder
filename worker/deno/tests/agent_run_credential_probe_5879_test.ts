/**
 * Tests for the token probe in agent_run_credential.ts (Issue #5879).
 *
 * A probe checks the token a run holds with a read-only request. A 401 means
 * GitHub revoked that token, so the run replaces it through the same bounded
 * refresh series as the scheduled refresh, rather than waiting for expiry. Any
 * other answer, or a check that fails, warns with its cause and is tried again
 * at the next interval. Time is the shared fake clock, fired by hand; GitHub is
 * the shared fake fetch, which answers with synthetic `ghs_test_*` tokens. No
 * test touches the network or waits on the wall clock.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGENT_GH_TOKEN_FILE_ENV,
  probeInstallationToken,
  productionRunReadTokenMinter,
  productionRunTokenMinter,
  provisionAgentGhCredential,
  revokeInstallationToken,
  startRunCredential,
  type TokenProbeResult,
} from "../lib/agent_run_credential.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";
import {
  APP_ID,
  exists,
  FakeClock,
  FakeGitHub,
  INSTALLATION_ID,
  json,
  keyFile,
  MINUTE,
  readOrUndefined,
  settle,
  withStubbedFetch,
  withTempDir,
  yieldToEventLoop,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);
/** The read-only request the probe makes: one repository of the installation. */
const PROBE_URL = "https://api.github.com/installation/repositories?per_page=1";
const VALID: TokenProbeResult = { kind: "valid" };
const REVOKED: TokenProbeResult = { kind: "revoked" };

type Probe = (token: string) => Promise<TokenProbeResult>;

/** A probe that records each token it is asked about and answers at once. */
function recordingProbe(
  probed: string[],
  answer: (token: string) => TokenProbeResult,
): Probe {
  return (token) => {
    probed.push(token);
    return Promise.resolve(answer(token));
  };
}

/** Run deps for `REPO`, minting the pair from the fake GitHub and probing with `probe`. */
function depsFor(
  keyPath: string,
  clock: FakeClock,
  gh: FakeGitHub,
  warnings: string[],
  probe: Probe,
) {
  return {
    mintWrite: productionRunTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      repository: REPO,
      fetchFn: gh.fetch,
    }),
    mintRead: productionRunReadTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      fetchFn: gh.fetch,
    }),
    revoke: (token: string) => revokeInstallationToken(token, gh.fetch),
    clock,
    warn: (message: string) => {
      warnings.push(message);
    },
    probe,
  };
}

Deno.test("a token the probe finds revoked is replaced through refresh: the file holds the new token, the warning names the repository without token text, and stop revokes only the replacement", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];

    const cred = await startRunCredential(
      { dir, repository: REPO },
      depsFor(
        keyPath,
        clock,
        gh,
        warnings,
        recordingProbe(
          probed,
          (token) => token === "ghs_test_1" ? REVOKED : VALID,
        ),
      ),
    );
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");

    // One probe interval after start, the probe finds write token 1 revoked.
    // Both files are written by the same attempt, each by its own atomic
    // write: await the pair, so the in-memory pair and the file contents are
    // both settled before the assertions.
    clock.advance(5 * MINUTE);
    // The write file is written first, so wait for the read file and memory too.
    await settle(
      async () =>
        (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n" &&
        (await readOrUndefined(cred.readTokenFile)) === "ghs_test_4\n" &&
        cred.currentToken() === "ghs_test_3" &&
        cred.currentReadToken() === "ghs_test_4",
      "both files and memory hold the new pair",
    );
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(cred.currentReadToken(), "ghs_test_4");
    assertEquals(warnings.length, 1);
    assert(warnings[0]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]"));
    assertStringIncludes(warnings[0]!, REPO);
    assertStringIncludes(warnings[0]!, "write token");
    assert(!warnings[0]!.includes("ghs_test_"));

    await cred.stop();
    // Token 1 was already revoked; stop revokes the rest of the issued set.
    assertEquals(gh.revoked, ["ghs_test_2", "ghs_test_3", "ghs_test_4"]);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("a valid probe changes nothing and mints nothing, probes again at each interval, and stop clears the probe timer", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];

    const cred = await startRunCredential(
      { dir, repository: REPO },
      depsFor(
        keyPath,
        clock,
        gh,
        warnings,
        recordingProbe(probed, () => VALID),
      ),
    );

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 2 && clock.pendingDelays().includes(5 * MINUTE),
      "first pair of probes answered and the next one scheduled",
    );
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 4 && clock.pendingDelays().includes(5 * MINUTE),
      "second pair of probes answered and the next one scheduled",
    );
    assertEquals(probed, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_1",
      "ghs_test_2",
    ]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("an unknown or rejected probe changes nothing, warns with its cause and no token text, and is retried at the next interval", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const unavailable: TokenProbeResult = {
      kind: "unknown",
      cause: "GitHub API returned 503 checking the agent token",
    };
    // The first probe throws; every later one answers "unknown".
    const probe: Probe = (token) => {
      probed.push(token);
      return probed.length === 1
        ? Promise.reject(new Error("network down"))
        : Promise.resolve(unavailable);
    };

    const cred = await startRunCredential(
      { dir, repository: REPO },
      depsFor(keyPath, clock, gh, warnings, probe),
    );

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 2 && clock.pendingDelays().includes(5 * MINUTE),
      "rejected probe warned as unknown, next one scheduled",
    );
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 4 && clock.pendingDelays().includes(5 * MINUTE),
      "unknown probes warned, next one scheduled",
    );
    assertEquals(probed, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_1",
      "ghs_test_2",
    ]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(cred.currentReadToken(), "ghs_test_2");
    assertEquals(warnings, [
      "[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub write token scoped to acme/widgets: network down. The tokens stay in use and are checked again in 5 minutes.",
      "[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub read token scoped to acme/widgets: GitHub API returned 503 checking the agent token. The tokens stay in use and are checked again in 5 minutes.",
      "[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub write token scoped to acme/widgets: GitHub API returned 503 checking the agent token. The tokens stay in use and are checked again in 5 minutes.",
      "[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not check the agent GitHub read token scoped to acme/widgets: GitHub API returned 503 checking the agent token. The tokens stay in use and are checked again in 5 minutes.",
    ]);
    assert(!warnings.some((warning) => warning.includes("ghs_test_")));

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
  });
});

Deno.test("a revoked token whose every refresh attempt fails is removed at once after the retries, with no probe left pending and only the continued retry scheduled", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];

    const cred = await startRunCredential(
      { dir, repository: REPO, continuedRetryIntervalMs: 7 * MINUTE },
      depsFor(
        keyPath,
        clock,
        gh,
        warnings,
        recordingProbe(
          probed,
          (token) => token === "ghs_test_1" ? REVOKED : VALID,
        ),
      ),
    );
    const file = cred.tokenFile;

    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    clock.advance(5 * MINUTE);
    // The default schedule is three retries: after 30s, 60s and 120s.
    for (const delay of [30_000, 60_000, 120_000]) {
      await settle(
        () => clock.pendingDelays().includes(delay),
        `retry wait of ${delay}ms`,
      );
      clock.advance(delay);
    }
    await settle(
      async () => (await readOrUndefined(file)) === undefined,
      "token file removed without waiting for expiry",
    );

    assertEquals(cred.currentToken(), undefined);
    // The only timer left is the continued retry of a refresh series.
    assertEquals(clock.pendingDelays(), [7 * MINUTE]);
    assertEquals(warnings.length, 2);
    assert(warnings[0]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]"));
    assert(
      warnings[1]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]"),
    );
    assertStringIncludes(warnings[1]!, "after 4 attempts");
    assertStringIncludes(warnings[1]!, "was revoked");
    assert(!warnings[1]!.includes("stays valid until"));
    assert(!warnings.some((warning) => warning.includes("ghs_test_")));

    // Nothing probes the revoked token again. The continued retry runs, but
    // GitHub still answers 500, so no token is minted.
    clock.advance(60 * MINUTE);
    await yieldToEventLoop();
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);

    await cred.stop();
    // Token 1 was already revoked, so stop must not revoke it again.
    assertEquals(gh.revoked, ["ghs_test_2"]);
    assertEquals(await readOrUndefined(file), undefined);
  });
});

Deno.test("a probe answer that arrives after a refresh has replaced the token is ignored: no extra mint and no warning", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    // The probe for token 1 stays unanswered until the test releases it.
    let releaseProbe: (answer: TokenProbeResult) => void = () => undefined;
    const probe: Probe = (token) => {
      probed.push(token);
      return new Promise<TokenProbeResult>((resolve) => {
        releaseProbe = resolve;
      });
    };

    const cred = await startRunCredential(
      { dir, repository: REPO },
      depsFor(keyPath, clock, gh, warnings, probe),
    );
    clock.advance(5 * MINUTE);
    assertEquals(probed, ["ghs_test_1"]);

    // A refresh replaces pair 1 while the probe for write token 1 is still out.
    assertEquals(await cred.refresh(), true);
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(cred.currentReadToken(), "ghs_test_4");

    releaseProbe(REVOKED);
    await yieldToEventLoop();

    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_3\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_4\n");
    assertEquals(cred.currentToken(), "ghs_test_3");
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

Deno.test("probeInstallationToken maps 200 to valid, 401 to revoked, and any other answer to unknown with its status as the cause", async () => {
  const cases: Array<[number, TokenProbeResult]> = [
    [200, VALID],
    [401, REVOKED],
    [503, {
      kind: "unknown",
      cause: "GitHub API returned 503 checking the agent token",
    }],
    [404, {
      kind: "unknown",
      cause: "GitHub API returned 404 checking the agent token",
    }],
  ];
  for (const [status, expected] of cases) {
    const fake: FetchFn = () =>
      Promise.resolve(json(status, { message: "answer" }));
    assertEquals(
      await probeInstallationToken("ghs_test_probe", fake),
      expected,
      `status ${status}`,
    );
  }
});

Deno.test("probeInstallationToken treats a fetch that throws as unknown, with the error named as the cause", async () => {
  const fake: FetchFn = () => Promise.reject(new Error("socket hang up"));
  assertEquals(await probeInstallationToken("ghs_test_probe", fake), {
    kind: "unknown",
    cause: "the check request failed: socket hang up",
  });
});

Deno.test("probeInstallationToken keeps the cause of a failed request intact when the token is empty (Issue #5879)", async () => {
  const fake: FetchFn = () => Promise.reject(new Error("connection reset"));
  assertEquals(await probeInstallationToken("", fake), {
    kind: "unknown",
    cause: "the check request failed: connection reset",
  });
});

/**
 * A GitHub stand-in for the probe. It answers 200 only to a GET of the
 * installation-repositories URL carrying `Bearer <accepted>`, 401 to any other
 * bearer on that URL, and 404 to every other request. Every URL it is asked
 * for is recorded in `urls`.
 */
function probeFake(accepted: string, urls: string[]): FetchFn {
  return (input, init) => {
    const url = String(input);
    urls.push(url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" || url !== PROBE_URL) {
      return Promise.resolve(json(404, { message: "Not Found" }));
    }
    const authorization = new Headers(init?.headers).get("Authorization");
    if (authorization !== `Bearer ${accepted}`) {
      return Promise.resolve(json(401, { message: "Bad credentials" }));
    }
    return Promise.resolve(json(200, { total_count: 0, repositories: [] }));
  };
}

Deno.test("probeInstallationToken reports valid only for the token it is given, and revoked for another, with no token text in the URL", async () => {
  const urls: string[] = [];
  const fake = probeFake("ghs_test_probe", urls);

  assertEquals(await probeInstallationToken("ghs_test_probe", fake), VALID);
  assertEquals(await probeInstallationToken("ghs_test_other", fake), REVOKED);
  assert(!urls.some((url) => url.includes("ghs_test_")));
});

Deno.test("provisionAgentGhCredential replaces a token the probe finds revoked, and the file the agent's env names holds the new one", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const credDir = `${dir}/run-a`;
    await Deno.mkdir(credDir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];

    await withStubbedFetch(gh.fetch, async () => {
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: REPO,
        phase: undefined,
        appConfig: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: keyPath,
        },
        warn: (message) => {
          warnings.push(message);
        },
        makeDir: () => Promise.resolve(credDir),
        deps: {
          checkDefaultBranch: () => Promise.resolve({ kind: "protected" }),
          clock,
          probe: (token: string): Promise<TokenProbeResult> =>
            Promise.resolve(token === "ghs_test_1" ? REVOKED : VALID),
        },
      });
      assert(outcome.kind === "provisioned");
      assertEquals(outcome.env[AGENT_GH_TOKEN_FILE_ENV], outcome.tokenFile);

      clock.advance(5 * MINUTE);
      // stop() revokes only a pair the credential has taken up, and it re-arms
      // its timers once it has: wait for both files and the re-arm.
      await settle(
        async () =>
          (await readOrUndefined(outcome.tokenFile)) === "ghs_test_3\n" &&
          (await readOrUndefined(outcome.readTokenFile)) === "ghs_test_4\n" &&
          clock.pendingCount() > 0,
        "the files hold ghs_test_3 and ghs_test_4 and the credential has re-armed",
      );
      // The attempt's tail sets the held pair after the read file, so yield first.
      await yieldToEventLoop();
      assertEquals(gh.minted, [
        "ghs_test_1",
        "ghs_test_2",
        "ghs_test_3",
        "ghs_test_4",
      ]);
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0]!, REPO);

      await outcome.stop();
    });
    // Token 1 was already revoked; stop revokes the rest.
    assertEquals(gh.revoked, ["ghs_test_2", "ghs_test_3", "ghs_test_4"]);
    assertEquals(await exists(credDir), false);
  });
});

Deno.test("provisionAgentGhCredential with no probe injected uses the production probe: a 401 from GitHub replaces the token and warns, and stop removes the directory", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const credDir = `${dir}/run-production-probe`;
    await Deno.mkdir(credDir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    // Only the production probe reaches globalThis.fetch: it gets 401 for
    // token 1 and 404 for everything else. Mint and revoke are injected
    // below and use `gh` directly, so they never reach this stub.
    const stub: FetchFn = (input, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      const probeOfTokenOne = String(input) === PROBE_URL &&
        (init?.method ?? "GET").toUpperCase() === "GET" &&
        authorization === "Bearer ghs_test_1";
      return Promise.resolve(
        probeOfTokenOne
          ? json(401, { message: "Bad credentials" })
          : json(404, { message: "Not Found" }),
      );
    };

    await withStubbedFetch(stub, async () => {
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: REPO,
        phase: undefined,
        appConfig: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: keyPath,
        },
        warn: (message) => {
          warnings.push(message);
        },
        makeDir: () => Promise.resolve(credDir),
        deps: {
          checkDefaultBranch: () => Promise.resolve({ kind: "protected" }),
          mintWrite: productionRunTokenMinter({
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
            repository: REPO,
            fetchFn: gh.fetch,
          }),
          mintRead: productionRunReadTokenMinter({
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
            fetchFn: gh.fetch,
          }),
          revoke: (token: string) => revokeInstallationToken(token, gh.fetch),
          clock,
        },
      });
      assert(outcome.kind === "provisioned");
      const tokenFile = outcome.env[AGENT_GH_TOKEN_FILE_ENV];
      assert(tokenFile !== undefined);

      try {
        clock.advance(5 * MINUTE);
        // stop() revokes only a pair the credential has taken up, and it re-arms
        // its timers once it has: wait for both files and the next refresh timer.
        await settle(
          async () =>
            (await readOrUndefined(tokenFile)) === "ghs_test_3\n" &&
            (await readOrUndefined(outcome.readTokenFile)) === "ghs_test_4\n" &&
            clock.pendingDelays().includes(45 * MINUTE),
          "the files hold ghs_test_3 and ghs_test_4, with the next refresh scheduled",
        );
        assertEquals(gh.minted, [
          "ghs_test_1",
          "ghs_test_2",
          "ghs_test_3",
          "ghs_test_4",
        ]);
        assert(
          warnings.some((warning) =>
            warning.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]")
          ),
        );
      } finally {
        await outcome.stop();
      }
    });
    // Token 1 was already revoked; stop revokes the rest.
    assertEquals(gh.revoked, ["ghs_test_2", "ghs_test_3", "ghs_test_4"]);
    assertEquals(clock.pendingCount(), 0);
    assertEquals(await exists(credDir), false);
  });
});
