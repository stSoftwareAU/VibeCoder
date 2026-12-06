/**
 * Tests for cargo_requirements.ts (Issue #5717): Cargo version requirements and
 * the `Cargo.toml` / sparse-index readers that feed the older-release check.
 */
import { assertEquals } from "@std/assert";
import {
  indexRequests,
  manifestRequests,
  parseManifestRequirements,
  requestsOfPinned,
  tableRequestedFeatures,
  versionMatchesRequirement,
} from "../lib/cargo_requirements.ts";

Deno.test("versionMatchesRequirement follows Cargo's operators", () => {
  const cases: [string, string, boolean][] = [
    // Bare and caret
    ["1", "1.9.9", true],
    ["1", "2.0.0", false],
    ["1.5", "1.5.1", true],
    ["1.5", "1.4.9", false],
    ["^1.2.3", "1.2.2", false],
    ["^1.2.3", "1.9.0", true],
    ["0.2.3", "0.2.9", true],
    ["0.2.3", "0.3.0", false],
    ["0.0.3", "0.0.3", true],
    ["0.0.3", "0.0.4", false],
    ["0", "0.9.0", true],
    ["0", "1.0.0", false],
    // Tilde
    ["~1.2.3", "1.2.9", true],
    ["~1.2.3", "1.3.0", false],
    ["~1", "1.9.0", true],
    ["~1", "2.0.0", false],
    // Exact, comparison and wildcard
    ["=1.5.1", "1.5.1", true],
    ["=1.5.1", "1.5.2", false],
    ["=1.5", "1.5.9", true],
    ["=1.5", "1.6.0", false],
    [">1.5", "1.5.9", false],
    [">1.5", "1.6.0", true],
    [">=1.6.0, <2", "1.5.1", false],
    [">=1.6.0, <2", "1.6.1", true],
    [">=1.6.0, <2", "2.0.0", false],
    ["<=1.5", "1.5.9", true],
    ["<=1.5", "1.6.0", false],
    ["*", "9.9.9", true],
    ["1.*", "1.4.0", true],
    ["1.*", "2.0.0", false],
    ["1.2.*", "1.3.0", false],
  ];
  for (const [requirement, version, expected] of cases) {
    assertEquals(
      versionMatchesRequirement(requirement, version),
      expected,
      `${requirement} vs ${version}`,
    );
  }
});

Deno.test("versionMatchesRequirement is unknown for what it cannot read", () => {
  assertEquals(versionMatchesRequirement("not a req", "1.0.0"), null);
  assertEquals(versionMatchesRequirement("1.*.3", "1.0.0"), null);
  assertEquals(versionMatchesRequirement("^1.0.0-beta", "1.0.0"), null);
  assertEquals(versionMatchesRequirement("^1", "1.0.0-rc.1"), null);
  assertEquals(versionMatchesRequirement("^1", "x"), null);
  assertEquals(versionMatchesRequirement(">=1, ???", "1.0.0"), null);
});

const request = (
  requirement: string,
  features: string[] | null = [],
  defaultFeatures = true,
) => ({ requirement, features, defaultFeatures });

Deno.test("requestsOfPinned keeps the requests the pinned version meets", () => {
  assertEquals(
    requestsOfPinned([request("^1.5"), request("^2")], "1.6.0"),
    [request("^1.5")],
  );
  // Nothing the pinned version meets: the lockfile and requirements disagree.
  assertEquals(requestsOfPinned([request("^2")], "1.6.0"), null);
  assertEquals(requestsOfPinned([request("???")], "1.6.0"), null);
});

Deno.test("indexRequests reads a published crate's normal and build requests, by real name", () => {
  const deps = [
    { name: "smallvec", req: "^1.5", kind: "normal", package: null },
    {
      name: "sv",
      req: "<1.6",
      kind: "build",
      package: "smallvec",
      features: ["union"],
      defaultFeatures: false,
    },
    { name: "smallvec", req: "^0.1", kind: "dev", package: null },
    { name: "other", req: "^3", kind: "normal", package: null },
  ];
  assertEquals(indexRequests(deps, "smallvec"), [
    request("^1.5"),
    request("<1.6", ["union"], false),
  ]);
  assertEquals(indexRequests(deps, "absent"), null);
  assertEquals(indexRequests(undefined, "smallvec"), null);
});

const MANIFEST = `
[package]
name = "app" # the application
version = "0.1.0"

[dependencies]
smallvec = "1"
renamed = { package = "widget", version = ">=1.6.0, <2" } # inline
inherited = { workspace = true, features = ["extra"] }
git-only = { git = "https://example.com/x" }
featured = { version = "1.2", features = ["a", "b"], default-features = false }
multi-line = { version = "1", features = [
  "a",
] }

[dev-dependencies.tokio]
version = "1.2"
features = ["rt"]

[target.'cfg(unix)'.dependencies]
libc.version = "0.2"

[workspace.dependencies]
inherited = { package = "gadget", version = "~1.4", features = ["base"] }
`;

const dependency = (
  key: string,
  requirement: string | null,
  extra: Record<string, unknown> = {},
) => ({
  key,
  crate: key,
  requirement,
  inherited: false,
  features: [],
  defaultFeatures: true,
  ...extra,
});

