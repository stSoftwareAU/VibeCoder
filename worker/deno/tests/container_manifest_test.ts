/**
 * Tests for container_manifest.ts — the pinned-tool manifest validator for
 * the Vibe Coder container image (Issue #4061).
 *
 * Every test calls the real parser/scanner with literal manifest and
 * Containerfile text; the final block validates the committed
 * `container/` definition itself so a drifted pin fails the quality gate.
 */

import { parse as parseYaml } from "@std/yaml/parse";
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  checkBrowserSecurityWorkflow,
  checkRetiredToolsWorkflow,
  CONTAINER_TOOLS_ARG,
  findBrowserInstallViolations,
  findChromiumPathVerifyViolations,
  findContainerfileViolations,
  findGraftRebuildViolations,
  findMissingRuntimePythonModules,
  findMissingRuntimeTools,
  findProviderInstallViolations,
  findToolchainInstallViolations,
  GRAFT_NATIVE_MODULES,
  isRegistryQualifiedImage,
  parseContainerManifest,
  REQUIRED_REPO_TOOLCHAIN_COMMANDS,
  REQUIRED_REPO_TOOLCHAIN_MODULES,
  REQUIRED_RUNTIME_TOOLS,
} from "../lib/container_manifest.ts";
import {
  CONTAINERFILE_SIZE_CAP_BYTES,
  stripContainerfile,
} from "../lib/containerfile_strip.ts";
import {
  findTagOnlyBaseImages,
  findUnqualifiedBaseImages,
  listBaseImages,
} from "../lib/supply_chain_gate.ts";
import {
  CONTAINER_BROWSERS_PATH,
  PLAYWRIGHT_INSTALLER_VERSION,
  PLAYWRIGHT_MCP_VERSION,
} from "../setup/screenshot.ts";
import { SEMGREP_IMAGE_TAG } from "../lib/pinned_actions.ts";

const DIGEST_A =
  "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const DIGEST_B =
  "sha256:2222222222222222222222222222222222222222222222222222222222222222";
const SHA_AMD64 =
  "aaaa111111111111111111111111111111111111111111111111111111111111";
const SHA_ARM64 =
  "bbbb222222222222222222222222222222222222222222222222222222222222";

/** A minimal, valid manifest object. */
function manifestObject(): Record<string, unknown> {
  return {
    workdir: "/workspace",
    user: { name: "vibe", uid: 1000, gid: 1000 },
    images: [
      {
        name: "docker.io/library/ruby",
        tag: "3.4-trixie",
        digest: DIGEST_A,
        arg: "BASE_IMAGE",
        provides: ["bash", "coreutils", "git", "curl", "ruby"],
        minVersions: { git: "2.41", ruby: "3.1" },
      },
      {
        name: "docker.io/denoland/deno",
        tag: "bin-2.9.5",
        digest: DIGEST_B,
        arg: "DENO_IMAGE",
        provides: ["deno"],
      },
    ],
    tools: [
      {
        name: "gh",
        version: "2.97.0",
        versionArg: "GH_VERSION",
        sha256: { amd64: SHA_AMD64, arm64: SHA_ARM64 },
      },
    ],
  };
}

function manifestText(
  mutate: (m: Record<string, unknown>) => void = () => {},
): string {
  const m = manifestObject();
  mutate(m);
  return JSON.stringify(m);
}

/** A Containerfile that agrees with `manifestObject()`. */
const GOOD_CONTAINERFILE = `
ARG DENO_IMAGE="docker.io/denoland/deno:bin-2.9.5@${DIGEST_B}"
ARG BASE_IMAGE="docker.io/library/ruby:3.4-trixie@${DIGEST_A}"

FROM \${DENO_IMAGE} AS deno
FROM \${BASE_IMAGE}

ARG GH_VERSION="2.97.0"
ARG GH_SHA256_AMD64="${SHA_AMD64}"
ARG GH_SHA256_ARM64="${SHA_ARM64}"

COPY --from=deno /deno /usr/local/bin/deno
RUN useradd --uid 1000 vibe
USER vibe
WORKDIR /workspace
`;

// ---------------------------------------------------------------------------
// parseContainerManifest
// ---------------------------------------------------------------------------

Deno.test("parseContainerManifest - parses a fully pinned manifest", () => {
  const manifest = parseContainerManifest(manifestText());

  assertEquals(manifest.workdir, "/workspace");
  assertEquals(manifest.user.name, "vibe");
  assertEquals(manifest.user.uid, 1000);
  assertEquals(manifest.images.length, 2);
  assertEquals(manifest.images[0]?.digest, DIGEST_A);
  assertEquals(manifest.tools[0]?.version, "2.97.0");
  assertEquals(manifest.tools[0]?.sha256.amd64, SHA_AMD64);
});

Deno.test("parseContainerManifest - rejects malformed JSON", () => {
  assertThrows(
    () => parseContainerManifest("{ not json"),
    Error,
    "not valid JSON",
  );
});

Deno.test("parseContainerManifest - rejects a root-owned default user", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          m.user = { name: "root", uid: 0, gid: 0 };
        }),
      ),
    Error,
    "must not run as root",
  );
});

Deno.test("parseContainerManifest - rejects a floating image tag", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[0]!.tag = "latest";
        }),
      ),
    Error,
    "latest",
  );
});

Deno.test("parseContainerManifest - rejects an unqualified image name (Issue #728)", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[0]!.name = "ruby";
        }),
      ),
    Error,
    "registry-qualified",
  );
});

Deno.test("isRegistryQualifiedImage - a registry host, a port or localhost qualifies (Issue #728)", () => {
  assert(isRegistryQualifiedImage("docker.io/library/ruby:3.4-trixie"));
  assert(isRegistryQualifiedImage("ghcr.io/owner/image@sha256:abc"));
  assert(isRegistryQualifiedImage("registry.example.com:5000/team/base"));
  assert(isRegistryQualifiedImage("localhost/built-here"));
  // Short names Podman refuses to guess a registry for.
  assert(!isRegistryQualifiedImage("ruby:3.4-trixie"));
  assert(!isRegistryQualifiedImage("denoland/deno:bin-2.9.6@sha256:abc"));
  // Degenerate references name no host at all, so they never qualify.
  assert(!isRegistryQualifiedImage(""));
  assert(!isRegistryQualifiedImage("/library/ruby:3.4-trixie"));
});

Deno.test("parseContainerManifest - rejects an image with no digest", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[1]!.digest = "";
        }),
      ),
    Error,
    "digest",
  );
});

Deno.test("parseContainerManifest - rejects a truncated sha256", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.tools as Array<Record<string, unknown>>)[0]!.sha256 = {
            amd64: "abc123",
          };
        }),
      ),
    Error,
    "sha256",
  );
});

Deno.test("parseContainerManifest - rejects an unpinned tool version", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.tools as Array<Record<string, unknown>>)[0]!.version = "latest";
        }),
      ),
    Error,
    "latest",
  );
});

Deno.test("parseContainerManifest - rejects an empty tools list", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          m.tools = [];
        }),
      ),
    Error,
    "at least one entry",
  );
});

Deno.test("parseContainerManifest - rejects a relative workdir", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          m.workdir = "workspace";
        }),
      ),
    Error,
    "absolute",
  );
});

// ---------------------------------------------------------------------------
// provides / minVersions (Issue #4090)
// ---------------------------------------------------------------------------

Deno.test("parseContainerManifest - parses what an image provides and its floors", () => {
  const manifest = parseContainerManifest(manifestText());

  assertEquals(manifest.images[0]?.provides, [
    "bash",
    "coreutils",
    "git",
    "curl",
    "ruby",
  ]);
  assertEquals(manifest.images[0]?.minVersions, { git: "2.41", ruby: "3.1" });
  // Absent `provides`/`minVersions` normalise to empty, never undefined.
  assertEquals(manifest.tools[0]?.name, "gh");
  assertEquals(manifest.images[1]?.minVersions, {});
});

Deno.test("parseContainerManifest - rejects a non-string provides entry", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[0]!.provides = [
            "git",
            7,
          ];
        }),
      ),
    Error,
    "provides[1]",
  );
});

Deno.test("parseContainerManifest - rejects an unparseable version floor", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[0]!.minVersions = {
            git: "newest",
          };
        }),
      ),
    Error,
    "minVersions.git",
  );
});

Deno.test("parseContainerManifest - rejects a floor for a command the image does not provide", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        manifestText((m) => {
          (m.images as Array<Record<string, unknown>>)[0]!.minVersions = {
            python3: "3.11",
          };
        }),
      ),
    Error,
    "python3",
  );
});

Deno.test("findMissingRuntimeTools - none missing when images and tools cover the list", () => {
  const manifest = parseContainerManifest(manifestText());

  assertEquals(
    findMissingRuntimeTools(manifest, ["bash", "git", "ruby", "deno", "gh"]),
    [],
  );
});

Deno.test("findMissingRuntimeTools - reports a command nothing supplies", () => {
  const manifest = parseContainerManifest(
    manifestText((m) => {
      (m.images as Array<Record<string, unknown>>)[0]!.provides = [
        "bash",
        "git",
      ];
      (m.images as Array<Record<string, unknown>>)[0]!.minVersions = {
        git: "2.41",
      };
    }),
  );

  assertEquals(findMissingRuntimeTools(manifest, ["bash", "git", "ruby"]), [
    "ruby",
  ]);
});

Deno.test("findMissingRuntimeTools - defaults to the required runtime toolchain", () => {
  const manifest = parseContainerManifest(manifestText());

  // The fixture pins gh but not jq, so the default list reports jq alone.
  assertEquals(findMissingRuntimeTools(manifest), ["jq"]);
  assert(REQUIRED_RUNTIME_TOOLS.includes("ruby"));
});

// ---------------------------------------------------------------------------
// findContainerfileViolations
// ---------------------------------------------------------------------------

Deno.test("findContainerfileViolations - clean Containerfile has none", () => {
  const manifest = parseContainerManifest(manifestText());
  assertEquals(findContainerfileViolations(GOOD_CONTAINERFILE, manifest), []);
});

Deno.test("findContainerfileViolations - flags a drifted ARG version", () => {
  const manifest = parseContainerManifest(manifestText());
  const drifted = GOOD_CONTAINERFILE.replace(
    'ARG GH_VERSION="2.97.0"',
    'ARG GH_VERSION="2.90.0"',
  );

  const violations = findContainerfileViolations(drifted, manifest);
  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("GH_VERSION"));
  assert(violations[0]!.includes("2.97.0"));
});

Deno.test("findContainerfileViolations - flags a missing sha256 ARG", () => {
  const manifest = parseContainerManifest(manifestText());
  const stripped = GOOD_CONTAINERFILE.replace(
    `ARG GH_SHA256_ARM64="${SHA_ARM64}"\n`,
    "",
  );

  const violations = findContainerfileViolations(stripped, manifest);
  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("GH_SHA256_ARM64"));
});

Deno.test("findContainerfileViolations - flags an undigested FROM", () => {
  const manifest = parseContainerManifest(manifestText());
  const floating = GOOD_CONTAINERFILE.replace(
    `ARG BASE_IMAGE="docker.io/library/ruby:3.4-trixie@${DIGEST_A}"`,
    'ARG BASE_IMAGE="docker.io/library/ruby:3.4-trixie"',
  );

  const violations = findContainerfileViolations(floating, manifest);
  assert(violations.some((v) => v.includes("BASE_IMAGE")));
});

Deno.test("findContainerfileViolations - flags a literal FROM with no digest", () => {
  const manifest = parseContainerManifest(manifestText());
  const literal = GOOD_CONTAINERFILE.replace(
    "FROM ${BASE_IMAGE}",
    "FROM debian:bookworm-slim",
  );

  const violations = findContainerfileViolations(literal, manifest);
  assert(violations.some((v) => v.includes("debian:bookworm-slim")));
});

Deno.test("findContainerfileViolations - flags an unpinned apt install", () => {
  const manifest = parseContainerManifest(manifestText());
  const withApt = GOOD_CONTAINERFILE.replace(
    "USER vibe",
    "RUN apt-get install -y unzip\nUSER vibe",
  );

  const violations = findContainerfileViolations(withApt, manifest);
  assert(violations.some((v) => v.includes("unzip")));
});

Deno.test("findContainerfileViolations - accepts a version-pinned apt install", () => {
  const manifest = parseContainerManifest(manifestText());
  const withApt = GOOD_CONTAINERFILE.replace(
    "USER vibe",
    "RUN apt-get install -y unzip=6.0-28\nUSER vibe",
  );

  assertEquals(findContainerfileViolations(withApt, manifest), []);
});

Deno.test("findContainerfileViolations - flags a root default USER", () => {
  const manifest = parseContainerManifest(manifestText());
  const rooted = GOOD_CONTAINERFILE.replace("USER vibe", "USER root");

  const violations = findContainerfileViolations(rooted, manifest);
  assert(violations.some((v) => v.includes("USER")));
});

Deno.test("findContainerfileViolations - flags a missing USER instruction", () => {
  const manifest = parseContainerManifest(manifestText());
  const noUser = GOOD_CONTAINERFILE.replace("USER vibe\n", "");

  const violations = findContainerfileViolations(noUser, manifest);
  assert(violations.some((v) => v.includes("no USER instruction")));
});

Deno.test("findContainerfileViolations - flags a WORKDIR that contradicts the manifest", () => {
  const manifest = parseContainerManifest(manifestText());
  const moved = GOOD_CONTAINERFILE.replace(
    "WORKDIR /workspace",
    "WORKDIR /srv",
  );

  const violations = findContainerfileViolations(moved, manifest);
  assert(violations.some((v) => v.includes("WORKDIR")));
});

Deno.test("findContainerfileViolations - ignores comments", () => {
  const manifest = parseContainerManifest(manifestText());
  const commented = `# FROM debian:latest — an example, not an instruction\n` +
    `# RUN apt-get install -y unzip\n${GOOD_CONTAINERFILE}`;

  assertEquals(findContainerfileViolations(commented, manifest), []);
});

