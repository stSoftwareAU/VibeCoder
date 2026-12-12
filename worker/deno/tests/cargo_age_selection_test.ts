/** Native Cargo graph selection under release-age constraints (Issue #5751). */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  defaultBumpCargoSelectionDeps,
  qualifyCargoRefresh,
} from "../lib/bump_cargo_selection.ts";
import { selectCargoGraph } from "../lib/cargo_age_selection.ts";
import { parseCargoLockInventory } from "../lib/cargo_lock_inventory.ts";
import {
  fetchCrateVersions,
  type RegistryVersionInfo,
} from "../lib/osv_advisory_scan.ts";
import { fetchCrateIndex } from "../lib/crates_sparse_index.ts";
import { runBumpDeps } from "../lib/bump_deps.ts";
import { createBumpDepsRuntimeDeps } from "../lib/phases/bump_deps_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { runFixtureGit } from "./support/no_host_git_config.ts";
import { detectFailureCategory } from "../lib/failure_diagnosis.ts";

/** Whether `cargo` and `tar` run on this host's PATH. */
async function toolOnPath(tool: string): Promise<boolean> {
  try {
    const out = await new Deno.Command(tool, {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    }).output();
    return out.success;
  } catch {
    return false;
  }
}

const HAVE_CARGO = await toolOnPath("cargo") && await toolOnPath("tar");

const NOW = new Date("2026-12-07T00:00:00Z");
const OLD = "2026-12-01T00:00:00Z";
const YOUNG = "2026-12-06T23:00:00Z";