Deno.test("parseManifestRequirements reads every dependency shape", () => {
  const manifest = parseManifestRequirements(MANIFEST);
  assertEquals(manifest.packageName, "app");
  assertEquals(manifest.dependencies, [
    dependency("smallvec", "1"),
    dependency("renamed", ">=1.6.0, <2", { crate: "widget" }),
    dependency("inherited", null, { inherited: true, features: ["extra"] }),
    dependency("git-only", null),
    dependency("featured", "1.2", {
      features: ["a", "b"],
      defaultFeatures: false,
    }),
    dependency("multi-line", null),
    dependency("tokio", "1.2", { features: ["rt"] }),
    dependency("libc", "0.2"),
  ]);
  assertEquals([...manifest.workspace.values()], [
    dependency("inherited", "~1.4", { crate: "gadget", features: ["base"] }),
  ]);
});

Deno.test("manifestRequests finds a crate by real name, follows workspace inheritance and carries features", () => {
  const manifests = [parseManifestRequirements(MANIFEST)];
  assertEquals(manifestRequests(manifests, "app", "smallvec"), [
    request("1"),
  ]);
  assertEquals(manifestRequests(manifests, "app", "widget"), [
    request(">=1.6.0, <2"),
  ]);
  // An inheriting entry's own features join the workspace entry's.
  assertEquals(manifestRequests(manifests, "app", "gadget"), [
    request("~1.4", ["extra", "base"]),
  ]);
  assertEquals(manifestRequests(manifests, "app", "featured"), [
    request("1.2", ["a", "b"], false),
  ]);
  assertEquals(manifestRequests(manifests, "app", "tokio"), [
    request("1.2", ["rt"]),
  ]);
  // Unknown: no entry, an entry with no requirement, another package.
  assertEquals(manifestRequests(manifests, "app", "absent"), null);
  assertEquals(manifestRequests(manifests, "app", "git-only"), null);
  assertEquals(manifestRequests(manifests, "other", "smallvec"), null);
  // An inheriting entry with no workspace table to read is unknown.
  const lone = [parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nx = { workspace = true }\n',
  )];
  assertEquals(manifestRequests(lone, "a", "x"), null);
});

Deno.test("manifestRequests carries default-features = false and an unreadable feature list", () => {
  const featured = parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nfeatured = { version = "1.2", features = ["a", "b"], default-features = false }\nmulti = { version = "1", features = [\n "a",\n] }\n',
  );
  assertEquals(manifestRequests([featured], "a", "featured"), [
    request("1.2", ["a", "b"], false),
  ]);
  // A multi-line entry cannot be read, so its requirement is unknown.
  assertEquals(manifestRequests([featured], "a", "multi"), null);
  // A feature list that is not a one-line array of strings is unknown features.
  const odd = parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nodd = { version = "1", features = [1] }\n',
  );
  assertEquals(manifestRequests([odd], "a", "odd"), [request("1", null)]);
});

Deno.test("parseManifestRequirements marks an unreadable entry with no requirement", () => {
  const manifest = parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nmulti = {\n  version = "1" }\nok = "2"\n',
  );
  assertEquals(manifest.dependencies[0]!.requirement, null);
  assertEquals(manifest.dependencies.at(-1)!.requirement, "2");
});

Deno.test("a package's [features] table requests features of a dependency, in one or several lines", () => {
  const manifest = parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nwidget = "1"\n[features]\ndefault = [\n  "std", # comment\n  "other",\n]\nstd = ["widget/new_feature"]\nother = []\n',
  );
  assertEquals(manifest.features, {
    default: ["std", "other"],
    std: ["widget/new_feature"],
    other: [],
  });
  assertEquals(manifestRequests([manifest], "a", "widget"), [
    request("1", ["new_feature"]),
  ]);
  // Unreadable entries make the table unknown, and the request with it.
  for (const bad of ["default = 1", "default.x = []", 'default = ["a"']) {
    const odd = parseManifestRequirements(
      `[package]\nname = "a"\n[dependencies]\nwidget = "1"\n[features]\n${bad}\n`,
    );
    assertEquals(odd.features, null);
    assertEquals(manifestRequests([odd], "a", "widget"), [
      request("1", null),
    ]);
  }
});

Deno.test("tableRequestedFeatures follows the default features and doubts any other mention", () => {
  assertEquals(tableRequestedFeatures({}, "widget"), []);
  assertEquals(
    tableRequestedFeatures(
      { default: ["a"], a: ["widget/x", "widget/y"] },
      "widget",
    ),
    ["x", "y"],
  );
  // `dep:widget` and another crate's feature request nothing.
  assertEquals(
    tableRequestedFeatures({ default: ["dep:widget", "gadget/x"] }, "widget"),
    [],
  );
  // Off by default, or weak: whether it is active is not established.
  assertEquals(tableRequestedFeatures({ extra: ["widget/x"] }, "widget"), null);
  assertEquals(
    tableRequestedFeatures({ default: ["widget?/x"] }, "widget"),
    null,
  );
  assertEquals(tableRequestedFeatures(null, "widget"), null);
});