// ---------------------------------------------------------------------------
// The committed container/ definition must satisfy its own manifest
// ---------------------------------------------------------------------------

const REPO_ROOT = new URL("../../../", import.meta.url);

Deno.test("container/ - the committed definition matches its pinned manifest", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  assertEquals(findContainerfileViolations(containerfile, manifest), []);
  assert(manifest.user.uid > 0, "container user must not be uid 0");
  // Every tool the issue requires the image to bake in is either pinned in
  // the manifest or provided by the digest-pinned base image.
  const pinned = manifest.tools.map((t) => t.name);
  for (const required of ["gh", "jq"]) {
    assert(pinned.includes(required), `${required} must be pinned`);
  }
  assert(
    manifest.images.some((i) => i.name === "docker.io/denoland/deno"),
    "deno must come from a digest-pinned image",
  );
});

Deno.test("container/Containerfile - every base image is registry-qualified and digest-pinned (Issue #728)", async () => {
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  // Docker resolves a short name against Docker Hub; Podman's default
  // short-name-mode = "enforcing" refuses to guess, so a fresh host cannot
  // build the image at all. Both rules are asserted over the resolved `FROM`
  // references, so a literal `FROM ruby:...` fails here too. Which registry
  // is named is the manifest's business — `findContainerfileViolations`
  // holds the ARG to `container/tools.json`'s exact `name:tag@digest`.
  assert(
    listBaseImages(containerfile).length >= 2,
    "the definition must declare its base images",
  );
  assertEquals(
    findUnqualifiedBaseImages("container/Containerfile", containerfile),
    [],
  );
  assertEquals(
    findTagOnlyBaseImages("container/Containerfile", containerfile),
    [],
  );
});

Deno.test("container/ - the image supplies every tool the quality gate runs", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  // Issue #4090: the gate shells out to ruby (the Pages scripts under
  // .github/scripts) and to git, so a base image without them fails
  // ./quality.sh inside the container.
  assertEquals(findMissingRuntimeTools(manifest), []);
});

Deno.test("container/ - the base image records the git and ruby version floors", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const base = manifest.images.find((i) => i.arg === "BASE_IMAGE");
  assert(base, "the manifest must pin a BASE_IMAGE");

  // git < 2.41 mishandles `--end-of-options` (Issue #3714) and Psych 4
  // (`safe_load_file`, Issue #3661) needs ruby >= 3.1. The workflow asserts
  // the built image clears both floors; they are recorded here once.
  assertEquals(base.minVersions.git, "2.41");
  assertEquals(base.minVersions.ruby, "3.1");
});

// ---------------------------------------------------------------------------
// The coding-agent provider is a separable layer (Issue #4067)
// ---------------------------------------------------------------------------

/** A pinned provider entry for the given id. */
function providerPin(id: string, version: string): Record<string, unknown> {
  return {
    id,
    binary: id,
    fragment: `providers/${id}.sh`,
    version,
    sha256: { amd64: SHA_AMD64, arm64: SHA_ARM64 },
  };
}

/** A manifest object carrying one pinned, installed provider. */
function providerManifestObject(): Record<string, unknown> {
  return {
    ...manifestObject(),
    providers: [providerPin("claude", "2.1.223")],
    installedProviders: ["claude"],
  };
}

/** A manifest object whose image build installs three providers. */
function providerSetManifestObject(): Record<string, unknown> {
  return {
    ...manifestObject(),
    providers: [
      providerPin("claude", "2.1.223"),
      providerPin("codex", "0.55.0"),
      providerPin("gemini", "0.9.1"),
    ],
    installedProviders: ["claude", "codex", "gemini"],
  };
}

/** A fragment that pins nothing itself and verifies what it downloads. */
const GOOD_FRAGMENT = [
  "set -euo pipefail",
  'version="$(jq -er ... "${MANIFEST}")"',
  'curl -fsSL -o "${download}" "${url}"',
  'echo "${checksum}  ${download}" | sha256sum -c -',
].join("\n");

/** A Containerfile installing the given provider set (Issue #4105). */
function providerContainerfile(set: string): string {
  return [
    `ARG AGENT_PROVIDERS="${set}"`,
    "COPY providers /tmp/providers",
    "COPY install-providers.sh /tmp/install-providers.sh",
    'RUN bash /tmp/install-providers.sh "${AGENT_PROVIDERS}"',
  ].join("\n");
}

const PROVIDER_CONTAINERFILE = providerContainerfile("claude");

Deno.test("parseContainerManifest - accepts a pinned provider", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerManifestObject()),
  );
  assertEquals(manifest.providers.length, 1);
  assertEquals(manifest.providers[0]?.id, "claude");
  assertEquals(manifest.providers[0]?.fragment, "providers/claude.sh");
  assertEquals(manifest.installedProviders, ["claude"]);
});

Deno.test("parseContainerManifest - accepts a set of installed providers", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerSetManifestObject()),
  );
  assertEquals(manifest.installedProviders, ["claude", "codex", "gemini"]);
});

Deno.test("parseContainerManifest - rejects an empty, duplicated or unpinned installed set", () => {
  const empty = providerManifestObject();
  empty.installedProviders = [];
  assertThrows(
    () => parseContainerManifest(JSON.stringify(empty)),
    Error,
    "installedProviders",
  );

  const duplicated = providerSetManifestObject();
  duplicated.installedProviders = ["claude", "codex", "claude"];
  assertThrows(
    () => parseContainerManifest(JSON.stringify(duplicated)),
    Error,
    'installedProviders[2] lists "claude" twice',
  );

  const unpinned = providerManifestObject();
  unpinned.installedProviders = ["claude", "codex"];
  assertThrows(
    () => parseContainerManifest(JSON.stringify(unpinned)),
    Error,
    "not pinned in providers[]",
  );

  const malformed = providerManifestObject();
  malformed.installedProviders = ["Claude"];
  assertThrows(
    () => parseContainerManifest(JSON.stringify(malformed)),
    Error,
    "installedProviders[0]",
  );
});

Deno.test("parseContainerManifest - rejects a floating provider version", () => {
  const raw = providerManifestObject();
  (raw.providers as Record<string, unknown>[])[0]!.version = "latest";
  assertThrows(
    () => parseContainerManifest(JSON.stringify(raw)),
    Error,
    "providers[0].version",
  );
});

Deno.test("parseContainerManifest - rejects a fragment that the build argument cannot select", () => {
  const raw = providerManifestObject();
  (raw.providers as Record<string, unknown>[])[0]!.fragment =
    "providers/claude-code.sh";
  assertThrows(
    () => parseContainerManifest(JSON.stringify(raw)),
    Error,
    "providers[0].fragment",
  );
});

Deno.test("parseContainerManifest - rejects two providers installing the same command", () => {
  // The DeepSeek hazard (Issue #415): its artefact is the Claude CLI, so a
  // later edit "de-duplicating" the pin by pointing it at the claude binary
  // would produce an image where both ids are the same command.
  const raw = providerSetManifestObject();
  const providers = raw.providers as Record<string, unknown>[];
  providers.push({ ...providerPin("deepseek", "2.1.223"), binary: "claude" });

  assertThrows(
    () => parseContainerManifest(JSON.stringify(raw)),
    Error,
    "providers[3].binary",
  );
});

Deno.test("container/tools.json - pins deepseek as its own fragment, command and version", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const pin = manifest.providers.find((p) => p.id === "deepseek");

  assert(pin, "container/tools.json must pin the deepseek provider");
  assertEquals(pin.fragment, "providers/deepseek.sh");
  assertEquals(
    pin.binary,
    "deepseek",
    "deepseek installs its own command, not claude's",
  );
  assert(
    /^\d+\.\d+\.\d+$/.test(pin.version),
    `the pin is an exact version, got "${pin.version}"`,
  );
  for (const arch of ["amd64", "arm64"]) {
    assert(
      /^[0-9a-f]{64}$/.test(pin.sha256[arch] ?? ""),
      `the pin carries a ${arch} SHA-256`,
    );
  }

  // A default image stays Claude-only: deepseek is selectable, not installed.
  assertEquals(manifest.installedProviders, ["claude"]);
});

Deno.test("container/tools.json - no two pinned providers install the same command", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  const binaries = manifest.providers.map((p) => p.binary);
  assertEquals(
    binaries.length,
    new Set(binaries).size,
    `two providers would install the same command: ${binaries.join(", ")}`,
  );
});

Deno.test("findProviderInstallViolations - accepts a build-argument-selected fragment", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerManifestObject()),
  );
  assertEquals(
    findProviderInstallViolations(
      PROVIDER_CONTAINERFILE,
      manifest,
      new Map([["providers/claude.sh", GOOD_FRAGMENT]]),
    ),
    [],
  );
});

Deno.test("findProviderInstallViolations - accepts a build-argument-selected provider set", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerSetManifestObject()),
  );
  assertEquals(
    findProviderInstallViolations(
      providerContainerfile("claude,codex,gemini"),
      manifest,
      new Map([
        ["providers/claude.sh", GOOD_FRAGMENT],
        ["providers/codex.sh", GOOD_FRAGMENT],
        ["providers/gemini.sh", GOOD_FRAGMENT],
      ]),
    ),
    [],
  );
});

Deno.test("findProviderInstallViolations - reports a build set that disagrees with the manifest", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerSetManifestObject()),
  );
  const fragments = new Map([
    ["providers/claude.sh", GOOD_FRAGMENT],
    ["providers/codex.sh", GOOD_FRAGMENT],
    ["providers/gemini.sh", GOOD_FRAGMENT],
  ]);

  // A dropped provider, a reordered set and an absent argument are all drift.
  for (const set of ["claude,codex", "codex,claude,gemini"]) {
    const violations = findProviderInstallViolations(
      providerContainerfile(set),
      manifest,
      fragments,
    );
    assert(
      violations.some((v) => v.includes("ARG AGENT_PROVIDERS defaults to")),
      `the set "${set}" must be reported as disagreeing with the manifest`,
    );
  }

  const missingArg = findProviderInstallViolations(
    'RUN bash /tmp/install-providers.sh "${AGENT_PROVIDERS}"',
    manifest,
    fragments,
  );
  assert(
    missingArg.some((v) => v.includes("does not declare ARG AGENT_PROVIDERS")),
    "a Containerfile without the set argument is reported",
  );
});

Deno.test("findProviderInstallViolations - reports a manifest that records no installed set", () => {
  const raw = providerSetManifestObject();
  delete raw.installedProviders;
  const manifest = parseContainerManifest(JSON.stringify(raw));

  const violations = findProviderInstallViolations(
    providerContainerfile("claude,codex,gemini"),
    manifest,
    new Map([
      ["providers/claude.sh", GOOD_FRAGMENT],
      ["providers/codex.sh", GOOD_FRAGMENT],
      ["providers/gemini.sh", GOOD_FRAGMENT],
    ]),
  );

  assert(
    violations.some((v) => v.includes("records no installedProviders")),
    "a manifest that does not say what the image installs is reported",
  );
});

Deno.test("findProviderInstallViolations - reports a Containerfile that never runs the set installer", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerManifestObject()),
  );
  const violations = findProviderInstallViolations(
    [
      'ARG AGENT_PROVIDERS="claude"',
      "COPY providers /tmp/providers",
      'RUN bash "/tmp/providers/claude.sh"',
    ].join("\n"),
    manifest,
    new Map([["providers/claude.sh", GOOD_FRAGMENT]]),
  );

  assert(
    violations.some((v) => v.includes("never runs install-providers.sh")),
    "hard-coding one fragment instead of installing the set is reported",
  );
});

Deno.test("findProviderInstallViolations - reports an inline, unselectable provider install", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerManifestObject()),
  );
  const violations = findProviderInstallViolations(
    "RUN curl -fsSL https://example.invalid/install.sh | bash",
    manifest,
    new Map(),
  );

  assert(
    violations.some((v) => v.includes("ARG AGENT_PROVIDERS")),
    "a Containerfile without the build argument is reported",
  );
  assert(
    violations.some((v) => v.includes("providers/claude.sh is missing")),
    "a pinned provider without a fragment is reported",
  );
});

Deno.test("findProviderInstallViolations - reports an unverified or self-pinned fragment", () => {
  const manifest = parseContainerManifest(
    JSON.stringify(providerManifestObject()),
  );
  const violations = findProviderInstallViolations(
    PROVIDER_CONTAINERFILE,
    manifest,
    new Map([[
      "providers/claude.sh",
      "curl -fsSL https://example.invalid/2.1.223/claude | bash",
    ]]),
  );

  assert(
    violations.some((v) => v.includes("without verifying a checksum")),
    "an unverified download is reported",
  );
  assert(
    violations.some((v) => v.includes("pipes a download into a shell")),
    "piping a download into a shell is reported",
  );
  assert(
    violations.some((v) => v.includes("restates version")),
    "a fragment that re-pins the version is reported",
  );
});

Deno.test("container/ - the committed provider layer is selectable and pinned", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  const fragments = new Map<string, string>();
  for (const provider of manifest.providers) {
    fragments.set(
      provider.fragment,
      await Deno.readTextFile(
        new URL(`container/${provider.fragment}`, REPO_ROOT),
      ),
    );
  }

  assertEquals(
    findProviderInstallViolations(containerfile, manifest, fragments),
    [],
  );
});

// ---------------------------------------------------------------------------
// Deployer-supplied build-time tools (Issue #71, parent #5)
// ---------------------------------------------------------------------------

/**
 * The one generic, build-argument-driven install step the gate allows.
 *
 * Fixed size whatever the tool count: the spec is written from the build
 * argument and `install-tools.sh` loops over it, so no tool adds a `RUN`.
 */
const TOOLS_STEP = [
  'ARG VIBE_CONTAINER_TOOLS=""',
  "COPY install-tools.sh /tmp/install-tools.sh",
  "RUN set -eu; \\",
  "    spec=/tmp/container-tools.json; \\",
  `    printf '%s' "\${VIBE_CONTAINER_TOOLS}" > "\${spec}"; \\`,
  '    if [ -s "${spec}" ]; then bash /tmp/install-tools.sh "${spec}"; fi; \\',
  '    rm -f /tmp/install-tools.sh "${spec}"',
].join("\n");

