/**
 * Release check library (Issues #689, #6369, part of #674).
 *
 * Four answers every release-aware caller needs, built once rather than
 * re-derived per caller:
 *
 * 1. {@link latestRelease} — the newest release of the repository this
 *    checkout was cloned from.
 * 2. {@link compareToPin} — whether this host's `pinned_ref` is behind it.
 * 3. {@link releaseToolVersions} — the tool versions that release recorded in
 *    its `tool-versions.json` asset (Issue #688).
 * 4. The manifest's provenance — whether `gh attestation verify` confirms the
 *    asset was built by the release workflow (Issue #5677). An unverified
 *    manifest is reported as a warning on the lookup, never as an error.
 *
 * Since Issue #6369 the first two are the host Rust program's
 * (`vibecoder release-check`, beside `release-notice`, which needs both), and
 * this module asks it: there is one copy of the release series, its ordering
 * and the pin comparison. A release is defined exactly as
 * `.github/scripts/next-release-tag.sh` defines one: a bare
 * `MAJOR.MINOR.PATCH` triple, optionally `v`-prefixed.
 *
 * **Nothing throws** (the provenance check included). These checks run on the
 * launch path, where a failed check must degrade to a warning rather than an
 * exception, so every function returns a `Result` and every side effect
 * arrives through {@link ReleaseCheckDeps} — which makes the module
 * unit-testable with no `gh`, no git and no network. Every subprocess call is
 * bounded by a timeout, so an unreachable GitHub cannot hang a launch.
 *
 * **No caching.** One check per call; callers decide the cadence.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import type { Result } from "../types.ts";
import {
  parseReleaseManifest,
  RELEASE_MANIFEST_ASSET,
  RELEASE_VERSION_PATTERN,
  type ReleaseToolVersions,
} from "./release_manifest.ts";
import {
  EXTENDED_SUBPROCESS_TIMEOUT_MS,
  type SubprocessResult,
} from "./subprocess_timeout.ts";
import { mintRunScopedGhToken, spawnGh } from "./gh_spawn.ts";
import { TIMEOUT_EXIT_CODE as GH_TIMEOUT_EXIT_CODE } from "./gh_wrapper.ts";
import { askHostProgram, refusal } from "./host_program.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { GITHUB_APP_REQUIRED_ENV } from "./github_app_auth.ts";

/** Timeout for one `gh`/`git` call made by this module. */
export const RELEASE_CHECK_TIMEOUT_MS = EXTENDED_SUBPROCESS_TIMEOUT_MS;

/**
 * How long the program may take to find the newest release: one `git` and
 * one `gh` call, each bounded at a minute by the program itself.
 */
export const LATEST_RELEASE_TIMEOUT_MS = 150_000;

/**
 * The workflow that mints and attests every release's `tool-versions.json`
 * (Issue #5677); `gh attestation verify` pins the signer to it.
 */
export const RELEASE_WORKFLOW_PATH = ".github/workflows/release-tag.yml";

/**
 * The only ref `release-tag.yml` runs on, so the only ref a genuine
 * attestation names (Issue #5677).
 */
export const RELEASE_SOURCE_REF = "refs/heads/main";

/** Every side effect this module performs, injected so it can be faked. */
export interface ReleaseCheckDeps {
  /**
   * The newest release of the repository the worker checkout was cloned
   * from, or null when it has none (Issue #6369: the program's answer).
   */
  latestRelease(): Promise<Result<ReleaseRef | null>>;
  /** `owner/repo` the worker checkout was cloned from. */
  resolveRepo(): Promise<Result<string>>;
  /** Run `gh` with the arguments given, bounded by a timeout. */
  runGh(args: readonly string[]): Promise<Result<SubprocessResult>>;
  /**
   * Hand `contents` to `use` as a file on disk, removed once `use` settles
   * (Issue #5677): `gh attestation verify` reads a file path, never stdin.
   */
  withTempFile<T>(
    contents: string,
    use: (path: string) => Promise<T>,
  ): Promise<Result<T>>;
}

