/**
 * Tests for the repository's configured release-age readers (Issue #5751).
 *
 * Expected values are literals, never computed by calling the implementation.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import { assertEquals, assertRejects } from "@std/assert";
import {
  MAX_DEPENDENCY_CONFIG_BYTES,
  readConfinedTextFile,
  readPnpmMinimumReleaseAge,
  readRenovateMinimumReleaseAge,
  readRepoConfiguredDependencyAge,
  readRepoTextFile,
  strictestConfiguredAge,
} from "../lib/configured_dependency_age.ts";
import type { ConfiguredDependencyAge } from "../lib/deno_minimum_dependency_age.ts";

const NOW = new Date("2026-12-01T00:00:00Z");

/** Return the reason of an `invalid` result, after checking its source. */
function invalidReason(
  result: ConfiguredDependencyAge,
  source: string,
): string {
  if (result.kind !== "invalid") {
    throw new Error(`expected invalid, got ${result.kind}`);
  }
  assertEquals(result.source, source);
  return result.reason;
}

async function withRepo(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "configured-age-" });
  try {
    for (const [name, text] of Object.entries(files)) {
      const slash = name.lastIndexOf("/");
      if (slash !== -1) {
        await Deno.mkdir(`${dir}/${name.slice(0, slash)}`, { recursive: true });
      }
      await Deno.writeTextFile(`${dir}/${name}`, text);
    }
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// =============================================================================
// Renovate
// =============================================================================

Deno.test("readRenovateMinimumReleaseAge - a duration string is read as hours", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      '{"minimumReleaseAge":"3 days"}',
      "renovate.json",
    ),
    { kind: "hours", hours: 72, source: "renovate.json" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - a null value is absent", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      '{"minimumReleaseAge":null}',
      "renovate.json",
    ),
    { kind: "absent" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - a missing key is absent", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      '{"extends":["config:recommended"]}',
      "renovate.json",
    ),
    { kind: "absent" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - a boolean is invalid", () => {
  const reason = invalidReason(
    readRenovateMinimumReleaseAge(
      '{"minimumReleaseAge":false}',
      "renovate.json",
    ),
    "renovate.json",
  );
  assertEquals(
    reason.includes("minimumReleaseAge is not a duration string"),
    true,
  );
});

Deno.test("readRenovateMinimumReleaseAge - an unrecognised string is invalid and quoted", () => {
  const reason = invalidReason(
    readRenovateMinimumReleaseAge(
      '{"minimumReleaseAge":"soon"}',
      "renovate.json",
    ),
    "renovate.json",
  );
  assertEquals(reason.includes('"soon"'), true);
});

Deno.test("readRenovateMinimumReleaseAge - unparseable text is invalid", () => {
  const reason = invalidReason(
    readRenovateMinimumReleaseAge("{ nope", "renovate.json"),
    "renovate.json",
  );
  assertEquals(reason.includes("cannot be parsed"), true);
});

Deno.test("readRenovateMinimumReleaseAge - JSONC comments are accepted", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      `{
        // keep three days back
        /* as Renovate does */
        "minimumReleaseAge": "3 days",
      }`,
      "renovate.json",
    ),
    { kind: "hours", hours: 72, source: "renovate.json" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - a renovate.json5 with unquoted keys and single quotes is read", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      "{\n  // keep three days back\n  minimumReleaseAge: '3 days',\n}\n",
      "renovate.json5",
    ),
    { kind: "hours", hours: 72, source: "renovate.json5" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - JSON5 syntax in a plain renovate.json falls back to JSON5, as Renovate does", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      "{\n  // keep three days back\n  minimumReleaseAge: '3 days',\n}\n",
      "renovate.json",
    ),
    { kind: "hours", hours: 72, source: "renovate.json" },
  );
});

Deno.test("readRenovateMinimumReleaseAge - text invalid as both JSONC and JSON5 is invalid", () => {
  const reason = invalidReason(
    readRenovateMinimumReleaseAge("{minimumReleaseAge: }", "renovate.json"),
    "renovate.json",
  );
  assertEquals(reason.includes("cannot be parsed"), true);
});

// =============================================================================
// pnpm
// =============================================================================

Deno.test("readPnpmMinimumReleaseAge - minutes are read as hours", () => {
  assertEquals(
    readPnpmMinimumReleaseAge(
      "minimumReleaseAge: 4320\n",
      "pnpm-workspace.yaml",
    ),
    { kind: "hours", hours: 72, source: "pnpm-workspace.yaml" },
  );
});

