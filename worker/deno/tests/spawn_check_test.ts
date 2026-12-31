/**
 * The reply handling around `vibecoder spawn-check`: nothing but a well-formed
 * report may read as a scan. A stub `vibecoder` on PATH stands in for the
 * binary.
 *
 * Australian English spelling used throughout.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { scanDirectoriesForGhSpawn } from "../lib/gh_spawn_chokepoint_check.ts";
import { scanDirectoriesForSpawnTimeout } from "../lib/spawn_timeout_check.ts";

/** Run `body` with an environment whose `vibecoder` is the given script. */
async function withStub(
  script: string | null,
  body: (env: Record<string, string>) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    if (script !== null) {
      await writeExecutableScript(
        `${dir}/vibecoder`,
        `#!/bin/sh\n${script}\n`,
      );
    }
    await body({ PATH: dir });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const prints = (reply: string) => `printf '%s\\n' '${reply}'`;

const MALFORMED: [string, string][] = [
  ['{"violations":[]}', "`filesScanned`"],
  ['{"filesScanned":"3","violations":[]}', "`filesScanned`"],
  ['{"filesScanned":3}', "`violations`"],
  ['{"filesScanned":3,"violations":{}}', "`violations`"],
  [
    '{"filesScanned":1,"violations":[{"file":"a.ts","text":"x"}]}',
    "`violations[0].line`",
  ],
  [
    '{"filesScanned":1,"violations":[{"line":1,"text":"x"}]}',
    "`violations[0].file`",
  ],
  [
    '{"filesScanned":1,"violations":[{"file":"a.ts","line":1}]}',
    "`violations[0].text`",
  ],
  ["spawn-check says hello", "`stdout`"],
  ["", "`stdout`"],
];

Deno.test("spawn-check - a malformed reply is rejected naming the field", async () => {
  for (const [reply, field] of MALFORMED) {
    await withStub(prints(reply), async (env) => {
      await assertRejects(
        () => scanDirectoriesForGhSpawn("/root", ["lib"], env),
        Error,
        field,
        reply,
      );
    });
  }
});

Deno.test("spawn-check - a timeout violation without its kind is rejected", async () => {
  const reply =
    '{"filesScanned":1,"violations":[{"file":"a.ts","line":1,"text":"x"}]}';
  await withStub(prints(reply), async (env) => {
    await assertRejects(
      () => scanDirectoriesForSpawnTimeout("/root", ["lib"], env),
      Error,
      "`violations[0].kind`",
    );
  });
});

Deno.test("spawn-check - the binary on the given PATH is the one run", async () => {
  await withStub(
    prints('{"filesScanned":7,"violations":[]}'),
    async (env) => {
      assertEquals(
        await scanDirectoriesForGhSpawn("/root", ["lib"], env),
        { filesScanned: 7, violations: [] },
      );
    },
  );
});

Deno.test("spawn-check - a missing binary is an error naming it", async () => {
  await withStub(null, async (env) => {
    await assertRejects(
      () => scanDirectoriesForGhSpawn("/root", ["lib"], env),
      Error,
      "could not run vibecoder: Failed to spawn 'vibecoder': entity not found",
    );
  });
});

Deno.test("spawn-check - a failing binary's stderr is carried", async () => {
  await withStub(
    "echo 'spawn-check: disc on fire' >&2; exit 1",
    async (env) => {
      await assertRejects(
        () => scanDirectoriesForGhSpawn("/root", ["lib"], env),
        Error,
        "disc on fire",
      );
    },
  );
});
