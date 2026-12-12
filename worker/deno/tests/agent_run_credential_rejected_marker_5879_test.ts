/**
 * Tests for the "token rejected" marker in agent_run_credential.ts
 * (Issue #5879).
 *
 * When GitHub refuses a credential git was given, git asks its credential
 * helper (the `gh` guard shim) to `erase` it, and the shim touches the run's
 * marker file. The credential checks for that marker every 15 seconds; a
 * marker makes it probe the held tokens at once instead of waiting for the
 * 5-minute probe, and only a probe that answers 401 replaces the pair, through
 * the same bounded refresh series. Time is the shared fake clock, fired by
 * hand; GitHub is the shared fake fetch, which answers with synthetic
 * `ghs_test_*` tokens. No test touches the network or waits on the wall clock.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import { assert, assertEquals } from "@std/assert";
import {
  productionRunReadTokenMinter,
  productionRunTokenMinter,
  revokeInstallationToken,
  startRunCredential,
  type TokenProbeResult,
} from "../lib/agent_run_credential.ts";
import {
  APP_ID,
  exists,
  FakeClock,
  FakeGitHub,
  INSTALLATION_ID,
  keyFile,
  MINUTE,
  readOrUndefined,
  settle,
  withTempDir,
  yieldToEventLoop,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);
/** The default wait between checks for the marker. */
const CHECK_MS = 15_000;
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

Deno.test("a rejected marker makes the credential probe at once, and a 401 replaces the pair well before the 5-minute probe", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const marker = `${dir}/gh-token-rejected`;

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
    // git's credential helper was told to erase the write token.
    await Deno.writeTextFile(marker, "");

    clock.advance(CHECK_MS);
    await settle(
      async () =>
        (await readOrUndefined(cred.tokenFile)) === "ghs_test_3\n" &&
        (await readOrUndefined(cred.readTokenFile)) === "ghs_test_4\n" &&
        cred.currentToken() === "ghs_test_3" &&
        cred.currentReadToken() === "ghs_test_4",
      "both files and memory hold the new pair",
    );
    assert(clock.now() - START < 5 * MINUTE);
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);
    // The marker is taken, so the next check does not probe again.
    assertEquals(await exists(marker), false);
    assertEquals(cred.rejectedMarkerFile, marker);
    assertEquals(warnings.length, 1);
    assert(warnings[0]!.startsWith("[SECURITY] [AGENT_GH_TOKEN_REVOKED]"));

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("a rejected marker whose probe answers valid leaves the tokens unchanged and mints nothing", async () => {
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
    await Deno.writeTextFile(cred.rejectedMarkerFile, "");

    clock.advance(CHECK_MS);
    await settle(
      async () =>
        probed.length === 2 && !(await exists(cred.rejectedMarkerFile)) &&
        clock.pendingDelays().includes(CHECK_MS),
      "both tokens probed, the marker taken and the next check scheduled",
    );
    assertEquals(probed, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(await Deno.readTextFile(cred.tokenFile), "ghs_test_1\n");
    assertEquals(await Deno.readTextFile(cred.readTokenFile), "ghs_test_2\n");
    assertEquals(cred.currentToken(), "ghs_test_1");
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(gh.revoked, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("with no rejected marker the check runs every interval and probes nothing", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const taken: string[] = [];

    const cred = await startRunCredential(
      { dir, repository: REPO },
      {
        ...depsFor(
          keyPath,
          clock,
          gh,
          warnings,
          recordingProbe(probed, () => VALID),
        ),
        takeRejectedMarker: (path: string) => {
          taken.push(path);
          return Promise.resolve(false);
        },
      },
    );

    for (let check = 1; check <= 3; check++) {
      clock.advance(CHECK_MS);
      await settle(
        () =>
          taken.length === check && clock.pendingDelays().includes(CHECK_MS),
        `check ${check} ran and the next one is scheduled`,
      );
    }
    assertEquals(taken, [
      cred.rejectedMarkerFile,
      cred.rejectedMarkerFile,
      cred.rejectedMarkerFile,
    ]);
    assertEquals(probed, []);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("after stop, the rejected marker is no longer checked", async () => {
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
    const marker = cred.rejectedMarkerFile;
    await Deno.writeTextFile(marker, "");
    clock.advance(CHECK_MS);
    await settle(
      async () => probed.length === 2 && !(await exists(marker)),
      "the check before stop probed and took the marker",
    );

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
    await Deno.writeTextFile(marker, "");
    clock.advance(5 * CHECK_MS);
    for (let i = 0; i < 10; i++) await yieldToEventLoop();
    assertEquals(probed, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(await exists(marker), true);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
  });
});