Deno.test("findContainerfileViolations - accepts the build-argument-driven tools step", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n${TOOLS_STEP}\n`,
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations, []);
});

Deno.test("findContainerfileViolations - the allowance does not excuse an arbitrary unpinned download", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n${TOOLS_STEP}\n` +
      "RUN curl -fsSL https://example.invalid/install.sh | bash\n",
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) => v.includes("pipes a download into a shell")),
    `piping a download into a shell is reported: ${violations.join("; ")}`,
  );
  assert(
    violations.some((v) => v.includes("without verifying a checksum")),
    `an unverified download is reported: ${violations.join("; ")}`,
  );
});

Deno.test("findContainerfileViolations - a checksum-verified download is not reported", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      'ARG CURL_RETRY="--retry 8 --retry-all-errors -C -"\n' +
      "RUN set -eu; \\\n" +
      '    curl -fsSL ${CURL_RETRY} -o /tmp/tool.tgz "https://example.invalid/tool.tgz"; \\\n' +
      '    echo "${GH_SHA256_AMD64}  /tmp/tool.tgz" | sha256sum -c -\n',
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations, []);
});

// Issue #1014: `aerx` failed eight launches running because one fetch made one
// attempt on a link that could not hold a connection. The rule is what stops a
// fetch added later from quietly going back to that.
Deno.test("findContainerfileViolations - flags a fetch with no retry policy", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      'ARG CURL_RETRY="--retry 8 --retry-all-errors -C -"\n' +
      "RUN set -eu; \\\n" +
      '    curl -fsSL -o /tmp/tool.tgz "https://example.invalid/tool.tgz"; \\\n' +
      '    echo "${GH_SHA256_AMD64}  /tmp/tool.tgz" | sha256sum -c -\n',
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("CURL_RETRY"));
});

// The argument surviving as a name while losing its value would satisfy every
// call site and restore the single-attempt behaviour at each of them.
Deno.test("findContainerfileViolations - flags a retry policy that does not retry", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      'ARG CURL_RETRY="--connect-timeout 20"\n' +
      "RUN set -eu; \\\n" +
      '    curl -fsSL ${CURL_RETRY} -o /tmp/tool.tgz "https://example.invalid/tool.tgz"; \\\n' +
      '    echo "${GH_SHA256_AMD64}  /tmp/tool.tgz" | sha256sum -c -\n',
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("--retry"));
});

// A fetch referencing an argument the file never declares expands it to
// nothing, so the call site looks compliant and makes one attempt anyway.
Deno.test("findContainerfileViolations - flags a fetch referencing an undeclared policy", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      "RUN set -eu; \\\n" +
      '    curl -fsSL ${CURL_RETRY} -o /tmp/tool.tgz "https://example.invalid/tool.tgz"; \\\n' +
      '    echo "${GH_SHA256_AMD64}  /tmp/tool.tgz" | sha256sum -c -\n',
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("is missing"));
});

// pip fetches the semgrep wheel itself, so curl's policy cannot cover it. Six
// resume attempts was pip's default, and what ran out on aerx.
Deno.test("findContainerfileViolations - flags a pip fetch with no resume policy", () => {
  const base = `${GOOD_CONTAINERFILE}\n` +
    'ARG CURL_RETRY="--retry 8 --retry-all-errors -C -"\n';
  const step = "RUN set -eu; \\\n" +
    '    "${py}" "${pip}/pip" download --no-deps -d /tmp/sg "semgrep==1.173.0"; \\\n' +
    '    echo "${GH_SHA256_AMD64}  /tmp/sg/x.whl" | sha256sum -c -\n';

  const missing = findContainerfileViolations(
    base + step,
    parseContainerManifest(manifestText()),
  );
  assertEquals(missing.length, 2);
  assert(missing.some((v) => v.includes("PIP_RETRY")));

  const noResume = findContainerfileViolations(
    `${base}ARG PIP_RETRY="--retries 8"\n` +
      step.replace("--no-deps", "--no-deps ${PIP_RETRY}"),
    parseContainerManifest(manifestText()),
  );
  assertEquals(noResume.length, 1);
  assert(noResume[0]!.includes("--resume-retries"));
});

Deno.test("findContainerfileViolations - reports a tools step that ignores the build argument", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      'ARG VIBE_CONTAINER_TOOLS=""\n' +
      "RUN bash /tmp/install-tools.sh /tmp/attacker-supplied.json\n",
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) => v.includes("VIBE_CONTAINER_TOOLS")),
    `a spec that does not come from the build argument is reported: ${
      violations.join("; ")
    }`,
  );
});

Deno.test("findContainerfileViolations - the allowance does not excuse a download inside the tools step", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      TOOLS_STEP.replace(
        `printf '%s' "\${VIBE_CONTAINER_TOOLS}" > "\${spec}"; \\`,
        'curl -fsSL -o "${spec}" https://example.invalid/spec.json; \\',
      ) + "\n",
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) => v.includes("does not come from")),
    `a spec fetched from elsewhere is reported: ${violations.join("; ")}`,
  );
  assert(
    violations.some((v) => v.includes("without verifying a checksum")),
    `a download written into the allowed step is reported: ${
      violations.join("; ")
    }`,
  );
});

Deno.test("findContainerfileViolations - reports a tools build argument with a non-empty default", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      `ARG VIBE_CONTAINER_TOOLS="[{\\"id\\":\\"java\\"}]"\n` +
      TOOLS_STEP.split("\n").slice(1).join("\n") + "\n",
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) => v.includes("must default to empty")),
    `a default build that installs tools is reported: ${violations.join("; ")}`,
  );
});

Deno.test("findContainerfileViolations - reports a declared tools argument the build never uses", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\nARG VIBE_CONTAINER_TOOLS=""\n`,
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) => v.includes("never runs install-tools.sh")),
    `a build argument nothing acts on is reported: ${violations.join("; ")}`,
  );
});

Deno.test("findContainerfileViolations - reports install-tools.sh run without the build argument declared", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n` +
      TOOLS_STEP.split("\n").slice(1).join("\n") + "\n",
    parseContainerManifest(manifestText()),
  );

  assert(
    violations.some((v) =>
      v.includes("does not declare ARG VIBE_CONTAINER_TOOLS")
    ),
    `an undeclared build argument is reported: ${violations.join("; ")}`,
  );
});

Deno.test("findContainerfileViolations - reports a step that cleans the npm cache (Issue #1015)", () => {
  // npm cannot empty its cache without the protections-off flag, and warns
  // whenever it is given one, so the instruction printed a warning on every
  // build for ever. Three of them trained the operator to skim the log.
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\nRUN set -eu; npm cache clean --force\n`,
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations.length, 1, violations.join("; "));
  assertStringIncludes(violations[0]!, "npm_config_cache");
});

Deno.test("findContainerfileViolations - a cache directory the step deletes is fine (Issue #1015)", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\nRUN set -eu; rm -rf /tmp/npmc\n`,
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations, []);
});

Deno.test("findContainerfileViolations - ignores a commented-out unpinned download", () => {
  const violations = findContainerfileViolations(
    `${GOOD_CONTAINERFILE}\n# RUN curl -fsSL https://example.invalid/x.sh | bash\n`,
    parseContainerManifest(manifestText()),
  );

  assertEquals(violations, []);
});

Deno.test("container/ - the committed definition drives install-tools.sh from the build argument", async () => {
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  assertStringIncludes(containerfile, `ARG ${CONTAINER_TOOLS_ARG}=""`);
  assertStringIncludes(containerfile, "install-tools.sh");
  assertEquals(
    findContainerfileViolations(
      containerfile,
      parseContainerManifest(
        await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
      ),
    ),
    [],
  );
});

// ---------------------------------------------------------------------------
// Monitored-repository toolchains (Issue #4068)
// ---------------------------------------------------------------------------

/** A manifest object carrying one documented, pinned toolchain. */
function toolchainManifestObject(): Record<string, unknown> {
  return {
    ...manifestObject(),
    toolchains: [
      {
        id: "rust",
        version: "1.95.0",
        versionArg: "RUST_VERSION",
        commands: ["cargo", "rustc", "cargo-clippy", "rustfmt"],
        versionCommand: "cargo",
        sha256: { amd64: SHA_AMD64, arm64: SHA_ARM64 },
        repos: ["stSoftwareAU/private-repo-17"],
      },
    ],
  };
}

function toolchainManifestText(
  mutate: (t: Record<string, unknown>) => void = () => {},
): string {
  const raw = toolchainManifestObject();
  mutate((raw.toolchains as Record<string, unknown>[])[0]!);
  return JSON.stringify(raw);
}

/** A Containerfile that agrees with `toolchainManifestObject()`. */
const TOOLCHAIN_CONTAINERFILE = GOOD_CONTAINERFILE.replace(
  "COPY --from=deno",
  `ARG RUST_VERSION="1.95.0"\n` +
    `ARG RUST_SHA256_AMD64="${SHA_AMD64}"\n` +
    `ARG RUST_SHA256_ARM64="${SHA_ARM64}"\n` +
    "COPY --from=deno",
);

Deno.test("parseContainerManifest - parses a documented toolchain", () => {
  const manifest = parseContainerManifest(toolchainManifestText());

  assertEquals(manifest.toolchains.length, 1);
  assertEquals(manifest.toolchains[0]?.id, "rust");
  assertEquals(manifest.toolchains[0]?.version, "1.95.0");
  assertEquals(manifest.toolchains[0]?.versionCommand, "cargo");
  assertEquals(manifest.toolchains[0]?.commands, [
    "cargo",
    "rustc",
    "cargo-clippy",
    "rustfmt",
  ]);
  assertEquals(manifest.toolchains[0]?.repos, [
    "stSoftwareAU/private-repo-17",
  ]);
});

Deno.test("parseContainerManifest - a manifest with no toolchains still parses", () => {
  assertEquals(parseContainerManifest(manifestText()).toolchains, []);
});

Deno.test("parseContainerManifest - rejects a floating toolchain version", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.version = "stable";
        }),
      ),
    Error,
    "toolchains[0].version",
  );
});

Deno.test("parseContainerManifest - rejects a toolchain that documents no repository", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.repos = [];
        }),
      ),
    Error,
    "toolchains[0].repos",
  );
});

Deno.test("parseContainerManifest - rejects a repos entry that is not owner/repo", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.repos = ["private-repo-17"];
        }),
      ),
    Error,
    "toolchains[0].repos[0]",
  );
});

Deno.test("parseContainerManifest - rejects an empty toolchain command list", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.commands = [];
        }),
      ),
    Error,
    "toolchains[0].commands",
  );
});

Deno.test("parseContainerManifest - versionArgs are optional and absent by default", () => {
  const manifest = parseContainerManifest(toolchainManifestText());
  assertEquals(manifest.toolchains[0]?.versionArgs, undefined);
});

Deno.test("parseContainerManifest - accepts versionArgs on a command toolchain (Issues #2070–#2073)", () => {
  const manifest = parseContainerManifest(
    toolchainManifestText((t) => {
      t.versionArgs = ["--no-globs", "--version"];
    }),
  );
  assertEquals(manifest.toolchains[0]?.versionArgs, [
    "--no-globs",
    "--version",
  ]);
});

Deno.test("parseContainerManifest - rejects an empty versionArgs", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.versionArgs = [];
        }),
      ),
    Error,
    "toolchains[0].versionArgs",
  );
});

Deno.test("parseContainerManifest - rejects a versionArgs entry that could reach a shell", () => {
  for (const bad of ["--version; rm -rf /", "a b", "$(id)", "", "-"]) {
    assertThrows(
      () =>
        parseContainerManifest(
          toolchainManifestText((t) => {
            t.versionArgs = [bad];
          }),
        ),
      Error,
      "toolchains[0].versionArgs[0]",
    );
  }
});

Deno.test("parseContainerManifest - rejects versionArgs on a toolchain that installs no command", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          delete t.commands;
          delete t.versionCommand;
          t.modules = ["rusty"];
          t.versionModule = "rusty";
          t.versionArgs = ["--version"];
        }),
      ),
    Error,
    "toolchains[0].versionArgs",
  );
});

Deno.test("parseContainerManifest - rejects a versionCommand the toolchain does not install", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        toolchainManifestText((t) => {
          t.versionCommand = "rustup";
        }),
      ),
    Error,
    "toolchains[0].versionCommand",
  );
});

// ---------------------------------------------------------------------------
// Issue #1628 — a toolchain can supply an importable Python module instead of
// a command: PyYAML ships no console script, and NEAT-AI-core's BATS suites
// parse workflow YAML with `python3 -c "import yaml"`.
// ---------------------------------------------------------------------------

/**
 * A manifest whose single toolchain is a *library*: it makes a Python module
 * importable rather than putting a command on the PATH.
 */
function libraryToolchainManifestText(
  mutate: (t: Record<string, unknown>) => void = () => {},
): string {
  const raw = JSON.parse(toolchainManifestText()) as { toolchains: unknown[] };
  const toolchain: Record<string, unknown> = {
    id: "pyyaml",
    version: "6.0.3",
    fragment: "toolchains/pyyaml.sh",
    modules: ["yaml"],
    versionModule: "yaml",
    sha256: { amd64: SHA_AMD64, arm64: SHA_ARM64 },
    repos: ["stSoftwareAU/NEAT-AI-core"],
  };
  mutate(toolchain);
  raw.toolchains = [toolchain];
  return JSON.stringify(raw);
}

Deno.test("parseContainerManifest - parses a toolchain that installs a module, not a command", () => {
  const manifest = parseContainerManifest(libraryToolchainManifestText());

  assertEquals(manifest.toolchains.length, 1);
  assertEquals(manifest.toolchains[0]?.id, "pyyaml");
  assertEquals(manifest.toolchains[0]?.modules, ["yaml"]);
  assertEquals(manifest.toolchains[0]?.versionModule, "yaml");
  // A library puts nothing on the PATH, so the command surface is empty
  // rather than absent — every consumer iterates it.
  assertEquals(manifest.toolchains[0]?.commands, []);
  assertEquals(manifest.toolchains[0]?.versionCommand, undefined);
});