Deno.test("readPnpmMinimumReleaseAge - a string is invalid", () => {
  const reason = invalidReason(
    readPnpmMinimumReleaseAge(
      'minimumReleaseAge: "3d"\n',
      "pnpm-workspace.yaml",
    ),
    "pnpm-workspace.yaml",
  );
  assertEquals(
    reason.includes("not a finite, non-negative number of minutes"),
    true,
  );
});

Deno.test("readPnpmMinimumReleaseAge - a negative number is invalid", () => {
  const reason = invalidReason(
    readPnpmMinimumReleaseAge("minimumReleaseAge: -1\n", "pnpm-workspace.yaml"),
    "pnpm-workspace.yaml",
  );
  assertEquals(
    reason.includes("not a finite, non-negative number of minutes"),
    true,
  );
});

Deno.test("readPnpmMinimumReleaseAge - a missing key is absent", () => {
  assertEquals(
    readPnpmMinimumReleaseAge(
      "packages:\n  - 'apps/*'\n",
      "pnpm-workspace.yaml",
    ),
    { kind: "absent" },
  );
});

Deno.test("readPnpmMinimumReleaseAge - an empty file is absent", () => {
  assertEquals(readPnpmMinimumReleaseAge("", "pnpm-workspace.yaml"), {
    kind: "absent",
  });
});

Deno.test("readPnpmMinimumReleaseAge - malformed YAML is invalid", () => {
  const reason = invalidReason(
    readPnpmMinimumReleaseAge(
      "minimumReleaseAge: [1, 2\n",
      "pnpm-workspace.yaml",
    ),
    "pnpm-workspace.yaml",
  );
  assertEquals(reason.includes("cannot be parsed"), true);
});

Deno.test("readPnpmMinimumReleaseAge - a top-level YAML list is invalid", () => {
  const reason = invalidReason(
    readPnpmMinimumReleaseAge(
      "- minimumReleaseAge\n- 4320\n",
      "pnpm-workspace.yaml",
    ),
    "pnpm-workspace.yaml",
  );
  assertEquals(reason.includes("not a YAML mapping"), true);
});

// =============================================================================
// strictestConfiguredAge
// =============================================================================

Deno.test("strictestConfiguredAge - the longer Renovate age beats deno.json P1D", () => {
  assertEquals(
    strictestConfiguredAge([
      { kind: "hours", hours: 24, source: "deno.json" },
      { kind: "hours", hours: 72, source: "renovate.json" },
    ]),
    { kind: "hours", hours: 72, source: "renovate.json" },
  );
});

Deno.test("strictestConfiguredAge - a later invalid beats an earlier hours entry", () => {
  assertEquals(
    strictestConfiguredAge([
      { kind: "hours", hours: 72, source: "deno.json" },
      { kind: "invalid", source: "pnpm-workspace.yaml", reason: "bad" },
    ]),
    { kind: "invalid", source: "pnpm-workspace.yaml", reason: "bad" },
  );
});

Deno.test("strictestConfiguredAge - all absent, or an empty list, is absent", () => {
  assertEquals(
    strictestConfiguredAge([{ kind: "absent" }, { kind: "absent" }]),
    { kind: "absent" },
  );
  assertEquals(strictestConfiguredAge([]), { kind: "absent" });
});

Deno.test("strictestConfiguredAge - a tie keeps the first entry's source", () => {
  assertEquals(
    strictestConfiguredAge([
      { kind: "hours", hours: 72, source: "deno.json" },
      { kind: "hours", hours: 72, source: "renovate.json" },
    ]),
    { kind: "hours", hours: 72, source: "deno.json" },
  );
});

// =============================================================================
// readRepoConfiguredDependencyAge
// =============================================================================

