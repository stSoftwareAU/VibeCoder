/**
 * Issue #5973: the host selection is primed with the label the last run
 * found spent. The run's usage-limit signal lives in the work volume, which
 * the host cannot read, so the run names the label in its quota-pause marker
 * (the host-shared log directory), the host restart-backoff keeps it under
 * the staging root, outside every container mount, and the next launch plan
 * leaves it out of its selection
 * (`provider_credential_stage_5973_test.ts`).
 */

import { assertEquals, assertRejects } from "@std/assert";
import { createContainerRestartBackoffCommand } from "../commands/container_restart_backoff.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  consumeQuotaPauseMarker,
  QUOTA_PAUSE_EXIT_STATUS,
  writeQuotaPauseMarker,
} from "../lib/quota_pause.ts";
import {
  HOST_SPENT_CREDENTIAL_FILE,
  MAX_CREDENTIAL_INPUT_BYTES,
  providerCredentialStageRoot,
  readHostSpentCredential,
  recordHostSpentCredential,
} from "../lib/provider_credential_stage.ts";

async function recordOutcome(
  home: string,
  logDir: string,
): Promise<string> {
  // The host home is injected, so no process-wide state is touched.
  const result = await createContainerRestartBackoffCommand((name) =>
    name === "HOME" ? home : undefined
  ).execute({
    "exit-status": QUOTA_PAUSE_EXIT_STATUS,
    "work-dir": `${home}/work`,
    "log-dir": logDir,
    "state-dir": `${home}/state`,
    "termination-file": `${home}/termination.json`,
    "phase-file": `${home}/phase`,
    "base-sleep-seconds": 60,
    "quota-pause-sleep-seconds": 3600,
  }, buildDefaultWorkerConfig());
  return result.message ?? "";
}