Deno.test("parseContainerManifest - rejects a toolchain that installs neither a command nor a module", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        libraryToolchainManifestText((t) => {
          t.modules = [];
          delete t.versionModule;
        }),
      ),
    Error,
    "toolchains[0].commands",
  );
});

Deno.test("parseContainerManifest - rejects a module toolchain that reports no version", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        libraryToolchainManifestText((t) => {
          delete t.versionModule;
        }),
      ),
    Error,
    "toolchains[0].versionModule",
  );
});

Deno.test("parseContainerManifest - rejects a versionModule the toolchain does not install", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        libraryToolchainManifestText((t) => {
          t.versionModule = "ruamel";
        }),
      ),
    Error,
    "toolchains[0].versionModule",
  );
});

Deno.test("parseContainerManifest - rejects a module name python could not import", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        libraryToolchainManifestText((t) => {
          t.modules = ["py-yaml"];
          t.versionModule = "py-yaml";
        }),
      ),
    Error,
    "toolchains[0].modules[0]",
  );
});

Deno.test("parseContainerManifest - rejects a versionCommand on a toolchain that installs no command", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        libraryToolchainManifestText((t) => {
          t.versionCommand = "yaml";
        }),
      ),
    Error,
    "toolchains[0].versionCommand",
  );
});

Deno.test("findMissingRuntimePythonModules - a toolchain module counts as supplied", () => {
  const manifest = parseContainerManifest(libraryToolchainManifestText());

  assertEquals(findMissingRuntimePythonModules(manifest, ["yaml"]), []);
  assertEquals(findMissingRuntimePythonModules(manifest, ["yaml", "tomli"]), [
    "tomli",
  ]);
});

Deno.test("findMissingRuntimePythonModules - a command-only toolchain supplies no module", () => {
  const manifest = parseContainerManifest(toolchainManifestText());

  assertEquals(findMissingRuntimePythonModules(manifest, ["yaml"]), ["yaml"]);
});

Deno.test("findMissingRuntimeTools - a toolchain command counts as supplied", () => {
  const manifest = parseContainerManifest(toolchainManifestText());

  assertEquals(
    findMissingRuntimeTools(manifest, ["cargo", "rustfmt", "cargo-clippy"]),
    [],
  );
  assertEquals(findMissingRuntimeTools(manifest, ["cargo", "shellcheck"]), [
    "shellcheck",
  ]);
});

Deno.test("findContainerfileViolations - a toolchain-pinned Containerfile has none", () => {
  const manifest = parseContainerManifest(toolchainManifestText());
  assertEquals(
    findContainerfileViolations(TOOLCHAIN_CONTAINERFILE, manifest),
    [],
  );
});

Deno.test("findContainerfileViolations - flags a drifted toolchain ARG version", () => {
  const manifest = parseContainerManifest(toolchainManifestText());
  const drifted = TOOLCHAIN_CONTAINERFILE.replace(
    'ARG RUST_VERSION="1.95.0"',
    'ARG RUST_VERSION="1.90.0"',
  );

  const violations = findContainerfileViolations(drifted, manifest);
  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("RUST_VERSION"));
  assert(violations[0]!.includes("1.95.0"));
});

Deno.test("findContainerfileViolations - flags a missing toolchain sha256 ARG", () => {
  const manifest = parseContainerManifest(toolchainManifestText());
  const stripped = TOOLCHAIN_CONTAINERFILE.replace(
    `ARG RUST_SHA256_ARM64="${SHA_ARM64}"\n`,
    "",
  );

  const violations = findContainerfileViolations(stripped, manifest);
  assertEquals(violations.length, 1);
  assert(violations[0]!.includes("RUST_SHA256_ARM64"));
});

// ---------------------------------------------------------------------------
// Fragment-driven toolchains (Issue #1594, parent #1574)
// ---------------------------------------------------------------------------

/**
 * A manifest object whose toolchain is installed by a fragment rather than
 * restated in the Containerfile as `ARG`s.
 */
function fragmentToolchainManifestObject(): Record<string, unknown> {
  return {
    ...manifestObject(),
    toolchains: [
      {
        id: "shellcheck",
        version: "0.11.0",
        fragment: "toolchains/shellcheck.sh",
        commands: ["shellcheck"],
        versionCommand: "shellcheck",
        sha256: { amd64: SHA_AMD64, arm64: SHA_ARM64 },
        repos: ["stSoftwareAU/private-repo-17"],
      },
    ],
  };
}

function fragmentToolchainManifestText(
  mutate: (t: Record<string, unknown>) => void = () => {},
): string {
  const raw = fragmentToolchainManifestObject();
  mutate((raw.toolchains as Record<string, unknown>[])[0]!);
  return JSON.stringify(raw);
}

/** A fragment that reads its pins from the manifest and verifies the bytes. */
const GOOD_TOOLCHAIN_FRAGMENT = [
  'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
  'curl -fsSL ${CURL_RETRY} -o "${archive}" "https://example.invalid/${version}"',
  'echo "${checksum}  ${archive}" | sha256sum -c -',
].join("\n");

/** A Containerfile that copies the fragments and runs the named set. */
function toolchainContainerfile(installed: string): string {
  return GOOD_CONTAINERFILE.replace(
    "COPY --from=deno",
    [
      "COPY toolchains/*.sh /tmp/toolchains/",
      "COPY install-toolchains.sh /tmp/install-toolchains.sh",
      "COPY tools.json /tmp/toolchain-manifest.json",
      "RUN set -eu; \\",
      "    TOOLCHAIN_MANIFEST=/tmp/toolchain-manifest.json \\",
      `      bash /tmp/install-toolchains.sh ${installed}`,
      "COPY --from=deno",
    ].join("\n"),
  );
}

Deno.test("parseContainerManifest - a fragment toolchain needs no versionArg", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  assertEquals(manifest.toolchains[0]?.fragment, "toolchains/shellcheck.sh");
  assertEquals(manifest.toolchains[0]?.versionArg, undefined);
  assertEquals(manifest.toolchains[0]?.version, "0.11.0");
});

Deno.test("parseContainerManifest - rejects a toolchain carrying both versionArg and fragment", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        fragmentToolchainManifestText((t) => {
          t.versionArg = "SHELLCHECK_VERSION";
        }),
      ),
    Error,
    "toolchains[0]",
  );
});

Deno.test("parseContainerManifest - rejects a toolchain carrying neither versionArg nor fragment", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        fragmentToolchainManifestText((t) => {
          delete t.fragment;
        }),
      ),
    Error,
    "toolchains[0]",
  );
});

Deno.test("parseContainerManifest - rejects a fragment path that does not name the toolchain", () => {
  assertThrows(
    () =>
      parseContainerManifest(
        fragmentToolchainManifestText((t) => {
          t.fragment = "toolchains/shell-check.sh";
        }),
      ),
    Error,
    "toolchains[0].fragment",
  );
});

Deno.test("findContainerfileViolations - a fragment toolchain is exempt from the ARG rule", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  // No ARG SHELLCHECK_VERSION anywhere: the fragment reads the pin itself.
  assertEquals(
    findContainerfileViolations(toolchainContainerfile("shellcheck"), manifest),
    [],
  );
});

Deno.test("findToolchainInstallViolations - accepts a fragment layer the build runs", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  assertEquals(
    findToolchainInstallViolations(
      toolchainContainerfile("shellcheck"),
      manifest,
      new Map([["toolchains/shellcheck.sh", GOOD_TOOLCHAIN_FRAGMENT]]),
    ),
    [],
  );
});

Deno.test("findToolchainInstallViolations - reports a pinned toolchain no run installs", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  // The pin, the fragment and the COPY are all there — but the build never
  // names the id, so the image would ship without the toolchain.
  const violations = findToolchainInstallViolations(
    toolchainContainerfile("actionlint"),
    manifest,
    new Map([["toolchains/shellcheck.sh", GOOD_TOOLCHAIN_FRAGMENT]]),
  );

  assert(
    violations.some((v) =>
      v.includes("shellcheck") && v.includes("never installs")
    ),
    `a toolchain the build never installs must be reported: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - names the module a library toolchain the build never installs would be missing", () => {
  // A library toolchain has no versionCommand to name, so the violation has
  // to reach for the module instead (Issue #1628). Without that the message
  // for the toolchain most easily forgotten reads "ship without undefined".
  const manifest = parseContainerManifest(libraryToolchainManifestText());

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck"),
    manifest,
    new Map([["toolchains/pyyaml.sh", GOOD_TOOLCHAIN_FRAGMENT]]),
  );

  assert(
    violations.some((v) =>
      v.includes("pyyaml") && v.includes("ship without yaml")
    ),
    `a library toolchain the build never installs must name its module: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - reports an id no fragment toolchain pins", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck,rust"),
    manifest,
    new Map([["toolchains/shellcheck.sh", GOOD_TOOLCHAIN_FRAGMENT]]),
  );

  assert(
    violations.some((v) => v.includes("rust")),
    `an unpinned installed id must be reported: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - reports a Containerfile that never copies the fragments", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck").replace(
      "COPY toolchains/*.sh /tmp/toolchains/\n",
      "",
    ),
    manifest,
    new Map([["toolchains/shellcheck.sh", GOOD_TOOLCHAIN_FRAGMENT]]),
  );

  assert(
    violations.some((v) => v.includes("toolchains/*.sh")),
    `an uncopied fragment directory must be reported: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - reports a missing, unverified or self-pinned fragment", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  assert(
    findToolchainInstallViolations(
      toolchainContainerfile("shellcheck"),
      manifest,
      new Map(),
    ).some((v) => v.includes("toolchains/shellcheck.sh is missing")),
    "a pinned toolchain without a fragment is reported",
  );

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck"),
    manifest,
    new Map([[
      "toolchains/shellcheck.sh",
      "curl -fsSL https://example.invalid/0.11.0/shellcheck | bash",
    ]]),
  );

  assert(
    violations.some((v) => v.includes("without verifying a checksum")),
    "an unverified download is reported",
  );
  assert(
    violations.some((v) => v.includes("pipes a download into a shell")),
    "piping a download into a shell is reported",
  );
  assert(
    violations.some((v) => v.includes("restates version")),
    "a fragment that re-pins the version is reported",
  );
  assert(
    violations.some((v) => v.includes("CURL_RETRY")),
    "a fetch without the shared retry policy is reported",
  );
});

Deno.test("findToolchainInstallViolations - a loopback smoke probe of a server the fragment started is not a download (Issue #3367)", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  // The fragment's only curl probes the server it itself just started, on
  // loopback, split across a line continuation — that probe is not a download,
  // so it carries no ${CURL_RETRY} and still must not be flagged. The
  // sha256sum -c verifies bytes a build stage already copied in.
  const fragment = [
    'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
    'echo "${checksum}  ${binary}" | sha256sum -c -',
    'status="$(curl -sS --retry 3 \\',
    '  http://127.0.0.1:4566/)"',
  ].join("\n");

  assertEquals(
    findToolchainInstallViolations(
      toolchainContainerfile("shellcheck"),
      manifest,
      new Map([["toolchains/shellcheck.sh", fragment]]),
    ),
    [],
  );
});

Deno.test("findToolchainInstallViolations - a remote download without the retry policy is still flagged", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  const fragment = [
    'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
    'curl -fsSL -o "${archive}" "https://example.invalid/${version}"',
    'echo "${checksum}  ${archive}" | sha256sum -c -',
  ].join("\n");

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck"),
    manifest,
    new Map([["toolchains/shellcheck.sh", fragment]]),
  );
  assert(
    violations.some((v) => v.includes("downloads without the")),
    `a remote download without the retry policy must be flagged: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - one curl naming both loopback and a remote URL is flagged", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  // A single curl invocation that names a remote host alongside loopback is
  // not a loopback-only probe, so it still needs the retry policy.
  const fragment = [
    'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
    'curl -fsSL -o "${archive}" http://127.0.0.1/ "https://example.invalid/${version}"',
    'echo "${checksum}  ${archive}" | sha256sum -c -',
  ].join("\n");

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck"),
    manifest,
    new Map([["toolchains/shellcheck.sh", fragment]]),
  );
  assert(
    violations.some((v) => v.includes("downloads without the")),
    `a curl naming a remote host alongside loopback must be flagged: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - a localhost look-alike host is not treated as loopback", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());

  // http://localhost.example.com/ names a different host; the loopback
  // exemption must not swallow it.
  const fragment = [
    'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
    'curl -fsSL -o "${archive}" "http://localhost.example.com/${version}"',
    'echo "${checksum}  ${archive}" | sha256sum -c -',
  ].join("\n");

  const violations = findToolchainInstallViolations(
    toolchainContainerfile("shellcheck"),
    manifest,
    new Map([["toolchains/shellcheck.sh", fragment]]),
  );
  assert(
    violations.some((v) => v.includes("downloads without the")),
    `http://localhost.example.com/ must not be treated as loopback: ${violations}`,
  );
});

Deno.test("findToolchainInstallViolations - flags the remote download on a long hostile run of URL characters", () => {
  const manifest = parseContainerManifest(fragmentToolchainManifestText());
  const containerfile = toolchainContainerfile("shellcheck");

  const fragment = [
    'version="$(jq -er \'.toolchains[] | select(.id == $id) | .version\' "${MANIFEST}")"',
    `curl -fsSL -o "\${archive}" "http://${
      "a".repeat(200_000)
    } https://example.invalid/x"`,
    'echo "${checksum}  ${archive}" | sha256sum -c -',
  ].join("\n");

  const violations = findToolchainInstallViolations(
    containerfile,
    manifest,
    new Map([["toolchains/shellcheck.sh", fragment]]),
  );
  assert(
    violations.some((v) => v.includes("downloads without the")),
    `a remote download trailing a long run of URL characters must be flagged: ${violations}`,
  );
});