/** One release of the series. */
export interface ReleaseRef {
  /** The tag exactly as GitHub carries it, e.g. `1.0.10` or `v1.0.10`. */
  tag: string;
}

/**
 * How a host's `pinned_ref` relates to the newest release.
 *
 * The incomparable arm carries no `newer` at all: a commit SHA cannot be
 * ordered against a tag, and a guessed answer is worse than none.
 */
export type PinComparison =
  | {
    comparable: true;
    /** The `pinned_ref` as configured. */
    current: string;
    /** The newest release tag. */
    latest: string;
    /** Whether the newest release is strictly greater than the pin. */
    newer: boolean;
  }
  | {
    comparable: false;
    current: string;
    latest: string;
    newer?: undefined;
    /** Why the two cannot be ordered. */
    reason: string;
  };

/** Whether a downloaded manifest carries verified build provenance. */
export type ManifestProvenance =
  | { verified: true }
  | { verified: false; warning: string };

/** What a release records about the tools it ships with. */
export type ReleaseManifestLookup =
  | {
    kind: "manifest";
    tag: string;
    tools: ReleaseToolVersions;
    /** Issue #5677: the attestation check's outcome. */
    provenance: ManifestProvenance;
  }
  | { kind: "no-manifest"; tag: string; reason: string };

/** The fail-loud error shape every rejection in this module returns. */
function refuse(reason: string): Result<never> {
  return { ok: false, error: new Error(reason) };
}

/** Run `gh` through the injected dep, converting every fault to a Result. */
async function gh(
  deps: ReleaseCheckDeps,
  args: readonly string[],
  what: string,
): Promise<Result<string>> {
  let outcome: Result<SubprocessResult>;
  try {
    outcome = await deps.runGh(args);
  } catch (error) {
    return refuse(`${what} failed: ${(error as Error).message}`);
  }
  if (!outcome.ok) return refuse(`${what} failed: ${outcome.error.message}`);
  if (outcome.value.timedOut) {
    return refuse(
      `${what} timed out after ${RELEASE_CHECK_TIMEOUT_MS}ms — GitHub was ` +
        `not reachable in time.`,
    );
  }
  if (outcome.value.code !== 0) {
    const detail = outcome.value.stderr.trim() || outcome.value.stdout.trim() ||
      "no output";
    return refuse(
      `${what} failed with exit code ${outcome.value.code}: ${detail}`,
    );
  }
  return { ok: true, value: outcome.value.stdout };
}

/** Resolve the checkout's repository, converting every fault to a Result. */
async function repository(deps: ReleaseCheckDeps): Promise<Result<string>> {
  try {
    const repo = await deps.resolveRepo();
    if (!repo.ok) {
      return refuse(
        `cannot resolve the repository this checkout was cloned from: ` +
          `${repo.error.message}`,
      );
    }
    return repo;
  } catch (error) {
    return refuse(
      `cannot resolve the repository this checkout was cloned from: ` +
        `${(error as Error).message}`,
    );
  }
}

/** Parse `gh --json` output, naming the command when it is unreadable. */
function parseJson(text: string, what: string): Result<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return refuse(
      `${what} returned unreadable JSON: ${(error as Error).message}`,
    );
  }
}

/**
 * Whether a tag belongs to the release series.
 *
 * The same definition `.github/scripts/next-release-tag.sh` applies, so a
 * pre-release, a build-metadata tag or a moving name such as `latest` is not
 * a release here either.
 */
export function isReleaseTag(tag: string): boolean {
  return RELEASE_VERSION_PATTERN.test(tag);
}

/**
 * A release tag without its optional `v` prefix — the normalisation
 * `.github/scripts/next-release-tag.sh` applies — so `v1.0.8` and `1.0.8`
 * name the same release (Issue #5699).
 */
function bareRelease(tag: string): string {
  return tag.replace(/^v/, "");
}

/**
 * The newest release of the repository this checkout was cloned from.
 *
 * Drafts and releases GitHub marks as pre-releases are skipped, as is any tag
 * outside the series. Ordering is numeric per segment, so `1.0.10` beats
 * `1.0.9`. The default deps ask `vibecoder release-check latest` (Issue
 * #6369).
 *
 * @param deps - Injected lookup.
 * @returns The newest release, or `null` when the repository has none yet —
 *   an empty series is a clean outcome, not a failure.
 */
