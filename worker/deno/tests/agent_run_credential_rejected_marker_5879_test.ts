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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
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

Deno.test("a rejected marker makes the credential probe at once, and a 401 replaces the pair well before the 5-minute probe (Issue #5879)", async () => {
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

Deno.test("a rejected marker whose probe answers valid leaves the tokens unchanged and mints nothing (Issue #5879)", async () => {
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

Deno.test("with no rejected marker the checks over three intervals probe and mint nothing, and a marker written then is probed at the next interval (Issue #5879)", async () => {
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

    for (let check = 1; check <= 3; check++) {
      clock.advance(CHECK_MS);
      await settle(
        () => clock.pendingDelays().includes(CHECK_MS),
        `check ${check} ran and the next one is scheduled`,
      );
      assertEquals(probed, []);
      assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    }
    assertEquals(await exists(cred.rejectedMarkerFile), false);

    // Positive control: the same checks probe once a marker is there.
    await Deno.writeTextFile(cred.rejectedMarkerFile, "");
    clock.advance(CHECK_MS);
    await settle(
      async () =>
        probed.length === 2 && !(await exists(cred.rejectedMarkerFile)),
      "the next check took the marker and probed both tokens",
    );
    assertEquals(probed, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("after stop, the rejected marker is no longer checked (Issue #5879)", async () => {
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

Deno.test("a rejected marker found while a refresh is in flight is taken without a probe, since the refresh replaces the pair anyway (Issue #5879)", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const deps = depsFor(
      keyPath,
      clock,
      gh,
      warnings,
      recordingProbe(probed, () => VALID),
    );
    // Once `gate.hold` is set, the next write mint waits for the test to release it.
    const gate: { hold?: Promise<void> } = {};
    const cred = await startRunCredential({ dir, repository: REPO }, {
      ...deps,
      mintWrite: async () => {
        if (gate.hold !== undefined) await gate.hold;
        return await deps.mintWrite();
      },
    });

    const release = Promise.withResolvers<void>();
    gate.hold = release.promise;
    const refreshed = cred.refresh();
    await Deno.writeTextFile(cred.rejectedMarkerFile, "");
    clock.advance(CHECK_MS);
    await settle(
      async () =>
        !(await exists(cred.rejectedMarkerFile)) &&
        clock.pendingDelays().includes(CHECK_MS),
      "the check took the marker and scheduled the next one",
    );
    assertEquals(probed, []);

    release.resolve();
    assertEquals(await refreshed, true);
    assertEquals(cred.currentToken(), "ghs_test_3");
    assertEquals(probed, []);
    assertEquals(warnings, []);

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("a rejected marker that cannot be removed warns once with the cause, probes nothing, and the checks continue (Issue #5879)", async () => {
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
    // A non-empty directory in the marker's place cannot be removed.
    await Deno.mkdir(cred.rejectedMarkerFile);
    await Deno.writeTextFile(`${cred.rejectedMarkerFile}/blocker`, "");

    // The agent can keep the marker unremovable for the whole run, so the
    // failure is reported once rather than every 15 seconds.
    for (let check = 1; check <= 3; check++) {
      clock.advance(CHECK_MS);
      await settle(
        () => clock.pendingDelays().includes(CHECK_MS),
        `check ${check} ran and the next one is scheduled`,
      );
      await yieldToEventLoop();
    }
    assertEquals(warnings.length, 1, warnings.join("\n"));
    const [warning = ""] = warnings;
    assert(
      warning.startsWith(
        "[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED] could not remove the rejected-token marker for acme/widgets: ",
      ),
      warning,
    );
    assertStringIncludes(warning, "not empty");
    assert(!warning.includes("ghs_test_"));
    assertEquals(probed, []);
    assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);

    // The checks still run: a marker that can be removed is probed at the next.
    await Deno.remove(cred.rejectedMarkerFile, { recursive: true });
    await Deno.writeTextFile(cred.rejectedMarkerFile, "");
    clock.advance(CHECK_MS);
    await settle(() => probed.length > 0, "the next check probed");
    assertEquals(warnings.length, 1, warnings.join("\n"));

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("once a failed refresh removes the pair the marker checks stop, and the next written pair starts them again (Issue #5879)", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const marker = `${dir}/gh-token-rejected`;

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

    // The marker's probe finds the write token revoked, and every refresh fails.
    gh.failingPosts = { status: 500, remaining: Number.POSITIVE_INFINITY };
    await Deno.writeTextFile(marker, "");
    clock.advance(CHECK_MS);
    for (const delay of [30_000, 60_000, 120_000]) {
      await settle(
        () => clock.pendingDelays().includes(delay),
        `retry wait of ${delay}ms`,
      );
      clock.advance(delay);
    }
    await settle(
      async () => (await readOrUndefined(cred.tokenFile)) === undefined,
      "the revoked pair's files removed",
    );
    assertEquals(cred.currentToken(), undefined);
    // Only the continued retry is left: no marker check runs with no pair.
    assertEquals(clock.pendingDelays(), [7 * MINUTE]);

    await Deno.writeTextFile(marker, "");
    clock.advance(4 * CHECK_MS);
    for (let i = 0; i < 10; i++) await yieldToEventLoop();
    assertEquals(await exists(marker), true);
    assertEquals(probed, ["ghs_test_1"]);

    // The continued retry writes a new pair, which starts the checks again.
    gh.failingPosts = undefined;
    clock.advance(7 * MINUTE);
    await settle(
      () =>
        cred.currentToken() === "ghs_test_3" &&
        clock.pendingDelays().includes(CHECK_MS),
      "the new pair written and the marker check scheduled",
    );
    clock.advance(CHECK_MS);
    await settle(
      async () => probed.length === 3 && !(await exists(marker)),
      "the restarted check took the marker and probed",
    );
    assertEquals(probed, ["ghs_test_1", "ghs_test_3", "ghs_test_4"]);

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});

Deno.test("a rejected marker taken while the 5-minute probe is pending adds no second probe, so a 401 is reported once (Issue #5879)", async () => {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const warnings: string[] = [];
    const probed: string[] = [];
    const answer = Promise.withResolvers<void>();

    const cred = await startRunCredential(
      { dir, repository: REPO, rejectedCheckIntervalMs: CHECK_MS },
      depsFor(keyPath, clock, gh, warnings, async (token) => {
        probed.push(token);
        await answer.promise;
        return token === "ghs_test_1" ? REVOKED : VALID;
      }),
    );

    // The 5-minute probe asks about the write token and waits for GitHub.
    clock.advance(5 * MINUTE);
    await settle(
      () => probed.length === 1 && clock.pendingDelays().includes(CHECK_MS),
      "the 5-minute probe pending and the next marker check scheduled",
    );
    await Deno.writeTextFile(cred.rejectedMarkerFile, "");
    clock.advance(CHECK_MS);
    await settle(
      async () => !(await exists(cred.rejectedMarkerFile)),
      "the check took the marker",
    );
    for (let i = 0; i < 10; i++) await yieldToEventLoop();

    answer.resolve();
    await settle(
      () => cred.currentToken() === "ghs_test_3",
      "the revoked pair replaced",
    );
    assertEquals(probed, ["ghs_test_1"]);
    assertEquals(
      warnings.filter((w) => w.includes("[AGENT_GH_TOKEN_REVOKED]")).length,
      1,
    );
    assertEquals(gh.minted, [
      "ghs_test_1",
      "ghs_test_2",
      "ghs_test_3",
      "ghs_test_4",
    ]);

    await cred.stop();
    assertEquals(clock.pendingCount(), 0);
  });
});