// ---------------------------------------------------------------------------
// The committed fragment directory
// ---------------------------------------------------------------------------

Deno.test("container/ - every committed fragment is a selectable toolchain id", async () => {
  const ids: string[] = [];
  for await (
    const entry of Deno.readDir(new URL("container/toolchains", REPO_ROOT))
  ) {
    if (!entry.isFile) continue;
    assert(
      entry.name.endsWith(".sh"),
      `container/toolchains/${entry.name} is not a fragment — the build ` +
        `lists this directory to report the available toolchain ids`,
    );
    const id = entry.name.slice(0, -".sh".length);
    assert(
      /^[a-z][a-z0-9-]*$/.test(id),
      `container/toolchains/${entry.name} is not selectable: "${id}" is not ` +
        `a lower-case toolchain id`,
    );
    ids.push(id);
  }
  assert(
    ids.length > 0,
    "container/toolchains must ship at least one fragment",
  );
});

// ---------------------------------------------------------------------------
// A fragment resolves every pin it needs before it downloads anything
// ---------------------------------------------------------------------------

Deno.test("container/ - the committed toolchain layer is fragment-driven and pinned", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  const fragments = new Map<string, string>();
  for (const toolchain of manifest.toolchains) {
    if (!toolchain.fragment) continue;
    fragments.set(
      toolchain.fragment,
      await Deno.readTextFile(
        new URL(`container/${toolchain.fragment}`, REPO_ROOT),
      ),
    );
  }

  assert(
    fragments.size > 0,
    "the committed manifest must pin at least one fragment toolchain",
  );
  assertEquals(
    findToolchainInstallViolations(containerfile, manifest, fragments),
    [],
  );
});

Deno.test("container/ - the image supplies every monitored-repo toolchain command", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  // Enumerated from the `repos` in .config.json by reading each monitored
  // repository's own quality gate: the Rust crates need cargo/clippy/rustfmt
  // and cargo-deny, every gate with shell scripts needs shellcheck, and the
  // markdownlint tooling backs .markdownlint-cli2.jsonc.
  assertEquals(
    findMissingRuntimeTools(manifest, REQUIRED_REPO_TOOLCHAIN_COMMANDS),
    [],
  );
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("cargo"));
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("shellcheck"));
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("markdownlint-cli2"));
  // Issue #650: the local SAST gate stage needs the binary in the image, or
  // it SKIPs on every fleet run and findings are met only in CI.
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("semgrep"));
  // Issue #1596: gitleaks is CI-enforced in two fleet repos, and pwsh is the
  // interpreter validate-scripts.yml fails loud without. Dropping either from
  // container/tools.json fails here.
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("gitleaks"));
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("pwsh"));
  // Issue #1595: NEAT-AI-core and NEAT-AI-scorer both run BATS suites from
  // their gates, and NEAT-AI-core spell-checks with codespell — which
  // NEAT-AI-scorer's spell-check preflight exits 1 without. Dropping either
  // from container/tools.json fails here.
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("bats"));
  assert(REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("codespell"));
});

Deno.test("container/ - every committed toolchain names the repositories it exists for", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  assert(manifest.toolchains.length > 0, "the manifest must pin toolchains");
  for (const toolchain of manifest.toolchains) {
    assert(
      toolchain.repos.length > 0,
      `${toolchain.id} must name the monitored repositories it exists for`,
    );
    const reportsVersion = toolchain.versionCommand !== undefined
      ? toolchain.commands.includes(toolchain.versionCommand)
      : toolchain.modules.includes(toolchain.versionModule ?? "");
    assert(
      reportsVersion,
      `${toolchain.id} must report its version from a command it installs, ` +
        `or from a module it makes importable`,
    );
  }
});

Deno.test("container/ - the image supplies every monitored-repo Python module", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  // Issue #1628: NEAT-AI-core's workflow-assertion BATS suites parse workflow
  // YAML with an inline `python3` script that imports PyYAML, and 31 of them
  // failed in the image with ModuleNotFoundError. A module the image does not
  // install is as absent as a missing binary, so it is checked the same way.
  assertEquals(
    findMissingRuntimePythonModules(manifest, REQUIRED_REPO_TOOLCHAIN_MODULES),
    [],
  );
  assert(REQUIRED_REPO_TOOLCHAIN_MODULES.includes("yaml"));
});

// ---------------------------------------------------------------------------
// Issue #2097 — Graft is pinned, and its native modules are built in the image
// ---------------------------------------------------------------------------

Deno.test("container/ - Graft is pinned as one noarch artefact probed by the manifest-derived self-check (Issue #2097)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const graft = manifest.toolchains.find((t) => t.id === "graft");
  assert(graft, "container/tools.json must pin the graft toolchain");

  // The tarball is pure JavaScript: what differs per architecture is compiled
  // in the image, not downloaded, so a second per-architecture digest would
  // be pinning an artefact the build never fetches.
  assertEquals(Object.keys(graft.sha256), ["noarch"]);
  assertEquals(graft.versionArg, "GRAFT_VERSION");
  assertEquals(graft.commands, ["graft"]);
  // The self-check derives its probe from these two, so `graft --version`
  // runs at start-up with no edit to toolchain_selfcheck.ts. `graft
  // --version` prints the bare version, so it needs no versionArgs to strip a
  // banner the way markdownlint-cli2 does.
  assertEquals(graft.versionCommand, "graft");
  assertEquals(graft.versionArgs, undefined);

  // A worker runtime tool, not a repo gate tool: no monitored repository's
  // quality.sh calls it, so it must not join the gate-command invariant.
  assert(!REQUIRED_REPO_TOOLCHAIN_COMMANDS.includes("graft"));
});

Deno.test("findGraftRebuildViolations - reports a rebuild that would skip, drift or go unproven (Issue #2097)", () => {
  const sound = [
    "RUN set -eu; \\",
    `    native="${GRAFT_NATIVE_MODULES.join(" ")}"; \\`,
    '    CXXFLAGS="-std=c++20" npm_config_nodedir=/usr/local \\',
    "      npm_config_build_from_source=true \\",
    `      npm rebuild -g --allow-scripts="$(printf '%s' "\${native}" | tr ' ' ',')" \${native}; \\`,
    "    node -e 'for (const m of process.argv.slice(1)) require(m)' ${native}; \\",
    '    DO_NOT_TRACK=1 graft --version | grep -qxF "${GRAFT_VERSION}"',
    "",
  ].join("\n");
  assertEquals(findGraftRebuildViolations(sound), []);

  // The rules are about what the layer does, not how it is spelt: a different
  // shell idiom for the allow-list, unquoted CXXFLAGS, another loop variable
  // and a reordered probe are all still sound. A rule that failed here would
  // be pinning this Containerfile's prose rather than its behaviour.
  const respelt = [
    "RUN set -eu; \\",
    `    mods="${GRAFT_NATIVE_MODULES.join(" ")}"; \\`,
    "    CXXFLAGS=-std=c++20 npm_config_nodedir=/usr/local \\",
    "      npm_config_build_from_source=true \\",
    '      npm rebuild -g --allow-scripts="${mods// /,}" ${mods}; \\',
    "    node -e 'for (const name of process.argv.slice(1)) require(name)' ${mods}; \\",
    '    v=$(DO_NOT_TRACK=1 graft --version); [ "$v" = "${GRAFT_VERSION}" ]',
    "",
  ].join("\n");
  assertEquals(findGraftRebuildViolations(respelt), []);

  // A step nobody rebuilds in is the fault the layer exists to prevent.
  assertEquals(findGraftRebuildViolations("RUN graft --version\n"), [
    "expected exactly one build step to rebuild Graft's native modules, found 0",
  ]);

  // An arm64-only compile hides a fault from every amd64 build...
  const branched = sound.replace(
    "RUN set -eu; \\",
    'RUN set -eu; case "$(uname -m)" in aarch64) : ;; esac; \\',
  );
  assertStringIncludes(
    findGraftRebuildViolations(branched).join("\n"),
    "branches on architecture",
  );

  // ...a hard-coded allow-list drifts from the modules actually rebuilt...
  const drifted = sound.replace(
    `--allow-scripts="$(printf '%s' "\${native}" | tr ' ' ',')"`,
    '--allow-scripts="tree-sitter"',
  );
  assertStringIncludes(
    findGraftRebuildViolations(drifted).join("\n"),
    "is not derived from the variable",
  );

  // ...no allow-list at all means npm 12 blocks every compile, silently...
  const blocked = sound.replace(
    `--allow-scripts="$(printf '%s' "\${native}" | tr ' ' ',')" `,
    "",
  );
  assertStringIncludes(
    findGraftRebuildViolations(blocked).join("\n"),
    "names no --allow-scripts list",
  );

  // ...and without the load proof a blocked rebuild still reports success.
  const unproven = sound.replace(
    "    node -e 'for (const m of process.argv.slice(1)) require(m)' ${native}; \\\n",
    "",
  );
  assertStringIncludes(
    findGraftRebuildViolations(unproven).join("\n"),
    "nothing loads the rebuilt modules",
  );

  // Dropping a grammar is named by the grammar it dropped.
  const short = sound.replace(" tree-sitter-kotlin", "");
  assertStringIncludes(
    findGraftRebuildViolations(short).join("\n"),
    "never names tree-sitter-kotlin",
  );

  // Dropping the bare tree-sitter core is the case a substring test misses:
  // every remaining name still *contains* "tree-sitter", yet the one module
  // that ships no arm64 prebuild at all would no longer be compiled.
  const noCore = sound.replace(`native="tree-sitter `, 'native="');
  assert(noCore !== sound, "the core-dropping fixture must differ");
  assertEquals(findGraftRebuildViolations(noCore), [
    "the rebuild never names tree-sitter",
  ]);

  // Headers fetched at build time break an offline builder.
  const online = sound.replace("npm_config_nodedir=/usr/local ", "");
  assertStringIncludes(
    findGraftRebuildViolations(online).join("\n"),
    "download Node headers",
  );

  // A rebuild that accepts a prebuild compiles nothing on amd64.
  const prebuilt = sound.replace(
    "      npm_config_build_from_source=true \\\n",
    "",
  );
  assertStringIncludes(
    findGraftRebuildViolations(prebuilt).join("\n"),
    "would skip the compile",
  );

  // An unattended build must not phone home to read a version back.
  const tracked = sound.replace("DO_NOT_TRACK=1 ", "");
  assertStringIncludes(
    findGraftRebuildViolations(tracked).join("\n"),
    "ping upstream",
  );

  // A probe nothing compares would pass over any version that merely runs.
  const uncompared = sound.replace(
    '    DO_NOT_TRACK=1 graft --version | grep -qxF "${GRAFT_VERSION}"',
    "    DO_NOT_TRACK=1 graft --version",
  );
  assertStringIncludes(
    findGraftRebuildViolations(uncompared).join("\n"),
    "not compared against GRAFT_VERSION",
  );

  // A layer that compiles but never runs the binary proves half the job.
  const unprobed = sound.replace(
    '    DO_NOT_TRACK=1 graft --version | grep -qxF "${GRAFT_VERSION}"',
    "    true",
  );
  assertStringIncludes(
    findGraftRebuildViolations(unprobed).join("\n"),
    "never probes graft --version",
  );
});

Deno.test("container/ - the committed Graft layer states every invariant a real compile depends on (Issue #2097)", async () => {
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  assertEquals(findGraftRebuildViolations(containerfile), []);
});

// ---------------------------------------------------------------------------
// Issue #1596 — the image and this repo's own secret scan run one gitleaks
// ---------------------------------------------------------------------------

Deno.test("container/ - the gitleaks pin matches the CI workflow's gitleaks CLI (Issue #1596)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const gitleaks = manifest.toolchains.find((t) => t.id === "gitleaks");
  assert(gitleaks, "container/tools.json must pin the gitleaks toolchain");

  // One artefact, one digest: .github/workflows/gitleaks.yml fetches the same
  // linux_x64 release for every scan, so a bump that moved only one of them
  // would have CI scanning with a gitleaks the image does not carry. Asserted
  // rather than asserted-in-prose (Issue #1596).
  const workflow = await Deno.readTextFile(
    new URL(".github/workflows/gitleaks.yml", REPO_ROOT),
  );
  const versions = [...workflow.matchAll(/GITLEAKS_VERSION:\s*"([^"]+)"/g)]
    .map((m) => m[1]);
  const digests = [...workflow.matchAll(/GITLEAKS_SHA256:\s*"([^"]+)"/g)]
    .map((m) => m[1]);
  assert(versions.length > 0, "gitleaks.yml must pin GITLEAKS_VERSION");
  assertEquals(digests.length, versions.length);
  for (const version of versions) assertEquals(version, gitleaks.version);
  for (const digest of digests) assertEquals(digest, gitleaks.sha256.amd64);
});

// ---------------------------------------------------------------------------
// Issue #475 — npm is pinned in its own right, not inherited from Node
// ---------------------------------------------------------------------------

Deno.test("container/ - npm is pinned at 12.x and owned by exactly one toolchain (Issue #475)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  // Two toolchains claiming `npm` means one silently overwrites the other and
  // nothing says which pin the image actually carries.
  const owners = manifest.toolchains.filter((t) => t.commands.includes("npm"));
  assertEquals(
    owners.map((t) => t.id),
    ["npm"],
    "exactly one toolchain may install the npm command",
  );

  const npm = owners[0]!;
  assertEquals(npm.versionCommand, "npm");
  assertEquals(
    npm.version.split(".")[0],
    "12",
    `npm must be pinned on the 12.x line (got ${npm.version})`,
  );
  // Pure JavaScript, so one noarch digest covers both architectures.
  assertEquals(Object.keys(npm.sha256), ["noarch"]);
  assertEquals(npm.sha256.noarch?.length, 64);

  // Node still supplies the runtime; neither command may fall back to a host
  // installation.
  assertEquals(findMissingRuntimeTools(manifest, ["node", "npm"]), []);
});