export async function latestRelease(
  deps: ReleaseCheckDeps,
): Promise<Result<ReleaseRef | null>> {
  try {
    return await deps.latestRelease();
  } catch (error) {
    return refuse(
      `cannot resolve the newest release: ${(error as Error).message}`,
    );
  }
}

/** What `vibecoder release-check compare` printed, when it is a comparison. */
function pinComparison(text: string): PinComparison | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const value = parsed as Record<string, unknown> | null;
  if (
    typeof value !== "object" || value === null ||
    typeof value["current"] !== "string" ||
    typeof value["latest"] !== "string"
  ) return null;
  const { current, latest } = value as { current: string; latest: string };
  if (value["comparable"] === true && typeof value["newer"] === "boolean") {
    return { comparable: true, current, latest, newer: value["newer"] };
  }
  if (value["comparable"] === false && typeof value["reason"] === "string") {
    return { comparable: false, current, latest, reason: value["reason"] };
  }
  return null;
}

/**
 * The variables the program's `git` and `gh` need when a caller injects the
 * environment: where they are, whose credentials, and which host.
 */
export const RELEASE_PROGRAM_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  // Where the configuration naming gh's identity is (lib/host_config_path.ts).
  "CONFIG_FILE",
  "CONFIG_PATH",
];

/**
 * The variable the program reads a GitHub App installation token from; it
 * gives `gh` that token (container/vibecoder/src/release_check.rs).
 */
export const RELEASE_APP_TOKEN_ENV = "VIBECODER_GH_APP_TOKEN";

/** Which program answers, and what it sees; tests name both. */
export interface ReleaseProgramOptions {
  /** The program to start; omitted, it is looked up (lib/host_program.ts). */
  binary?: string;
  /**
   * The environment the program sees, of which only
   * {@link RELEASE_PROGRAM_ENV_NAMES} are passed. Omitted, it inherits this
   * process's.
   */
  env?: EnvLookup;
  /**
   * Mints the GitHub App installation token `gh` is to use, as `spawnGh`
   * does, from the App settings in the environment it is given ({@link env},
   * with {@link configPath}'s settings over it); omitted,
   * {@link mintRunScopedGhToken}. `undefined` means no App is configured.
   */
  mintAppToken?: (env: EnvLookup) => Promise<string | undefined>;
  /**
   * The configuration file, for a caller that never ran `mod.ts`'s
   * `applyServiceAccountEnv` (setup): the program reads this file, and the
   * App settings in it are the ones minted with, over the environment's.
   */
  configPath?: string;
}

/**
 * The environment `applyServiceAccountEnv` would have left for the App
 * settings of the configuration at `configPath` (Issue #5861): with
 * `github_app_required`, its `github_app_*` values over `env`'s, blank when
 * unset so an ambient value cannot stand in. Otherwise `env` unchanged.
 */
async function appSettingsEnv(
  configPath: string,
  env: EnvLookup,
): Promise<EnvLookup> {
  let file: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await Deno.readTextFile(configPath));
    if (parsed === null || typeof parsed !== "object") return env;
    file = parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return env;
    throw new Error(
      `cannot read the GitHub App settings in ${configPath}: ` +
        `${(error as Error).message}`,
    );
  }
  if (file.github_app_required !== true) return env;
  const text = (key: string) =>
    typeof file[key] === "string" ? file[key] as string : "";
  const home = env("HOME") ?? "";
  const settings: Record<string, string> = {
    GITHUB_APP_ID: text("github_app_id"),
    GITHUB_APP_INSTALLATION_ID: text("github_app_installation_id"),
    GITHUB_APP_PRIVATE_KEY_PATH: text("github_app_private_key_path")
      .replace(/^~/, home),
    [GITHUB_APP_REQUIRED_ENV]: "true",
  };
  return (name) => name in settings ? settings[name] : env(name);
}

