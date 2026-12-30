/**
 * Tests for the pre-push hook entry point (Issue #3394): every refusal path
 * exits 1 with `[PRE_PUSH_BLOCKED]`, and the same input with only the probed
 * value made legal is accepted.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { isLocalGitUrl, runPrePushGateCli } from "../lib/pre_push_gate_cli.ts";
import type { runPrePushGate } from "../lib/pre_push_gate.ts";
import {
  NO_HOST_GIT_CONFIG,
  runFixtureGit,
} from "./support/no_host_git_config.ts";

type Gate = typeof runPrePushGate;

const okGate: Gate = (_options) =>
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

async function withCliCheckout(
  fn: (root: string, checkout: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "pre_push_root_" });
  try {
    const checkout = `${root}/checkout`;
    await Deno.mkdir(`${checkout}/nested`, { recursive: true });
    const init = await runFixtureGit(["init", "-q"], { cwd: checkout });
    assert(init.ok && init.value.code === 0);
    await fn(root, await Deno.realPath(checkout));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function runCli(cwd: string, specPath: string) {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--config",
      new URL("../deno.json", import.meta.url).pathname,
      "--frozen",
      "--lock",
      new URL("../deno.lock", import.meta.url).pathname,
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-run",
      new URL("../lib/pre_push_gate_cli.ts", import.meta.url).pathname,
      "--spec",
      specPath,
    ],
    cwd,
    env: { ...NO_HOST_GIT_CONFIG, LC_ALL: "C" },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { code: output.code, stderr: new TextDecoder().decode(output.stderr) };
}

Deno.test("pre-push cli: subdirectories and symlinks resolve to the saved owner, and failed root lookups block", async () => {
  await withCliCheckout(async (root, checkout) => {
    await Deno.writeTextFile(
      `${checkout}/check.sh`,
      "if [ ! -f ready.txt ]; then\n" +
        "  echo 'owner pre-flight requires ready.txt' >&2\n" +
        "  exit 7\n" +
        "fi\n" +
        "printf 'owner checked\\n' > checked.txt\n",
    );
    const paths = [checkout, `${checkout}/nested`];
    if (Deno.build.os !== "windows") {
      await Deno.symlink(checkout, `${root}/link`);
      paths.push(`${root}/link`, `${root}/link/nested`);
    }
    await withSpec(
      JSON.stringify({
        cwd: checkout,
        compareRef: "origin/claim-base",
        preFlightCommands: ["sh check.sh"],
      }),
      async (path) => {
        for (const cwd of paths) {
          const blocked = await runCli(cwd, path);
          assertEquals(blocked.code, 1, blocked.stderr);
          assertStringIncludes(blocked.stderr, "[PRE_PUSH_BLOCKED]");
          assertStringIncludes(
            blocked.stderr,
            "owner pre-flight requires ready.txt",
          );
          assertStringIncludes(blocked.stderr, "exit code 7");
          await assertRejects(
            () => Deno.stat(`${checkout}/checked.txt`),
            Deno.errors.NotFound,
          );

          await Deno.writeTextFile(`${checkout}/ready.txt`, "ready\n");
          const allowed = await runCli(cwd, path);
          assertEquals(allowed.code, 0, allowed.stderr);
          assertStringIncludes(allowed.stderr, "pre-push gate passed");
          assertEquals(
            await Deno.readTextFile(`${checkout}/checked.txt`),
            "owner checked\n",
          );
          await Deno.remove(`${checkout}/ready.txt`);
          await Deno.remove(`${checkout}/checked.txt`);
        }
        const blocked = await runCli(root, path);
        assertEquals(blocked.code, 1, blocked.stderr);
        assertStringIncludes(
          blocked.stderr,
          "cannot resolve pre-push checkout",
        );
        assertStringIncludes(blocked.stderr, "not a git repository");
      },
    );
  });
});

Deno.test("pre-push cli: malformed checkout binding and configuration block before the gate", async () => {
  await withCliCheckout(async (_root, checkout) => {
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
        [
          { preFlightCommands: undefined },
          "preFlightCommands must be an array",
        ],
      ] as const
    ) {
      await withSpec(
        JSON.stringify({ cwd: checkout, ...spec }),
        async (path) => {
          // JSON cannot carry undefined: remove that field after the fixture's defaults.
          const key = Object.keys(spec)[0]!;
          if (Object.values(spec)[0] === undefined) {
            const raw = JSON.parse(await Deno.readTextFile(path));
            delete raw[key];
            await Deno.writeTextFile(path, JSON.stringify(raw));
          }
          const result = await runCli(checkout, path);
          assertEquals(result.code, 1, result.stderr);
          assertStringIncludes(result.stderr, "[PRE_PUSH_BLOCKED]");
          assertStringIncludes(result.stderr, message);
        },
      );
    }
    await withSpec(
      JSON.stringify({ cwd: checkout, preFlightCommands: [] }),
      async (path) => {
        const result = await runCli(checkout, path);
        assertEquals(result.code, 0, result.stderr);
        assertStringIncludes(result.stderr, "pre-push gate passed");
      },
    );
  });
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

Deno.test("isLocalGitUrl: paths and file:/// URLs are local; network, scp-like and helper URLs are not (Issue #6301)", () => {
  for (
    const url of [
      "/tmp/x/remote.git",
      "./r.git",
      "../r.git",
      "file:///tmp/r.git",
      "FILE:///tmp/r",
    ]
  ) {
    assertEquals(isLocalGitUrl(url), true, url);
  }
  for (
    const url of [
      "https://github.com/stSoftwareAU/x.git",
      "git@github.com:stSoftwareAU/x.git",
      "ssh://host/x",
      "file://host/x",
      "ext::sh -c evil",
      "remote.git",
      "",
      null,
      undefined,
    ]
  ) {
    assertEquals(isLocalGitUrl(url), false, String(url));
  }
});

Deno.test("pre-push cli: a non-claimed checkout pushes to a local remote without the dependency lookup only when its origin and destination are both local (Issue #6301)", async () => {
  const fixture = await Deno.makeTempDir({ prefix: "pre_push_cli_6301_" });
  try {
    await withSpec("{}", async (path) => {
      const attempt = async (origin: string | null, destination: string) => {
        const errs: string[] = [];
        let gateCalls = 0;
        const code = await runPrePushGateCli(
          ["--spec", path, "--", "origin", destination],
          {
            writeErr: (t) => errs.push(t),
            readStdin: () => Promise.resolve(""),
            cwd: () => fixture,
            checkoutRoot: (cwd) => Deno.realPath(cwd),
            originUrl: () => Promise.resolve(origin),
            gate: () => {
              gateCalls++;
              return okGate({} as Parameters<Gate>[0]);
            },
          },
        );
        return { code, errs: errs.join(""), gateCalls };
      };
      const local = await attempt("/tmp/x/remote.git", "/tmp/x/remote.git");
      assertEquals(local.code, 0, local.errs);
      assertEquals(local.gateCalls, 0);
      assertStringIncludes(local.errs, "Issue #6301");
      // A network destination, a GitHub origin redirected to a local path, and
      // an unreadable origin all go to the dependency lookup, which refuses
      // this fixture (it is not a git checkout with an internal origin).
      for (
        const [origin, destination] of [
          ["/tmp/x/remote.git", "https://github.com/stSoftwareAU/x.git"],
          ["https://github.com/stSoftwareAU/x.git", "/tmp/x/remote.git"],
          [null, "/tmp/x/remote.git"],
        ] as const
      ) {
        const refused = await attempt(origin, destination);
        assertEquals(refused.code, 1, `${origin} -> ${destination}`);
        assertStringIncludes(refused.errs, "[PRE_PUSH_BLOCKED]");
      }
    });
  } finally {
    await Deno.remove(fixture, { recursive: true });
  }
});