Deno.test("container/Containerfile - installs the pinned npm from a checksum-verified tarball (Issue #475)", async () => {
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  const steps = containerfile
    .split("\n")
    .filter((line) =>
      !line.trim().startsWith("#") && !/^ARG\b/.test(line.trim())
    )
    .join("\n");

  // The ARG restatement is checked by findContainerfileViolations; this is the
  // other half — a declared pin the build never applies would leave the image
  // on Node's bundled npm while the manifest claimed otherwise.
  assertStringIncludes(steps, "npm/-/npm-${NPM_VERSION}.tgz");
  assertStringIncludes(steps, "${NPM_SHA256_NOARCH}");
});

// ---------------------------------------------------------------------------
// Issue #650 — semgrep is in the image, so the SAST gate stage scans rather
// than SKIPs on a fleet run
// ---------------------------------------------------------------------------

Deno.test("findMissingRuntimeTools - reports semgrep when no toolchain installs it (Issue #650)", () => {
  const manifest = parseContainerManifest(toolchainManifestText());

  // The manifest that pins only Rust supplies no semgrep, which is the state
  // that made the gate stage SKIP on every fleet run.
  assertEquals(findMissingRuntimeTools(manifest, ["semgrep"]), ["semgrep"]);
});

Deno.test("container/ - semgrep is pinned at the version CI runs (Issue #650)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  const owners = manifest.toolchains.filter((t) =>
    t.commands.includes("semgrep")
  );
  assertEquals(
    owners.map((t) => t.id),
    ["semgrep"],
    "exactly one toolchain may install the semgrep command",
  );

  const semgrep = owners[0]!;
  assertEquals(semgrep.versionCommand, "semgrep");
  // A local scan only predicts the CI result when both run the same semgrep:
  // the gate compares `semgrep --version` against this same constant and
  // names the drift in its output.
  assertEquals(semgrep.version, SEMGREP_IMAGE_TAG);
  // The wheels are architecture-specific (each bundles its own semgrep-core).
  assertEquals(semgrep.sha256.amd64?.length, 64);
  assertEquals(semgrep.sha256.arm64?.length, 64);
  // pip is a second artefact: Debian ships no ensurepip, so the installer
  // itself is downloaded, and it is pinned like everything else.
  const pip = manifest.tools.find((t) => t.name === "pip");
  assert(pip, "container/tools.json must pin the pip that installs the wheel");
  assertEquals(pip.versionArg, "PIP_VERSION");
  assertEquals(Object.keys(pip.sha256), ["noarch"]);
  assertEquals(pip.sha256.noarch?.length, 64);

  assertEquals(findMissingRuntimeTools(manifest, ["semgrep"]), []);
});

Deno.test("container/ - the base image supplies the Python semgrep needs (Issue #650)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );

  // The wheel is installed into a virtualenv built on the base image's own
  // interpreter, and semgrep 1.x requires Python >= 3.10 — a base bump that
  // dropped python3 would otherwise surface as a puzzling build failure.
  const base = manifest.images.find((i) => i.arg === "BASE_IMAGE");
  assert(base, "the manifest must pin a base image");
  assert(
    base.provides.includes("python3"),
    `base image provides ${base.provides.join(", ")} — python3 is missing`,
  );
  const floor = base.minVersions.python3;
  assert(floor, "the base image must record a python3 version floor");
  const [major, minor] = floor.split(".").map(Number);
  assert(
    major === 3 && minor !== undefined && minor >= 10,
    `python3 floor ${floor} is below semgrep's requires-python of 3.10`,
  );
});

Deno.test("container/Containerfile - installs the pinned semgrep wheel and proves the version (Issue #650)", async () => {
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  const steps = containerfile
    .split("\n")
    .filter((line) =>
      !line.trim().startsWith("#") && !/^ARG\b/.test(line.trim())
    )
    .join("\n");

  // The ARG restatement is checked by findContainerfileViolations; this is
  // the other half — a declared pin the build never applies would leave the
  // image without semgrep while the manifest claimed otherwise.
  assertStringIncludes(steps, "pip-${PIP_VERSION}-py3-none-any.whl");
  assertStringIncludes(steps, "${PIP_SHA256_NOARCH}");
  // Fetched by pinned URL rather than asked of a resolver (Issue #1016), so
  // the shared ${CURL_RETRY} policy covers the build's largest download. The
  // version is part of the wheel's own name, so the URL carries the pin.
  assertStringIncludes(steps, "semgrep-${SEMGREP_VERSION}-");
  assertEquals(
    /\/pip["']?\s+download\b/.test(steps),
    false,
    "the semgrep wheel must not be fetched by a pip resolver",
  );
  // The fetched wheel is checked against the per-architecture pin before it
  // is installed, so the index's word for the bytes is never taken.
  assert(
    /sg_sha=\"\$\{SEMGREP_SHA256_(AMD64|ARM64)\}\"/.test(steps),
    "the build must select the per-architecture semgrep checksum",
  );
  assertStringIncludes(steps, '"${sg_sha}  ${whl}" | sha256sum -c -');
  // On PATH for the gate's `semgrep --version` probe, at the pinned version.
  assertStringIncludes(steps, "/usr/local/bin/semgrep");
  assertStringIncludes(
    steps,
    'semgrep --version | grep -qxF "${SEMGREP_VERSION}"',
  );
});

// ---------------------------------------------------------------------------
// Playwright + headless Chromium baked into the image (Issue #4069)
// ---------------------------------------------------------------------------

const BROWSERS_PATH = "/opt/playwright-browsers";

/** A manifest object pinning the Playwright browser installer. */
function browserManifestText(): string {
  const raw = manifestObject();
  (raw.tools as Record<string, unknown>[]).push({
    name: "playwright-core",
    version: "1.66.1",
    versionArg: "PLAYWRIGHT_VERSION",
    browserVersion: "161.0.8219.4",
    browserRevision: "1260",
    ffmpegRevision: "1013",
    sha256: {
      noarch: SHA_AMD64,
      chromium_amd64: SHA_AMD64,
      chromium_arm64: SHA_ARM64,
      headless_shell_amd64: SHA_AMD64,
      headless_shell_arm64: SHA_ARM64,
      ffmpeg_amd64: SHA_AMD64,
      ffmpeg_arm64: SHA_ARM64,
    },
    browsersPath: BROWSERS_PATH,
  });
  return JSON.stringify(raw);
}

/** A Containerfile that bakes the browser the way the image must. */
const BROWSER_CONTAINERFILE = [
  "ARG PLAYWRIGHT_SHA256_CHROMIUM_AMD64",
  "ARG PLAYWRIGHT_SHA256_HEADLESS_SHELL_AMD64",
  "ARG PLAYWRIGHT_SHA256_FFMPEG_AMD64",
  `ENV PLAYWRIGHT_BROWSERS_PATH="${BROWSERS_PATH}"`,
  'ENV CHROMIUM_PATH="/usr/local/bin/chromium"',
  "RUN set -eu; \\",
  '    npm install -g --ignore-scripts "${tarball}"; \\',
  '    echo "${PLAYWRIGHT_SHA256_CHROMIUM_AMD64}  /tmp/chromium.zip" | sha256sum -c -; \\',
  '    echo "${PLAYWRIGHT_SHA256_HEADLESS_SHELL_AMD64}  /tmp/pw.zip" | sha256sum -c -; \\',
  '    echo "${PLAYWRIGHT_SHA256_FFMPEG_AMD64}  /tmp/pw.zip" | sha256sum -c -; \\',
  '    ln -s "${chrome_bin}" "${CHROMIUM_PATH}"; \\',
  "    playwright-core install --with-deps chromium chromium-headless-shell; \\",
  '    chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}"; \\',
  '    node -e "chromium.launch({executablePath: process.env.CHROMIUM_PATH})"',
].join("\n");

Deno.test("findBrowserInstallViolations - a baked browser has none", () => {
  const manifest = parseContainerManifest(browserManifestText());
  assertEquals(
    findBrowserInstallViolations(
      BROWSER_CONTAINERFILE,
      manifest,
      BROWSERS_PATH,
    ),
    [],
  );
});

Deno.test("findBrowserInstallViolations - reports an unpinned browser version", () => {
  const manifest = parseContainerManifest(manifestText());
  const violations = findBrowserInstallViolations(
    BROWSER_CONTAINERFILE,
    manifest,
    BROWSERS_PATH,
  );

  assert(violations.some((v) => v.includes("playwright-core")));
});

Deno.test("findBrowserInstallViolations - reports a browsers path the image never bakes", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const moved = BROWSER_CONTAINERFILE.replace(BROWSERS_PATH, "/srv/browsers");

  const violations = findBrowserInstallViolations(
    moved,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("PLAYWRIGHT_BROWSERS_PATH")));
});

Deno.test("findBrowserInstallViolations - reports a build that installs no Chromium", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const stripped = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) => !line.includes("chromium"))
    .join("\n");

  const violations = findBrowserInstallViolations(
    stripped,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("download a browser mid-run")));
});

Deno.test("findBrowserInstallViolations - reports a browser the worker user cannot read", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const unreadable = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) => !line.includes("chmod"))
    .join("\n");

  const violations = findBrowserInstallViolations(
    unreadable,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("readable")));
});

Deno.test("findBrowserInstallViolations - ignores a commented-out install", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const commented = BROWSER_CONTAINERFILE.split("\n")
    .map((line) => line.includes("chromium") ? `# ${line}` : line)
    .join("\n");

  const violations = findBrowserInstallViolations(
    commented,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("download a browser mid-run")));
});

Deno.test("findBrowserInstallViolations - reports a playwright-core pin without Chromium checksums (Issue #274)", () => {
  const raw = JSON.parse(browserManifestText()) as {
    tools: Array<{ name: string; sha256: Record<string, string> }>;
  };
  const pin = raw.tools.find((t) => t.name === "playwright-core")!;
  delete pin.sha256.chromium_amd64;
  delete pin.sha256.chromium_arm64;

  const violations = findBrowserInstallViolations(
    BROWSER_CONTAINERFILE,
    parseContainerManifest(JSON.stringify(raw)),
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("chromium_amd64")));
  assert(violations.some((v) => v.includes("chromium_arm64")));
});

Deno.test("findBrowserInstallViolations - reports a bake that never verifies the Chromium checksum (Issue #274)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const unverified = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) => !line.includes("PLAYWRIGHT_SHA256_CHROMIUM"))
    .join("\n");

  const violations = findBrowserInstallViolations(
    unverified,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("PLAYWRIGHT_SHA256_CHROMIUM")));
});

Deno.test("findBrowserInstallViolations - reports a playwright-core pin missing headless_shell_amd64 (Issue #3256)", () => {
  const raw = JSON.parse(browserManifestText()) as {
    tools: Array<{ name: string; sha256: Record<string, string> }>;
  };
  const pin = raw.tools.find((t) => t.name === "playwright-core")!;
  delete pin.sha256.headless_shell_amd64;

  const violations = findBrowserInstallViolations(
    BROWSER_CONTAINERFILE,
    parseContainerManifest(JSON.stringify(raw)),
    BROWSERS_PATH,
  );
  assertEquals(violations, [
    'container/tools.json "playwright-core" sha256 omits headless_shell_amd64: ' +
    "the chromium-headless-shell browser blob would be fetched without a committed checksum",
  ]);
});

Deno.test("findBrowserInstallViolations - reports a playwright-core pin missing ffmpeg_arm64 (Issue #3256)", () => {
  const raw = JSON.parse(browserManifestText()) as {
    tools: Array<{ name: string; sha256: Record<string, string> }>;
  };
  const pin = raw.tools.find((t) => t.name === "playwright-core")!;
  delete pin.sha256.ffmpeg_arm64;

  const violations = findBrowserInstallViolations(
    BROWSER_CONTAINERFILE,
    parseContainerManifest(JSON.stringify(raw)),
    BROWSERS_PATH,
  );
  assertEquals(violations, [
    'container/tools.json "playwright-core" sha256 omits ffmpeg_arm64: ' +
    "the ffmpeg browser blob would be fetched without a committed checksum",
  ]);
});

Deno.test("findBrowserInstallViolations - reports a bake that never verifies the headless-shell checksum (Issue #3256)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const unverified = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) =>
      !(line.includes("PLAYWRIGHT_SHA256_HEADLESS_SHELL") &&
        !/^ARG\b/.test(line))
    )
    .join("\n");

  const violations = findBrowserInstallViolations(
    unverified,
    manifest,
    BROWSERS_PATH,
  );
  assertEquals(violations, [
    "Containerfile never verifies a PLAYWRIGHT_SHA256_HEADLESS_SHELL checksum: " +
    "the chromium-headless-shell blob would be fetched without checking the committed digest",
  ]);
});

Deno.test("findBrowserInstallViolations - reports a bake that never verifies the ffmpeg checksum (Issue #3256)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const unverified = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) =>
      !(line.includes("PLAYWRIGHT_SHA256_FFMPEG") && !/^ARG\b/.test(line))
    )
    .join("\n");

  const violations = findBrowserInstallViolations(
    unverified,
    manifest,
    BROWSERS_PATH,
  );
  assertEquals(violations, [
    "Containerfile never verifies a PLAYWRIGHT_SHA256_FFMPEG checksum: " +
    "the ffmpeg blob would be fetched without checking the committed digest",
  ]);
});

Deno.test("findBrowserInstallViolations - reports a build that never sets ENV CHROMIUM_PATH (Issue #3250)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const stripped = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) => !line.includes("ENV CHROMIUM_PATH"))
    .join("\n");

  const violations = findBrowserInstallViolations(
    stripped,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("ENV CHROMIUM_PATH")));
});

Deno.test("findBrowserInstallViolations - reports a CHROMIUM_PATH that is never linked (Issue #3250)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const stripped = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) => !line.includes("ln -s"))
    .join("\n");

  const violations = findBrowserInstallViolations(
    stripped,
    manifest,
    BROWSERS_PATH,
  );
  assert(violations.some((v) => v.includes("never links a baked")));
});

