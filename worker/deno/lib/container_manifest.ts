/**
 * Pinned-tool manifest for the Vibe Coder container image (Issue #4061).
 *
 * `container/tools.json` is the single source of truth for every version the
 * image installs; `container/Containerfile` only restates those values as
 * build `ARG`s. This module parses the manifest and reports where the
 * Containerfile disagrees with it, so "the image is fully pinned" is a
 * checked invariant rather than a claim in a comment.
 *
 * Both functions are pure — callers read the files — and both fail loud:
 * `parseContainerManifest` throws with the offending field named, and
 * `findContainerfileViolations` returns every disagreement it finds rather
 * than stopping at the first.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import {
  PLAYWRIGHT_BROWSER_REVISION,
  PLAYWRIGHT_BROWSER_VERSION,
  PLAYWRIGHT_FFMPEG_REVISION,
  PLAYWRIGHT_INSTALLER_VERSION,
} from "../setup/playwright_bundle.ts";
import { shellCommands } from "./shell_command_words.ts";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  codeLines,
  imageGatedJobProblems,
  imageGatedStepProblems,
  isObject,
  stepsOf,
} from "./aws_emulator_workflow_check.ts";

/** A container image pinned by immutable digest. */
export interface ContainerImagePin {
  /**
   * Registry-qualified repository, e.g. `docker.io/library/ruby` or
   * `docker.io/denoland/deno`. The registry is never implied: Podman refuses
   * to resolve a short name (Issue #728).
   */
  name: string;
  /** Human-readable tag recorded alongside the digest. */
  tag: string;
  /** `sha256:<64 hex>` digest the build must resolve. */
  digest: string;
  /** Containerfile `ARG` carrying the full reference. */
  arg: string;
  /** Commands the image already ships, so the build installs nothing. */
  provides: string[];
  /**
   * Minimum acceptable version for a provided command, e.g. `git: "2.41"`
   * (Issue #4090). `.github/workflows/container-build.yml` asserts the built
   * image clears every floor recorded here.
   */
  minVersions: Record<string, string>;
}

/** A tool downloaded during the build, pinned by version and checksum. */
export interface ContainerToolPin {
  /** Command name, e.g. `gh`. */
  name: string;
  /** Exact release version, never a floating alias. */
  version: string;
  /** Containerfile `ARG` carrying the version, e.g. `GH_VERSION`. */
  versionArg: string;
  /** Verified browser version and archive revisions for playwright-core. */
  browserVersion?: string;
  browserRevision?: string;
  ffmpegRevision?: string;
  /** Architecture (`amd64`, `arm64`) to SHA-256 of the release asset. */
  sha256: Record<string, string>;
}

/**
 * A coding-agent provider installed by a per-provider fragment (Issue #4067).
 *
 * The provider layer is separable: the base Containerfile selects a *set* of
 * `container/providers/<id>.sh` fragments with the `AGENT_PROVIDERS` build
 * argument (Issue #4105), and each fragment reads its pins from here.
 */
export interface ContainerProviderPin {
  /** Provider id, matching the descriptor in `worker/deno/lib/agent_provider.ts`. */
  id: string;
  /** Command the fragment installs, e.g. `claude`. */
  binary: string;
  /** Fragment path relative to `container/`, e.g. `providers/claude.sh`. */
  fragment: string;
  /** Exact release version, never a floating alias. */
  version: string;
  /** Architecture (`amd64`, `arm64`) to SHA-256 of the release asset. */
  sha256: Record<string, string>;
  /**
   * `<os>-<arch>` (e.g. `darwin-arm64`) to SHA-256 of the same release's
   * asset for a non-container host. No host installer currently reads these
   * pins; the fleet PR babysitter runs repairs in a container.
   */
  hostSha256?: Record<string, string>;
  /**
   * A companion executable the CLI spawns, shipped as its own release asset
   * on the same tag — Codex's `codex-code-mode-host` since 0.163.0, without
   * which every session runs with no tools (Issue #4323).
   */
  codeModeHost?: {
    sha256: Record<string, string>;
    hostSha256?: Record<string, string>;
  };
}

/**
 * A build/test toolchain a monitored repository's quality gate needs
 * (Issue #4068).
 *
 * Same pinning rules as a tool, plus the commands it puts on the image PATH
 * and the monitored repositories it exists for — so a repository leaving the
 * fleet makes its toolchain removable rather than permanent image weight.
 */
export interface ContainerToolchainPin {
  /** Toolchain id, e.g. `rust`. */
  id: string;
  /** Exact release version, never a floating alias. */
  version: string;
  /**
   * Containerfile `ARG` carrying the version, e.g. `RUST_VERSION`.
   *
   * Set on a toolchain the Containerfile installs itself. Absent when
   * {@link fragment} is set: a toolchain carries exactly one of the two.
   */
  versionArg?: string;
  /**
   * Fragment path relative to `container/`, e.g. `toolchains/rust.sh`
   * (Issue #1594).
   *
   * A fetch-verify-extract toolchain lives in its own fragment, which
   * `container/install-toolchains.sh` runs and which reads its pins from
   * here — so the toolchain costs the Containerfile one word rather than the
   * `ARG` block and `RUN` body that pushed it towards Apple container's size
   * cap. Absent when {@link versionArg} is set.
   */
  fragment?: string;
  /** Architecture (`amd64`, `arm64`, `noarch`) to SHA-256 of the asset. */
  sha256: Record<string, string>;
  /** Commands the toolchain puts on the image PATH; empty for a library. */
  commands: string[];
  /**
   * Python modules the toolchain makes importable by the image's `python3`
   * (Issue #1628).
   *
   * A library toolchain has no command surface at all: PyYAML ships no
   * console script, and the consumer NEAT-AI-core's BATS suites drive is
   * `python3 -c "import yaml"`. Empty for a toolchain that installs binaries.
   */
  modules: string[];
  /**
   * The command whose `--version` must report {@link version}.
   *
   * Present exactly when {@link commands} is non-empty.
   */
  versionCommand?: string;
  /**
   * The arguments that make {@link versionCommand} report its version
   * (Issues #2070–#2073). Absent means `--version`.
   *
   * Only for a command that has no version flag: `markdownlint-cli2` treats
   * every argument as a glob, so a bare `--version` lints whatever the
   * working directory's configuration names and fails the probe on the
   * first lint finding in the checkout. Each entry is one argv element —
   * never a shell string — and may carry no whitespace or shell
   * metacharacter.
   */
  versionArgs?: string[];
  /**
   * The module whose `__version__` must report {@link version}.
   *
   * Present exactly when {@link modules} is non-empty.
   */
  versionModule?: string;
  /**
   * `owner/repo` slugs whose quality gate needs this toolchain.
   *
   * A toolchain that exists for the worker's own runs rather than for a
   * monitored gate — `codegraph`, the repo-context trial of Issue #2153 —
   * still records a slug here, because the list may not be empty; its `notes`
   * say why. Read the field as "who this toolchain exists for", which is what
   * makes a repository leaving the fleet enough to remove one.
   */
  repos: string[];
}

/** The parsed `container/tools.json`. */
export interface ContainerManifest {
  /** Absolute path the repository is mounted at inside the image. */
  workdir: string;
  /** The non-root account the image runs as. */
  user: { name: string; uid: number; gid: number };
  images: ContainerImagePin[];
  tools: ContainerToolPin[];
  /** Coding-agent providers pinned here, each with its own fragment. */
  providers: ContainerProviderPin[];
  /**
   * The provider ids a default image build installs (Issue #4105), in the
   * order the build installs them. A subset of {@link providers}: a provider
   * can be pinned and available without being in the default image.
   */
  installedProviders: string[];
  /** Monitored-repository build/test toolchains (Issue #4068). */
  toolchains: ContainerToolchainPin[];
}

/**
 * Commands `./quality.sh` shells out to inside the image (Issue #4090).
 *
 * Each must be pinned as a downloaded tool or listed in an image's
 * `provides`. `ruby` is a leftover: the Pages scripts under
 * `.github/scripts/*.rb` that spawned it went with the publishing pipeline in
 * Issue #1344, and nothing in the gate calls it now. Dropping it means
 * re-pointing the container base off the official Ruby image, which is a
 * `.github/workflows/container-build.yml` change — Issue #1376.
 */
export const REQUIRED_RUNTIME_TOOLS: readonly string[] = [
  "bash",
  "coreutils",
  "curl",
  "deno",
  "gh",
  "git",
  "jq",
  "ruby",
];

/**
 * Commands the monitored repositories' own quality gates invoke (Issue #4068).
 *
 * Enumerated by reading each `repos` entry in `.config.json` at its own
 * `quality.sh`: the Rust crates (private-repo-5, private-repo-9, private-repo-10 and the
 * private-repo-14 crates) drive `cargo`/`cargo-clippy`/`rustfmt` and hard-fail without
 * `cargo-deny`, every gate carrying shell scripts runs `shellcheck`, private-repo-14-
 * scorer runs `actionlint`, and this repo's own gate drives `markdownlint-cli2`
 * against `.markdownlint-cli2.jsonc` and `semgrep` over the branch's changed
 * files (Issue #650 — without the binary that SAST stage SKIPs on every fleet
 * run and findings are met only in CI). Each must be supplied by a manifest
 * toolchain, so the image never falls back to a host-installed equivalent.
 *
 * One entry was listed for CI rather than for a `quality.sh` (Issue #1596):
 * `gitleaks`, the secret scanner GRQ-AutoTrader and NEAT-AI-Explore both run
 * on every PR, neither from a local gate. VibeCoder's own gate now runs it as
 * its gitleaks stage (Issue #5121). `pwsh` was the second CI-only entry until
 * Issue #1598: with the interpreter in the image the local gate runs the
 * `run.ps1` launcher suites itself, and
 * `.github/workflows/validate-scripts.yml` still fails loud without it for
 * the `setup.ps1` suites.
 *
 * Two more back the NEAT-AI-core and NEAT-AI-scorer gates (Issue #1595):
 * `bats`, the runner both drive over their `tests/scripts` suites, and
 * `codespell`, which NEAT-AI-core's gate skipped with a warning and
 * NEAT-AI-scorer's `scripts/spell-check.sh` preflight exits 1 without.
 *
 * `cspell` (Issue #3689) is run by the pre-push gate itself over the changed
 * files whenever a repository tracks a cspell config (GRQ: `docs/cspell.json`)
 * and its CI workflow runs cspell. The gate fails closed when that check is
 * planned and the binary is missing.
 *
 * Not every pinned toolchain is listed here, and `codegraph` (Issue #2153) is
 * the deliberate absence: it exists for the worker's own repo-context trial,
 * so no repository's gate would miss it and requiring it would state a
 * consumer that does not exist.
 */
export const REQUIRED_REPO_TOOLCHAIN_COMMANDS: readonly string[] = [
  "cargo",
  "rustc",
  "cargo-clippy",
  "rustfmt",
  "cargo-deny",
  "shellcheck",
  "actionlint",
  "markdownlint-cli2",
  "semgrep",
  "gitleaks",
  "pwsh",
  "bats",
  "codespell",
  "cspell",
];

/**
 * Python modules the monitored repositories' own gates import (Issue #1628).
 *
 * `bats-core` in the image (Issue #1595) made NEAT-AI-core's
 * `bats tests/scripts` suite *execute* rather than skip, and 31 of its tests
 * then failed with `ModuleNotFoundError: No module named 'yaml'`: its
 * workflow-assertion suites (`actionlint_workflow.bats`,
 * `ci_job_permissions.bats`, `workflow_sha_pinning.bats`) parse workflow YAML
 * with an inline `python3` script that imports PyYAML, which their CI runners
 * carry and the image did not.
 *
 * A module the image does not install is as absent as a missing binary, so it
 * is held to the same invariant: each must be supplied by a manifest
 * toolchain, never by whatever a host interpreter happens to have.
 */
