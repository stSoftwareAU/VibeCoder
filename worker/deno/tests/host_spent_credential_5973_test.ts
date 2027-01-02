/**
 * Issue #5973: the host selection is primed with each label the last runs
 * found spent. Each run's usage-limit signal lives in the work volume, which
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
  readHostSpentCredentials,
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
      assertEquals(await readHostSpentCredentials(stageRoot, Date.now()), []);

      await writeQuotaPauseMarker(logDir, {
        declaredAtMs: Date.now(),
        reason: "held credential exhausted",
        spentCredential: { label: "provider", resetEpochMs },
      });
      // The run ended only so the host reselects: the supervisor's sleep is
      // the base cadence, not the hour-long quota pause, so the next plan
      // re-probes the pool live without the spent label (review of #5988).
      assertEquals(await recordOutcome(home, logDir), "60");
      assertEquals(await readHostSpentCredentials(stageRoot, Date.now()), [{
        label: "provider",
        resetEpochMs,
      }]);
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
        await readHostSpentCredentials(stageRoot, resetEpochMs),
        [],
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
      assertEquals(await readHostSpentCredentials(stageRoot, readAt), [{
        label: "provider",
        resetEpochMs: acceptedMs + 7 * day,
      }]);
    }
    assertEquals(
      await readHostSpentCredentials(stageRoot, acceptedMs + 7 * day),
      [],
    );
    assertEquals(
      await readHostSpentCredentials(stageRoot, acceptedMs + 8 * day),
      [],
    );

    // A nearer valid reset is kept as it is, and expires at that reset (on a
    // fresh file, so the earlier label's entry is not in the list).
    await Deno.remove(`${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`);
    await recordHostSpentCredential(stageRoot, {
      label: "provider-2",
      resetEpochMs: acceptedMs + 3_600_000,
    }, acceptedMs);
    assertEquals(await readHostSpentCredentials(stageRoot, acceptedMs), [{
      label: "provider-2",
      resetEpochMs: acceptedMs + 3_600_000,
    }]);
    assertEquals(
      await readHostSpentCredentials(stageRoot, acceptedMs + 3_600_000),
      [],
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
    assertEquals(await readHostSpentCredentials(stageRoot, Date.now()), []);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent record over the read cap answers an empty list, and one within it is read", async () => {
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
      (await readHostSpentCredentials(stageRoot, nowMs)).map((e) => e.label),
      ["provider"],
    );
    // One byte over: refused before it is parsed.
    await Deno.writeTextFile(
      path,
      record.padEnd(MAX_CREDENTIAL_INPUT_BYTES + 1, " "),
    );
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), []);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a malformed spent record answers an empty list without throwing", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-bad-" });
  try {
    await Deno.writeTextFile(
      `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`,
      "{not json",
    );
    assertEquals(await readHostSpentCredentials(stageRoot, Date.now()), []);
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
      (await readHostSpentCredentials(stageRoot, Date.now())).map((e) =>
        e.label
      ),
      ["a".repeat(64)],
    );
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: records for different labels are all kept and returned", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-many-" });
  const nowMs = Date.now();
  try {
    for (const label of ["provider", "provider-2"]) {
      await recordHostSpentCredential(stageRoot, {
        label,
        resetEpochMs: nowMs + 3_600_000,
      }, nowMs);
    }
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), [
      { label: "provider", resetEpochMs: nowMs + 3_600_000 },
      { label: "provider-2", resetEpochMs: nowMs + 3_600_000 },
    ]);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: re-recording a label replaces its entry rather than duplicating it", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-replace-" });
  const nowMs = Date.now();
  try {
    await recordHostSpentCredential(stageRoot, {
      label: "provider",
      resetEpochMs: nowMs + 3_600_000,
    }, nowMs);
    await recordHostSpentCredential(stageRoot, {
      label: "provider",
      resetEpochMs: nowMs + 7_200_000,
    }, nowMs);
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), [
      { label: "provider", resetEpochMs: nowMs + 7_200_000 },
    ]);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: an old single-record file from the previous release is still read as one entry", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-old-" });
  const nowMs = Date.now();
  try {
    await Deno.writeTextFile(
      `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`,
      JSON.stringify({
        label: "provider",
        resetEpochMs: nowMs + 3_600_000,
        recordedEpochMs: nowMs,
      }),
    );
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), [
      { label: "provider", resetEpochMs: nowMs + 3_600_000 },
    ]);
    // Recording on top of the old shape keeps the old entry.
    await recordHostSpentCredential(stageRoot, {
      label: "provider-2",
      resetEpochMs: nowMs + 3_600_000,
    }, nowMs);
    assertEquals(
      (await readHostSpentCredentials(stageRoot, nowMs)).map((e) => e.label),
      ["provider", "provider-2"],
    );
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a list with one malformed entry keeps the valid one", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-partial-" });
  const nowMs = Date.now();
  try {
    await Deno.writeTextFile(
      `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`,
      JSON.stringify({
        version: 2,
        entries: [
          {
            label: "../bad",
            resetEpochMs: nowMs + 3_600_000,
            recordedEpochMs: nowMs,
          },
          {
            label: "provider-2",
            resetEpochMs: nowMs + 3_600_000,
            recordedEpochMs: nowMs,
          },
        ],
      }),
    );
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), [
      { label: "provider-2", resetEpochMs: nowMs + 3_600_000 },
    ]);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: the spent list is capped at 16 entries, keeping the newest", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-capn-" });
  const nowMs = Date.now();
  try {
    for (let i = 0; i < 18; i++) {
      await recordHostSpentCredential(stageRoot, {
        label: `provider-${i}`,
        resetEpochMs: nowMs + 3_600_000,
      }, nowMs);
    }
    const labels = (await readHostSpentCredentials(stageRoot, nowMs)).map((e) =>
      e.label
    );
    assertEquals(labels.length, 16);
    assertEquals(labels[0], "provider-2");
    assertEquals(labels[15], "provider-17");
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent file with a wrong version, no version, or a bare array is refused, and a valid one is then read", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-shape-" });
  const nowMs = Date.now();
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  const entry = {
    label: "provider",
    resetEpochMs: nowMs + 3_600_000,
    recordedEpochMs: nowMs,
  };
  try {
    for (
      const shape of [
        { version: 2, entries: "x" },
        { entries: [entry] },
        [entry],
      ]
    ) {
      await Deno.writeTextFile(path, JSON.stringify(shape));
      assertEquals(
        await readHostSpentCredentials(stageRoot, nowMs),
        [],
        JSON.stringify(shape),
      );
    }
    await Deno.writeTextFile(
      path,
      JSON.stringify({ version: 2, entries: [entry] }),
    );
    assertEquals(await readHostSpentCredentials(stageRoot, nowMs), [
      { label: "provider", resetEpochMs: nowMs + 3_600_000 },
    ]);
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test("Issue #5973: recording drops an entry already expired in the file", async () => {
  const stageRoot = await Deno.makeTempDir({ prefix: "vibe-5973-expired-" });
  const nowMs = Date.now();
  const path = `${stageRoot}/${HOST_SPENT_CREDENTIAL_FILE}`;
  try {
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 2,
        entries: [{
          label: "provider",
          resetEpochMs: nowMs,
          recordedEpochMs: nowMs - 3_600_000,
        }],
      }),
    );
    await recordHostSpentCredential(stageRoot, {
      label: "provider-2",
      resetEpochMs: nowMs + 3_600_000,
    }, nowMs);
    const raw = JSON.parse(await Deno.readTextFile(path));
    assertEquals(
      raw.entries.map((e: { label: string }) => e.label),
      ["provider-2"],
    );
  } finally {
    await Deno.remove(stageRoot, { recursive: true });
  }
});

Deno.test({
  name:
    "Issue #6666: a spent label that cannot be recorded is said on stderr and leaves the outcome and the sleep alone",
  permissions: { read: true, write: true, env: true, run: true },
  async fn() {
    const home = await Deno.makeTempDir({ prefix: "vibe-6666-spent-" });
    const logDir = `${home}/logs`;
    await Deno.mkdir(logDir, { recursive: true });
    // A file where the staging root's parent should be: the record cannot
    // be written.
    await Deno.writeTextFile(`${home}/.vibe-coder`, "not a directory");
    const errors: string[] = [];
    const originalError = console.error;
    try {
      console.error = (...args: unknown[]) => errors.push(args.join(" "));
      await writeQuotaPauseMarker(logDir, {
        declaredAtMs: Date.now(),
        reason: "held credential exhausted",
        spentCredential: { label: "provider", resetEpochMs: Date.now() + 1 },
      });
      assertEquals(await recordOutcome(home, logDir), "60");
      assertEquals(
        errors.filter((line) =>
          line.includes("could not record the spent credential provider")
        ).length,
        1,
        errors.join("\n"),
      );
    } finally {
      console.error = originalError;
      await Deno.remove(home, { recursive: true });
    }
  },
});