Deno.test("findBrowserInstallViolations - reports a build that never launches through CHROMIUM_PATH (Issue #3250)", () => {
  const manifest = parseContainerManifest(browserManifestText());
  const stripped = BROWSER_CONTAINERFILE.split("\n")
    .filter((line) =>
      !line.includes("executablePath: process.env.CHROMIUM_PATH")
    )
    .join("\n");

  const violations = findBrowserInstallViolations(
    stripped,
    manifest,
    BROWSERS_PATH,
  );
  assert(
    violations.some((v) => v.includes("never launches Chromium through")),
  );
});

Deno.test("container/ - the committed image bakes Playwright's headless Chromium", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  assertEquals(
    findBrowserInstallViolations(
      containerfile,
      manifest,
      CONTAINER_BROWSERS_PATH,
    ),
    [],
  );
});

/** A workflow fixture whose verify step carries every CHROMIUM_PATH check. */
const CHROMIUM_VERIFY_WORKFLOW = [
  "jobs:",
  "  build:",
  "    steps:",
  "      - name: Verify the baked Playwright and headless Chromium",
  "        run: |",
  '          docker run --rm --entrypoint bash "${IMAGE}" -c \'',
  '            test -x "${CHROMIUM_PATH}"',
  '            test "$(command -v chromium)" = "${CHROMIUM_PATH}"',
  '            node -e "chromium.launch({executablePath: process.env.CHROMIUM_PATH})"',
  "          ' < /dev/null",
  "      - name: Capture a screenshot with headless Chromium inside the image",
  "        run: echo done",
].join("\n");

Deno.test("findChromiumPathVerifyViolations - a complete verify step has none", () => {
  assertEquals(findChromiumPathVerifyViolations(CHROMIUM_VERIFY_WORKFLOW), []);
});

Deno.test("findChromiumPathVerifyViolations - reports a missing test -x check", () => {
  const stripped = CHROMIUM_VERIFY_WORKFLOW.split("\n")
    .filter((line) => !line.includes("test -x"))
    .join("\n");
  const violations = findChromiumPathVerifyViolations(stripped);
  assert(violations.some((v) => v.includes("test -x")));
});

Deno.test("findChromiumPathVerifyViolations - reports a missing command -v chromium check", () => {
  const stripped = CHROMIUM_VERIFY_WORKFLOW.split("\n")
    .filter((line) => !line.includes("command -v chromium"))
    .join("\n");
  const violations = findChromiumPathVerifyViolations(stripped);
  assert(violations.some((v) => v.includes("command -v chromium")));
});

Deno.test("findChromiumPathVerifyViolations - reports a missing executablePath launch", () => {
  const stripped = CHROMIUM_VERIFY_WORKFLOW.split("\n")
    .filter((line) =>
      !line.includes("executablePath: process.env.CHROMIUM_PATH")
    )
    .join("\n");
  const violations = findChromiumPathVerifyViolations(stripped);
  assert(
    violations.some((v) =>
      v.includes("executablePath: process.env.CHROMIUM_PATH")
    ),
  );
});

/** Comments out `line` within the fixture rather than deleting it. */
function commentOutLine(workflow: string, needle: string): string {
  return workflow
    .split("\n")
    .map((line) => line.includes(needle) ? `          # ${line.trim()}` : line)
    .join("\n");
}

Deno.test("findChromiumPathVerifyViolations - reports test -x commented out (Issue #3254 review)", () => {
  const commented = commentOutLine(CHROMIUM_VERIFY_WORKFLOW, "test -x");
  const violations = findChromiumPathVerifyViolations(commented);
  assert(violations.some((v) => v.includes("test -x")));
});

Deno.test("findChromiumPathVerifyViolations - reports command -v chromium check commented out (Issue #3254 review)", () => {
  const commented = commentOutLine(
    CHROMIUM_VERIFY_WORKFLOW,
    "command -v chromium",
  );
  const violations = findChromiumPathVerifyViolations(commented);
  assert(violations.some((v) => v.includes("command -v chromium")));
});

Deno.test("findChromiumPathVerifyViolations - reports executablePath launch commented out (Issue #3254 review)", () => {
  const commented = commentOutLine(
    CHROMIUM_VERIFY_WORKFLOW,
    "executablePath: process.env.CHROMIUM_PATH",
  );
  const violations = findChromiumPathVerifyViolations(commented);
  assert(
    violations.some((v) =>
      v.includes("executablePath: process.env.CHROMIUM_PATH")
    ),
  );
});

Deno.test("findChromiumPathVerifyViolations - reports a loosened test -x || true (Issue #3254 review)", () => {
  const loosened = CHROMIUM_VERIFY_WORKFLOW.replace(
    'test -x "${CHROMIUM_PATH}"',
    'test -x "${CHROMIUM_PATH}" || true',
  );
  const violations = findChromiumPathVerifyViolations(loosened);
  assert(violations.some((v) => v.includes("test -x")));
});

Deno.test("findChromiumPathVerifyViolations - reports a workflow without the verify step", () => {
  const withoutStep = CHROMIUM_VERIFY_WORKFLOW.split("\n")
    .filter((line) =>
      !line.includes("Verify the baked Playwright and headless Chromium")
    )
    .join("\n");
  const violations = findChromiumPathVerifyViolations(withoutStep);
  assert(violations.some((v) => v.includes('no "Verify the baked')));
});

Deno.test("container-build.yml - the committed verify step checks CHROMIUM_PATH (Issue #3250)", async () => {
  const workflow = await Deno.readTextFile(
    new URL(".github/workflows/container-build.yml", REPO_ROOT),
  );
  assertEquals(findChromiumPathVerifyViolations(workflow), []);
});

Deno.test("container/ - the baked browser matches the version the MCP server uses", async () => {
  const raw = await Deno.readTextFile(
    new URL("container/tools.json", REPO_ROOT),
  );
  const manifest = parseContainerManifest(raw);
  const pinned = manifest.tools.find((t) => t.name === "playwright-core");
  assert(pinned, "container/tools.json must pin playwright-core");

  // The verified stable installer supplies the external executable; MCP's
  // exact alpha driver dependencies are retained in the separate seed graph.
  assertEquals(pinned.version, PLAYWRIGHT_INSTALLER_VERSION);

  // Issue #274: the Chromium zip is a second artefact — the noarch tarball
  // checksum does not cover it.
  assertEquals(pinned.sha256.chromium_amd64?.length, 64);
  assertEquals(pinned.sha256.chromium_arm64?.length, 64);

  // The path the image bakes is the one screenshot.ts resolves.
  const browsersPath = (JSON.parse(raw).tools as Array<Record<string, unknown>>)
    .find((t) => t.name === "playwright-core")?.browsersPath;
  assertEquals(browsersPath, CONTAINER_BROWSERS_PATH);
});

Deno.test("Containerfile - the copy the image is built from stays under Apple container's cap (Issue #4393)", async () => {
  // Apple `container` rejects Dockerfiles larger than 16384 bytes
  // (apple/container#735) — and a file within a few bytes of the cap has
  // been seen failing the build with an unexplained "Stream unexpectedly
  // closed" instead of the named error. Since Issue #4393 the launcher and
  // CI build from a comment-stripped copy, so the cap applies to THAT text
  // and the committed file may carry its comments; `tests/
  // containerfile_strip_test.ts` holds the byte assertion. This test keeps
  // the committed file honest about being mostly comments: an instruction
  // set that no longer fits even stripped is a real problem.
  const path = new URL("../../../container/Containerfile", import.meta.url);
  const text = await Deno.readTextFile(path);
  const stripped = new TextEncoder().encode(stripContainerfile(text)).length;
  if (stripped > CONTAINERFILE_SIZE_CAP_BYTES) {
    throw new Error(
      `container/Containerfile strips to ${stripped} bytes (limit ${CONTAINERFILE_SIZE_CAP_BYTES}); ` +
        "Apple container refuses Dockerfiles over 16384 bytes " +
        "(apple/container#735) - trim instructions",
    );
  }
});

// ---------------------------------------------------------------------------
// Issue #4392 — the pre-warmed Deno cache is built from the same pins
// ---------------------------------------------------------------------------

Deno.test("container/deno-seed - pins agree with screenshot.ts, the Containerfile ARG and the worker lockfile (Issue #4392)", async () => {
  const seedConfig = JSON.parse(
    await Deno.readTextFile(
      new URL("container/deno-seed/deno.json", REPO_ROOT),
    ),
  ) as { imports: Record<string, string> };
  const seedLock = JSON.parse(
    await Deno.readTextFile(
      new URL("container/deno-seed/deno.lock", REPO_ROOT),
    ),
  ) as {
    specifiers: Record<string, string>;
    npm: Record<string, { integrity: string; dependencies?: string[] }>;
    jsr: Record<string, { integrity: string }>;
  };
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  const workerLock = JSON.parse(
    await Deno.readTextFile(new URL("worker/deno/deno.lock", REPO_ROOT)),
  ) as {
    specifiers: Record<string, string>;
    npm?: Record<string, { integrity: string }>;
  };

  const workerConfig = JSON.parse(
    await Deno.readTextFile(new URL("worker/deno/deno.json", REPO_ROOT)),
  );
  assertEquals(
    workerConfig.imports["@vibe/patched-browser"],
    `npm:playwright-core@${PLAYWRIGHT_INSTALLER_VERSION}`,
  );

  // The MCP the seed warms is the one the worker launches...
  assertEquals(
    seedConfig.imports["@playwright/mcp"],
    `npm:@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
  );
  // ...and the Containerfile ARG that guards the build names the same pin.
  const arg = containerfile.match(/^ARG PLAYWRIGHT_MCP_VERSION="([^"]+)"/m);
  assertEquals(arg?.[1], PLAYWRIGHT_MCP_VERSION);
  // The lock resolves it, with integrity, to exactly that version...
  assertEquals(
    seedLock.specifiers[`npm:@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`],
    PLAYWRIGHT_MCP_VERSION,
  );
  assert(
    seedLock.npm[`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`]?.integrity
      .startsWith("sha512-"),
  );
  assertEquals(
    seedLock.npm[`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`]?.dependencies,
    [
      "playwright@1.67.0-alpha-2026-12-17",
      "playwright-core@1.67.0-alpha-2026-12-17",
    ],
  );
  assertEquals(
    seedConfig.imports["playwright"],
    `npm:playwright@${PLAYWRIGHT_INSTALLER_VERSION}`,
  );
  assertEquals(
    seedConfig.imports["playwright-core"],
    `npm:playwright-core@${PLAYWRIGHT_INSTALLER_VERSION}`,
  );
  // The independent stable installer supplies the explicitly selected browser.
  assert(
    seedLock.npm[`playwright-core@${PLAYWRIGHT_INSTALLER_VERSION}`]?.integrity
      .startsWith("sha512-"),
    `seed lock must pin playwright-core@${PLAYWRIGHT_INSTALLER_VERSION}: ${
      Object.keys(seedLock.npm).join(", ")
    }`,
  );

  // Every worker dependency, JSR and npm, is in the seed at the version the
  // worker lock pins. A cold Deno cache resolves the lock's whole npm
  // snapshot on any run under the worker config, so one npm package missing
  // here is fetched by every fresh cache, and fails where npm is unreachable
  // (commonmark, GRQ-23 2026-11-19: "Failed caching npm package").
  for (const [spec, version] of Object.entries(workerLock.specifiers)) {
    const registry = spec.startsWith("jsr:")
      ? "jsr"
      : spec.startsWith("npm:")
      ? "npm"
      : null;
    if (registry === null) continue;
    const name = spec.slice(`${registry}:`.length).replace(/@[^@]*$/, "");
    const seeded = Object.entries(seedLock.specifiers).find(([k]) =>
      k.startsWith(`${registry}:${name}@`)
    );
    assert(seeded, `seed must pre-cache ${name} (worker lock has ${spec})`);
    assertEquals(
      seeded[1],
      version,
      `${name}: seed ${seeded[1]} vs worker ${version}`,
    );
  }
  // ...and every npm package the worker lock resolves, transitive ones
  // included, with the same integrity.
  for (const [pkg, entry] of Object.entries(workerLock.npm ?? {})) {
    assertEquals(
      seedLock.npm[pkg]?.integrity,
      entry.integrity,
      `seed lock must pin npm ${pkg} with the worker lock's integrity`,
    );
  }
  // The build fails loud on lock drift and proves the seed runs offline.
  assert(/cmp -s \$s\/deno\.lock/.test(containerfile), "lock drift guard");
  assert(/deno run --cached-only/.test(containerfile), "offline proof");
  // The entrypoint seeds from the same directory the image exports.
  const seedDir = containerfile.match(/^ENV VIBE_DENO_SEED_DIR="([^"]+)"/m)
    ?.[1];
  assertEquals(seedDir, "/opt/deno-seed");
  const entrypoint = await Deno.readTextFile(
    new URL("container/entrypoint.sh", REPO_ROOT),
  );
  assert(entrypoint.includes("VIBE_DENO_SEED_DIR:-/opt/deno-seed"));
});