export const REQUIRED_REPO_TOOLCHAIN_MODULES: readonly string[] = [
  "yaml",
];

/** Aliases that resolve to "whatever upstream published most recently". */
const FLOATING_TAGS = new Set(["latest", "edge", "main", "master", "stable"]);

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ARG_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const VERSION_RE = /^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/;

/** A tool the image no longer carries, and why no pin may name it (Issue #6067). */
export interface RetiredContainerTool {
  /** Lower-case name: an image repository's last path segment, a toolchain id or a command. */
  name: string;
  /** Why the tool is refused; quoted in the error a pin naming it raises. */
  reason: string;
}

/**
 * Tools removed from the image that no pin may reintroduce (Issue #6067).
 *
 * The one owner of this list. parseImage, parseTool and parseToolchain refuse
 * a Floci image, tool, toolchain id or command named here, and
 * findContainerfileViolations refuses a `FROM`, `COPY --from` or `--mount
 * from=` naming a retired image, so a pin naming one fails the manifest check
 * until this constant is edited deliberately. The absence probe
 * `.github/scripts/retired-tools-absent.sh` (Issue #6067) takes these names as
 * arguments; checkRetiredToolsWorkflow ties the workflow's arguments to this
 * list and requires every entry to be named.
 */
export const RETIRED_CONTAINER_TOOLS: readonly RetiredContainerTool[] = [
  {
    name: "floci",
    reason: "Floci < 2.7.0 carries critical CVE-2026-156316 and " +
      "CVE-2026-156317; removed in favour of the AWS Emulator (Issue #6067)",
  },
];

/** The retired tool a name matches, compared case-insensitively. */
function retiredToolNamed(name: string): RetiredContainerTool | undefined {
  const lower = name.toLowerCase();
  return RETIRED_CONTAINER_TOOLS.find((tool) => tool.name === lower);
}

/** The retired tool an image reference's repository names, if any. */
function retiredImageIn(reference: string): RetiredContainerTool | undefined {
  const repository = reference.split("@")[0]!;
  const path = repository.slice(repository.lastIndexOf("/") + 1);
  return retiredToolNamed(path.split(":")[0]!);
}

/** The refusal a pin naming a retired tool raises: the tool and why. */
function retiredDetail(tool: RetiredContainerTool): string {
  return `${tool.name} is retired: ${tool.reason}`;
}

/**
 * True when an image reference names the registry it comes from (Issue #728).
 *
 * Docker silently resolves a short name such as `ruby:3.4-trixie` against
 * Docker Hub, but Podman's default `short-name-mode = "enforcing"` refuses to
 * guess a registry, so an unqualified base image fails to build on a fresh
 * host with no `unqualified-search-registries`. A reference is qualified when
 * its first path segment is a registry host: it carries a dot (`docker.io`),
 * a port (`registry.example.com:5000`), or is Podman's special `localhost`.
 *
 * @param reference - An image reference, with or without tag and digest.
 * @returns `true` when the reference names its registry.
 */
export function isRegistryQualifiedImage(reference: string): boolean {
  const slash = reference.indexOf("/");
  if (slash < 0) return false;
  const host = reference.slice(0, slash);
  return host === "localhost" || host.includes(".") || host.includes(":");
}

/** Throw a manifest error naming the offending field. */
function fail(field: string, detail: string): never {
  throw new Error(`container/tools.json: ${field} ${detail}`);
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(field, "must be an object");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(field, "must be a non-empty string");
  }
  return value as string;
}

function asArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(field, "must list at least one entry");
  }
  return value as unknown[];
}

function parseUser(value: unknown): ContainerManifest["user"] {
  const raw = asRecord(value, "user");
  const name = asString(raw.name, "user.name");
  const uid = raw.uid;
  const gid = raw.gid;
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
    fail("user.uid/user.gid", "must be integers");
  }
  if (name === "root" || uid === 0 || gid === 0) {
    fail("user", "must not run as root (uid/gid 0)");
  }
  return { name, uid: uid as number, gid: gid as number };
}

function parseImage(value: unknown, index: number): ContainerImagePin {
  const field = `images[${index}]`;
  const raw = asRecord(value, field);
  const name = asString(raw.name, `${field}.name`);
  const tag = asString(raw.tag, `${field}.tag`);
  const digest = asString(raw.digest, `${field}.digest`);
  const arg = asString(raw.arg, `${field}.arg`);

  const retiredImage = retiredImageIn(name);
  if (retiredImage !== undefined) {
    fail(`${field}.name`, retiredDetail(retiredImage));
  }
  if (FLOATING_TAGS.has(tag)) {
    fail(`${field}.tag`, `must not be a floating alias such as "latest"`);
  }
  if (!isRegistryQualifiedImage(name)) {
    fail(
      `${field}.name`,
      `must be registry-qualified (e.g. "docker.io/library/ruby"): Podman's ` +
        `enforcing short-name mode cannot resolve "${name}"`,
    );
  }
  if (!DIGEST_RE.test(digest)) {
    fail(`${field}.digest`, "must be a sha256:<64 hex> digest");
  }
  if (!ARG_NAME_RE.test(arg)) {
    fail(`${field}.arg`, "must be an UPPER_SNAKE_CASE build argument name");
  }

  const provides = raw.provides === undefined
    ? []
    : (Array.isArray(raw.provides)
      ? raw.provides
      : fail(`${field}.provides`, "must be an array of command names"))
      .map((entry, i) => asString(entry, `${field}.provides[${i}]`));

  const minVersions: Record<string, string> = {};
  if (raw.minVersions !== undefined) {
    const floors = asRecord(raw.minVersions, `${field}.minVersions`);
    for (const [command, floor] of Object.entries(floors)) {
      const where = `${field}.minVersions.${command}`;
      const value = asString(floor, where);
      if (!VERSION_RE.test(value)) {
        fail(where, `must be a dotted version (got "${value}")`);
      }
      if (!provides.includes(command)) {
        fail(where, `records a floor for "${command}", which is not provided`);
      }
      minVersions[command] = value;
    }
  }

  return { name, tag, digest, arg, provides, minVersions };
}

/** Parse a `sha256` map, requiring a 64-hex digest per architecture. */
function parseSha256(value: unknown, field: string): Record<string, string> {
  const shaRaw = asRecord(value, field);
  const sha256: Record<string, string> = {};
  const arches = Object.keys(shaRaw);
  if (arches.length === 0) {
    fail(field, "must pin at least one architecture");
  }
  for (const arch of arches) {
    const digest = asString(shaRaw[arch], `${field}.${arch}`);
    if (!SHA256_RE.test(digest)) {
      fail(`${field}.${arch}`, "must be a 64-character hex sha256");
    }
    sha256[arch] = digest;
  }
  return sha256;
}

/** Reject a version that is missing, malformed, or a floating alias. */
function parseExactVersion(value: unknown, field: string): string {
  const version = asString(value, field);
  if (FLOATING_TAGS.has(version) || !VERSION_RE.test(version)) {
    fail(
      field,
      `must be an exact version, never "latest" (got "${version}")`,
    );
  }
  return version;
}

function parseTool(value: unknown, index: number): ContainerToolPin {
  const field = `tools[${index}]`;
  const raw = asRecord(value, field);
  const name = asString(raw.name, `${field}.name`);
  const retiredTool = retiredToolNamed(name);
  if (retiredTool !== undefined) {
    fail(`${field}.name`, retiredDetail(retiredTool));
  }
  const version = parseExactVersion(raw.version, `${field}.version`);
  const versionArg = asString(raw.versionArg, `${field}.versionArg`);

  if (!ARG_NAME_RE.test(versionArg) || !versionArg.endsWith("_VERSION")) {
    fail(`${field}.versionArg`, "must be named <TOOL>_VERSION");
  }

  return {
    name,
    version,
    versionArg,
    ...(raw.browserVersion === undefined ? {} : {
      browserVersion: asString(raw.browserVersion, `${field}.browserVersion`),
    }),
    ...(raw.browserRevision === undefined ? {} : {
      browserRevision: asString(
        raw.browserRevision,
        `${field}.browserRevision`,
      ),
    }),
    ...(raw.ffmpegRevision === undefined ? {} : {
      ffmpegRevision: asString(raw.ffmpegRevision, `${field}.ffmpegRevision`),
    }),
    sha256: parseSha256(raw.sha256, `${field}.sha256`),
  };
}

/** `owner/repo`, as `.config.json` records a monitored repository. */
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** A name `import <name>` accepts: a Python identifier, no dots or dashes. */
const PYTHON_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse an optional list of names, defaulting to empty.
 *
 * Unlike {@link asArray} an absent or empty list is allowed: which of a
 * toolchain's two surfaces may be empty is a rule of its own, checked once
 * both have been read.
 */
function parseNameList(
  value: unknown,
  field: string,
  pattern?: RegExp,
  detail?: string,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(field, "must be an array");
  return (value as unknown[]).map((entry, index) => {
    const name = asString(entry, `${field}[${index}]`);
    if (pattern !== undefined && !pattern.test(name)) {
      fail(`${field}[${index}]`, detail ?? "is malformed");
    }
    return name;
  });
}

/**
 * Parse the command or module whose reported version must equal the pin.
 *
 * Required when the toolchain installs that kind of artefact and rejected
 * when it does not, so the build never verifies a toolchain against something
 * it never installed — and never installs one nothing verifies.
 */
function parseVersionSurface(
  value: unknown,
  field: string,
  installed: readonly string[],
  kind: "command" | "module",
): string | undefined {
  if (installed.length === 0) {
    if (value !== undefined) {
      fail(field, `must be absent: the toolchain installs no ${kind}`);
    }
    return undefined;
  }
  const name = asString(value, field);
  if (!installed.includes(name)) {
    fail(
      field,
      `must be one of the ${kind}s the toolchain installs (got "${name}")`,
    );
  }
  return name;
}

