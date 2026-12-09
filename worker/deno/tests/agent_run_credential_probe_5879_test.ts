/**
 * Tests for the token probe in agent_run_credential.ts (Issue #5879).
 *
 * A probe checks the token a run holds with a read-only request. A 401 means
 * GitHub revoked that token, so the run replaces it through the same bounded
 * refresh series as the scheduled refresh, rather than waiting for expiry. Time
 * is the shared fake clock, fired by hand; GitHub is the shared fake fetch,
 * which answers with synthetic `ghs_test_*` tokens. No test touches the network
 * or waits on the wall clock.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGENT_GH_TOKEN_FILE_ENV,
  probeInstallationToken,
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

/** Run deps for `REPO`, minting from the fake GitHub and probing with `probe`. */
function depsFor(
  keyPath: string,
  clock: FakeClock,
  gh: FakeGitHub,
  warnings: string[],
  probe: Probe,
) {
  return {
    mint: productionRunTokenMinter({
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: keyPath,
      repository: REPO,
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
          (token) => token === "ghs_test_1" ? "revoked" : "valid",
        ),
      ),
    );
    assertEquals(cred.currentToken(), "ghs_test_1");

    // One probe interval after start, the probe finds token 1 revoked.
    clock.advance(5 * MINUTE);
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === "ghs_test_2\n",
      "file holds ghs_test_2",
    );
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(cred.currentToken(), "ghs_test_2");
    assertEquals(warnings.length, 1);
    assert(warnings[0]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]"));
    assertStringIncludes(warnings[0]!, REPO);
    assert(!warnings[0]!.includes("ghs_test_"));

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_2"]);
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
        recordingProbe(probed, () => "valid"),
      ),
    );

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 1 && clock.pendingDelays().includes(5 * MINUTE),
      "first probe answered and the next one scheduled",
    );
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 2 && clock.pendingDelays().includes(5 * MINUTE),
      "second probe answered and the next one scheduled",
    );
    assertEquals(probed, ["ghs_test_1", "ghs_test_1"]);
    assertEquals(gh.minted, ["ghs_test_1"]);
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1"]);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("an unknown or rejected probe changes nothing and is retried at the next interval", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    // The first probe throws; every later one answers "unknown".
    const probe: Probe = (token) => {
      probed.push(token);
      return probed.length === 1
        ? Promise.reject(new Error("network down"))
        : Promise.resolve("unknown");
    };

    const cred = await startRunCredential(
      { dir, repository: REPO },
      depsFor(keyPath, clock, gh, warnings, probe),
    );

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 1 && clock.pendingDelays().includes(5 * MINUTE),
      "rejected probe answered as unknown, next one scheduled",
    );
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");

    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 2 && clock.pendingDelays().includes(5 * MINUTE),
      "unknown probe answered, next one scheduled",
    );
    assertEquals(probed, ["ghs_test_1", "ghs_test_1"]);
    assertEquals(gh.minted, ["ghs_test_1"]);
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1"]);
  });
});

Deno.test("a revoked token whose every refresh attempt fails is removed at once after the retries, with no probe or refresh left pending", async () => {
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
          (token) => token === "ghs_test_1" ? "revoked" : "valid",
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
    assertEquals(clock.pendingCount(), 0);
    assertEquals(warnings.length, 2);
    assert(warnings[0]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]"));
    assert(
      warnings[1]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]"),
    );
    assertStringIncludes(warnings[1]!, "after 4 attempts");
    assertStringIncludes(warnings[1]!, "was revoked");
    assert(!warnings[1]!.includes("stays valid until"));
    assert(!warnings.some((warning) => warning.includes("ghs_test_")));

    // Nothing probes or refreshes the revoked token again.
    clock.advance(60 * MINUTE);
    await yieldToEventLoop();
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(gh.minted, ["ghs_test_1"]);

    await cred.stop();
    // Token 1 was already revoked, so stop must not revoke it again.
    assertEquals(gh.revoked, []);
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

    // A refresh replaces token 1 while the probe for token 1 is still out.
    assertEquals(await cred.refresh(), true);
    assertEquals(cred.currentToken(), "ghs_test_2");

    releaseProbe("revoked");
    await yieldToEventLoop();

    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_2");
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
  });
});

Deno.test("probeInstallationToken maps 200 to valid, 401 to revoked, and any other answer to unknown", async () => {
  const cases: Array<[number, TokenProbeResult]> = [
    [200, "valid"],
    [401, "revoked"],
    [503, "unknown"],
    [404, "unknown"],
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

Deno.test("probeInstallationToken treats a fetch that throws as unknown", async () => {
  const fake: FetchFn = () => Promise.reject(new Error("socket hang up"));
  assertEquals(await probeInstallationToken("ghs_test_probe", fake), "unknown");
});

Deno.test("probeInstallationToken sends a GET for one repository to the installation endpoint, with the token only as a bearer header", async () => {
  let seenUrl = "";
  let seenMethod = "";
  let seenAuthorization: string | null = null;
  const fake: FetchFn = (input, init) => {
    seenUrl = String(input);
    seenMethod = init?.method ?? "GET";
    seenAuthorization = new Headers(init?.headers).get("Authorization");
    return Promise.resolve(json(200, { total_count: 0, repositories: [] }));
  };

  assertEquals(await probeInstallationToken("ghs_test_probe", fake), "valid");
  assertEquals(
    seenUrl,
    "https://api.github.com/installation/repositories?per_page=1",
  );
  assertEquals(seenMethod, "GET");
  assertEquals(seenAuthorization, "Bearer ghs_test_probe");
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
          clock,
          probe: (token: string): Promise<TokenProbeResult> =>
            Promise.resolve(token === "ghs_test_1" ? "revoked" : "valid"),
        },
      });
      assert(outcome.kind === "provisioned");
      assertEquals(outcome.env[AGENT_GH_TOKEN_FILE_ENV], outcome.tokenFile);

      clock.advance(5 * MINUTE);
      await settle(
        async () =>
          (await readOrUndefined(outcome.tokenFile)) === "ghs_test_2\n",
        "the file the env names holds ghs_test_2",
      );
      assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0]!, REPO);

      await outcome.stop();
    });
    assertEquals(gh.revoked, ["ghs_test_2"]);
    assertEquals(await exists(credDir), false);
  });
});