async function withCargoGraph(
  run: (fixture: {
    dir: string;
    cargo: (...args: string[]) => Promise<{ code: number; output: string }>;
    read: () => Promise<string>;
    baseline: string;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "cargo-age-" });
  const cargo = async (...args: string[]) => {
    const result = await new Deno.Command("cargo", {
      args,
      cwd: dir,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "",
        HOME: dir,
        CARGO_HOME: `${dir}/cargo-home`,
        RUSTUP_HOME: Deno.env.get("RUSTUP_HOME") ??
          `${Deno.env.get("HOME")}/.rustup`,
      },
    }).output();
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
    };
  };
  try {
    await Deno.mkdir(`${dir}/.cargo`, { recursive: true });
    await Deno.mkdir(`${dir}/src`);
    await Deno.mkdir(`${dir}/registry/index`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/.cargo/config.toml`,
      '[source.crates-io]\nreplace-with = "local"\n[source.local]\nlocal-registry = "registry"\n',
    );
    await Deno.writeTextFile(`${dir}/src/lib.rs`, "");
    await Deno.writeTextFile(
      `${dir}/Cargo.toml`,
      '[package]\nname="consumer"\nversion="1.0.0"\nedition="2021"\n[dependencies]\nparent="1"\nindependent="1"\n',
    );
    for (
      const [name, version, dependency] of [
        ["child", "1.0.0", ""],
        ["child", "1.1.0", ""],
        ["parent", "1.0.0", 'child="1"'],
        ["parent", "1.1.0", 'child="^1.1"'],
        ["independent", "1.0.0", ""],
        ["independent", "1.1.0", ""],
      ]
    ) {
      const path = `${dir}/vendor/${name}-${version}`;
      await Deno.mkdir(`${path}/src`, { recursive: true });
      await Deno.writeTextFile(`${path}/src/lib.rs`, "");
      await Deno.writeTextFile(
        `${path}/Cargo.toml`,
        `[package]\nname="${name}"\nversion="${version}"\nedition="2021"\n[dependencies]\n${dependency}\n`,
      );
      const archive = `${dir}/registry/${name}-${version}.crate`;
      const packed = await new Deno.Command("tar", {
        args: ["-czf", archive, `${name}-${version}`],
        cwd: `${dir}/vendor`,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        clearEnv: true,
        env: { PATH: Deno.env.get("PATH") ?? "" },
      }).output();
      assertEquals(packed.code, 0, new TextDecoder().decode(packed.stderr));
      const checksum = [
        ...new Uint8Array(
          await crypto.subtle.digest("SHA-256", await Deno.readFile(archive)),
        ),
      ].map((b) => b.toString(16).padStart(2, "0")).join("");
      const indexDir = `${dir}/registry/index/${name!.slice(0, 2)}/${
        name!.slice(2, 4)
      }`;
      await Deno.mkdir(indexDir, { recursive: true });
      await Deno.writeTextFile(
        `${indexDir}/${name}`,
        JSON.stringify({
          name,
          vers: version,
          cksum: checksum,
          yanked: false,
          features: {},
          deps: dependency
            ? [{
              name: "child",
              req: version === "1.1.0" ? "^1.1" : "1",
              features: [],
              optional: false,
              default_features: true,
              target: null,
              kind: "normal",
            }]
            : [],
        }) + "\n",
        { append: true },
      );
    }
    const initial = await cargo("generate-lockfile", "--offline");
    assertEquals(initial.code, 0, initial.output);
    for (const name of ["parent", "child", "independent"]) {
      const result = await cargo(
        "update",
        "--offline",
        "-p",
        name,
        "--precise",
        "1.0.0",
      );
      assertEquals(result.code, 0, result.output);
    }
    const read = () => Deno.readTextFile(`${dir}/Cargo.lock`);
    const baseline = await read();
    const updated = await cargo("update", "--offline");
    assertEquals(updated.code, 0, updated.output);
    await run({ dir, cargo, read, baseline });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "selectCargoGraph - native parent downgrade permits an aged child and retains an independent upgrade",
  ignore: !HAVE_CARGO,
  fn: async () => {
    await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
      const result = await selectCargoGraph({
        baseline,
        hours: 24,
        now: NOW,
        maxAttempts: 16,
      }, {
        readLock: read,
        writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
        resolve: (name, version, precise) =>
          cargo(
            "update",
            "--offline",
            "-p",
            `${name}@${version}`,
            "--precise",
            precise,
          ),
        versions: (name) =>
          Promise.resolve({
            "1.0.0": { publishedAt: OLD, yanked: false },
            "1.1.0": {
              publishedAt: name === "child" ? YOUNG : OLD,
              yanked: false,
            },
          }),
        qualify: () =>
          Promise.resolve({ success: true, message: "verified graph" }),
      });
      assertEquals(result.kind, "qualified");
      assertEquals(
        parseCargoLockInventory(await read()).packages.map((p) =>
          `${p.name}@${p.version}`
        ),
        ["child@1.0.0", "independent@1.1.0", "parent@1.0.0"],
      );
    });
  },
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "selectCargoGraph - yanked-only predecessors are exhausted, registry errors and missing parent data stay unknown",
  ignore: !HAVE_CARGO,
  fn: async () => {
    for (
      const scenario of [
        "verified",
        "unavailable",
        "missing-parent",
        "prerelease",
      ]
    ) {
      await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
        const result = await selectCargoGraph({
          baseline,
          hours: 72,
          now: NOW,
          maxAttempts: 16,
        }, {
          readLock: read,
          writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
          resolve: (name, version, precise) =>
            cargo(
              "update",
              "--offline",
              "-p",
              `${name}@${version}`,
              "--precise",
              precise,
            ),
          versions: (name): Promise<Record<string, RegistryVersionInfo>> =>
            scenario === "unavailable"
              ? Promise.reject(new Error("registry HTTP 503"))
              : scenario === "missing-parent" && name === "parent"
              ? Promise.resolve({})
              : Promise.resolve({
                "1.0.0": { publishedAt: OLD, yanked: name === "child" },
                "1.1.0": {
                  publishedAt: name === "child" ? YOUNG : OLD,
                  yanked: false,
                },
                ...(scenario === "prerelease"
                  ? { "1.2.0-rc.1": { publishedAt: OLD, yanked: false } }
                  : {}),
              }),
          qualify: () =>
            Promise.resolve({ success: true, message: "verified graph" }),
        });
        assertEquals(
          result.kind,
          scenario === "verified" ? "exhausted" : "unknown",
        );
        assertStringIncludes(
          result.reason,
          scenario === "unavailable"
            ? "registry HTTP 503"
            : scenario === "missing-parent"
            ? "parent@1.1.0"
            : scenario === "prerelease"
            ? "prerelease"
            : "eligible graph",
        );
        assertEquals(
          parseCargoLockInventory(await read()).packages.find((p) =>
            p.name === "child"
          )?.version,
          "1.1.0",
        );
      });
    }
  },
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "runBumpDeps production - native Cargo selection qualifies the resolved graph before committing",
  ignore: !HAVE_CARGO,
  fn: async () => {
    for (const refusal of ["age", "advisory", "scanner"]) {
      await withCargoGraph(async ({ dir, read, baseline, cargo }) => {
        await Deno.writeTextFile(`${dir}/Cargo.lock`, baseline);
        await Deno.writeTextFile(
          `${dir}/.gitignore`,
          ".cargo/\nvendor/\nregistry/\ncargo-home/\n",
        );
        await Deno.writeTextFile(
          `${dir}/bump-deps.sh`,
          "#!/bin/bash\nset -euo pipefail\ncargo update --offline\n",
        );
        for (
          const args of [
            ["init", "-q"],
            ["config", "user.name", "test"],
            ["config", "user.email", "test@example.invalid"],
            [
              "add",
              "Cargo.lock",
              "Cargo.toml",
              ".gitignore",
              "src/lib.rs",
              "bump-deps.sh",
            ],
            ["commit", "-qm", "initial graph"],
          ]
        ) {
          const result = await runFixtureGit(args, { cwd: dir });
          if (!result.ok) throw result.error;
          assertEquals(result.value.code, 0, result.value.stderr);
        }
        const registry = {
          now: NOW,
          fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
            if (refusal === "scanner") {
              return new Response("unavailable", { status: 503 });
            }
            if (String(url).endsWith("/querybatch")) {
              const body = JSON.parse(String(init?.body));
              return new Response(JSON.stringify({
                results: body.queries.map((
                  query: { package: { name: string }; version: string },
                ) => ({
                  vulns:
                    refusal === "advisory" && query.package.name === "child" &&
                      query.version === "1.1.0"
                      ? [{ id: "GHSA-2345-2345-2345" }]
                      : [],
                })),
              }));
            }
            return new Response(JSON.stringify({
              id: "GHSA-2345-2345-2345",
              affected: [{
                package: { ecosystem: "crates.io", name: "child" },
                ranges: [{ type: "SEMVER", events: [{ introduced: "1.1.0" }] }],
              }],
            }));
          }) as typeof fetch,
          fetchTimeData: () => Promise.resolve({}),
          fetchCrateVersions: (name: string) =>
            fetchCrateVersions(
              name,
              (async () =>
                new Response(JSON.stringify({
                  versions: ["1.0.0", "1.1.0"].map((version) => ({
                    num: version,
                    created_at: refusal === "age" && name === "child" &&
                        version === "1.1.0"
                      ? YOUNG
                      : OLD,
                    yanked: false,
                  })),
                  meta: { total: 2, next_page: null },
                }))) as typeof fetch,
            ),
        };
        const index = (name: string) =>
          fetchCrateIndex(
            name,
            (async () =>
              new Response(
                await Deno.readTextFile(
                  `${dir}/registry/index/${name.slice(0, 2)}/${
                    name.slice(2, 4)
                  }/${name}`,
                ),
              )) as typeof fetch,
          );
        const result = await runBumpDeps(
          { repoPath: dir },
          createBumpDepsRuntimeDeps(
            createMockDeps({ git: { runGitCommand: runFixtureGit } }),
            {
              now: () => NOW,
              fetchPublishTime: (spec) =>
                Promise.resolve(
                  refusal === "age" && spec.name === "child" &&
                    spec.version === "1.1.0"
                    ? YOUNG
                    : OLD,
                ),
            },
            undefined,
            {
              ...defaultBumpCargoSelectionDeps(runFixtureGit),
              git: runFixtureGit,
              registry,
              index,
            },
          ),
        );
        if (refusal === "scanner") {
          assertEquals(result.status, "rejected_by_quarantine");
          assertStringIncludes(result.rejectionReason ?? "", "HTTP 503");
          assertEquals(await read(), baseline);
          return;
        }
        assertEquals(
          result.status,
          "applied",
          `${refusal}: ${result.rejectionReason}`,
        );
        assertEquals(result.files, ["Cargo.lock"]);
        assertEquals(
          parseCargoLockInventory(await read()).packages.map((p) =>
            `${p.name}@${p.version}`
          ),
          ["child@1.0.0", "independent@1.1.0", "parent@1.0.0"],
        );
        const failed = await qualifyCargoRefresh(
          dir,
          ["Cargo.lock"],
          24,
          undefined,
          {
            git: runFixtureGit,
            registry,
            index: (name) =>
              fetchCrateIndex(
                name,
                (async () =>
                  new Response("unavailable", { status: 503 })) as typeof fetch,
              ),
            runCargo: (_cwd, args) => cargo(...args, "--offline"),
          },
        );
        assertEquals(failed.ok, false);
        if (!failed.ok) {
          assertStringIncludes(failed.error.message, "HTTP 503");
          assertEquals(
            detectFailureCategory(failed.error.message),
            "dependency_selection",
          );
        }
      });
    }
  },
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "selectCargoGraph - configured windows and exact threshold change native selection",
  ignore: !HAVE_CARGO,
  fn: async () => {
    for (
      const [hours, now, newest] of [
        [24, NOW, true],
        [72, NOW, false],
        [72, new Date("2026-12-08T00:00:00Z"), true],
      ] as const
    ) {
      await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
        const result = await selectCargoGraph({
          baseline,
          hours,
          now,
          maxAttempts: 16,
        }, {
          readLock: read,
          writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
          resolve: (name, version, precise) =>
            cargo(
              "update",
              "--offline",
              "-p",
              `${name}@${version}`,
              "--precise",
              precise,
            ),
          versions: (name) =>
            Promise.resolve({
              "1.0.0": { publishedAt: OLD, yanked: false },
              "1.1.0": {
                publishedAt: name === "child" ? "2026-12-05T00:00:00Z" : OLD,
                yanked: false,
              },
            }),
          qualify: () =>
            Promise.resolve({ success: true, message: "verified graph" }),
        });
        assertEquals(result.kind, "qualified", result.reason);
        assertEquals(
          parseCargoLockInventory(await read()).packages.map((p) =>
            `${p.name}@${p.version}`
          ),
          newest
            ? ["child@1.1.0", "independent@1.1.0", "parent@1.1.0"]
            : ["child@1.0.0", "independent@1.1.0", "parent@1.0.0"],
        );
      });
    }
  },
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "selectCargoGraph - bounded search, unknown age and scanner failure cannot prove exhaustion",
  ignore: !HAVE_CARGO,
  fn: async () => {
    for (const problem of ["bound", "age", "scanner"]) {
      await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
        const original = await read();
        const result = await selectCargoGraph({
          baseline,
          hours: 24,
          now: NOW,
          maxAttempts: 1,
        }, {
          readLock: read,
          writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
          resolve: (name, version, precise) =>
            cargo(
              "update",
              "--offline",
              "-p",
              `${name}@${version}`,
              "--precise",
              precise,
            ),
          versions: (name) =>
            Promise.resolve({
              "1.0.0": { publishedAt: OLD, yanked: false },
              "1.1.0": {
                publishedAt: name === "child"
                  ? problem === "age"
                    ? "unknown"
                    : problem === "bound"
                    ? YOUNG
                    : OLD
                  : OLD,
                yanked: false,
              },
            }),
          qualify: () =>
            Promise.resolve({
              success: false,
              message: "advisory service HTTP 503",
            }),
        });
        assertEquals(result.kind, "unknown");
        assertStringIncludes(
          result.reason,
          problem === "bound"
            ? "1-attempt bound"
            : problem === "age"
            ? "publication data is unknown"
            : "advisory service HTTP 503",
        );
        assertEquals(await read(), original);
      });
    }
  },
});

Deno.test("qualifyCargoRefresh - rejects traversal and symlink escape before modifying a lockfile", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-confinement-" });
  try {
    const repo = `${root}/repo`;
    const outside = `${root}/outside`;
    await Deno.mkdir(repo);
    await Deno.mkdir(outside);
    const lock =
      'version = 4\n[[package]]\nname = "consumer"\nversion = "1.0.0"\n';
    await Deno.writeTextFile(`${repo}/Cargo.lock`, lock);
    await Deno.writeTextFile(
      `${repo}/Cargo.toml`,
      '[package]\nname="consumer"\nversion="1.0.0"\n',
    );
    await Deno.writeTextFile(
      `${outside}/Cargo.lock`,
      "external graph must survive\n",
    );
    await Deno.symlink(outside, `${repo}/link`);
    const deps = defaultBumpCargoSelectionDeps((args) =>
      Promise.resolve({
        ok: true,
        value: {
          code: 0,
          stdout: args[0] === "ls-files" ? "Cargo.toml\0" : lock,
          stderr: "",
        },
      })
    );
    const allowed = await qualifyCargoRefresh(
      repo,
      ["Cargo.lock"],
      24,
      undefined,
      deps,
    );
    assertEquals(allowed.ok, true, allowed.ok ? "" : allowed.error.message);
    for (
      const [path, refusal] of [
        ["../outside/Cargo.lock", "Unsafe Cargo refresh path"],
        ["link/Cargo.lock", "Cargo refresh path escapes the repository"],
        ["missing/../link/Cargo.lock", "Unsafe Cargo refresh path"],
      ]
    ) {
      const refused = await qualifyCargoRefresh(
        repo,
        [path!],
        24,
        undefined,
        deps,
      );
      assertEquals(refused.ok, false);
      if (refused.ok) throw new Error("escape unexpectedly accepted");
      assertStringIncludes(refused.error.message, refusal!);
      assertEquals(
        await Deno.readTextFile(`${outside}/Cargo.lock`),
        "external graph must survive\n",
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name:
    "selectCargoGraph - a too-young child that is a security fix is kept, not downgraded",
  ignore: !HAVE_CARGO,
  fn: async () => {
    for (const isFix of [true, false]) {
      await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
        const asked: string[] = [];
        const result = await selectCargoGraph({
          baseline,
          hours: 24,
          now: NOW,
          maxAttempts: 16,
        }, {
          readLock: read,
          writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
          resolve: (name, version, precise) =>
            cargo(
              "update",
              "--offline",
              "-p",
              `${name}@${version}`,
              "--precise",
              precise,
            ),
          versions: (name) =>
            Promise.resolve({
              "1.0.0": { publishedAt: OLD, yanked: false },
              "1.1.0": {
                publishedAt: name === "child" ? YOUNG : OLD,
                yanked: false,
              },
            }),
          qualify: () =>
            Promise.resolve({ success: true, message: "verified graph" }),
          exempt: (name, version) => {
            asked.push(`${name}@${version}`);
            return Promise.resolve(isFix && name === "child");
          },
        });
        assertEquals(result.kind, "qualified");
        assertEquals(asked.includes("child@1.1.0"), true);
        assertEquals(
          parseCargoLockInventory(await read()).packages.map((p) =>
            `${p.name}@${p.version}`
          ),
          isFix
            ? ["child@1.1.0", "independent@1.1.0", "parent@1.1.0"]
            : ["child@1.0.0", "independent@1.1.0", "parent@1.0.0"],
        );
      });
    }
  },
});

// Ignored without cargo and tar on PATH: the fixture runs the real tools.
Deno.test({
  name: "selectCargoGraph - a rejecting exemption check keeps the quarantine",
  ignore: !HAVE_CARGO,
  fn: async () => {
    await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
      const result = await selectCargoGraph({
        baseline,
        hours: 24,
        now: NOW,
        maxAttempts: 16,
      }, {
        readLock: read,
        writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
        resolve: (name, version, precise) =>
          cargo(
            "update",
            "--offline",
            "-p",
            `${name}@${version}`,
            "--precise",
            precise,
          ),
        versions: (name) =>
          Promise.resolve({
            "1.0.0": { publishedAt: OLD, yanked: false },
            "1.1.0": {
              publishedAt: name === "child" ? YOUNG : OLD,
              yanked: false,
            },
          }),
        qualify: () =>
          Promise.resolve({ success: true, message: "verified graph" }),
        exempt: () => Promise.reject(new Error("OSV unreachable")),
      });
      assertEquals(result.kind, "qualified");
      assertEquals(
        parseCargoLockInventory(await read()).packages.find((p) =>
          p.name === "child"
        )?.version,
        "1.0.0",
      );
    });
  },
});