function parseToolchain(value: unknown, index: number): ContainerToolchainPin {
  const field = `toolchains[${index}]`;
  const raw = asRecord(value, field);
  const id = asString(raw.id, `${field}.id`);
  const version = parseExactVersion(raw.version, `${field}.version`);

  if (!PROVIDER_ID_RE.test(id)) {
    fail(`${field}.id`, 'must be a lower-case toolchain id (e.g. "rust")');
  }
  const retiredId = retiredToolNamed(id);
  if (retiredId !== undefined) {
    fail(`${field}.id`, retiredDetail(retiredId));
  }

  // Exactly one of the two (Issue #1594): the Containerfile restates the pin
  // as `ARG`s, or a fragment reads it from here. Both would be two sources of
  // truth; neither would leave the version stated nowhere the build reads.
  const hasVersionArg = raw.versionArg !== undefined;
  const hasFragment = raw.fragment !== undefined;
  if (hasVersionArg === hasFragment) {
    fail(
      field,
      'must carry exactly one of "versionArg" (the Containerfile installs it) ' +
        'or "fragment" (container/install-toolchains.sh runs it)',
    );
  }

  let versionArg: string | undefined;
  if (hasVersionArg) {
    versionArg = asString(raw.versionArg, `${field}.versionArg`);
    if (!ARG_NAME_RE.test(versionArg) || !versionArg.endsWith("_VERSION")) {
      fail(`${field}.versionArg`, "must be named <TOOLCHAIN>_VERSION");
    }
  }

  let fragment: string | undefined;
  if (hasFragment) {
    fragment = asString(raw.fragment, `${field}.fragment`);
    if (fragment !== `toolchains/${id}.sh`) {
      fail(
        `${field}.fragment`,
        `must be "toolchains/${id}.sh" so the requested id selects it`,
      );
    }
  }

  // A toolchain supplies commands, importable Python modules, or both
  // (Issue #1628). PyYAML is the library case: it ships no console script, so
  // an empty command list is legitimate there and nowhere else.
  const commands = parseNameList(raw.commands, `${field}.commands`);
  for (const [i, command] of commands.entries()) {
    const retired = retiredToolNamed(command);
    if (retired !== undefined) {
      fail(`${field}.commands[${i}]`, retiredDetail(retired));
    }
  }
  const modules = parseNameList(
    raw.modules,
    `${field}.modules`,
    PYTHON_MODULE_RE,
    'must be a module name python3 can import (e.g. "yaml")',
  );
  if (commands.length === 0 && modules.length === 0) {
    fail(
      `${field}.commands`,
      "must list at least one command, unless the toolchain declares the " +
        '"modules" it makes importable instead',
    );
  }

  const versionCommand = parseVersionSurface(
    raw.versionCommand,
    `${field}.versionCommand`,
    commands,
    "command",
  );
  const versionModule = parseVersionSurface(
    raw.versionModule,
    `${field}.versionModule`,
    modules,
    "module",
  );
  const versionArgs = parseVersionArgs(
    raw.versionArgs,
    `${field}.versionArgs`,
    versionCommand,
  );

  // A toolchain exists for named monitored repositories: without that the
  // image accumulates weight nobody can prove is still needed.
  const repos = asArray(raw.repos, `${field}.repos`)
    .map((entry, i) => {
      const slug = asString(entry, `${field}.repos[${i}]`);
      if (!REPO_SLUG_RE.test(slug)) {
        fail(
          `${field}.repos[${i}]`,
          `must be an owner/repo slug (got "${slug}")`,
        );
      }
      return slug;
    });

  return {
    id,
    version,
    ...(versionArg === undefined ? {} : { versionArg }),
    ...(fragment === undefined ? {} : { fragment }),
    sha256: parseSha256(raw.sha256, `${field}.sha256`),
    commands,
    modules,
    ...(versionCommand === undefined ? {} : { versionCommand }),
    ...(versionArgs === undefined ? {} : { versionArgs }),
    ...(versionModule === undefined ? {} : { versionModule }),
    repos,
  };
}

/** One argv element of a version probe: no whitespace, no shell metacharacter. */
const VERSION_ARG_RE = /^-{0,2}[A-Za-z0-9][A-Za-z0-9._+=:/-]*$/;

/**
 * Parse the optional `versionArgs` of a toolchain (Issues #2070–#2073).
 *
 * The probe's argv is built from this list verbatim, so each entry is held
 * to the same shape the self-check holds a command name to: something that
 * cannot smuggle a second command past `Deno.Command`.
 */
function parseVersionArgs(
  value: unknown,
  field: string,
  versionCommand: string | undefined,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (versionCommand === undefined) {
    fail(field, "must be absent: the toolchain declares no versionCommand");
  }
  const args = asArray(value, field).map((entry, i) => {
    const arg = asString(entry, `${field}[${i}]`);
    if (!VERSION_ARG_RE.test(arg)) {
      fail(
        `${field}[${i}]`,
        `must be a single argument with no whitespace or shell metacharacter (got "${arg}")`,
      );
    }
    return arg;
  });
  if (args.length === 0) {
    fail(field, "must list at least one argument, or be absent for --version");
  }
  return args;
}

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;

function parseProvider(value: unknown, index: number): ContainerProviderPin {
  const field = `providers[${index}]`;
  const raw = asRecord(value, field);
  const id = asString(raw.id, `${field}.id`);
  const binary = asString(raw.binary, `${field}.binary`);
  const fragment = asString(raw.fragment, `${field}.fragment`);
  const version = parseExactVersion(raw.version, `${field}.version`);

  if (!PROVIDER_ID_RE.test(id)) {
    fail(`${field}.id`, 'must be a lower-case provider id (e.g. "claude")');
  }
  if (fragment !== `providers/${id}.sh`) {
    fail(
      `${field}.fragment`,
      `must be "providers/${id}.sh" so the build argument selects it`,
    );
  }

  const pin: ContainerProviderPin = {
    id,
    binary,
    fragment,
    version,
    sha256: parseSha256(raw.sha256, `${field}.sha256`),
  };
  if (raw.hostSha256 !== undefined) {
    pin.hostSha256 = parseSha256(raw.hostSha256, `${field}.hostSha256`);
  }
  if (raw.codeModeHost !== undefined) {
    const host = asRecord(raw.codeModeHost, `${field}.codeModeHost`);
    pin.codeModeHost = {
      sha256: parseSha256(host.sha256, `${field}.codeModeHost.sha256`),
    };
    if (host.hostSha256 !== undefined) {
      pin.codeModeHost.hostSha256 = parseSha256(
        host.hostSha256,
        `${field}.codeModeHost.hostSha256`,
      );
    }
  }
  return pin;
}

/**
 * Reject two providers that would install the same command (Issue #415).
 *
 * Providers are installed into one image as `/usr/local/bin/<binary>`, so two
 * entries sharing a `binary` means the second fragment silently overwrites the
 * first and the image carries one CLI under two provider ids. That is a real
 * hazard for a provider like `deepseek`, whose artefact *is* the Claude CLI:
 * setting its binary to `claude` would look like sensible de-duplication and
 * produce an image where both providers are the same command.
 *
 * @param providers - The parsed provider pins, in manifest order.
 */
function assertDistinctProviderBinaries(
  providers: ContainerProviderPin[],
): void {
  const owner = new Map<string, string>();
  providers.forEach((provider, index) => {
    const first = owner.get(provider.binary);
    if (first !== undefined) {
      fail(
        `providers[${index}].binary`,
        `installs "${provider.binary}", which "${first}" already installs: ` +
          "one provider would overwrite the other",
      );
    }
    owner.set(provider.binary, provider.id);
  });
}

/**
 * Parse the installed provider set (Issue #4105).
 *
 * The set is what a default image build installs, so an empty list, a
 * malformed or duplicated id, or an id with no pinned provider is rejected
 * here rather than producing an image that carries no agent — or one whose
 * manifest claims a provider it never installed.
 */
function parseInstalledProviders(
  value: unknown,
  providers: ContainerProviderPin[],
): string[] {
  const field = "installedProviders";
  const raw = asArray(value, field);
  const pinned = new Set(providers.map((p) => p.id));
  const installed: string[] = [];

  raw.forEach((entry, index) => {
    const where = `${field}[${index}]`;
    const id = asString(entry, where);
    if (!PROVIDER_ID_RE.test(id)) {
      fail(where, `must be a lower-case provider id (got "${id}")`);
    }
    if (installed.includes(id)) {
      fail(where, `lists "${id}" twice`);
    }
    if (!pinned.has(id)) {
      fail(where, `names "${id}", which is not pinned in providers[]`);
    }
    installed.push(id);
  });

  return installed;
}

/**
 * Parse and validate `container/tools.json`.
 *
 * @param text - Raw manifest JSON.
 * @returns The validated manifest.
 * @throws Error naming the offending field when anything is unpinned,
 *   malformed, or would run the image as root.
 */