/**
 * The token the program hands `gh`, as the variable it reads it from: `gh`
 * under `mod.ts` always had the App's token where one is configured, and with
 * `github_app_required` the program refuses to start `gh` without one
 * (Issue #5861). Empty when no App is configured.
 *
 * @throws When App authentication is required and no token can be minted.
 */
export async function releaseAppTokenEnv(
  options: ReleaseProgramOptions = {},
): Promise<Record<string, string>> {
  const base = options.env ?? processEnvLookup;
  const env = options.configPath === undefined
    ? base
    : await appSettingsEnv(options.configPath, base);
  const token = await (options.mintAppToken ?? mintRunScopedGhToken)(env);
  return {
    ...configFileEnv(options),
    ...(token ? { [RELEASE_APP_TOKEN_ENV]: token } : {}),
  };
}

/** The configuration file the program is to read, when the caller names one. */
function configFileEnv(
  options: ReleaseProgramOptions,
): Record<string, string> {
  if (options.configPath === undefined) return {};
  // Both spellings, so an ambient alias cannot name a different file.
  return { CONFIG_FILE: options.configPath, CONFIG_PATH: options.configPath };
}

/** The parts of a program question that come from the caller's options. */
function programOptions(options: ReleaseProgramOptions) {
  return {
    envNames: RELEASE_PROGRAM_ENV_NAMES,
    ...(options.binary ? { binary: options.binary } : {}),
    ...(options.env ? { env: options.env } : {}),
  };
}

/**
 * Compare a host's `pinned_ref` against the newest release: the answer of
 * `vibecoder release-check compare` (Issue #6369).
 *
 * A `pinned_ref` that is a release tag compares numerically. The other pin
 * shape `docs/CONFIGURATION.md` accepts — a commit SHA — is not orderable
 * against a tag, and neither is any other ref: both report
 * `comparable: false` with a reason and no `newer` at all. Callers decide what
 * to do with that.
 *
 * @param pinnedRef - The configured `pinned_ref`.
 * @param latest - The newest release tag, as {@link latestRelease} reports it.
 * @param options - Which program to ask.
 */
export async function compareToPin(
  pinnedRef: string,
  latest: string,
  options: ReleaseProgramOptions = {},
): Promise<Result<PinComparison>> {
  const question = {
    subcommand: "release-check",
    args: ["compare", "--pinned-ref", pinnedRef, "--latest", latest],
    subject: "how pinned_ref compares to the newest release",
    ...programOptions(options),
  };
  try {
    const answer = await askHostProgram(question);
    const refused = refusal(answer, question);
    if (refused) return { ok: false, error: refused };
    const comparison = pinComparison(answer.output.stdout.trim());
    if (!comparison) {
      return refuse(
        `${answer.binary} release-check compare printed no comparison: ` +
          JSON.stringify(answer.output.stdout.trim()),
      );
    }
    return { ok: true, value: comparison };
  } catch (error) {
    return refuse((error as Error).message);
  }
}

/**
 * Ask `vibecoder release-check repo` for the `owner/repo` the checkout at
 * `repoDir` was cloned from (Issue #6369).
 */
async function askRepository(
  repoDir: string,
  options: ReleaseProgramOptions = {},
): Promise<Result<string>> {
  const question = {
    subcommand: "release-check",
    args: ["repo", "--base-dir", repoDir],
    subject: "the repository this checkout was cloned from",
    ...programOptions(options),
  };
  try {
    const answer = await askHostProgram(question);
    const refused = refusal(answer, question);
    if (refused) return { ok: false, error: refused };
    return { ok: true, value: answer.output.stdout.trim() };
  } catch (error) {
    return refuse((error as Error).message);
  }
}

/**
 * Ask `vibecoder release-check latest` for the newest release of the
 * repository the checkout at `repoDir` was cloned from (Issue #6369).
 */