Deno.test("readRepoConfiguredDependencyAge - renovate.json 7 days beats deno.json P1D", async () => {
  await withRepo({
    "deno.json": '{"minimumDependencyAge":"P1D"}',
    "renovate.json": '{"minimumReleaseAge":"7 days"}',
  }, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "hours", hours: 168, source: "renovate.json" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - .github/renovate.json is read when renovate.json is absent", async () => {
  await withRepo({
    ".github/renovate.json": '{"minimumReleaseAge":"5 days"}',
  }, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "hours", hours: 120, source: ".github/renovate.json" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - renovate.json wins over .github/renovate.json", async () => {
  await withRepo({
    "renovate.json": '{"minimumReleaseAge":"2 days"}',
    ".github/renovate.json": '{"minimumReleaseAge":"6 days"}',
  }, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "hours", hours: 48, source: "renovate.json" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - pnpm-workspace.yaml 2880 minutes beats deno.json P1D", async () => {
  await withRepo({
    "deno.json": '{"minimumDependencyAge":"P1D"}',
    "pnpm-workspace.yaml": "minimumReleaseAge: 2880\n",
  }, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "hours", hours: 48, source: "pnpm-workspace.yaml" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - an invalid pnpm file makes the result invalid despite a valid deno.json", async () => {
  await withRepo({
    "deno.json": '{"minimumDependencyAge":"P1D"}',
    "pnpm-workspace.yaml": 'minimumReleaseAge: "3d"\n',
  }, async (dir) => {
    const result = await readRepoConfiguredDependencyAge(
      readRepoTextFile(dir),
      NOW,
    );
    const reason = invalidReason(result, "pnpm-workspace.yaml");
    assertEquals(
      reason.includes("not a finite, non-negative number of minutes"),
      true,
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - a renovate.json5 in .github is read as JSON5", async () => {
  await withRepo({
    ".github/renovate.json5":
      "{\n  // keep three days back\n  minimumReleaseAge: '3 days',\n}\n",
  }, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "hours", hours: 72, source: ".github/renovate.json5" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - a read error other than NotFound is invalid naming that file", async () => {
  const readText = (relativePath: string): Promise<string | null> => {
    if (relativePath === "renovate.json") {
      return Promise.reject(new Error("permission denied"));
    }
    return Promise.resolve(null);
  };
  const result = await readRepoConfiguredDependencyAge(
    readText,
    NOW,
  );
  const reason = invalidReason(result, "renovate.json");
  assertEquals(reason.includes("permission denied"), true);
});

Deno.test("readRepoConfiguredDependencyAge - an empty directory is absent", async () => {
  await withRepo({}, async (dir) => {
    assertEquals(
      await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
      { kind: "absent" },
    );
  });
});

Deno.test("readRepoConfiguredDependencyAge - Renovate JSONC precedence and package.json fallback follow native locations", async () => {
  for (
    const [files, hours, source] of [
      [
        {
          "renovate.jsonc": '{"minimumReleaseAge":"5 days"}',
          "renovate.json5": "{minimumReleaseAge:'2 days'}",
        },
        120,
        "renovate.jsonc",
      ],
      [
        { "package.json": '{"renovate":{"minimumReleaseAge":"4 days"}}' },
        96,
        "package.json",
      ],
      [
        {
          ".renovaterc.jsonc": '{"minimumReleaseAge":"6 days"}',
          "package.json": '{"renovate":{"minimumReleaseAge":"4 days"}}',
        },
        144,
        ".renovaterc.jsonc",
      ],
    ] as const
  ) {
    await withRepo(files, async (dir) => {
      assertEquals(
        await readRepoConfiguredDependencyAge(readRepoTextFile(dir), NOW),
        { kind: "hours", hours, source },
      );
    });
  }
});

Deno.test("readRenovateMinimumReleaseAge - scoped package ages raise the scalar floor and unreadable scopes remain unknown", () => {
  assertEquals(
    readRenovateMinimumReleaseAge(
      JSON.stringify({
        minimumReleaseAge: "1 day",
        packageRules: [{
          matchPackageNames: ["sensitive-package"],
          minimumReleaseAge: "7 days",
        }, { matchPackageNames: ["@stsoftware/**"], minimumReleaseAge: null }],
      }),
      "renovate.json",
    ),
    { kind: "hours", hours: 168, source: "renovate.json" },
  );
  const unknown = readRenovateMinimumReleaseAge(
    JSON.stringify({
      minimumReleaseAge: "1 day",
      packageRules: [{ minimumReleaseAge: "unknown" }],
    }),
    "renovate.json",
  );
  assertEquals(unknown.kind, "invalid");
  assertEquals(
    invalidReason(unknown, "renovate.json").includes('"unknown"'),
    true,
  );
});

// =============================================================================
// readConfinedTextFile — size and root bounds (capsec-file-bounds)
// =============================================================================

Deno.test("readRepoTextFile - an oversized config file is refused, not read", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${dir}/renovate.json`,
      " ".repeat(1024 * 1024 + 1),
    );
    assertEquals(MAX_DEPENDENCY_CONFIG_BYTES, 1048576);
    await assertRejects(
      () => readRepoTextFile(dir)("renovate.json"),
      Error,
      "over the 1048576-byte limit",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("readConfinedTextFile - a symlink that leaves the root is refused", async () => {
  const outside = await Deno.makeTempDir();
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${outside}/secret.json`, "{}");
    await Deno.symlink(`${outside}/secret.json`, `${dir}/renovate.json`);
    await assertRejects(
      () => readConfinedTextFile(dir, "renovate.json", 100),
      Error,
      "resolves outside the repository",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("readConfinedTextFile - a file at the limit is read", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/Cargo.toml`, "12345");
    assertEquals(await readConfinedTextFile(dir, "Cargo.toml", 5), "12345");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