export function parseContainerManifest(text: string): ContainerManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `container/tools.json is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const root = asRecord(raw, "manifest");
  const workdir = asString(root.workdir, "workdir");
  if (!workdir.startsWith("/")) {
    fail("workdir", "must be an absolute path");
  }

  const images = asArray(root.images, "images").map(parseImage);
  const tools = asArray(root.tools, "tools").map(parseTool);
  // Optional so a manifest for an image without an agent layer still parses;
  // findProviderInstallViolations is what requires the committed manifest to
  // pin the provider the Containerfile selects.
  const providers = root.providers === undefined
    ? []
    : asArray(root.providers, "providers").map(parseProvider);
  assertDistinctProviderBinaries(providers);
  // Optional for the same reason; findProviderInstallViolations is what
  // requires the committed manifest to record the set the image installs.
  const installedProviders = root.installedProviders === undefined
    ? []
    : parseInstalledProviders(root.installedProviders, providers);
  // Optional for the same reason: an image built without monitored-repo
  // toolchains still parses; the committed manifest's coverage is asserted by
  // findMissingRuntimeTools against REQUIRED_REPO_TOOLCHAIN_COMMANDS.
  const toolchains = root.toolchains === undefined
    ? []
    : asArray(root.toolchains, "toolchains").map(parseToolchain);

  return {
    workdir,
    user: parseUser(root.user),
    images,
    tools,
    providers,
    installedProviders,
    toolchains,
  };
}

/**
 * Report the commands the image would not supply (Issue #4090).
 *
 * A command is supplied when it is pinned as a downloaded tool, installed by
 * a manifest toolchain (Issue #4068), or listed in a digest-pinned image's
 * `provides`. Anything else would only resolve at runtime by accident, which
 * is how a base image without `ruby` reached CI.
 *
 * @param manifest - The parsed manifest.
 * @param required - Commands the image must supply; defaults to the
 *   toolchain `./quality.sh` needs.
 * @returns The missing command names, in the order given; empty when covered.
 */
export function findMissingRuntimeTools(
  manifest: ContainerManifest,
  required: readonly string[] = REQUIRED_RUNTIME_TOOLS,
): string[] {
  const supplied = new Set<string>(manifest.tools.map((t) => t.name));
  for (const image of manifest.images) {
    for (const command of image.provides) supplied.add(command);
  }
  for (const toolchain of manifest.toolchains) {
    for (const command of toolchain.commands) supplied.add(command);
  }
  return required.filter((command) => !supplied.has(command));
}

/**
 * Report the Python modules the image would not supply (Issue #1628).
 *
 * The command counterpart of this check is {@link findMissingRuntimeTools};
 * a module is supplied only when a manifest toolchain installs it, because
 * the base image's interpreter carries no third-party module of its own —
 * `python3 -c "import yaml"` failed on the image until PyYAML was pinned.
 *
 * @param manifest - The parsed manifest.
 * @param required - Modules the image must supply; defaults to the modules
 *   the monitored repositories' gates import.
 * @returns The missing module names, in the order given; empty when covered.
 */
export function findMissingRuntimePythonModules(
  manifest: ContainerManifest,
  required: readonly string[] = REQUIRED_REPO_TOOLCHAIN_MODULES,
): string[] {
  const supplied = new Set<string>();
  for (const toolchain of manifest.toolchains) {
    for (const module of toolchain.modules) supplied.add(module);
  }
  return required.filter((module) => !supplied.has(module));
}

/** Build argument carrying the set of providers the image installs. */
export const PROVIDER_SET_ARG = "AGENT_PROVIDERS";

/** `ARG AGENT_PROVIDERS="a,b"`, capturing the (maybe quoted) set. */
const PROVIDER_SET_ARG_RE = new RegExp(
  `^ARG\\s+${PROVIDER_SET_ARG}="?([A-Za-z0-9_,-]*)"?\\s*$`,
  "m",
);

/** A build step that runs the set installer with the build argument. */
const PROVIDER_SET_INSTALL_RE =
  /install-providers\.sh"?\s+"?\$\{?AGENT_PROVIDERS\}?"?/;

/**
 * Report every place the provider layer is not separable (Issue #4067) or
 * not set-valued (Issue #4105).
 *
 * The coding-agent providers must be installed by per-provider fragments the
 * base definition merely selects, so adding the next provider is a new
 * fragment rather than an edit to the Containerfile. Checks that the
 * Containerfile declares the set-valued `AGENT_PROVIDERS` build argument,
 * defaults it to exactly the manifest's `installedProviders`, runs one
 * fragment per requested id, and installs no provider binary of its own; and
 * that every pinned provider ships a fragment which verifies its download
 * against a checksum and pipes nothing into a shell.
 *
 * @param containerfile - Raw Containerfile text.
 * @param manifest - The parsed manifest.
 * @param fragments - Fragment path (as recorded in the manifest) to its text.
 * @returns Human-readable violations; empty when the layer is separable.
 */
export function findProviderInstallViolations(
  containerfile: string,
  manifest: ContainerManifest,
  fragments: Map<string, string>,
): string[] {
  const violations: string[] = [];

  if (manifest.providers.length === 0) {
    violations.push(
      "container/tools.json pins no coding-agent provider: the image would " +
        "ship without an agent binary",
    );
  }

  if (manifest.installedProviders.length === 0) {
    violations.push(
      "container/tools.json records no installedProviders: nothing would say " +
        "which providers an image build carries",
    );
  }

  const defaultArg = PROVIDER_SET_ARG_RE.exec(containerfile);
  const expected = manifest.installedProviders.join(",");
  if (!defaultArg) {
    violations.push(
      `Containerfile does not declare ARG ${PROVIDER_SET_ARG}: the provider ` +
        "set would not be selectable at build time",
    );
  } else if (defaultArg[1] !== expected) {
    violations.push(
      `ARG ${PROVIDER_SET_ARG} defaults to "${defaultArg[1]}" but ` +
        `container/tools.json installs "${expected}"`,
    );
  }

  if (!PROVIDER_SET_INSTALL_RE.test(containerfile)) {
    violations.push(
      `Containerfile never runs install-providers.sh "\${${PROVIDER_SET_ARG}}": ` +
        "the requested fragments would be ignored",
    );
  }

  for (const provider of manifest.providers) {
    const fragment = fragments.get(provider.fragment);
    if (fragment === undefined) {
      violations.push(`${provider.fragment} is missing`);
      continue;
    }
    if (!fragment.includes("sha256sum -c")) {
      violations.push(
        `${provider.fragment} installs without verifying a checksum`,
      );
    }
    if (/curl[^\n]*\|\s*(ba)?sh/.test(fragment)) {
      violations.push(
        `${provider.fragment} pipes a download into a shell`,
      );
    }
    // The pins belong to the manifest; a fragment that restates the version
    // is a second source of truth that will drift.
    if (fragment.includes(provider.version)) {
      violations.push(
        `${provider.fragment} restates version ${provider.version} instead of ` +
          `reading it from container/tools.json`,
      );
    }
  }

  return violations;
}

/** The step that installs a set of fragment-driven toolchains (Issue #1594). */
const TOOLCHAIN_INSTALLER = "install-toolchains.sh";

/**
 * The set of ids handed to one `install-toolchains.sh` run.
 *
 * Deliberately narrow: the argument is a comma-separated id list, so the same
 * step's `rm -rf /tmp/install-toolchains.sh <path>` cleanup is not mistaken
 * for an installed set.
 */
const TOOLCHAIN_INSTALL_RE =
  /install-toolchains\.sh\s+"?([a-z][a-z0-9,-]*)"?(?=[\s;]|$)/g;

/** The glob COPY that puts the fragments where the installer looks for them. */
const TOOLCHAIN_COPY_RE = /^COPY\s+toolchains\/\*\.sh\b/;

/**
 * Report every place the fragment-driven toolchain layer would not install
 * what `container/tools.json` pins (Issue #1594, parent #1574).
 *
 * A toolchain carrying a `fragment` is exempt from the `ARG` restatement rule
 * in {@link findContainerfileViolations} — its pins are read from the manifest
 * by `container/toolchains/<id>.sh` rather than restated in the Containerfile,
 * which is what keeps the comment-stripped definition under Apple container's
 * size cap. That exemption is only safe while something else proves the
 * fragment is actually copied in, actually run, and actually verifies what it
 * downloads: absence of a failure is not success. This is that check.
 *
 * @param containerfile - Raw Containerfile text.
 * @param manifest - The parsed manifest.
 * @param fragments - Fragment path (as recorded in the manifest) to its text.
 * @returns Human-readable violations; empty when the layer installs the pins.
 */
export function findToolchainInstallViolations(
  containerfile: string,
  manifest: ContainerManifest,
  fragments: Map<string, string>,
): string[] {
  const violations: string[] = [];

  const pinned = manifest.toolchains.filter((t) => t.fragment !== undefined);
  if (pinned.length === 0) return violations;

  // Which ids the build actually asks for, across every installer run.
  const installed = new Set<string>();
  for (const run of runInstructions(containerfile)) {
    for (const match of run.matchAll(TOOLCHAIN_INSTALL_RE)) {
      for (const id of match[1]!.split(",")) {
        const trimmed = id.trim();
        if (trimmed !== "") installed.add(trimmed);
      }
    }
  }

  const copiesFragments = containerfile
    .split("\n")
    .map(codeOf)
    .some((line) => TOOLCHAIN_COPY_RE.test(line));
  if (!copiesFragments) {
    violations.push(
      `Containerfile never copies the toolchain fragments ` +
        `(COPY toolchains/*.sh): ${TOOLCHAIN_INSTALLER} would find none`,
    );
  }

  for (const toolchain of pinned) {
    const path = toolchain.fragment!;

    if (!installed.has(toolchain.id)) {
      violations.push(
        `Containerfile never installs toolchain "${toolchain.id}": ` +
          `container/tools.json pins it with ${path}, so the image would ` +
          `ship without ${toolchain.versionCommand ?? toolchain.versionModule}`,
      );
    }

    const fragment = fragments.get(path);
    if (fragment === undefined) {
      violations.push(`${path} is missing`);
      continue;
    }
    if (!fragment.includes("sha256sum -c")) {
      violations.push(`${path} installs without verifying a checksum`);
    }
    if (/curl[^\n]*\|\s*(ba)?sh/.test(fragment)) {
      violations.push(`${path} pipes a download into a shell`);
    }
    // The pins belong to the manifest; a fragment that restates the version
    // is a second source of truth that will drift.
    if (fragment.includes(toolchain.version)) {
      violations.push(
        `${path} restates version ${toolchain.version} instead of reading it ` +
          `from container/tools.json`,
      );
    }
    // One dropped connection must not fail the image build (Issue #1014): the
    // fragment inherits the Containerfile's shared policy, so it has to use
    // it. A loopback probe of a server the fragment itself started (a
    // build-time smoke check of a loopback-only endpoint) is not a download,
    // so it is exempt from this rule.
    if (fragmentDownloads(fragment) && !RETRY_POLICY_RE.test(fragment)) {
      violations.push(
        `${path} downloads without the \${${CURL_RETRY_ARG}} retry policy, ` +
          `so one dropped connection fails the image build`,
      );
    }
  }

  const pinnedIds = new Set(pinned.map((t) => t.id));
  for (const id of installed) {
    if (pinnedIds.has(id)) continue;
    violations.push(
      `Containerfile runs ${TOOLCHAIN_INSTALLER} with "${id}", which ` +
        `container/tools.json does not pin with a fragment`,
    );
  }

  return violations;
}

/**
 * Report every reason the image would not supply a working headless browser
 * (Issue #4069).
 *
 * The worker captures PR evidence with Playwright MCP, and the host has no
 * browser to borrow — so Chromium must be baked in at build time, resolvable
 * by the non-root worker user, with nothing left to download at run time.
 * `playwright-core install --with-deps chromium` also fetches
 * chromium-headless-shell (a default `chromium.launch()` runs the headless
 * shell, not the "headless" Chromium binary) and ffmpeg (ships with every
 * browser, even under `--no-shell`) — Issue #3256 — so those two blobs need
 * the same checksum and verification treatment as the Chromium zip itself.
 *
 * @param containerfile - Raw Containerfile text.
 * @param manifest - The parsed manifest.
 * @param browsersPath - Path the image must bake the browsers into, as
 *   `CONTAINER_BROWSERS_PATH` in `worker/deno/setup/screenshot.ts` declares it.
 * @returns Human-readable violations; empty when the browser is baked in.
 */
export function findBrowserInstallViolations(
  containerfile: string,
  manifest: ContainerManifest,
  browsersPath: string,
): string[] {
  const violations: string[] = [];

  const browser = manifest.tools.find((t) => t.name === BROWSER_TOOL_NAME);
  if (!browser) {
    violations.push(
      `container/tools.json pins no "${BROWSER_TOOL_NAME}": the browser ` +
        "version would not be pinned anywhere",
    );
  } else {
    for (
      const [field, expected] of Object.entries({
        version: PLAYWRIGHT_INSTALLER_VERSION,
        browserVersion: PLAYWRIGHT_BROWSER_VERSION,
        browserRevision: PLAYWRIGHT_BROWSER_REVISION,
        ffmpegRevision: PLAYWRIGHT_FFMPEG_REVISION,
      })
    ) {
      if (browser[field as keyof ContainerToolPin] !== expected) {
        violations.push(
          `playwright-core ${field} must be the verified CVE-2026-155242 bundle value ${expected}`,
        );
      }
    }
    // Issue #274 / #3256: the npm tarball pin does not cover the browser
    // blobs `playwright-core install` then fetches (Chromium itself, plus
    // the chromium-headless-shell and ffmpeg blobs that come along with it).
    // Those blobs need their own committed checksums, restated as
    // PLAYWRIGHT_SHA256_<LABEL>_* ARGs.
    for (const blob of BROWSER_BLOBS) {
      for (const key of blob.keys) {
        if (!browser.sha256[key]) {
          violations.push(
            `container/tools.json "${BROWSER_TOOL_NAME}" sha256 omits ${key}: ` +
              `the ${blob.label} browser blob would be fetched without a committed checksum`,
          );
        }
      }
    }
  }

  const code = containerfile
    .split("\n")
    .map(codeOf)
    .filter((line) => line !== "" && !line.startsWith("#"));

  const bakesPath = code.some((line) => {
    const match = BROWSERS_PATH_ENV_RE.exec(line);
    return match !== null &&
      match[1]!.replace(/^["']|["']$/g, "") === browsersPath;
  });
  if (!bakesPath) {
    violations.push(
      `Containerfile does not bake ENV PLAYWRIGHT_BROWSERS_PATH=${browsersPath}: ` +
        "the browser would be looked for in the worker user's home cache",
    );
  }

  if (!code.some((line) => CHROMIUM_INSTALL_RE.test(line))) {
    violations.push(
      "Containerfile never installs Chromium: the first screenshot would " +
        "download a browser mid-run",
    );
  }

  for (const blob of BROWSER_BLOBS) {
    if (
      browser &&
      blob.keys.every((key) => browser.sha256[key]) &&
      !code.some((line) => line.includes(blob.arg) && !/^ARG\b/.test(line))
    ) {
      violations.push(
        `Containerfile never verifies a ${blob.arg} checksum: ` +
          `the ${blob.label} blob would be fetched without checking the committed digest`,
      );
    }
  }

  // The build runs as root; the worker does not. Without a readability fix
  // the baked browser is present but unusable. Plain substring tests, not a
  // regex built from the path — a caller-supplied pattern is a ReDoS seam.
  const readable = code.some((line) =>
    (line.includes("chmod") || line.includes("chown")) &&
    (line.includes("PLAYWRIGHT_BROWSERS_PATH") || line.includes(browsersPath))
  );
  if (!readable) {
    violations.push(
      `Containerfile never makes ${browsersPath} readable to the non-root ` +
        `"${manifest.user.name}" user`,
    );
  }

  // Issue #3250: agents' e2e scripts resolve the browser with
  // executablePath: Deno.env.get("CHROMIUM_PATH") — nothing else puts
  // Chromium on PATH, so a missing ENV or a dangling/unused symlink leaves
  // those scripts unable to find the baked binary.
  const chromiumPathEnv = code.find((line) => CHROMIUM_PATH_ENV_RE.test(line));
  if (!chromiumPathEnv) {
    violations.push(
      "Containerfile never sets ENV CHROMIUM_PATH: Issue #3250 — agents' " +
        "e2e scripts resolve the baked browser with executablePath: " +
        'Deno.env.get("CHROMIUM_PATH"), which would be unset',
    );
  }

  const linksChromiumPath = code.some((line) =>
    line.includes("ln -s") && line.includes('"${CHROMIUM_PATH}"')
  );
  if (chromiumPathEnv && !linksChromiumPath) {
    violations.push(
      "Containerfile sets ENV CHROMIUM_PATH but never links a baked " +
        "Chromium binary to it (Issue #3250): agents' e2e scripts would " +
        "resolve CHROMIUM_PATH to a path that does not exist",
    );
  }

  const launchesThroughChromiumPath = code.some((line) =>
    line.includes("executablePath: process.env.CHROMIUM_PATH")
  );
  if (!launchesThroughChromiumPath) {
    violations.push(
      "Containerfile's build-time smoke test never launches Chromium " +
        "through process.env.CHROMIUM_PATH (Issue #3250): a working " +
        "CHROMIUM_PATH would go unverified at build time",
    );
  }

  return violations;
}

/**
 * Report every reason the container-build workflow's "Verify the baked
 * Playwright and headless Chromium" step would not actually prove that
 * `CHROMIUM_PATH` resolves to a working browser (Issue #3250).
 *
 * Agents' e2e scripts find the baked browser with
 * `executablePath: Deno.env.get("CHROMIUM_PATH")`; this step proves, against
 * the built image, that the path is executable, that `chromium` on PATH
 * resolves to it, and that a real Playwright launch succeeds through it. The
 * Containerfile's build-time smoke test (`findBrowserInstallViolations`)
 * separately launches through it during the build.
 *
 * @param workflowYaml - Raw `.github/workflows/container-build.yml` text.
 * @returns Human-readable violations; empty when every check is present.
 */
export function findChromiumPathVerifyViolations(
  workflowYaml: string,
): string[] {
  const violations: string[] = [];

  const lines = workflowYaml.split("\n");
  const startIndex = lines.findIndex((line) =>
    line.includes("- name:") &&
    line.includes("Verify the baked Playwright and headless Chromium")
  );
  if (startIndex === -1) {
    violations.push(
      'container-build.yml has no "Verify the baked Playwright and ' +
        'headless Chromium" step (Issue #3250): CHROMIUM_PATH would never ' +
        "be checked in CI",
    );
    return violations;
  }

  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (lines[i]!.includes("- name:")) {
      endIndex = i;
      break;
    }
  }
  // Issue #3254 review: a `#` line inside the step's `bash -c '...'` block is
  // a bash comment, and a raw substring match over the whole step text (the
  // prior approach) is satisfied by a commented-out check. Strip comments the
  // same way findBrowserInstallViolations does before matching.
  const codeLines = lines
    .slice(startIndex, endIndex)
    .map(codeOf)
    .filter((line) => line !== "" && !line.startsWith("#"));

  if (!checksWithoutShortCircuit(codeLines, 'test -x "${CHROMIUM_PATH}"')) {
    violations.push(
      "container-build.yml's verify step never runs test -x " +
        '"${CHROMIUM_PATH}" (Issue #3250): a CHROMIUM_PATH that points at ' +
        "nothing executable would go unnoticed",
    );
  }

  if (
    !checksWithoutShortCircuit(codeLines, "command -v chromium") ||
    !checksWithoutShortCircuit(codeLines, '= "${CHROMIUM_PATH}"')
  ) {
    violations.push(
      "container-build.yml's verify step never checks that " +
        '"$(command -v chromium)" = "${CHROMIUM_PATH}" (Issue #3250): ' +
        "chromium could be on PATH at a different location than CHROMIUM_PATH",
    );
  }

  if (
    !checksWithoutShortCircuit(
      codeLines,
      "executablePath: process.env.CHROMIUM_PATH",
    )
  ) {
    violations.push(
      "container-build.yml's verify step never launches Chromium through " +
        "executablePath: process.env.CHROMIUM_PATH (Issue #3250): a " +
        "CHROMIUM_PATH that resolves but cannot launch would go unverified",
    );
  }

  return violations;
}

/**
 * True when a code line runs `substring` without `|| true` nullifying its
 * exit status (Issue #3254 review) — a loosened variant that would otherwise
 * still satisfy a plain substring match.
 */
function checksWithoutShortCircuit(
  codeLines: string[],
  substring: string,
): boolean {
  return codeLines.some((line) =>
    line.includes(substring) && !/\|\|\s*true\b/.test(line)
  );
}

/** Prefix of every arm64 finding the shared image-gate helpers produce. */
const ARM64_TAG = "[arm64-ci-build]";

/**
 * Checks that `container-build.yml` builds the image on a GitHub-hosted arm64
 * runner and verifies its Node and npm (Issue #6016), so the arm64 image is
 * checked in CI as well as the amd64 one.
 *
 * Each arm64 job (`runs-on` ending in `-arm`) is judged on its own, in two
 * parts.
 *
 * The image gate is not restated here: the job and each build or verify step
 * go through `imageGatedJobProblems` and `imageGatedStepProblems`, the same
 * owner that judges the `container` job in `aws_emulator_workflow_check.ts`.
 * So `needs: changes`, an exact `IMAGE_CHANGED`, no job `if:`,
 * `continue-on-error`, `container:` or unsafe job env, no `GITHUB_ENV` or
 * `GITHUB_PATH` writer, and a step `if:`, `env:`, `continue-on-error` and shell
 * all follow the one policy (an explicit `bash` shell is accepted; a shell
 * that does not run the body is refused).
 *
 * What the job runs is read as a narrow, fixed shape rather than searched for
 * as text (CODING-STANDARDS.md "Writing a gate over text"). A step that runs
 * `docker` counts only when every line of its code, read with `codeLines`
 * (comments dropped, continuations joined, quoting it cannot follow refused),
 * is one of {@link arm64BodyFacts}'s shapes: the strict-mode opener, the
 * `docker build -f` of the stripped Containerfile, the exact `<tool>_pin` and
 * `<tool>_reported` assignments of an {@link ARM64_TOOLS} entry, an `echo`, and
 * `if` blocks whose condition is one of that tool's comparisons (exact for
 * `node` and `npm`, a contains match for the Gemini CLI provider) and whose
 * body is `echo` and `exit 1`. Any other line (an `exit 0` before the probes,
 * an `if false`, a `true`, a `||` guard, a `node_reported` assigned from the
 * pin, a Gemini pin read from `.toolchains`) makes the step unread, which is a
 * violation, never a pass. The job must build the image and, for each
 * {@link ARM64_TOOLS} entry, assign the pin and the probed version and compare
 * them in a block that exits 1.
 *
 * The check does not detect a `docker` shim installed by another step with
 * sudo, or a `uses:` action that exports environment. The workflow passes
 * when one arm64 job has no problems; otherwise the first arm64 job's problems
 * are reported.
 *
 * Fails loud: a workflow that cannot be parsed is a violation, never a pass.
 *
 * @param workflowYaml - Raw `.github/workflows/container-build.yml` text.
 * @returns Human-readable violations; empty when an arm64 job passes.
 */
export function findArm64BuildViolations(workflowYaml: string): string[] {
  let workflow: unknown;
  try {
    workflow = parseYaml(workflowYaml);
  } catch (error) {
    return [
      "container-build.yml could not be read as YAML " +
      `(${(error as Error).message}), so arm64 verification is not ` +
      "checked (Issue #6016)",
    ];
  }
  if (!isObject(workflow) || !isObject(workflow["jobs"])) {
    return [
      "container-build.yml could not be read as a workflow with a jobs " +
      "object, so arm64 verification is not checked (Issue #6016)",
    ];
  }

  const arm64Jobs = Object.entries(workflow["jobs"]).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      isObject(entry[1]) && typeof entry[1]["runs-on"] === "string" &&
      entry[1]["runs-on"].endsWith("-arm"),
  );
  if (arm64Jobs.length === 0) {
    return [
      "container-build.yml has no job on a GitHub-hosted arm64 runner " +
      "(runs-on ending in -arm), so the arm64 image is never built in CI " +
      "(Issue #6016)",
    ];
  }

  const problems = arm64Jobs.map(([jobId, job]) =>
    arm64JobProblems(workflow, jobId, job)
  );
  return problems.find((found) => found.length === 0) ?? problems[0]!;
}

/** Problems with one arm64 job; empty when it builds and verifies the image. */
function arm64JobProblems(
  workflow: Record<string, unknown>,
  jobId: string,
  job: Record<string, unknown>,
): string[] {
  const problems = imageGatedJobProblems(
    workflow,
    ARM64_TAG,
    jobId,
    job,
    "the arm64 build and checks",
  );

  const facts: Arm64BodyFacts[] = [];
  for (const step of stepsOf(job)) {
    if (!isObject(step) || typeof step["run"] !== "string") continue;
    if (!step["run"].includes("docker ")) continue;
    const label = `step ${JSON.stringify(step["name"] ?? "(unnamed)")}`;
    const gate = imageGatedStepProblems(
      workflow,
      ARM64_TAG,
      job,
      step,
      label,
    );
    if (gate.length > 0) {
      // A step that can be skipped, or whose shell may not run it, counts for
      // nothing: report why, so a build gated `if: false` is not a mystery.
      problems.push(...gate.map((problem) => `${problem} (Issue #6016)`));
      continue;
    }
    const body = arm64BodyFacts(codeLines(step));
    if (body.problem !== undefined) {
      problems.push(
        `${ARM64_TAG} ${label} runs docker but its code is not a shape ` +
          `this check can follow, so the arm64 build or Node check is not ` +
          `established: ${body.problem} (Issue #6016)`,
      );
      continue;
    }
    facts.push(body);
  }

  if (!facts.some((fact) => fact.built)) {
    problems.push(
      "container-build.yml's arm64 job never runs docker build -f " +
        "(Issue #6016): the arm64 image is never built in CI",
    );
  }
  for (const [tool, check] of Object.entries(ARM64_TOOLS)) {
    if (!facts.some((fact) => fact.compared.includes(tool))) {
      problems.push(
        `container-build.yml's arm64 job never fails when ${check.unchecked} ` +
          "(Issue #6016)",
      );
    }
  }
  return problems;
}

/** What a recognised arm64 step body establishes, or why it is unread. */
interface Arm64BodyFacts {
  /** Why the body is not a shape this check follows; absent when it is. */
  problem?: string;
  /** The body runs the arm64 `docker build -f`. */
  built: boolean;
  /** Tools whose reported version is compared with the pin, exiting 1. */
  compared: string[];
}

/** An `echo` of plain text and `${name}` expansions, optionally to stderr. */
const ARM64_ECHO = /^echo "(?:[^"\\`$]|\$\{[A-Za-z_]+\})*"(?: >&2)?$/;
/** The arm64 build: the stripped Containerfile, tagged `${IMAGE}`. */
const ARM64_BUILD =
  /^docker build -f \/tmp\/Containerfile\.stripped (?:-t|--tag) "\$\{IMAGE\}" container\/$/;
const ARM64_ARCH_PROBE =
  'arch=$(docker run --rm --entrypoint uname "${IMAGE}" -m < /dev/null)';
const ARM64_ARCH_IF = 'if [[ "${arch}" != "aarch64" ]]; then';
const ARM64_IMAGE_ID =
  `image_id=$(docker image inspect --format '{{.Id}}' "\${IMAGE}")`;

/** The exact assignment of `<tool>_pin` from the manifest's `array`. */
function arm64PinLine(
  tool: string,
  array: "toolchains" | "providers" = "toolchains",
): string {
  return `${tool}_pin=$(jq -r '.${array}[] | select(.id == "${tool}") | ` +
    `.version' container/tools.json)`;
}

/** The exact assignment of `<tool>_reported` from the image's own binary. */
function arm64ProbeLine(tool: string): string {
  return `${tool}_reported=$(docker run --rm --entrypoint ${tool} ` +
    `"\${IMAGE}" --version < /dev/null)`;
}

/** The exact conditions comparing `<tool>_reported` with `<tool>_pin`. */
function arm64CompareLines(tool: string): string[] {
  return ["", "v"].map((prefix) =>
    `if [[ "\${${tool}_reported}" != "${prefix}\${${tool}_pin}" ]]; then`
  );
}

/**
 * The exact `gemini_reported` probe: the image's own fragment, run in a
 * throwaway container with no credentials, then `gemini --version`.
 */
const ARM64_GEMINI_PROBE =
  `gemini_reported=$(docker run --rm --user root --volume "\${GITHUB_WORKSPACE}/container:/src:ro" ` +
  `--env AGENT_PROVIDER_MANIFEST=/src/tools.json --entrypoint bash "\${IMAGE}" ` +
  `-c 'bash /src/providers/gemini.sh > /dev/null && gemini --version' < /dev/null)`;

/** The exact contains comparison of the Gemini CLI version with its pin. */
const ARM64_GEMINI_COMPARE =
  'if [[ "${gemini_reported}" != *"${gemini_pin}"* ]]; then';

/** What the arm64 job must do for one tool (Issue #6016). */
interface Arm64Tool {
  /** Ends the violation reported when no step compares the tool. */
  unchecked: string;
  /** The exact `<tool>_pin` assignment, read from the manifest. */
  pinLine: string;
  /** The exact `<tool>_reported` assignment, probing the image's binary. */
  probeLine: string;
  /** The exact `if` lines accepted for the `<tool>_reported` comparison. */
  compareLines: string[];
}

/**
 * The tools the arm64 job must compare with their pins (Issue #6016): the
 * image's Node and npm exactly, and the Gemini CLI provider by a contains
 * match, as `gemini.sh` and the amd64 provider check do.
 */
const ARM64_TOOLS: Record<string, Arm64Tool> = {
  node: {
    unchecked:
      "the image's node --version differs from the node pin in container/tools.json",
    pinLine: arm64PinLine("node"),
    probeLine: arm64ProbeLine("node"),
    compareLines: arm64CompareLines("node"),
  },
  npm: {
    unchecked:
      "the image's npm --version differs from the npm pin in container/tools.json",
    pinLine: arm64PinLine("npm"),
    probeLine: arm64ProbeLine("npm"),
    compareLines: arm64CompareLines("npm"),
  },
  gemini: {
    unchecked:
      "the Gemini CLI provider's --version does not contain the gemini pin in container/tools.json",
    pinLine: arm64PinLine("gemini", "providers"),
    probeLine: ARM64_GEMINI_PROBE,
    compareLines: [ARM64_GEMINI_COMPARE],
  },
};

/**
 * Reads an arm64 step's code lines as the fixed shape the arm64 job is allowed
 * to have, or says which line it cannot follow (Issue #6016). The first line
 * must be `set -euo pipefail`. Outside an `if`, a line is an `echo`, the
 * build, an exact probe or pin assignment of an {@link ARM64_TOOLS} entry, or
 * an `if` opening one of that entry's comparisons; a comparison counts only
 * after its pin and probe were assigned. Inside an `if`, a line is an `echo`
 * or `exit 1`, until `fi`. Everything else is refused, so no line can end the
 * step early, skip a block or rewrite a compared variable.
 */
function arm64BodyFacts(lines: string[]): Arm64BodyFacts {
  const unread = (reason: string): Arm64BodyFacts => ({
    problem: reason,
    built: false,
    compared: [],
  });
  if (lines[0] !== "set -euo pipefail") {
    return unread("it does not open with set -euo pipefail");
  }
  const pinned = new Set<string>();
  const probed = new Set<string>();
  const compared: string[] = [];
  let built = false;
  let open: { tool: string | null; exits: boolean } | null = null;

  for (const line of lines.slice(1)) {
    if (open !== null) {
      if (ARM64_ECHO.test(line)) continue;
      if (line === "exit 1") {
        open.exits = true;
      } else if (line === "fi") {
        if (open.tool !== null && open.exits) compared.push(open.tool);
        open = null;
      } else {
        return unread(
          `inside an if, ${JSON.stringify(line)} is not an echo or exit 1`,
        );
      }
      continue;
    }
    if (ARM64_ECHO.test(line) || line === ARM64_ARCH_PROBE) continue;
    if (line === ARM64_IMAGE_ID) continue;
    if (ARM64_BUILD.test(line)) {
      built = true;
    } else if (line === ARM64_ARCH_IF) {
      open = { tool: null, exits: false };
    } else {
      const entry = Object.entries(ARM64_TOOLS).find(([, check]) =>
        line === check.pinLine || line === check.probeLine ||
        check.compareLines.includes(line)
      );
      if (entry === undefined) {
        return unread(`${JSON.stringify(line)} is not a known line`);
      }
      const [tool, check] = entry;
      if (line === check.pinLine) {
        pinned.add(tool);
      } else if (line === check.probeLine) {
        probed.add(tool);
      } else if (pinned.has(tool) && probed.has(tool)) {
        open = { tool, exits: false };
      } else {
        return unread(
          `${
            JSON.stringify(line)
          } compares before the ${tool} pin and probe are assigned`,
        );
      }
    }
  }
  if (open !== null) return unread("an if block is never closed with fi");
  return { built, compared };
}

/** Manifest tool name carrying the pinned Playwright browser install. */
const BROWSER_TOOL_NAME = "playwright-core";

/**
 * Zips `playwright-core install --with-deps chromium` fetches, each needing
 * a committed digest (Issues #274, #3256). A default `chromium.launch()`
 * runs the chromium-headless-shell binary, and ffmpeg ships alongside every
 * browser (even under `--no-shell`), so both need the same checksum and
 * Containerfile-verification treatment as the Chromium zip itself. Keys are
 * named like rust's rustfmt_/clippy_ extras so they become
 * `PLAYWRIGHT_SHA256_<LABEL>_AMD64` / `_ARM64` build ARGs.
 */
const BROWSER_BLOBS = [
  {
    label: "Chromium",
    keys: ["chromium_amd64", "chromium_arm64"],
    arg: "PLAYWRIGHT_SHA256_CHROMIUM",
  },
  {
    label: "chromium-headless-shell",
    keys: ["headless_shell_amd64", "headless_shell_arm64"],
    arg: "PLAYWRIGHT_SHA256_HEADLESS_SHELL",
  },
  {
    label: "ffmpeg",
    keys: ["ffmpeg_amd64", "ffmpeg_arm64"],
    arg: "PLAYWRIGHT_SHA256_FFMPEG",
  },
] as const;

/** `ENV PLAYWRIGHT_BROWSERS_PATH=<value>`, capturing the (maybe quoted) value. */
const BROWSERS_PATH_ENV_RE = /^ENV\s+PLAYWRIGHT_BROWSERS_PATH=(\S+)$/;

/** `ENV CHROMIUM_PATH=<value>` (Issue #3250), capturing the (maybe quoted) value. */
const CHROMIUM_PATH_ENV_RE = /^ENV\s+CHROMIUM_PATH=(\S+)$/;

/** A build step that installs the Chromium browser. */
const CHROMIUM_INSTALL_RE = /\binstall\b.*\bchromium\b/;

/** Strip a trailing comment and surrounding whitespace from a line. */
function codeOf(line: string): string {
  return line.replace(/\s+#.*$/, "").trim();
}

/** Value of an `ARG NAME="value"` line, or undefined when absent. */
function argValue(line: string): { name: string; value: string } | undefined {
  const match = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (!match) return undefined;
  return {
    name: match[1]!,
    value: match[2]!.trim().replace(/^["']|["']$/g, ""),
  };
}

/** Expected `ARG` name for a pin's per-architecture checksum. */
function shaArgName(pin: { versionArg: string }, arch: string): string {
  return `${
    pin.versionArg.replace(/_VERSION$/, "")
  }_SHA256_${arch.toUpperCase()}`;
}

/** Package tokens on an install command that carry no version pin. */
function unpinnedPackages(command: string): string[] {
  const installers = [
    /\bapt(?:-get)?\s+(?:[^\n]*\s)?install\b(.*)$/,
    /\bapk\s+add\b(.*)$/,
    /\bnpm\s+(?:install|i|add)\b(.*)$/,
    /\bpip3?\s+install\b(.*)$/,
  ];
  for (const re of installers) {
    const match = re.exec(command);
    if (!match) continue;
    return match[1]!
      .split(/\s+/)
      .filter((token) => token !== "" && token !== "\\")
      .filter((token) => !token.startsWith("-"))
      .filter((token) => !token.includes("$"))
      .filter((token) => !/[=@]/.test(token));
  }
  return [];
}

/** Build argument carrying the deployer-selected extra tools (Issue #71). */
export const CONTAINER_TOOLS_ARG = "VIBE_CONTAINER_TOOLS";

/** The generic install step that argument drives, as the build invokes it. */
const TOOLS_INSTALLER = "install-tools.sh";

/** A step that fetches its payload over the network. */
const FETCH_RE = /\b(?:curl|wget)\b/;

/** A checksum verification in the same build step as the fetch. */
const CHECKSUM_RE = /\bsha256sum\s+-c\b/;

/**
 * Build argument carrying the retry policy every network fetch must use
 * (Issue #1014).
 *
 * A single-attempt `curl` turns one dropped connection into a failed image
 * build, and a host that cannot rebuild the image cannot reconstruct its
 * environment at all: `aerx` lost the 70 MB semgrep wheel eight launches
 * running. The policy lives in one `ARG` so it is stated once, and the rule
 * below makes it unskippable — a fetch added later without it fails the gate
 * rather than waiting for a flaky link to find it.
 */
export const CURL_RETRY_ARG = "CURL_RETRY";

/**
 * Build argument carrying pip's own retry policy (Issue #1014).
 *
 * `${CURL_RETRY}` cannot cover the semgrep wheel, which pip downloads itself.
 * pip's default of six resume attempts is what ran out on `aerx`.
 */
export const PIP_RETRY_ARG = "PIP_RETRY";

/** A fetch carrying the shared retry policy. */
const RETRY_POLICY_RE = /\$\{CURL_RETRY\}/;

/** A URL a fetch command names; disjoint character classes keep this linear. */
const URL_RE = /(?:https?|ftp):\/\/[^\s"')]*/g;

/**
 * A URL that names loopback and nothing past the host — `127.0.0.1` or
 * `localhost`, an optional `:port`, then `/path` or end of string. Anchored
 * end-to-end so `localhost.evil.com` and `127.0.0.1.evil.com` do not match.
 */
const LOOPBACK_URL_RE =
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s"')]*)?$/;

/** True when a line names at least one URL and every URL on it is loopback. */
function isLoopbackOnlyLine(line: string): boolean {
  const urls = line.match(URL_RE);
  return urls !== null && urls.length > 0 &&
    urls.every((url) => LOOPBACK_URL_RE.test(url));
}

/**
 * True when `fragment` fetches something over the network that is not a
 * build-time smoke probe against a server the fragment itself started on
 * loopback. Joins `\`-continued lines first, so a probe split across lines
 * still reads as one logical command.
 */
function fragmentDownloads(fragment: string): boolean {
  const joined = fragment.replace(/\\\r?\n[ \t]*/g, " ");
  return joined
    .split("\n")
    .some((line) => FETCH_RE.test(line) && !isLoopbackOnlyLine(line));
}

/** A step that has pip fetch from the index. */
const PIP_FETCH_RE = /\/pip["']?\s+(?:download|install)\b/;

/** A pip fetch carrying the shared retry policy. */
const PIP_RETRY_RE = /\$\{PIP_RETRY\}/;

/**
 * The policy must actually retry. Guards the case where the argument survives
 * as a name but is emptied out, which would satisfy {@link RETRY_POLICY_RE}
 * at every call site while restoring the single-attempt behaviour.
 */
const RETRY_POLICY_VALUE_RE = /--retry\b/;

/**
 * pip's policy must resume, not merely retry. Restarting a 70 MB download from
 * zero never completes on the link that produced Issue #1014, however many
 * attempts it is given, so `--resume-retries` is the setting that matters.
 */
const PIP_RETRY_VALUE_RE = /--resume-retries\b/;

/**
 * A step asking npm to empty its cache (Issue #1015).
 *
 * npm refuses to clean without the protections-off flag and warns whenever it
 * is given one, so the instruction cannot run quietly: three of them printed
 * on every image build, for ever. A warning that always fires is one nobody
 * reads, and the build log is the first thing an operator opens when an image
 * build fails. Pointing `npm_config_cache` at a directory the same `RUN`
 * deletes leaves the layer exactly as small, with nothing to warn about.
 */
const NPM_CACHE_CLEAN_RE = /\bnpm\s+cache\s+clean\b/;

/** A download piped straight into a shell, verified by nothing. */
const PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^|]*\|\s*(?:ba)?sh\b/;

/** `ARG VIBE_CONTAINER_TOOLS`, with or without a default. */
const TOOLS_ARG_RE = new RegExp(`^ARG\\s+${CONTAINER_TOOLS_ARG}(?:=|$)`);

/**
 * Every instruction with `\` continuations joined and comment lines dropped.
 *
 * @param containerfile - Raw Containerfile text.
 * @returns One string per instruction, continuations joined by a space.
 */
function logicalInstructions(containerfile: string): string[] {
  const instructions: string[] = [];
  let current: string | undefined;

  for (const rawLine of containerfile.split("\n")) {
    const line = codeOf(rawLine);
    if (line === "" || line.startsWith("#")) continue;

    const continues = line.endsWith("\\");
    const body = continues ? line.slice(0, -1).trim() : line;

    current = current === undefined ? body : `${current} ${body}`;
    if (!continues) {
      instructions.push(current);
      current = undefined;
    }
  }

  // An unterminated continuation is still an instruction; report on what it does.
  if (current !== undefined) instructions.push(current);
  return instructions;
}

/**
 * `RUN` bodies with `\` continuations joined and comment lines dropped.
 *
 * @param containerfile - Raw Containerfile text.
 * @returns One string per `RUN` instruction, continuations joined by a space.
 */
function runInstructions(containerfile: string): string[] {
  const runs: string[] = [];
  for (const instruction of logicalInstructions(containerfile)) {
    const run = /^RUN\s+(.*)$/i.exec(instruction);
    if (run) runs.push(run[1]!);
  }
  return runs;
}

/**
 * The Graft native modules no usable linux prebuild covers (Issue #2097).
 *
 * On arm64 `tree-sitter` core, `python` and `kotlin` ship no prebuild at all,
 * and `go`, `java`, `javascript` and `typescript` ship x86-64 binaries
 * mislabelled `linux-arm64` (upstream trailhq/Graft#119). The image compiles
 * all seven; Graft's remaining grammars ship working prebuilds.
 */
export const GRAFT_NATIVE_MODULES: readonly string[] = [
  "tree-sitter",
  "tree-sitter-go",
  "tree-sitter-java",
  "tree-sitter-javascript",
  "tree-sitter-typescript",
  "tree-sitter-python",
  "tree-sitter-kotlin",
];

/** The Containerfile `ARG` the version probe is checked against. */
const GRAFT_VERSION_ARG = "GRAFT_VERSION";

/** The shell variable carrying the rebuild list, found by its contents. */
const NATIVE_LIST_ASSIGNMENT_RE = /(\w+)="([^"]*\btree-sitter\b[^"]*)"/;

/**
 * `--allow-scripts`, capturing just its own shell word.
 *
 * The argument is routinely a quoted substitution containing spaces
 * (`"$(printf … | tr ' ' ',')"`), so `\S+` would stop inside it and read a
 * derived list as a literal one. The alternatives are mutually exclusive —
 * quoted runs, or a character that is neither a space nor a quote — so no
 * position has two ways to match and the scan stays linear.
 */
const ALLOW_SCRIPTS_RE = /--allow-scripts=((?:"[^"]*"|'[^']*'|[^\s"'])+)/;

/** A `node -e` that loads modules, whatever it names its loop variable. */
const NODE_REQUIRE_PROBE_RE = /\bnode\s+-e\b[^;]*\brequire\s*\(/;

/** `CXXFLAGS=-std=c++20`, quoted or not. */
const CXX20_RE = /CXXFLAGS=["']?-std=c\+\+20\b/;

/**
 * Report every reason the Graft layer would not compile what it must
 * (Issue #2097, parent #2060).
 *
 * A no-op compile is silent — npm reports `rebuilt dependencies successfully`
 * for a run whose install scripts it blocked — so each rule below closes one
 * route by which an image with unloadable grammars could reach a claim. The
 * rules match intent rather than spelling, so a layer written with different
 * quoting or a different loop variable passes. The full rationale is in
 * docs/CONTAINER-IMAGE.md, "Graft — the one layer that compiles".
 *
 * @param containerfile - Raw Containerfile text.
 * @returns Human-readable violations; empty when the layer is sound.
 */
export function findGraftRebuildViolations(containerfile: string): string[] {
  const violations: string[] = [];
  // The Graft layer is the `npm rebuild` that names tree-sitter modules, so
  // an unrelated rebuild added later is neither checked by these rules nor
  // mistaken for this one.
  const steps = runInstructions(containerfile)
    .filter((step) =>
      /\bnpm\s+rebuild\b/.test(step) && step.includes("tree-sitter")
    );

  if (steps.length !== 1) {
    return [
      `expected exactly one build step to rebuild Graft's native modules, found ${steps.length}`,
    ];
  }
  const step = steps[0]!;

  // Read the shell list the rebuild expands and compare it word for word. A
  // substring test would let `tree-sitter-go` stand in for the bare
  // `tree-sitter` core, which ships no arm64 prebuild at all.
  const assignment = NATIVE_LIST_ASSIGNMENT_RE.exec(step);
  const listVariable = assignment?.[1];
  const rebuilt = new Set(
    (assignment?.[2] ?? "").split(/\s+/).filter((name) => name.length > 0),
  );
  for (const module of GRAFT_NATIVE_MODULES) {
    if (!rebuilt.has(module)) {
      violations.push(`the rebuild never names ${module}`);
    }
  }

  // npm 12 blocks install scripts unless the package is named, and a blocked
  // run still reports success — so the allow-list must expand the same
  // variable the rebuild does, never restate the names beside it.
  const allowScripts = ALLOW_SCRIPTS_RE.exec(step)?.[1];
  if (!allowScripts) {
    violations.push(
      "the rebuild names no --allow-scripts list, so npm 12 would block " +
        "every compile it exists to run",
    );
  } else if (!listVariable || !allowScripts.includes(listVariable)) {
    violations.push(
      "the --allow-scripts list is not derived from the variable the " +
        "rebuild expands, so it can drift from the modules it names",
    );
  }

  if (!CXX20_RE.test(step)) {
    violations.push("the rebuild does not compile with -std=c++20");
  }
  // node-gyp must take its headers from the Node layer already in the image.
  if (!step.includes("npm_config_nodedir=/usr/local")) {
    violations.push(
      "the rebuild does not point node-gyp at /usr/local, so it would " +
        "download Node headers at build time",
    );
  }
  // Without this node-gyp-build loads the shipped prebuild and skips the
  // compile, so an amd64 build — where six of the seven prebuilds are valid —
  // would prove nothing about the C++20 compile.
  if (!step.includes("npm_config_build_from_source=true")) {
    violations.push(
      "the rebuild does not force a build from source, so a valid prebuild " +
        "would skip the compile it exists to prove",
    );
  }
  // ONE code path: a `uname` branch would let an amd64 build skip the
  // compile, so a fault would only ever surface on the Mac M-series host.
  if (step.includes("uname")) {
    violations.push("the rebuild branches on architecture");
  }
  if (!NODE_REQUIRE_PROBE_RE.test(step)) {
    violations.push(
      "nothing loads the rebuilt modules, so a blocked rebuild would " +
        "still report success",
    );
  }
  const probe = /\bgraft\s+--version\b/.exec(step);
  if (!probe) {
    violations.push("the layer never probes graft --version");
  } else {
    if (!step.includes("DO_NOT_TRACK=1")) {
      violations.push("the version probe would ping upstream from the build");
    }
    // A probe nothing compares is a liveness check: it would pass over an
    // image carrying a Graft the manifest never pinned.
    if (!step.slice(probe.index).includes(GRAFT_VERSION_ARG)) {
      violations.push(
        `the version probe is not compared against ${GRAFT_VERSION_ARG}, so ` +
          "any version that runs would pass it",
      );
    }
  }

  return violations;
}

/**
 * Report every build step that installs something nothing verifies
 * (Issue #71, parent #5).
 *
 * Every download in the image is checksum-verified against a pin: the tools
 * and toolchains verify inline, and the provider fragments are checked by
 * {@link findProviderInstallViolations}. The deployer-supplied tool step is
 * the single allowance — it installs archives that are deliberately *not* in
 * `container/tools.json`, verified inside `container/install-tools.sh`
 * against the digests the deployment declared. The allowance is exactly that
 * step: `install-tools.sh` driven by the `VIBE_CONTAINER_TOOLS` build
 * argument, defaulting to empty so a default build installs nothing. An
 * unpinned download added anywhere else is still reported.
 *
 * @param containerfile - Raw Containerfile text.
 * @returns Human-readable violations; empty when every install is accounted
 *   for.
 */
function findInstallStepViolations(containerfile: string): string[] {
  const violations: string[] = [];

  const argLine = containerfile
    .split("\n")
    .map(codeOf)
    .find((line) => TOOLS_ARG_RE.test(line));
  const argDefault = argLine === undefined
    ? undefined
    : argValue(argLine)?.value ?? "";

  let runsTools = false;

  for (const run of runInstructions(containerfile)) {
    if (PIPE_TO_SHELL_RE.test(run)) {
      violations.push(`build step pipes a download into a shell: ${run}`);
    }

    if (NPM_CACHE_CLEAN_RE.test(run)) {
      violations.push(
        "build step cleans the npm cache, which npm cannot do without " +
          "warning on every build: set npm_config_cache to a directory the " +
          `same step deletes instead: ${run}`,
      );
    }

    if (run.includes(TOOLS_INSTALLER)) {
      runsTools = true;
      // The spec must come from the build argument: any other source would
      // install from content the deployment never validated.
      if (!run.includes(`\${${CONTAINER_TOOLS_ARG}}`)) {
        violations.push(
          `build step runs ${TOOLS_INSTALLER} on a spec that does not come ` +
            `from \${${CONTAINER_TOOLS_ARG}}: ${run}`,
        );
      }
    }

    // The allowed step delegates its downloads to install-tools.sh, which
    // verifies them; a fetch written into the step itself is not excused.
    if (FETCH_RE.test(run) && !CHECKSUM_RE.test(run)) {
      violations.push(
        `build step downloads without verifying a checksum: ${run}`,
      );
    }

    // A fetch that cannot survive a dropped connection fails the whole image
    // build (Issue #1014). The step delegating to install-tools.sh is excused
    // for the same reason it is excused the checksum: the installer owns its
    // own fetches.
    if (
      FETCH_RE.test(run) && !run.includes(TOOLS_INSTALLER) &&
      !RETRY_POLICY_RE.test(run)
    ) {
      violations.push(
        `build step downloads without the \${${CURL_RETRY_ARG}} retry ` +
          `policy, so one dropped connection fails the image build: ${run}`,
      );
    }

    // curl's policy cannot cover a download pip makes for itself, and pip's
    // own default of six resume attempts is what ran out on aerx.
    if (PIP_FETCH_RE.test(run) && !PIP_RETRY_RE.test(run)) {
      violations.push(
        `build step has pip fetch from the index without the ` +
          `\${${PIP_RETRY_ARG}} retry policy: ${run}`,
      );
    }
  }

  if (argLine === undefined) {
    if (runsTools) {
      violations.push(
        `Containerfile runs ${TOOLS_INSTALLER} but does not declare ARG ` +
          `${CONTAINER_TOOLS_ARG}: the tool set would not be selectable at ` +
          "build time",
      );
    }
    return violations;
  }

  if (argDefault !== "") {
    violations.push(
      `ARG ${CONTAINER_TOOLS_ARG} must default to empty so a default build ` +
        `installs no extra tools (got "${argDefault}")`,
    );
  }

  if (!runsTools) {
    violations.push(
      `Containerfile declares ARG ${CONTAINER_TOOLS_ARG} but never runs ` +
        `${TOOLS_INSTALLER}: the selected tools would be silently ignored`,
    );
  }

  return violations;
}

/**
 * Report every place `container/Containerfile` disagrees with the manifest.
 *
 * Checks that each `FROM` resolves to a digest-pinned manifest image, that
 * every manifest version and checksum is restated verbatim as a build
 * `ARG`, that no package is installed without a version pin, that no build
 * step downloads without verifying a checksum (Issue #71), and that the
 * image's default `USER` and `WORKDIR` are the manifest's.
 *
 * @param containerfile - Raw Containerfile text.
 * @param manifest - The parsed manifest.
 * @returns Human-readable violations; empty when the definition agrees.
 */
export function findContainerfileViolations(
  containerfile: string,
  manifest: ContainerManifest,
): string[] {
  const violations: string[] = findInstallStepViolations(containerfile);
  const lines = containerfile.split("\n");

  const args = new Map<string, string>();
  const stages = new Set<string>();
  let user: string | undefined;
  let workdir: string | undefined;

  for (const rawLine of lines) {
    const line = codeOf(rawLine);
    if (line === "" || line.startsWith("#")) continue;

    const arg = argValue(line);
    if (arg) {
      args.set(arg.name, arg.value);
      continue;
    }

    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const ref = from[1]!;
      const alias = from[2];
      const varRef = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(ref);
      const resolved = varRef ? args.get(varRef[1]!) ?? "" : ref;
      if (!stages.has(ref) && !DIGEST_RE.test(resolved.split("@")[1] ?? "")) {
        violations.push(
          `FROM ${ref}: image reference is not pinned to a sha256 digest` +
            (varRef ? ` (via ARG ${varRef[1]})` : ""),
        );
      }
      const retiredFrom = stages.has(ref)
        ? undefined
        : retiredImageIn(resolved);
      if (retiredFrom !== undefined) {
        violations.push(`FROM ${ref}: ${retiredDetail(retiredFrom)}`);
      }
      if (alias) stages.add(alias);
      continue;
    }

    const userMatch = /^USER\s+(\S+)/i.exec(line);
    if (userMatch) {
      user = userMatch[1];
      continue;
    }

    const workdirMatch = /^WORKDIR\s+(\S+)/i.exec(line);
    if (workdirMatch) {
      workdir = workdirMatch[1];
      continue;
    }

    for (const pkg of unpinnedPackages(line)) {
      violations.push(`unpinned package install: "${pkg}" in: ${line}`);
    }
  }

  // A `from=` token (COPY --from, RUN --mount=...from=) can name an image that
  // BuildKit pulls directly. Read over joined instructions, so a token on a
  // continuation line counts (Issue #6067). Without a `/` or `:` it is only a
  // build stage, and is not an image reference.
  for (const instruction of logicalInstructions(containerfile)) {
    const keyword = instruction.split(/\s+/)[0]!;
    for (const token of instruction.split(/[\s,]+/)) {
      const flag = /^(?:--)?from=(.*)$/i.exec(token);
      if (!flag) continue;
      const source = flag[1]!;
      const sourceVar = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(source);
      const value = sourceVar ? args.get(sourceVar[1]!) ?? "" : source;
      if (!value.includes("/") && !value.includes(":")) continue;
      const retired = retiredImageIn(value);
      if (retired !== undefined) {
        violations.push(`${keyword} ${token}: ${retiredDetail(retired)}`);
      }
    }
  }

  // A step referencing a retry policy the file never declares expands it to
  // nothing and is back to one attempt, which is the failure the per-step rule
  // above cannot see (Issue #1014). Checked only where the build actually
  // fetches, so a Containerfile that downloads nothing needs neither argument.
  const runs = [...runInstructions(containerfile)];
  const curlFetches = runs.some((run) =>
    FETCH_RE.test(run) && !run.includes(TOOLS_INSTALLER)
  );
  const pipFetches = runs.some((run) => PIP_FETCH_RE.test(run));

  const retryPolicy = args.get(CURL_RETRY_ARG);
  if (curlFetches && retryPolicy === undefined) {
    violations.push(
      `ARG ${CURL_RETRY_ARG} is missing: the build's fetches reference it, so ` +
        "it would expand to nothing and one dropped connection would fail the " +
        "image build",
    );
  } else if (
    retryPolicy !== undefined && !RETRY_POLICY_VALUE_RE.test(retryPolicy)
  ) {
    violations.push(
      `ARG ${CURL_RETRY_ARG} is "${retryPolicy}", which carries no --retry: ` +
        "the fetches reference a policy that does not retry",
    );
  }

  const pipRetry = args.get(PIP_RETRY_ARG);
  if (pipFetches && pipRetry === undefined) {
    violations.push(
      `ARG ${PIP_RETRY_ARG} is missing: pip fetches the semgrep wheel itself, ` +
        "outside curl's policy",
    );
  } else if (pipRetry !== undefined && !PIP_RETRY_VALUE_RE.test(pipRetry)) {
    violations.push(
      `ARG ${PIP_RETRY_ARG} is "${pipRetry}", which carries no ` +
        "--resume-retries: a restarted 70 MB download never finishes on the " +
        "link that produced Issue #1014",
    );
  }

  for (const image of manifest.images) {
    const expected = `${image.name}:${image.tag}@${image.digest}`;
    const actual = args.get(image.arg);
    if (actual === undefined) {
      violations.push(`ARG ${image.arg} is missing (expected ${expected})`);
    } else if (actual !== expected) {
      violations.push(
        `ARG ${image.arg} is "${actual}" but the manifest pins ${expected}`,
      );
    }
  }

  // Toolchains pin exactly as tools do, so the same ARG checks apply — except
  // a fragment-driven one (Issue #1594), whose pins the Containerfile never
  // restates because container/toolchains/<id>.sh reads them from the manifest
  // itself. findToolchainInstallViolations is what checks those.
  const pins: Array<
    Pick<ContainerToolPin, "version" | "versionArg" | "sha256">
  > = [
    ...manifest.tools,
    ...manifest.toolchains.filter((t) => t.fragment === undefined).map((t) => ({
      version: t.version,
      versionArg: t.versionArg!,
      sha256: t.sha256,
    })),
  ];

  for (const tool of pins) {
    const actual = args.get(tool.versionArg);
    if (actual === undefined) {
      violations.push(
        `ARG ${tool.versionArg} is missing (expected ${tool.version})`,
      );
    } else if (actual !== tool.version) {
      violations.push(
        `ARG ${tool.versionArg} is "${actual}" but the manifest pins ${tool.version}`,
      );
    }

    for (const [arch, sha] of Object.entries(tool.sha256)) {
      const name = shaArgName(tool, arch);
      const value = args.get(name);
      if (value === undefined) {
        violations.push(`ARG ${name} is missing (expected ${sha})`);
      } else if (value !== sha) {
        violations.push(`ARG ${name} does not match the manifest sha256`);
      }
    }
  }

  if (user === undefined) {
    violations.push("no USER instruction: the image would default to root");
  } else if (user !== manifest.user.name) {
    violations.push(
      `USER is "${user}" but the manifest requires "${manifest.user.name}"`,
    );
  }

  if (workdir !== manifest.workdir) {
    violations.push(
      `WORKDIR is "${
        workdir ?? "unset"
      }" but the manifest requires "${manifest.workdir}"`,
    );
  }

  return violations;
}

/** Require the shared offline browser probe on both native image builds. */
export function checkBrowserSecurityWorkflow(workflow: unknown): string[] {
  if (!isObject(workflow) || !isObject(workflow.jobs)) {
    return ["browser-security: unreadable workflow jobs"];
  }
  const problems: string[] = [];
  const expected = [
    { words: ["set", "-euo", "pipefail"], sep: "" },
    {
      words: [".github/scripts/browser-security-smoke.sh", '"${IMAGE}"'],
      sep: "\n",
    },
  ];
  for (const id of ["container", "container-arm64"]) {
    const job = workflow.jobs[id];
    if (!isObject(job)) {
      problems.push(`browser-security: missing ${id} job`);
      continue;
    }
    problems.push(
      ...imageGatedJobProblems(
        workflow,
        "browser-security",
        id,
        job,
        "browser verification",
      ),
    );
    const probes = stepsOf(job).filter((step) =>
      isObject(step) && typeof step.run === "string" &&
      JSON.stringify(shellCommands(step.run)) === JSON.stringify(expected)
    );
    if (probes.length !== 1) {
      problems.push(
        `browser-security: ${id} must run exactly one unmasked offline probe`,
      );
      continue;
    }
    problems.push(
      ...imageGatedStepProblems(
        workflow,
        "browser-security",
        job,
        probes[0],
        `${id} browser probe`,
      ),
    );
  }
  return problems;
}

/**
 * Require the retired-tools absence probe on both native image builds
 * (Issue #6067). The probe must name every entry of RETIRED_CONTAINER_TOOLS,
 * so this check is the parity between that list and the workflow.
 */
export function checkRetiredToolsWorkflow(workflow: unknown): string[] {
  if (!isObject(workflow) || !isObject(workflow.jobs)) {
    return ["retired-tools: unreadable workflow jobs"];
  }
  const names = RETIRED_CONTAINER_TOOLS.map((tool) => tool.name);
  const problems: string[] = [];
  const expected = [
    { words: ["set", "-euo", "pipefail"], sep: "" },
    {
      words: [
        ".github/scripts/retired-tools-absent.sh",
        '"${IMAGE}"',
        ...names,
      ],
      sep: "\n",
    },
  ];
  for (const id of ["container", "container-arm64"]) {
    const job = workflow.jobs[id];
    if (!isObject(job)) {
      problems.push(`retired-tools: missing ${id} job`);
      continue;
    }
    problems.push(
      ...imageGatedJobProblems(
        workflow,
        "retired-tools",
        id,
        job,
        "the retired-tool absence check",
      ),
    );
    const probes = stepsOf(job).filter((step) =>
      isObject(step) && typeof step.run === "string" &&
      JSON.stringify(shellCommands(step.run)) === JSON.stringify(expected)
    );
    if (probes.length !== 1) {
      problems.push(
        `retired-tools: ${id} must run exactly one unmasked retired-tools absence probe naming every retired tool (${
          names.join(", ")
        })`,
      );
      continue;
    }
    problems.push(
      ...imageGatedStepProblems(
        workflow,
        "retired-tools",
        job,
        probes[0],
        `${id} retired-tools probe`,
      ),
    );
  }
  return problems;
}