Deno.test({
  name:
    "Issue #5973: the restart-backoff keeps the spent label a quota pause names on the host, outside every container's staged directory",
  permissions: { read: true, write: true, env: true, run: true },
  async fn() {
    const home = await Deno.makeTempDir({ prefix: "vibe-5973-spent-" });
    const logDir = `${home}/logs`;
    await Deno.mkdir(logDir, { recursive: true });
    const stageRoot = providerCredentialStageRoot(home);
    const resetEpochMs = Date.now() + 3_600_000;
    try {
      // Control: a quota pause that names no spent credential records none.
      await writeQuotaPauseMarker(logDir, {
        declaredAtMs: Date.now(),
        reason: "every provider is out of quota",
      });
      await recordOutcome(home, logDir);
      assertEquals(await readHostSpentCredential(stageRoot, Date.now()), null);

      await writeQuotaPauseMarker(logDir, {
        declaredAtMs: Date.now(),
        reason: "held credential exhausted",
        spentCredential: { label: "provider", resetEpochMs },
      });
      // The run ended only so the host reselects: the supervisor's sleep is
      // the base cadence, not the hour-long quota pause, so the next plan
      // re-probes the pool live without the spent label (review of #5988).
      assertEquals(await recordOutcome(home, logDir), "60");
      assertEquals(await readHostSpentCredential(stageRoot, Date.now()), {
        label: "provider",
        resetEpochMs,
      });
      // It sits in the staging root itself, where no container is mounted,
      // and holds a label and a time only.
      const entries: string[] = [];
      for await (const entry of Deno.readDir(stageRoot)) {
        entries.push(entry.name);
      }
      assertEquals(entries, [HOST_SPENT_CREDENTIAL_FILE]);
      if (Deno.build.os !== "windows") {
        assertEquals(
          (await Deno.stat(`${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`))
            .mode! & 0o777,
          0o600,
        );
      }
      // Once the window has reopened the record selects nothing.
      assertEquals(
        await readHostSpentCredential(stageRoot, resetEpochMs),
        null,
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
});

Deno.test("Issue #5973: a quota-pause marker's spent label is carried only when it is a credential file stem", async () => {
  const logDir = await Deno.makeTempDir({ prefix: "vibe-5973-marker-" });
  const resetEpochMs = Date.now() + 3_600_000;
  try {
    await writeQuotaPauseMarker(logDir, {
      declaredAtMs: Date.now(),
      reason: "held credential exhausted",
      spentCredential: { label: "provider-2", resetEpochMs },
    });
    assertEquals(
      (await consumeQuotaPauseMarker(logDir))?.spentCredential,
      { label: "provider-2", resetEpochMs },
    );
    // The log directory is shared with the container: a path is dropped.
    await writeQuotaPauseMarker(logDir, {
      declaredAtMs: Date.now(),
      reason: "held credential exhausted",
      spentCredential: { label: "../provider", resetEpochMs },
    });
    const marker = await consumeQuotaPauseMarker(logDir, { warn: () => {} });
    assertEquals(marker?.reason, "held credential exhausted");
    assertEquals(marker?.spentCredential, undefined);
  } finally {
    await Deno.remove(logDir, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent record expires seven days after the host accepted it, however often it is read, and a nearer reset is unchanged", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-clamp-" });
  const acceptedMs = 1_800_000_000_000;
  const day = 24 * 3_600_000;
  try {
    // An overlong reset from the container-writable marker, accepted once and
    // never rewritten.
    await recordHostSpentCredential(stageRoot, {
      label: "provider",
      resetEpochMs: acceptedMs + 30 * day,
    }, acceptedMs);
    // Launch after launch reads the same record: the expiry stays at the
    // acceptance time plus seven days, never each read's own now plus seven.
    for (
      const readAt of [acceptedMs, acceptedMs + 3 * day, acceptedMs + 6 * day]
    ) {
      assertEquals(await readHostSpentCredential(stageRoot, readAt), {
        label: "provider",
        resetEpochMs: acceptedMs + 7 * day,
      });
    }
    assertEquals(
      await readHostSpentCredential(stageRoot, acceptedMs + 7 * day),
      null,
    );
    assertEquals(
      await readHostSpentCredential(stageRoot, acceptedMs + 8 * day),
      null,
    );

    // A nearer valid reset is kept as it is, and expires at that reset.
    await recordHostSpentCredential(stageRoot, {
      label: "provider-2",
      resetEpochMs: acceptedMs + 3_600_000,
    }, acceptedMs);
    assertEquals(await readHostSpentCredential(stageRoot, acceptedMs), {
      label: "provider-2",
      resetEpochMs: acceptedMs + 3_600_000,
    });
    assertEquals(
      await readHostSpentCredential(stageRoot, acceptedMs + 3_600_000),
      null,
    );
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent record without the host's acceptance time is refused, so an unbounded record cannot be planted", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-noaccept-" });
  try {
    await Deno.writeTextFile(
      `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`,
      JSON.stringify({
        label: "provider",
        resetEpochMs: Date.now() + 3_600_000,
      }),
    );
    assertEquals(await readHostSpentCredential(stageRoot, Date.now()), null);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent record over the read cap answers null, and one within it is read", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-cap-" });
  const nowMs = Date.now();
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  const record = JSON.stringify({
    label: "provider",
    resetEpochMs: nowMs + 3_600_000,
    recordedEpochMs: nowMs,
  });
  try {
    // Control: padded to exactly the cap, still read.
    await Deno.writeTextFile(
      path,
      record.padEnd(MAX_CREDENTIAL_INPUT_BYTES, " "),
    );
    assertEquals(
      (await readHostSpentCredential(stageRoot, nowMs))?.label,
      "provider",
    );
    // One byte over: refused before it is parsed.
    await Deno.writeTextFile(
      path,
      record.padEnd(MAX_CREDENTIAL_INPUT_BYTES + 1, " "),
    );
    assertEquals(await readHostSpentCredential(stageRoot, nowMs), null);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a malformed spent record answers null without throwing", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-bad-" });
  try {
    await Deno.writeTextFile(
      `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`,
      "{not json",
    );
    assertEquals(await readHostSpentCredential(stageRoot, Date.now()), null);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a 65-character spent label is refused and a 64-character one is accepted", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-len-" });
  const resetEpochMs = Date.now() + 3_600_000;
  try {
    await assertRejects(() =>
      recordHostSpentCredential(stageRoot, {
        label: "a".repeat(65),
        resetEpochMs,
      })
    );
    await recordHostSpentCredential(stageRoot, {
      label: "a".repeat(64),
      resetEpochMs,
    });
    assertEquals(
      (await readHostSpentCredential(stageRoot, Date.now()))?.label,
      "a".repeat(64),
    );
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});
