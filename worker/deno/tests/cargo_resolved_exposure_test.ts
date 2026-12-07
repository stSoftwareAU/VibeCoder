import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  parseCargoResolvedExposure,
  readCargoResolvedExposure,
} from "../lib/cargo_resolved_exposure.ts";

// Cargo metadata v1 field shapes observed from cargo metadata in a temporary
// workspace. IDs remain opaque: directory and package versions may change.
const graph = (
  features: string[] = [],
  root = "path+file:///base#app@0.1.0",
) => ({
  version: 1,
  packages: [
    { id: root, name: "app", version: "0.1.0", source: null },
    {
      id: "registry#smallvec@1.6.0",
      name: "smallvec",
      version: "1.6.0",
      source: "registry+https://github.com/rust-lang/crates.io-index",
    },
  ],
  workspace_members: [root],
  resolve: {
    nodes: [
      {
        id: root,
        features: [],
        deps: [{
          name: "smallvec",
          pkg: "registry#smallvec@1.6.0",
          dep_kinds: [{ kind: null, target: null }],
        }],
      },
      { id: "registry#smallvec@1.6.0", features, deps: [] },
    ],
  },
});

Deno.test("Cargo exposure normalises checkout paths and retains native feature activation", () => {
  const base = parseCargoResolvedExposure(JSON.stringify(graph()), "default");
  const moved = parseCargoResolvedExposure(
    JSON.stringify(graph([], "path+file:///candidate#app@0.1.1")),
    "default",
  );
  assertEquals(moved, base);
  const changed = parseCargoResolvedExposure(
    JSON.stringify(graph(["union"])),
    "default",
  );
  assertEquals(
    changed.get("smallvec@1.6.0")!.filter((t) =>
      !base.get("smallvec@1.6.0")!.includes(t)
    ),
    [
      JSON.stringify([
        "default",
        "feature",
        JSON.stringify([
          "smallvec",
          "1.6.0",
          "registry+https://github.com/rust-lang/crates.io-index",
        ]),
        "union",
      ]),
    ],
  );
  assertStringIncludes(
    changed.get("smallvec@1.6.0")!.join("\n"),
    '"edge","app"',
  );
});

Deno.test("Cargo exposure rejects incomplete resolution rather than calling it inactive", () => {
  const base = graph();
  for (
    const body of [
      { ...base, resolve: null },
      { ...base, workspace_members: [] },
      { ...base, resolve: { nodes: [{ id: base.packages[0]!.id, deps: [] }] } },
      {
        ...base,
        resolve: { nodes: [...base.resolve.nodes, base.resolve.nodes[0]] },
      },
    ]
  ) {
    assertThrows(
      () => parseCargoResolvedExposure(JSON.stringify(body), "default"),
      Error,
      "Cargo metadata is malformed",
    );
  }
  assertEquals(
    parseCargoResolvedExposure(JSON.stringify(base), "default").size,
    1,
  );
});

Deno.test("native Cargo reader combines both scopes and rejects resolver failure with its cause", async () => {
  const dir = await Deno.makeTempDir();
  const lock = `${dir}/Cargo.lock`;
  const text =
    'version = 4\n[[package]]\nname = "smallvec"\nversion = "1.6.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
  try {
    await Deno.writeTextFile(lock, text);
    const result = await readCargoResolvedExposure(
      lock,
      (call) =>
        Promise.resolve({
          code: 0,
          stderr: "",
          stdout: JSON.stringify(
            graph(call.args.includes("--all-features") ? ["union"] : []),
          ),
        }),
    );
    assertEquals(
      result.get("smallvec@1.6.0")!.filter((t) => t.includes('"feature"')).map((
        t,
      ) => JSON.parse(t)[0]),
      ["all-features"],
    );
    await assertRejects(
      () =>
        readCargoResolvedExposure(lock, () =>
          Promise.resolve({
            code: 101,
            stdout: "",
            stderr: "error: failed to select a version for smallvec",
          })),
      Error,
      "failed to select a version for smallvec",
    );
    assertEquals(await Deno.readTextFile(lock), text);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