async function askLatestRelease(
  repoDir: string,
  options: ReleaseProgramOptions = {},
): Promise<Result<ReleaseRef | null>> {
  try {
    const question = {
      subcommand: "release-check",
      args: ["latest", "--base-dir", repoDir],
      subject: "the newest release",
      timeoutMs: LATEST_RELEASE_TIMEOUT_MS,
      ...programOptions(options),
      extraEnv: await releaseAppTokenEnv(options),
    };
    const answer = await askHostProgram(question);
    const refused = refusal(answer, question);
    if (refused) return { ok: false, error: refused };
    const tag = answer.output.stdout.trim();
    if (tag === "") return { ok: true, value: null };
    if (!isReleaseTag(tag)) {
      return refuse(
        `${answer.binary} release-check latest printed ` +
          `${JSON.stringify(tag)}, which is not a release tag.`,
      );
    }
    return { ok: true, value: { tag } };
  } catch (error) {
    return refuse((error as Error).message);
  }
}

/**
 * Verify the manifest with `gh attestation verify` (Issue #5677).
 *
 * Never throws and never fails: every fault becomes an unverified outcome
 * whose warning carries the cause verbatim.
 */
async function verifyManifest(
  deps: ReleaseCheckDeps,
  repo: string,
  tag: string,
  contents: string,
): Promise<ManifestProvenance> {
  const what = `gh attestation verify ${RELEASE_MANIFEST_ASSET}`;
  let outcome: Result<Result<string>>;
  try {
    outcome = await deps.withTempFile(contents, (path) =>
      gh(deps, [
        "attestation",
        "verify",
        path,
        "--repo",
        repo,
        "--signer-workflow",
        `${repo}/${RELEASE_WORKFLOW_PATH}`,
        "--source-ref",
        RELEASE_SOURCE_REF,
        "--deny-self-hosted-runners",
      ], what));
  } catch (error) {
    outcome = {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
  let reason: string | null = null;
  if (!outcome.ok) {
    reason = `could not stage ${RELEASE_MANIFEST_ASSET} for ` +
      `gh attestation verify: ${outcome.error.message}`;
  } else if (!outcome.value.ok) {
    reason = outcome.value.error.message;
  }
  if (reason === null) return { verified: true };
  return {
    verified: false,
    warning: `Release ${tag}'s ${RELEASE_MANIFEST_ASSET} has no verified ` +
      `build provenance, so its tool versions are used as published and a ` +
      `replaced asset would go unnoticed: ${reason}`,
  };
}

/**
 * The tool versions a release recorded in its `tool-versions.json` asset.
 *
 * A release minted before Issue #688 carries no asset. That is reported as a
 * `no-manifest` outcome naming the tag — deliberately distinguishable from a
 * failed `Result`, because "this release predates the manifest" and "GitHub
 * could not be reached" need different handling upstream.
 *
 * A manifest that is present but malformed or partial is a failed `Result`
 * naming the offending field: a half-read version set would let a host drift
 * on whichever tool it left out.
 *
 * A manifest whose `release` names a different release than `tag` (after
 * stripping an optional `v` prefix) is a failed `Result` naming both, checked
 * before provenance: build provenance binds the file to the release workflow,
 * not to a tag, so an attested manifest from another release would otherwise
 * verify (Issue #5699).
 *
 * A manifest that parses is then verified with `gh attestation verify`
 * (Issue #5677). A manifest that cannot be verified is still returned, with
 * `provenance.verified === false` and a warning — never a failed `Result`.
 *
 * @param tag - Release tag to read, e.g. `1.0.8`.
 * @param deps - Injected `gh` and repository resolution.
 */
export async function releaseToolVersions(
  tag: string,
  deps: ReleaseCheckDeps,
): Promise<Result<ReleaseManifestLookup>> {
  const release = tag.trim();
  if (!isReleaseTag(release)) {
    return refuse(
      `${JSON.stringify(tag)} is not a MAJOR.MINOR.PATCH release tag, so no ` +
        `${RELEASE_MANIFEST_ASSET} was looked up.`,
    );
  }

  const repo = await repository(deps);
  if (!repo.ok) return repo;

  const viewing = `gh release view ${release}`;
  const view = await gh(deps, [
    "release",
    "view",
    release,
    "--repo",
    repo.value,
    "--json",
    "assets",
  ], viewing);
  if (!view.ok) return view;

  const parsed = parseJson(view.value, viewing);
  if (!parsed.ok) return parsed;
  const assets = (parsed.value as { assets?: unknown } | null)?.assets;
  if (!Array.isArray(assets)) {
    return refuse(`${viewing} did not report the release's assets.`);
  }

  const carriesManifest = assets.some((asset) =>
    typeof asset === "object" && asset !== null &&
    (asset as Record<string, unknown>)["name"] === RELEASE_MANIFEST_ASSET
  );
  if (!carriesManifest) {
    return {
      ok: true,
      value: {
        kind: "no-manifest",
        tag: release,
        reason: `Release ${release} carries no ${RELEASE_MANIFEST_ASSET} ` +
          `asset — it was minted before releases recorded the tool versions ` +
          `they ship with.`,
      },
    };
  }

  const download = await gh(deps, [
    "release",
    "download",
    release,
    "--repo",
    repo.value,
    "--pattern",
    RELEASE_MANIFEST_ASSET,
    "--output",
    "-",
  ], `gh release download ${release} ${RELEASE_MANIFEST_ASSET}`);
  if (!download.ok) return download;

  const manifest = parseReleaseManifest(download.value);
  if (!manifest.ok) {
    return refuse(
      `Release ${release}: ${manifest.error.message}`,
    );
  }
  if (bareRelease(manifest.value.release) !== bareRelease(release)) {
    return refuse(
      `Release ${release}: ${RELEASE_MANIFEST_ASSET} describes release ` +
        `${manifest.value.release}, not ${release} — the asset belongs to ` +
        `another release, so its tool versions were not used.`,
    );
  }
  const provenance = await verifyManifest(
    deps,
    repo.value,
    release,
    download.value,
  );
  return {
    ok: true,
    value: {
      kind: "manifest",
      tag: release,
      tools: manifest.value.tools,
      provenance,
    },
  };
}

/**
 * The real deps. The newest release and the checkout's repository are the
 * host program's answers (`vibecoder release-check`, Issue #6369), which runs
 * `git` and `gh` through its process starter. The tool-version lookup's own
 * `gh` calls go through the `gh` chokepoint (Issue #1378), which owns the
 * write-repo allowlist, the audit journal and the timeout each call needs.
 *
 * @param repoDir - The worker checkout whose `origin` names the repository.
 * @param timeoutMs - Per-call timeout for `gh`; the shared default otherwise.
 * @param program - Which program answers, and what it sees.
 */
export function createDefaultReleaseCheckDeps(
  repoDir: string,
  timeoutMs: number = RELEASE_CHECK_TIMEOUT_MS,
  program: ReleaseProgramOptions = {},
): ReleaseCheckDeps {
  return {
    latestRelease: () => askLatestRelease(repoDir, program),
    resolveRepo: () => askRepository(repoDir, program),
    withTempFile: async (contents, use) => {
      let dir: string | undefined;
      try {
        dir = await Deno.makeTempDir({ prefix: "vibe-release-manifest-" });
        const path = `${dir}/${RELEASE_MANIFEST_ASSET}`;
        await Deno.writeTextFile(path, contents);
        return { ok: true, value: await use(path) };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error : new Error(String(error)),
        };
      } finally {
        if (dir !== undefined) {
          try {
            await Deno.remove(dir, { recursive: true });
          } catch (error) {
            console.warn(
              `Could not remove temporary directory ${dir}: ` +
                `${(error as Error).message}`,
            );
          }
        }
      }
    },
    runGh: async (args) => {
      try {
        const result = await spawnGh([...args], {
          signal: AbortSignal.timeout(timeoutMs),
        });
        return {
          ok: true,
          value: {
            success: result.success,
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: false,
          },
        };
      } catch (err) {
        if (
          err instanceof DOMException &&
          (err.name === "AbortError" || err.name === "TimeoutError")
        ) {
          return {
            ok: true,
            value: {
              success: false,
              code: GH_TIMEOUT_EXIT_CODE,
              stdout: "",
              stderr: `Timed out after ${timeoutMs}ms`,
              timedOut: true,
            },
          };
        }
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
  };
}