Deno.test("native browser workflow refuses skipped or masked security probes", async () => {
  const text = await Deno.readTextFile(
    new URL(".github/workflows/container-build.yml", REPO_ROOT),
  );
  const workflow = parseYaml(text) as {
    jobs: Record<string, { steps: Record<string, unknown>[] }>;
  };
  assertEquals(checkBrowserSecurityWorkflow(workflow), []);
  for (const jobId of ["container", "container-arm64"]) {
    for (
      const change of [
        "delete",
        "comment",
        "echo",
        "conditional",
        "masked",
        "skip",
        "soft",
        "shell",
        "env",
      ]
    ) {
      const changed = structuredClone(workflow);
      const job = changed.jobs[jobId]!;
      const index = job.steps.findIndex((step) =>
        step.name === "Verify patched browser and MCP offline"
      );
      assert(index >= 0);
      const step = job.steps[index]!;
      if (change === "delete") job.steps.splice(index, 1);
      if (change === "comment") {
        step.run = '# .github/scripts/browser-security-smoke.sh "${IMAGE}"';
      }
      if (change === "echo") {
        step.run = 'echo .github/scripts/browser-security-smoke.sh "${IMAGE}"';
      }
      if (change === "conditional") {
        step.run =
          'if false; then\n.github/scripts/browser-security-smoke.sh "${IMAGE}"\nfi';
      }
      if (change === "masked") step.run += " || true";
      if (change === "skip") step.if = "false";
      if (change === "soft") step["continue-on-error"] = true;
      if (change === "shell") step.shell = "bash -n {0}";
      if (change === "env") step.env = { IMAGE: "old:image" };
      assert(
        checkBrowserSecurityWorkflow(changed).some((problem) =>
          problem.includes(jobId)
        ),
        `${jobId}: ${change}`,
      );
    }
    const wrapped = structuredClone(workflow);
    const step = wrapped.jobs[jobId]!.steps.find((step) =>
      step.name === "Verify patched browser and MCP offline"
    )!;
    step.name = "Renamed probe";
    step.run =
      '# a comment block\n# above a wrapped command\nset -euo pipefail\n.github/scripts/browser-security-smoke.sh \\\n  "${IMAGE}"\n';
    assertEquals(checkBrowserSecurityWorkflow(wrapped), []);
  }
  assertEquals(checkBrowserSecurityWorkflow(null), [
    "browser-security: unreadable workflow jobs",
  ]);
});

Deno.test("container-build workflow runs the retired-tools absence probe on both architectures (Issue #6067)", async () => {
  const text = await Deno.readTextFile(
    new URL(".github/workflows/container-build.yml", REPO_ROOT),
  );
  const workflow = parseYaml(text) as {
    jobs: Record<string, { steps: Record<string, unknown>[] }>;
  };
  assertEquals(checkRetiredToolsWorkflow(workflow), []);
  for (const jobId of ["container", "container-arm64"]) {
    for (
      const change of [
        "delete",
        "comment",
        "drop",
        "extra",
        "skip",
        "soft",
        "masked",
      ]
    ) {
      const changed = structuredClone(workflow);
      const job = changed.jobs[jobId]!;
      const index = job.steps.findIndex((step) =>
        step.name === "Verify retired tools are absent from the image"
      );
      assert(index >= 0);
      const step = job.steps[index]!;
      if (change === "delete") job.steps.splice(index, 1);
      if (change === "comment") {
        step.run = '# .github/scripts/retired-tools-absent.sh "${IMAGE}" floci';
      }
      if (change === "drop") {
        step.run = (step.run as string).replace(" floci", "");
      }
      if (change === "extra") {
        step.run = (step.run as string).replace(" floci", " floci flocinator");
      }
      if (change === "masked") step.run = `${step.run as string} || true`;
      if (change === "skip") step.if = "false";
      if (change === "soft") step["continue-on-error"] = true;
      assert(
        checkRetiredToolsWorkflow(changed).some((problem) =>
          problem.includes(jobId)
        ),
        `${jobId}: ${change}`,
      );
    }
    const wrapped = structuredClone(workflow);
    const step = wrapped.jobs[jobId]!.steps.find((step) =>
      step.name === "Verify retired tools are absent from the image"
    )!;
    step.name = "Renamed retired-tools probe";
    step.run =
      '# a comment block\n# above a wrapped command\nset -euo pipefail\n.github/scripts/retired-tools-absent.sh \\\n  "${IMAGE}" floci\n';
    assertEquals(checkRetiredToolsWorkflow(wrapped), []);
  }
  assertEquals(checkRetiredToolsWorkflow(null), [
    "retired-tools: unreadable workflow jobs",
  ]);
});

Deno.test("browser archive checksum drift fails against the real manifest", async () => {
  const raw = await Deno.readTextFile(
    new URL("container/tools.json", REPO_ROOT),
  );
  const manifest = parseContainerManifest(raw);
  const file = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  assertEquals(findContainerfileViolations(file, manifest), []);
  const browser = manifest.tools.find((tool) =>
    tool.name === "playwright-core"
  )!;
  for (const [key, digest] of Object.entries(browser.sha256)) {
    const changed = file.replace(digest, "f".repeat(64));
    const arg = `PLAYWRIGHT_SHA256_${key.toUpperCase()}`;
    assert(
      findContainerfileViolations(changed, manifest).some((problem) =>
        problem.includes(arg)
      ),
      arg,
    );
  }
});

// ---------------------------------------------------------------------------
// Floci is retired (Issue #6067)
// ---------------------------------------------------------------------------

const FLOCI_DIGEST =
  "sha256:e0b292df4dc9559b7b1bf4f51bdda4bb8e269276236438cd03cae661260ea8a9";

/** The Floci toolchain entry the manifest recorded before its removal. */
const FLOCI_TOOLCHAIN_PIN = {
  id: "floci",
  version: "2.3.0",
  fragment: "toolchains/floci.sh",
  commands: ["floci"],
  versionCommand: "floci",
  source: "https://hub.docker.com/r/floci/floci",
  sha256: {
    amd64: "bb4be0860e3b2394c1822ed98450f9432d8054d867e072b5e66901b93adfa514",
    arm64: "ab62c17a4f81234b1ab646415137d0fbbe36750451774d6db3a9fb0b513bf600",
  },
  repos: ["stSoftwareAU/VibeCoder"],
};

/** The Floci image entry the manifest recorded before its removal. */
const FLOCI_IMAGE_PIN = {
  name: "docker.io/floci/floci",
  tag: "2.3.0",
  digest: FLOCI_DIGEST,
  arg: "FLOCI_IMAGE",
  provides: [],
};

/** The Floci tools[] entry, shaped like the committed `gh` pin (Issue #6067). */
const FLOCI_TOOL_PIN = {
  name: "floci",
  version: "2.3.0",
  versionArg: "FLOCI_VERSION",
  source: "https://hub.docker.com/r/floci/floci",
  sha256: {
    amd64: "bb4be0860e3b2394c1822ed98450f9432d8054d867e072b5e66901b93adfa514",
    arm64: "ab62c17a4f81234b1ab646415137d0fbbe36750451774d6db3a9fb0b513bf600",
  },
};

/** The committed manifest, parsed loosely, as its JSON is read. */
async function readCommittedManifestJson(): Promise<Record<string, unknown>> {
  return JSON.parse(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
}

/** The committed manifest JSON with one entry pushed onto `list`. */
async function committedManifestWith(
  list: "images" | "tools" | "toolchains",
  entry: Record<string, unknown>,
): Promise<string> {
  const committed = await readCommittedManifestJson();
  const existing = committed[list] as unknown[];
  return JSON.stringify({ ...committed, [list]: [...existing, entry] });
}

Deno.test("the committed container/tools.json and Containerfile carry no Floci pin (Issue #6067)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  const names = [
    ...manifest.images.map((image) => image.name),
    ...manifest.tools.map((tool) => tool.name),
    ...manifest.toolchains.map((toolchain) => toolchain.id),
    ...manifest.toolchains.flatMap((toolchain) => toolchain.commands),
  ];
  assertEquals(names.filter((name) => name.split("/").pop() === "floci"), []);
  assertEquals(findContainerfileViolations(containerfile, manifest), []);
});

Deno.test("parseContainerManifest refuses a Floci toolchain pin at any version (Issue #6067)", async () => {
  for (const version of ["2.3.0", "2.7.0"]) {
    const text = await committedManifestWith("toolchains", {
      ...FLOCI_TOOLCHAIN_PIN,
      version,
    });
    const err = assertThrows(
      () => parseContainerManifest(text),
      Error,
      "floci is retired",
    );
    assertStringIncludes(err.message, "CVE-2026-156316");
  }

  // Control: the same entry under another id and command parses, so the
  // refusal above comes from the retired-name rule and not another field.
  const control = await committedManifestWith("toolchains", {
    ...FLOCI_TOOLCHAIN_PIN,
    id: "flocx",
    fragment: "toolchains/flocx.sh",
    commands: ["flocx"],
    versionCommand: "flocx",
  });
  assert(
    parseContainerManifest(control).toolchains.some((t) => t.id === "flocx"),
  );

  // A toolchain under another id that installs a floci command is refused.
  const aliased = await committedManifestWith("toolchains", {
    ...FLOCI_TOOLCHAIN_PIN,
    id: "aws-local",
    fragment: "toolchains/aws-local.sh",
  });
  const err = assertThrows(
    () => parseContainerManifest(aliased),
    Error,
    "commands[0] floci is retired",
  );
  assertStringIncludes(err.message, "CVE-2026-156316");
});

Deno.test("parseContainerManifest refuses a Floci image pin (Issue #6067)", async () => {
  // The appended entry lands after every committed image.
  const imageCount =
    (await readCommittedManifestJson() as { images: unknown[] }).images.length;
  for (
    const name of [
      "docker.io/floci/floci",
      "ghcr.io/floci-io/floci",
      "Docker.io/Floci/Floci",
    ]
  ) {
    const text = await committedManifestWith("images", {
      ...FLOCI_IMAGE_PIN,
      name,
    });
    const err = assertThrows(
      () => parseContainerManifest(text),
      Error,
      "floci is retired",
    );
    assertStringIncludes(err.message, `images[${imageCount}].name`);
  }

  // Look-alikes whose last path segment only starts with, or differs from,
  // "floci" are not retired and parse.
  for (
    const name of ["docker.io/library/flocinator", "docker.io/floci/other"]
  ) {
    const text = await committedManifestWith("images", {
      ...FLOCI_IMAGE_PIN,
      name,
    });
    assert(
      parseContainerManifest(text).images.some((image) => image.name === name),
    );
  }
});

Deno.test("parseContainerManifest refuses a Floci tools[] pin (Issue #6067)", async () => {
  // The appended entry lands after every committed tool.
  const toolCount =
    (await readCommittedManifestJson() as { tools: unknown[] }).tools.length;
  const text = await committedManifestWith("tools", FLOCI_TOOL_PIN);
  const err = assertThrows(
    () => parseContainerManifest(text),
    Error,
    "floci is retired",
  );
  assertStringIncludes(err.message, `tools[${toolCount}].name`);
  assertStringIncludes(err.message, "CVE-2026-156316");

  // Control: the same entry under another name parses and is recorded.
  const control = await committedManifestWith("tools", {
    ...FLOCI_TOOL_PIN,
    name: "flocx",
    versionArg: "FLOCX_VERSION",
  });
  assert(
    parseContainerManifest(control).tools.some((t) => t.name === "flocx"),
  );
});

Deno.test("findContainerfileViolations flags a Floci build stage or COPY --from (Issue #6067)", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );

  // The committed file with the removed ARG and FROM stage put back.
  const withFloci = containerfile
    .replace(
      "ARG BASE_IMAGE=",
      () =>
        `ARG FLOCI_IMAGE="docker.io/floci/floci:2.3.0@${FLOCI_DIGEST}"\nARG BASE_IMAGE=`,
    )
    .replace(
      "FROM ${DENO_IMAGE} AS deno\n",
      () => "FROM ${DENO_IMAGE} AS deno\n\nFROM ${FLOCI_IMAGE} AS floci\n",
    );
  assertStringIncludes(withFloci, "FROM ${FLOCI_IMAGE} AS floci");

  const stage = findContainerfileViolations(withFloci, manifest).filter((v) =>
    v.includes("floci is retired")
  );
  assertEquals(stage.length, 1);
  assertStringIncludes(stage[0]!, "FROM ${FLOCI_IMAGE}");

  // COPY --from naming the retired image directly, pinned at a later tag.
  const copyDirect = findContainerfileViolations(
    `${containerfile}\nCOPY --from=docker.io/floci/floci:2.7.0@${FLOCI_DIGEST} /app/application /tmp/x\n`,
    manifest,
  ).filter((v) => v.includes("floci is retired"));
  assertEquals(copyDirect.length, 1);
  assertStringIncludes(
    copyDirect[0]!,
    "COPY --from=docker.io/floci/floci:2.7.0",
  );

  // COPY --from through an ARG that names the retired image.
  const copyViaArg = findContainerfileViolations(
    `${withFloci}\nCOPY --from=\${FLOCI_IMAGE} /app/application /tmp/x\n`,
    manifest,
  ).filter((v) => v.startsWith("COPY --from=${FLOCI_IMAGE}"));
  assertEquals(copyViaArg.length, 1);
  assertStringIncludes(copyViaArg[0]!, "floci is retired");

  // Control: a COPY --from naming a build stage is not an image reference.
  const stageAlias = findContainerfileViolations(
    `${containerfile}\nCOPY --from=deno /deno /usr/local/bin/deno\n`,
    manifest,
  );
  assertEquals(stageAlias.filter((v) => v.includes("retired")), []);

  // COPY whose --from= sits on a continuation line: the joined instruction
  // still names the retired image.
  const copyRewrapped = findContainerfileViolations(
    `${containerfile}\nCOPY \\\n  --from=docker.io/floci/floci:2.7.0@${FLOCI_DIGEST} \\\n  /app/application /tmp/x\n`,
    manifest,
  ).filter((v) => v.includes("floci is retired"));
  assertEquals(copyRewrapped.length, 1);
  assertStringIncludes(
    copyRewrapped[0]!,
    "COPY --from=docker.io/floci/floci:2.7.0",
  );

  // RUN --mount whose from= names the retired image.
  const mountDirect = findContainerfileViolations(
    `${containerfile}\nRUN --mount=type=bind,from=docker.io/floci/floci:2.7.0@${FLOCI_DIGEST},source=/app,target=/x true\n`,
    manifest,
  ).filter((v) => v.includes("floci is retired"));
  assertEquals(mountDirect.length, 1);
  assertStringIncludes(
    mountDirect[0]!,
    "from=docker.io/floci/floci:2.7.0",
  );

  // Control: a RUN --mount whose from= names a build stage is not an image.
  const mountStage = findContainerfileViolations(
    `${containerfile}\nRUN --mount=type=bind,from=deno,source=/deno,target=/x true\n`,
    manifest,
  );
  assertEquals(mountStage.filter((v) => v.includes("retired")), []);
});
