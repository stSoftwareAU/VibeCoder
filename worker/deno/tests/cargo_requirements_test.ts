/**
 * Tests for cargo_requirements.ts (Issue #5717): Cargo version requirements and
 * the `Cargo.toml` / sparse-index readers that feed the older-release check.
 */
import { assertEquals } from "@std/assert";
import {
  indexRequirements,
  manifestRequirements,
  parseManifestRequirements,
  requirementsOfPinned,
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

Deno.test("requirementsOfPinned keeps the requirements the pinned version meets", () => {
  assertEquals(requirementsOfPinned(["^1.5", "^2"], "1.6.0"), ["^1.5"]);
  // Nothing the pinned version meets: the lockfile and requirements disagree.
  assertEquals(requirementsOfPinned(["^2"], "1.6.0"), null);
  assertEquals(requirementsOfPinned(["???"], "1.6.0"), null);
});

Deno.test("indexRequirements reads a published crate's normal and build requirements, by real name", () => {
  const deps = [
    { name: "smallvec", req: "^1.5", kind: "normal", package: null },
    { name: "sv", req: "<1.6", kind: "build", package: "smallvec" },
    { name: "smallvec", req: "^0.1", kind: "dev", package: null },
    { name: "other", req: "^3", kind: "normal", package: null },
  ];
  assertEquals(indexRequirements(deps, "smallvec"), ["^1.5", "<1.6"]);
  assertEquals(indexRequirements(deps, "absent"), null);
  assertEquals(indexRequirements(undefined, "smallvec"), null);
});

const MANIFEST = `
[package]
name = "app" # the application
version = "0.1.0"

[dependencies]
smallvec = "1"
renamed = { package = "widget", version = ">=1.6.0, <2" } # inline
inherited = { workspace = true }
git-only = { git = "https://example.com/x" }

[dev-dependencies.tokio]
version = "1.2"

[target.'cfg(unix)'.dependencies]
libc.version = "0.2"

[workspace.dependencies]
inherited = { package = "gadget", version = "~1.4" }
`;

Deno.test("parseManifestRequirements reads every dependency shape", () => {
  const manifest = parseManifestRequirements(MANIFEST);
  assertEquals(manifest.packageName, "app");
  assertEquals(manifest.dependencies, [
    { key: "smallvec", crate: "smallvec", requirement: "1", inherited: false },
    {
      key: "renamed",
      crate: "widget",
      requirement: ">=1.6.0, <2",
      inherited: false,
    },
    {
      key: "inherited",
      crate: "inherited",
      requirement: null,
      inherited: true,
    },
    { key: "git-only", crate: "git-only", requirement: null, inherited: false },
    { key: "tokio", crate: "tokio", requirement: "1.2", inherited: false },
    { key: "libc", crate: "libc", requirement: "0.2", inherited: false },
  ]);
  assertEquals([...manifest.workspace.values()], [
    {
      key: "inherited",
      crate: "gadget",
      requirement: "~1.4",
      inherited: false,
    },
  ]);
});

Deno.test("manifestRequirements finds a crate by real name and follows workspace inheritance", () => {
  const manifests = [parseManifestRequirements(MANIFEST)];
  assertEquals(manifestRequirements(manifests, "app", "smallvec"), ["1"]);
  assertEquals(manifestRequirements(manifests, "app", "widget"), [
    ">=1.6.0, <2",
  ]);
  assertEquals(manifestRequirements(manifests, "app", "gadget"), ["~1.4"]);
  // Unknown: no entry, an entry with no requirement, another package.
  assertEquals(manifestRequirements(manifests, "app", "absent"), null);
  assertEquals(manifestRequirements(manifests, "app", "git-only"), null);
  assertEquals(manifestRequirements(manifests, "other", "smallvec"), null);
  // An inheriting entry with no workspace table to read is unknown.
  const lone = [parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nx = { workspace = true }\n',
  )];
  assertEquals(manifestRequirements(lone, "a", "x"), null);
});

Deno.test("parseManifestRequirements marks an unreadable entry with no requirement", () => {
  const manifest = parseManifestRequirements(
    '[package]\nname = "a"\n[dependencies]\nmulti = {\n  version = "1" }\nok = "2"\n',
  );
  assertEquals(manifest.dependencies[0]!.requirement, null);
  assertEquals(manifest.dependencies.at(-1)!.requirement, "2");
});
