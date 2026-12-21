/**
 * Tests for the pre-push hook entry point (Issue #3394): every refusal path
 * exits 1 with `[PRE_PUSH_BLOCKED]`, and the same input with only the probed
 * value made legal is accepted.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { runPrePushGateCli } from "../lib/pre_push_gate_cli.ts";
import type { runPrePushGate } from "../lib/pre_push_gate.ts";
import { runFixtureGit } from "./support/no_host_git_config.ts";

type Gate = typeof runPrePushGate;

const okGate: Gate = () =>
  Promise.resolve({ ok: true, value: { checksRun: [] } });

interface Harness {
  errs: string[];
  gateCalls: number;
  run: (
    args: string[],
    over?: {
      gate?: Gate;
      readStdin?: () => Promise<string>;
    },
  ) => Promise<number>;
}

function harness(): Harness {
  const h: Harness = {
    errs: [],
    gateCalls: 0,
    run(args, over = {}) {
      const gate = over.gate ?? okGate;
      return runPrePushGateCli(args, {
        writeErr: (t) => h.errs.push(t),
        readStdin: over.readStdin ?? (() => Promise.resolve("")),
        cwd: () => Deno.cwd(),
        checkoutRoot: (cwd) => Promise.resolve(cwd),
        gate: (o) => {
          h.gateCalls++;
          return gate(o);
        },
      });
    },
  };
  return h;
}

async function withSpec(
  spec: string,
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "pre_push_cli_3394_" });
  try {
    const path = `${dir}/spec.json`;
    const raw = JSON.parse(spec);
    await Deno.writeTextFile(
      path,
      JSON.stringify(
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? {
            cwd: Deno.cwd(),
            preFlightByRepo: {},
            preFlightCommands: [],
            ...raw,
          }
          : raw,
      ),
    );
    await fn(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const VALID = '{"preFlightCommands":["true"],"timeoutSeconds":30}';

Deno.test("pre-push cli: subdirectories and symlinks resolve to the saved owner, and failed root lookups block", async () => {
  const root = await Deno.makeTempDir({ prefix: "pre_push_root_" });
  try {
    const checkout = `${root}/checkout`;
    await Deno.mkdir(`${checkout}/nested`, { recursive: true });
    const init = await runFixtureGit(["init", "-q"], { cwd: checkout });
    assert(init.ok && init.value.code === 0);
    const canonical = await Deno.realPath(checkout);
    const paths = [`${checkout}/nested`];
    if (Deno.build.os !== "windows") {
      await Deno.symlink(checkout, `${root}/link`);
      paths.push(`${root}/link/nested`);
    }
    await withSpec(
      JSON.stringify({
        cwd: canonical,
        compareRef: "origin/claim-base",
        preFlightCommands: ["true"],
      }),
      async (path) => {
        let calls = 0;
        const errors: string[] = [];
        for (const cwd of paths) {
          const result = await runPrePushGateCli(["--spec", path], {
            cwd: () => cwd,
            readStdin: () => Promise.resolve(""),
            writeErr: (message) => errors.push(message),
            gate: (opts) => {
              calls++;
              assertEquals(opts.cwd, canonical);
              assertEquals(opts.compareRef, "origin/claim-base");
              assertEquals(opts.preFlightCommands, ["true"]);
              return okGate(opts);
            },
          });
          assertEquals(result, 0, errors.join(""));
        }
        const blocked = await runPrePushGateCli(["--spec", path], {
          cwd: () => root,
          readStdin: () => Promise.resolve(""),
          writeErr: (message) => errors.push(message),
          gate: (opts) => {
            calls++;
            return okGate(opts);
          },
        });
        assertEquals(blocked, 1);
        assertStringIncludes(
          errors.join(""),
          "cannot resolve pre-push checkout",
        );
        assertStringIncludes(errors.join(""), "not a git repository");
        assertEquals(calls, paths.length);
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pre-push cli: malformed checkout binding and configuration block before the gate", async () => {
  for (
    const [spec, message] of [
      [{ cwd: null }, "cwd must be an absolute checkout path"],
      [{ cwd: "relative" }, "cwd must be an absolute checkout path"],
      [{ cwd: undefined }, "cwd must be an absolute checkout path"],
      [{ repository: "../other" }, "repository must be an owner/repo slug"],
      [{ preFlightByRepo: undefined }, "preFlightByRepo must be an object"],
      [{ preFlightByRepo: [] }, "preFlightByRepo must be an object"],
      [
        { preFlightByRepo: { "../other": [] } },
        "key must be an owner/repo slug",
      ],
      [{ preFlightByRepo: { "o/r": null } }, "o/r must be an array"],
      [{ preFlightByRepo: { "o/r": [""] } }, "preFlightByRepo o/r:"],
      [{ preFlightCommands: undefined }, "preFlightCommands must be an array"],
    ] as const
  ) {
    await withSpec(JSON.stringify(spec), async (path) => {
      // JSON cannot carry undefined: remove that field after the fixture's defaults.
      const key = Object.keys(spec)[0]!;
      if (Object.values(spec)[0] === undefined) {
        const raw = JSON.parse(await Deno.readTextFile(path));
        delete raw[key];
        await Deno.writeTextFile(path, JSON.stringify(raw));
      }
      const h = harness();
      assertEquals(await h.run(["--spec", path]), 1);
      assertStringIncludes(h.errs.join(""), message);
      assertEquals(h.gateCalls, 0);
    });
  }
  await withSpec(
    VALID,
    async (path) => assertEquals(await harness().run(["--spec", path]), 0),
  );
});

Deno.test("pre-push cli: no --spec blocks; with --spec the same run passes", async () => {
  await withSpec(VALID, async (path) => {
    const h = harness();
    assertEquals(await h.run([]), 1);
    assertStringIncludes(h.errs.join(""), "[PRE_PUSH_BLOCKED]");
    assertStringIncludes(h.errs.join(""), "--spec");
    assertEquals(h.gateCalls, 0);

    const h2 = harness();
    assertEquals(await h2.run(["--spec", path]), 0);
  });
});

Deno.test("pre-push cli: --spec after -- is ignored and blocks", async () => {
  await withSpec(VALID, async (path) => {
    const h = harness();
    assertEquals(await h.run(["--", "--spec", path]), 1);
    assertStringIncludes(h.errs.join(""), "--spec");
    assertEquals(
      await harness().run(["--spec", path, "--", "origin", "url"]),
      0,
    );
  });
});

Deno.test("pre-push cli: missing spec file blocks", async () => {
  const h = harness();
  assertEquals(await h.run(["--spec", "/nonexistent/dir/spec.json"]), 1);
  assertStringIncludes(h.errs.join(""), "[PRE_PUSH_BLOCKED]");
  assertStringIncludes(h.errs.join(""), "cannot read pre-push spec");
  assertEquals(h.gateCalls, 0);
});

Deno.test("pre-push cli: spec that is not a JSON object blocks", async () => {
  await withSpec("[]", async (path) => {
    const h = harness();
    assertEquals(await h.run(["--spec", path]), 1);
    assertStringIncludes(h.errs.join(""), "must be a JSON object");
  });
  await withSpec("{}", async (path) => {
    assertEquals(await harness().run(["--spec", path]), 0);
  });
});

Deno.test("pre-push cli: invalid pre-flight command blocks; legal one passes", async () => {
  await withSpec('{"preFlightCommands":[""]}', async (path) => {
    const h = harness();
    assertEquals(await h.run(["--spec", path]), 1);
    assertStringIncludes(h.errs.join(""), "[PRE_PUSH_BLOCKED]");
    assertEquals(h.gateCalls, 0);
  });
  await withSpec('{"preFlightCommands":["true"]}', async (path) => {
    assertEquals(await harness().run(["--spec", path]), 0);
  });
});

Deno.test("pre-push cli: invalid timeoutSeconds blocks; positive integer passes", async () => {
  for (const bad of ["0", "-1", "1.5", '"30"']) {
    await withSpec(
      `{"preFlightCommands":[],"timeoutSeconds":${bad}}`,
      async (path) => {
        const h = harness();
        assertEquals(await h.run(["--spec", path]), 1, bad);
        assertStringIncludes(
          h.errs.join(""),
          "timeoutSeconds must be a positive integer",
        );
        assertEquals(h.gateCalls, 0);
      },
    );
  }
  await withSpec(
    '{"preFlightCommands":[],"timeoutSeconds":30}',
    async (path) => {
      assertEquals(await harness().run(["--spec", path]), 0);
    },
  );
});

Deno.test("pre-push cli: unreadable stdin blocks; readable stdin passes", async () => {
  await withSpec(VALID, async (path) => {
    const h = harness();
    const code = await h.run(["--spec", path], {
      readStdin: () => Promise.reject(new Error("pipe closed")),
    });
    assertEquals(code, 1);
    assertStringIncludes(h.errs.join(""), "cannot read hook input");
    assertStringIncludes(h.errs.join(""), "pipe closed");
    assertEquals(h.gateCalls, 0);

    assertEquals(await harness().run(["--spec", path]), 0);
  });
});

Deno.test("pre-push cli: gate Err blocks with the message; gate Ok passes", async () => {
  await withSpec(VALID, async (path) => {
    const h = harness();
    const code = await h.run(["--spec", path], {
      gate: () =>
        Promise.resolve({ ok: false, error: new Error("lint broke") }),
    });
    assertEquals(code, 1);
    const text = h.errs.join("");
    assertStringIncludes(text, "[PRE_PUSH_BLOCKED] lint broke");
    assertStringIncludes(text, "never bypass this gate");

    const h2 = harness();
    let seen: Parameters<Gate>[0] | undefined;
    const ok = await h2.run(["--spec", path], {
      gate: (o) => {
        seen = o;
        return okGate(o);
      },
    });
    assertEquals(ok, 0);
    assertStringIncludes(h2.errs.join(""), "pre-push gate passed");
    assert(!h2.errs.join("").includes("PRE_PUSH_BLOCKED"));
    assertEquals(seen?.cwd, Deno.cwd());
    assertEquals(seen?.preFlightCommands, ["true"]);
    assertEquals(seen?.timeoutSeconds, 30);
  });
});

Deno.test("pre-push cli: a throwing gate blocks", async () => {
  await withSpec(VALID, async (path) => {
    const h = harness();
    const code = await h.run(["--spec", path], {
      gate: () => Promise.reject(new Error("gate exploded")),
    });
    assertEquals(code, 1);
    assertStringIncludes(h.errs.join(""), "[PRE_PUSH_BLOCKED] gate exploded");

    const h2 = harness();
    const code2 = await h2.run(["--spec", path], {
      gate: () => Promise.reject("plain string"),
    });
    assertEquals(code2, 1);
    assertStringIncludes(h2.errs.join(""), "plain string");
  });
});

Deno.test("pre-push cli: a ciCargo spec passes findCiCargo returning the scan", async () => {
  const scan = {
    checks: [{
      kind: "clippy" as const,
      workingDirectory: ".",
      argv: ["cargo", "clippy", "--all-targets"],
      env: {},
      source: ".github/workflows/ci.yml",
    }],
    unverifiable: [],
  };
  await withSpec(
    JSON.stringify({ preFlightCommands: [], ciCargo: scan }),
    async (path) => {
      const h = harness();
      let seen: Parameters<Gate>[0] | undefined;
      const code = await h.run(["--spec", path], {
        gate: (o) => {
          seen = o;
          return okGate(o);
        },
      });
      assertEquals(code, 0);
      assert(seen?.findCiCargo !== undefined);
      assertEquals(await seen!.findCiCargo!("/fake/cwd", []), scan);
    },
  );
});

Deno.test('pre-push cli: a compareRef spec reaches the gate, "" included; a non-string blocks', async () => {
  for (const ref of ["origin/main", ""]) {
    await withSpec(
      JSON.stringify({ preFlightCommands: [], compareRef: ref }),
      async (path) => {
        const h = harness();
        let seen: Parameters<Gate>[0] | undefined;
        const code = await h.run(["--spec", path], {
          gate: (o) => {
            seen = o;
            return okGate(o);
          },
        });
        assertEquals(code, 0);
        assertEquals(seen?.compareRef, ref);
      },
    );
  }
  await withSpec(
    JSON.stringify({ preFlightCommands: [] }),
    async (path) => {
      const h = harness();
      let seen: Parameters<Gate>[0] | undefined;
      await h.run(["--spec", path], {
        gate: (o) => {
          seen = o;
          return okGate(o);
        },
      });
      assertEquals("compareRef" in (seen ?? {}), false);
    },
  );
  await withSpec(
    JSON.stringify({ preFlightCommands: [], compareRef: 7 }),
    async (path) => {
      const h = harness();
      assertEquals(await h.run(["--spec", path]), 1);
      assertStringIncludes(h.errs.join(""), "compareRef must be a string");
      assertEquals(h.gateCalls, 0);
    },
  );
});

Deno.test("pre-push cli: a malformed ciCargo blocks without running the gate", async () => {
  for (
    const bad of [
      '"x"',
      '{"checks":{},"unverifiable":[]}',
      '{"checks":[{"kind":"lint"}],"unverifiable":[]}',
    ]
  ) {
    await withSpec(
      `{"preFlightCommands":[],"ciCargo":${bad}}`,
      async (path) => {
        const h = harness();
        assertEquals(await h.run(["--spec", path]), 1);
        assertStringIncludes(h.errs.join(""), "[PRE_PUSH_BLOCKED]");
        assertEquals(h.gateCalls, 0);
      },
    );
  }
});
