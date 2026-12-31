/**
 * Prerequisite checks for VibeCoder setup.
 *
 * **The split follows the resolved run mode** (Issue #4149, setting #4146).
 * Container mode — the default — keeps the Issue #4117 split:
 *
 * - **Host-fatal** — what setup itself uses (`git`, an authenticated `gh`,
 *   `deno`), what the host installer needs to build the Rust program
 *   (Python 3.11+, rustup or the pinned Rust, and a C linker — Issue #6364),
 *   plus the container software the worker needs: a working container
 *   runtime and an image that is present or buildable. A gap here fails the
 *   run loudly (Issue #3234).
 * - **Container-owned, informational** — the coding-agent CLI, `jq` and
 *   coreutils `timeout` live in the image. They are still reported when
 *   present on the host, but their absence never fails setup.
 *
 * Native mode inverts exactly those two groups: the worker runs on the host, so
 * the coding-agent CLI, `jq` and `timeout` are host-fatal again, while the
 * container runtime and the worker image are reported informationally — a
 * native host with no runtime at all is correctly provisioned.
 *
 * Cross-platform tool detection uses `Deno.Command` directly — no need for
 * `which` vs `where.exe` since Deno handles PATH resolution everywhere.
 *
 * **The install layer sits on top, never inside** (Issues #4134-#4137). This
 * module only ever reports; `setup/prerequisite_install_plan.ts` knows how a
 * tool would be installed, and `setup/prerequisite_installer.ts` offers it on
 * an interactive run. Two consequences follow:
 *
 * - **Installing never reclassifies a result.** A tool is host-fatal or
 *   informational because of the run mode, not because of whether it can be
 *   installed. Installing an informational tool leaves it informational, and
 *   declining a host-fatal one leaves it fatal.
 * - **The re-probe decides.** {@link recheckPrerequisite} re-runs a single
 *   check after an install, so the aggregate reflects a fresh probe rather
 *   than an install's exit code (Issue #3234).
 *
 * Issue #923: Migrate setup scripts to Deno TypeScript.
 * Issue #993: Replace setup/prerequisites.sh with Deno module.
 * Issue #4117: Host-fatal vs container-owned split.
 * Issue #4135: Single-tool re-probe for the interactive installer.
 * Issue #4149: The split follows the resolved run mode.
 */

import {
  AGENT_PROVIDER_CONFIG_KEY,
  AGENT_PROVIDER_ENV,
  CLAUDE_PROVIDER_ID,
} from "../lib/agent_provider.ts";
import { resolveContainerImageReference } from "../lib/container_image_hash.ts";
import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";
import {
  type DeploymentImageSelection,
  readDeploymentImageSelection,
} from "../lib/container_image_selection.ts";
import { preflightContainerExtension } from "../lib/container_extension_preflight.ts";
import {
  type ContainerRuntimeDescriptor,
  type ContainerRuntimeProbe,
  detectContainerRuntime,
} from "../lib/container_runtime.ts";
import { DEFAULT_RUN_MODE, type RunMode } from "../lib/run_mode.ts";
import {
  createSetupRunCommand,
  type SetupCommandOptions,
  type SetupRunCommand,
} from "./setup_command_runner.ts";

/** Result of a single prerequisite check. */
export interface PrerequisiteResult {
  ok: boolean;
  tool: string;
  message: string;
  /** Installation hint for the user when the check fails. */
  hint?: string;
  /**
   * Reported for information only — the resolved run mode does not need this
   * tool on the host, so a failure here never fails setup (Issues #4117,
   * #4149).
   */
  informational?: boolean;
}

/** Aggregated result of all prerequisite checks. */
export interface AllPrerequisitesResult {
  ok: boolean;
  results: PrerequisiteResult[];
}

/** Result of git identity configuration. */
export interface GitIdentityResult {
  ok: boolean;
  message: string;
}

/** Options controlling which checks run. */
export interface PrerequisiteOptions {
  /** Skip all prerequisite checks. */
  skipPrereqCheck?: boolean;
  /** Skip authentication checks (gh auth, claude). */
  skipAuthCheck?: boolean;
  /** Override for Deno.build.os (testing). */
  os?: string;
  /** Command runner override (testing). */
  runCommand?: CommandRunner;
  /**
   * Every match for a program name on PATH, in PATH order (testing). Defaults
   * to a search of the `PATH` that {@link env} reads.
   */
  findOnPath?: (name: string) => Promise<string[]>;
  /** The file lookups the default {@link findOnPath} makes (testing). */
  pathFs?: PathFileSystem;
  /** Custom gh config directory (from .config.json gh_config_dir). */
  ghConfigDir?: string;
  /**
   * Repository root the container definition is resolved against.
   * Defaults to the checkout this module was loaded from.
   */
  repoRoot?: string;
  /** Container-runtime probe override (testing). */
  containerProbe?: ContainerRuntimeProbe;
  /**
   * Run mode the probe classifies for (Issue #4149). Defaults to
   * `container`, the only mode (Issue #4): setup asks `vibecoder run-mode`
   * once the host program is installed (Issue #6367), and tests override it
   * here.
   */
  runMode?: RunMode;
  /**
   * The coding-agent providers this host is configured to run (Issue #730).
   *
   * A provider's own tooling is only demanded of a host that runs it: the
   * `claude` CLI is host-fatal because setup mints the worker's OAuth token
   * with it, which is no reason at all to demand it of a Codex-only host.
   * Setup passes the set resolved by `setup/agent_providers.ts`; absent, the
   * default provider alone applies, so every existing caller is unchanged.
   */
  agentProviders?: readonly string[];
  /**
   * Environment lookup for the `VIBE_*` gates (Issue #962).
   *
   * `VIBE_SKIP_PREREQ_CHECK`, `VIBE_SKIP_AUTH_CHECK` and the run mode's own
   * `VIBE_RUN_MODE` are read through this rather than off the process, so a
   * test states the host environment it is probing instead of mutating the
   * one every parallel worker shares (Issue #880, plan in #944). Defaults to
   * the process environment, so every production caller is unchanged.
   */
  env?: EnvLookup;
}

/** Probe options with the run mode resolved — what the checks work from. */
interface ResolvedPrerequisiteOptions extends PrerequisiteOptions {
  runMode: RunMode;
  /** The lookup the gates were read through — never undefined once resolved. */
  env: EnvLookup;
}

interface CommandOutput {
  success: boolean;
  stdout: string;
  stderr: string;
}

/** Runs one probe; `options` changes the child's environment (Issue #6364). */
type CommandRunner = (
  cmd: string[],
  options?: SetupCommandOptions,
) => Promise<CommandOutput>;

/** Detect operating system. */
export function detectOs(override?: string): "darwin" | "linux" | "windows" {
  const os = override ?? Deno.build.os;
  if (os === "darwin") return "darwin";
  if (os === "windows") return "windows";
  return "linux";
}

/**
 * Check whether a command exists on PATH.
 *
 * Uses `Deno.Command` to run the tool with `--version` — this works
 * cross-platform without needing `which` (Unix) or `where.exe` (Windows)
 * since Deno handles PATH resolution internally.
 */
export async function commandExists(
  name: string,
  runCommand?: CommandRunner,
): Promise<boolean> {
  const runner = runCommand ?? defaultRunCommand;
  try {
    const result = await runner([name, "--version"]);
    return result.success;
  } catch {
    return false;
  }
}

/**
 * The probe's own runner (Issue #1259).
 *
 * Delegates to the shared setup runner so a `gh` or `git` probe goes through
 * its chokepoint; every other prerequisite (`jq`, `deno`, a package manager)
 * is spawned directly there, because no chokepoint owns it.
 */
const defaultRunCommand: SetupRunCommand = createSetupRunCommand();

/**
 * Resolve effective options by merging environment variables.
 *
 * Honours `VIBE_SKIP_PREREQ_CHECK` and `VIBE_SKIP_AUTH_CHECK` environment
 * variables — explicit option values take precedence over env vars. The run
 * mode resolves the same way: an explicit option wins, else `VIBE_RUN_MODE`,
 * else the `container` default (Issue #4146). An unrecognised `VIBE_RUN_MODE`
 * throws rather than being coerced to a mode the host did not ask for.
 */
function resolveOptions(
  opts: PrerequisiteOptions,
): ResolvedPrerequisiteOptions {
  const env = opts.env ?? processEnvLookup;
  return {
    ...opts,
    env,
    skipPrereqCheck: opts.skipPrereqCheck ??
      (env("VIBE_SKIP_PREREQ_CHECK") === "true"),
    skipAuthCheck: opts.skipAuthCheck ??
      (env("VIBE_SKIP_AUTH_CHECK") === "true"),
    runMode: opts.runMode ?? DEFAULT_RUN_MODE,
  };
}

/** Check that git is installed. */
export async function checkGit(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return {
      ok: true,
      tool: "git",
      message: "Skipped (VIBE_SKIP_PREREQ_CHECK)",
    };
  }
  const exists = await commandExists("git", resolved.runCommand);
  if (!exists) {
    const os = detectOs(resolved.os);
    const hint = os === "darwin"
      ? "Install with: xcode-select --install or brew install git"
      : "Install with: apt install git (Linux)";
    return { ok: false, tool: "git", message: "git is not installed", hint };
  }
  return { ok: true, tool: "git", message: "git is installed" };
}

/** Check that gh CLI is installed and authenticated. */
export async function checkGhAuth(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipAuthCheck || resolved.skipPrereqCheck) {
    return { ok: true, tool: "gh", message: "Skipped" };
  }
  const runner = resolved.runCommand ?? defaultRunCommand;
  const exists = await commandExists("gh", resolved.runCommand);
  if (!exists) {
    const os = detectOs(resolved.os);
    const hint = os === "darwin"
      ? "Install with: brew install gh"
      : "Install from: https://cli.github.com/";
    return { ok: false, tool: "gh", message: "gh CLI is not installed", hint };
  }
  // Check authentication — use custom GH_CONFIG_DIR if configured
  const authRunner = resolved.ghConfigDir
    ? createSetupRunCommand(resolved.ghConfigDir)
    : runner;
  const authResult = await authRunner(["gh", "auth", "status"]);
  if (!authResult.success) {
    const hint = resolved.ghConfigDir
      ? `Run: GH_CONFIG_DIR=${resolved.ghConfigDir} gh auth login`
      : "Run: gh auth login";
    return {
      ok: false,
      tool: "gh",
      message: "gh CLI is not authenticated",
      hint,
    };
  }
  // Try to get the username
  try {
    const userResult = await authRunner([
      "gh",
      "api",
      "user",
      "--jq",
      ".login",
    ]);
    if (userResult.success && userResult.stdout) {
      return {
        ok: true,
        tool: "gh",
        message: `gh CLI authenticated as: ${userResult.stdout}`,
      };
    }
  } catch {
    // Non-fatal — auth is still valid
  }
  return { ok: true, tool: "gh", message: "gh CLI is authenticated" };
}

/**
 * Report the providers a probe is classifying for.
 *
 * @param opts - Probe options, resolved or raw
 * @returns The configured provider ids — the default provider alone when the
 *   caller named none.
 */
export function probedAgentProviders(
  opts: PrerequisiteOptions = {},
): readonly string[] {
  const providers = opts.agentProviders;
  if (providers === undefined) return [CLAUDE_PROVIDER_ID];
  // An explicitly empty set is a caller fault, never a licence to fall back to
  // the default provider: probing a host for Claude's tooling because the
  // selection came through empty is the silent wrong answer (Issue #3234).
  if (providers.length === 0) {
    throw new Error(
      "The prerequisite probe was given an empty coding-agent provider set, " +
        "so it cannot tell which tooling this host needs. Pass the resolved " +
        "providers, or omit the option to probe for the default provider.",
    );
  }
  return providers;
}

/**
 * Check that the Claude CLI is installed — on a host that runs Claude.
 *
 * The host CLI mints and validates the worker's OAuth token
 * (`claude setup-token`, Issue #4161), so it stays host-fatal wherever Claude
 * is among the configured providers. A host that runs another vendor's agent
 * needs none of that, and demanding it there stopped setup before it wrote
 * `.config.json` at all (Issue #730).
 */
export async function checkClaudeCli(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipAuthCheck || resolved.skipPrereqCheck) {
    return { ok: true, tool: "claude", message: "Skipped" };
  }
  const providers = probedAgentProviders(resolved);
  if (!providers.includes(CLAUDE_PROVIDER_ID)) {
    return {
      ok: true,
      tool: "claude",
      informational: true,
      message: `claude CLI not required — this host is configured for ` +
        `${providers.join(", ")}`,
    };
  }
  const exists = await commandExists("claude", resolved.runCommand);
  if (!exists) {
    return {
      ok: false,
      tool: "claude",
      message: "claude CLI is not installed",
      hint: "Required on a host that runs Claude: setup mints and " +
        "validates the worker's OAuth token with `claude setup-token` " +
        "(Issue #4161). Install from: " +
        "https://docs.anthropic.com/en/docs/claude-code — or, if this host " +
        "runs another agent, select it and re-run: set " +
        `"${AGENT_PROVIDER_CONFIG_KEY}" in .config.json, or ` +
        `${AGENT_PROVIDER_ENV}=<provider> ./setup.sh on a host that has no ` +
        "configuration yet (Issue #730).",
    };
  }
  return { ok: true, tool: "claude", message: "claude CLI is installed" };
}

/** Check that Deno is installed. */
export async function checkDeno(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "deno", message: "Skipped" };
  }
  const exists = await commandExists("deno", resolved.runCommand);
  if (!exists) {
    const os = detectOs(resolved.os);
    const hint = os === "darwin"
      ? "Install with: brew install deno"
      : "Install from: https://deno.com/";
    return { ok: false, tool: "deno", message: "deno is not installed", hint };
  }
  return { ok: true, tool: "deno", message: "deno is installed" };
}

/** Check that jq is installed. */
export async function checkJq(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "jq", message: "Skipped" };
  }
  const exists = await commandExists("jq", resolved.runCommand);
  if (!exists) {
    const os = detectOs(resolved.os);
    const hint = os === "darwin"
      ? "Install with: brew install jq"
      : "Install with: apt install jq (Linux)";
    return { ok: false, tool: "jq", message: "jq is not installed", hint };
  }
  return { ok: true, tool: "jq", message: "jq is installed" };
}

/** Check that timeout (or gtimeout on macOS) is installed. */
export async function checkTimeout(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "timeout", message: "Skipped" };
  }
  const hasTimeout = await commandExists("timeout", resolved.runCommand);
  if (hasTimeout) {
    return { ok: true, tool: "timeout", message: "timeout is installed" };
  }
  const hasGtimeout = await commandExists("gtimeout", resolved.runCommand);
  if (hasGtimeout) {
    return {
      ok: true,
      tool: "timeout",
      message: "gtimeout is installed (macOS)",
    };
  }
  const os = detectOs(resolved.os);
  const hint = os === "darwin"
    ? "Install with: brew install coreutils"
    : "Install with: apt install coreutils (Linux)";
  return {
    ok: false,
    tool: "timeout",
    message: "timeout command is not installed",
    hint,
  };
}

// ── Host build prerequisites for the Rust program (Issue #6364) ─────────

/**
 * Interpreters the installer wrappers try, in their order: `ensure-vibecoder.sh`
 * on Linux and macOS, `ensure-vibecoder.ps1` on Windows (`py` takes `-3`).
 */
const PYTHON_CANDIDATES: Readonly<Record<"unix" | "windows", string[]>> = {
  unix: ["python3", "python3.14", "python3.13", "python3.12", "python3.11"],
  windows: ["py", "python", "python3"],
};

/** The two file lookups a PATH search makes (an injectable seam for tests). */
export interface PathFileSystem {
  stat(path: string): Promise<{ isFile: boolean }>;
  lstat(path: string): Promise<{ isFile: boolean; isSymlink: boolean }>;
}

/**
 * Whether `path` names a file a PATH search should offer. `Deno.stat` rejects
 * a Microsoft Store app execution alias (`py.exe`, `python.exe` or `pwsh.exe`
 * under WindowsApps: "os error 1920", denoland/deno#18598), which
 * `Get-Command` still lists, so a failed stat falls back to `lstat`.
 */
async function isPathFile(path: string, fs: PathFileSystem): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile;
  } catch {
    try {
      const entry = await fs.lstat(path);
      return entry.isFile || entry.isSymlink;
    } catch {
      return false;
    }
  }
}

/**
 * Every file called `name` (on Windows `name` with a `PATHEXT` extension) in the directories of
 * `PATH`, in order: the matches `type -aP` and `Get-Command -All` list. With
 * no `PATH` to read, the bare name is the one match, resolved by the runner
 * as every other probe's program is.
 */
export async function findFilesOnPath(
  name: string,
  os: "darwin" | "linux" | "windows",
  env: EnvLookup,
  fs: PathFileSystem = Deno,
): Promise<string[]> {
  const path = env("PATH") ?? (os === "windows" ? env("Path") : undefined);
  if (path === undefined) return [name];
  // Windows matches a name with each PATHEXT extension, as Get-Command does:
  // pyenv-win's Python, for one, is only `python.bat` (Issue #6364).
  const files = os === "windows"
    ? (env("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";")
      .filter((ext) => ext !== "").map((ext) => `${name}${ext.toLowerCase()}`)
    : [name];
  const found: string[] = [];
  for (const dir of path.split(os === "windows" ? ";" : ":")) {
    if (dir === "") continue;
    const separator = dir.includes("\\") ? "\\" : "/";
    for (const file of files) {
      const candidate = `${dir.replace(/[\\/]+$/, "")}${separator}${file}`;
      if (!found.includes(candidate) && await isPathFile(candidate, fs)) {
        found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * What `ensure-vibecoder.ps1` does to its environment before it looks for
 * Python: the Windows Python install manager's `py` may otherwise install a
 * runtime on demand, and the legacy launcher's dry run exits 0 having run
 * nothing. A probe must do neither (Issue #6364).
 */
const WINDOWS_PYTHON_PROBE: SetupCommandOptions = {
  env: { PYTHON_MANAGER_AUTOMATIC_INSTALL: "false" },
  removeEnv: [
    "PYLAUNCHER_ALLOW_INSTALL",
    "PYLAUNCHER_ALWAYS_INSTALL",
    "PYLAUNCHER_DRYRUN",
  ],
};

/**
 * Check for Python 3.11 or newer, which the host installer needs for its
 * standard-library TOML parser (Issue #6364). The probe is the wrappers' own:
 * the first interpreter that can `import tomllib` in isolated mode, asked on
 * Windows with the wrapper's install and dry-run controls.
 */
export async function checkPython(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "python", message: "Skipped" };
  }
  const os = detectOs(resolved.os);
  const runner = resolved.runCommand ?? defaultRunCommand;
  const find = resolved.findOnPath ??
    ((name: string) =>
      findFilesOnPath(name, os, resolved.env, resolved.pathFs ?? Deno));
  // Every match of each name, as the wrappers look: an old interpreter first
  // on PATH does not hide a newer one of the same name further on.
  for (const name of PYTHON_CANDIDATES[os === "windows" ? "windows" : "unix"]) {
    for (const interpreter of await find(name)) {
      try {
        const result = await runner(
          [
            interpreter,
            ...(name === "py" ? ["-3"] : []),
            "-I",
            "-B",
            "-c",
            "import tomllib",
          ],
          ...(os === "windows" ? [WINDOWS_PYTHON_PROBE] : []),
        );
        if (result.success) {
          return {
            ok: true,
            tool: "python",
            message: `Python 3.11 or newer is installed (${interpreter})`,
          };
        }
      } catch {
        // Not runnable; try the next one.
      }
    }
  }
  return {
    ok: false,
    tool: "python",
    message: "Python 3.11 or newer is not installed",
    hint: os === "darwin"
      ? "Install with: brew install python@3.13"
      : os === "windows"
      ? "Install with: winget install --exact --id Python.Python.3.13, then re-run setup from a new terminal so PATH includes it"
      : "Install Python 3.11 or newer from your distribution (apt install python3 on Debian 12+ or Ubuntu 24.04+)",
  };
}

/** The Rust version `container/tools.json` pins, or null when unreadable. */
async function pinnedRust(repoRoot: string): Promise<string | null> {
  try {
    const tools = JSON.parse(
      await Deno.readTextFile(`${repoRoot}/container/tools.json`),
    ) as { toolchains?: { id?: string; version?: string }[] };
    const pins = (tools.toolchains ?? []).filter((t) => t.id === "rust");
    return pins.length === 1 && typeof pins[0]!.version === "string"
      ? pins[0]!.version
      : null;
  } catch {
    return null;
  }
}

/**
 * rustup's default directory: `$CARGO_HOME/bin`, else `~/.cargo/bin`. The
 * installer wrappers append it to the PATH they search, after the caller's own
 * entries, so a host whose rustup is only there still builds (Issue #6364).
 */
function cargoBinDirectory(
  os: "darwin" | "linux" | "windows",
  env: EnvLookup,
): string | undefined {
  const separator = os === "windows" ? "\\" : "/";
  const cargoHome = env("CARGO_HOME");
  const home = os === "windows"
    ? env("USERPROFILE") ?? env("HOME")
    : env("HOME");
  const base = cargoHome
    ? cargoHome
    : home
    ? `${home.replace(/[\\/]+$/, "")}${separator}.cargo`
    : undefined;
  return base === undefined
    ? undefined
    : `${base.replace(/[\\/]+$/, "")}${separator}bin`;
}

/**
 * How to start a Rust tool, searched as the installer searches: the bare name
 * on PATH first, then rustup's default directory.
 */
function rustToolCandidates(
  name: "rustup" | "rustc",
  os: "darwin" | "linux" | "windows",
  env: EnvLookup,
): string[] {
  const bin = cargoBinDirectory(os, env);
  if (bin === undefined) return [name];
  const separator = os === "windows" ? "\\" : "/";
  return [name, `${bin}${separator}${name}${os === "windows" ? ".exe" : ""}`];
}

/** The first of {@link rustToolCandidates} that runs, with its output. */
async function findRustTool(
  name: "rustup" | "rustc",
  args: string[],
  os: "darwin" | "linux" | "windows",
  env: EnvLookup,
  runner: CommandRunner,
): Promise<{ command: string; stdout: string } | undefined> {
  for (const command of rustToolCandidates(name, os, env)) {
    try {
      const result = await runner([command, ...args]);
      if (result.success) return { command, stdout: result.stdout };
    } catch {
      // Not there; try the next place.
    }
  }
  return undefined;
}

/**
 * Check for a way to build with the pinned Rust (Issue #6364): rustup, which
 * the host installer uses to fetch the pin (Issue #6363), or a `rustc` that
 * already is the pin in `container/tools.json`. Both are looked for where the
 * installer looks: PATH, then rustup's default directory.
 */
export async function checkRust(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "rust", message: "Skipped" };
  }
  const os = detectOs(resolved.os);
  const runner = resolved.runCommand ?? defaultRunCommand;
  const rustup = await findRustTool(
    "rustup",
    ["--version"],
    os,
    resolved.env,
    runner,
  );
  if (rustup !== undefined) {
    return {
      ok: true,
      tool: "rust",
      message: rustup.command === "rustup"
        ? "rustup is installed (it provides the pinned Rust)"
        : `rustup is installed at ${rustup.command} (it provides the pinned Rust)`,
    };
  }
  const pin = await pinnedRust(resolved.repoRoot ?? defaultRepoRoot());
  const rustc = await findRustTool(
    "rustc",
    ["--version"],
    os,
    resolved.env,
    runner,
  );
  const selected = rustc?.stdout.trim().split(/\s+/)[1] ?? "";
  if (pin !== null && selected === pin) {
    return { ok: true, tool: "rust", message: `Rust ${pin} is installed` };
  }
  const want = pin === null ? "the pinned Rust" : `Rust ${pin}`;
  return {
    ok: false,
    tool: "rust",
    message: selected
      ? `rustc ${selected} is not ${want}, and rustup is not installed`
      : `neither rustup nor ${want} is installed`,
    hint: os === "windows"
      ? "Install with: winget install --exact --id Rustlang.Rustup, then re-run setup from a new terminal so PATH includes it"
      : os === "darwin"
      ? "Install rustup from https://rustup.rs (Homebrew's rustup is keg-only, so it is not on PATH)"
      : "Install with: apt install rustup (Debian 13+, Ubuntu 24.04+), or from https://rustup.rs",
  };
}

/**
 * The host triple Rust builds for on Windows, chosen as the installer chooses
 * its Rust (`select_rust` in `infra/host/ensure_vibecoder.py`): a `rustc` that
 * already is the pin builds with its own host; otherwise rustup installs the
 * pin for its default host. With neither answer, the installed rustc's host,
 * else MSVC, which the rustup setup installs (`Rustlang.Rustup`) defaults to.
 */
async function windowsRustHost(
  pin: string | null,
  env: EnvLookup,
  runner: CommandRunner,
): Promise<string> {
  const rustc = await findRustTool("rustc", ["-vV"], "windows", env, runner);
  const rustcHost = rustc?.stdout.match(/^host:\s*(\S+)/m)?.[1];
  const release = rustc?.stdout.match(/^release:\s*(\S+)/m)?.[1];
  if (rustcHost && pin !== null && release === pin) return rustcHost;
  const rustup = await findRustTool("rustup", ["show"], "windows", env, runner);
  const fromRustup = rustup?.stdout.match(/^Default host:\s*(\S+)/m)?.[1];
  return fromRustup ?? rustcHost ?? "x86_64-pc-windows-msvc";
}

/**
 * Whether Visual Studio's C++ build tools are installed: `vswhere`, which
 * ships with the Visual Studio installer, names an installation with the MSVC
 * tools. rustc finds the MSVC linker this way, not through PATH.
 */
async function hasMsvcBuildTools(
  runner: CommandRunner,
  env: EnvLookup,
): Promise<boolean> {
  const programFiles = env("ProgramFiles(x86)") ?? "C:\\Program Files (x86)";
  try {
    const result = await runner([
      `${programFiles}\\Microsoft Visual Studio\\Installer\\vswhere.exe`,
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ]);
    return result.success && result.stdout.trim() !== "";
  } catch {
    return false;
  }
}

/**
 * Check for a C linker, which building the Rust program needs (Issue #6364).
 * On Windows the linker follows the Rust host: an MSVC host links with the
 * Visual Studio C++ tools whatever else is on PATH, and only a GNU host uses
 * `gcc` or `clang`.
 */
export async function checkCLinker(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, tool: "c linker", message: "Skipped" };
  }
  const os = detectOs(resolved.os);
  const runner = resolved.runCommand ?? defaultRunCommand;
  if (os === "windows") {
    const host = await windowsRustHost(
      await pinnedRust(resolved.repoRoot ?? defaultRepoRoot()),
      resolved.env,
      runner,
    );
    if (!/-gnu(llvm)?$/.test(host)) {
      if (await hasMsvcBuildTools(runner, resolved.env)) {
        return {
          ok: true,
          tool: "c linker",
          message: "the Visual Studio C++ build tools are installed",
        };
      }
      return {
        ok: false,
        tool: "c linker",
        message:
          `the Visual Studio C++ build tools are not installed (Rust builds for ${host}, which links with MSVC)`,
        hint:
          'Install the Visual Studio Build Tools with the "Desktop development with C++" workload',
      };
    }
  }
  for (
    const linker of os === "windows" ? ["gcc", "clang"] : ["cc", "gcc", "clang"]
  ) {
    if (await commandExists(linker, resolved.runCommand)) {
      return {
        ok: true,
        tool: "c linker",
        message: `a C linker is installed (${linker})`,
      };
    }
  }
  return {
    ok: false,
    tool: "c linker",
    message: "no C linker is installed",
    hint: os === "darwin"
      ? "Install with: xcode-select --install"
      : os === "windows"
      ? "Install a MinGW-w64 gcc for the GNU Rust host (or switch rustup to its MSVC host and install the Visual Studio Build Tools)"
      : "Install with: apt install gcc (or your distribution's C compiler)",
  };
}

// ── Container software the worker needs (Issue #4117) ───────────────────

/** The checkout this module was loaded from — the default container root. */
function defaultRepoRoot(): string {
  return new URL("../../../", import.meta.url).pathname;
}

/**
 * Check the container software a container-only host needs.
 *
 * Two host-fatal results: the container runtime must be installed *and*
 * answering its probe, and the worker image must be present locally or
 * buildable from the committed container definition. Nothing here falls back
 * to running the worker on the host — that mode no longer exists.
 *
 * @param opts - Skip flags, platform, probe and command-runner overrides
 * @returns One result for the runtime and one for the worker image
 */
/**
 * Probe the container runtime, keeping the descriptor when one was selected.
 *
 * The single source of truth for the `container runtime` result: the full
 * container check needs the descriptor to inspect the image, while
 * {@link checkContainerRuntime} needs only the result.
 */
async function probeContainerRuntime(
  resolved: PrerequisiteOptions,
): Promise<
  { result: PrerequisiteResult; descriptor?: ContainerRuntimeDescriptor }
> {
  try {
    const descriptor = await detectContainerRuntime({
      platform: resolved.os ?? Deno.build.os,
      probe: resolved.containerProbe,
    });
    return {
      descriptor,
      result: {
        ok: true,
        tool: "container runtime",
        message:
          `${descriptor.displayName} is installed and answering (${descriptor.executable})`,
      },
    };
  } catch (error) {
    const [summary, ...rest] = (error as Error).message.split("\n");
    return {
      result: {
        ok: false,
        tool: "container runtime",
        message: summary ?? "No supported container runtime is available",
        hint: rest.join("\n").trim(),
      },
    };
  }
}

/**
 * Check the container runtime on its own (Issue #4137).
 *
 * The interactive installer re-runs exactly this after installing or starting
 * a runtime, so the fresh probe — never the install's exit code — decides
 * whether the check passes in the same setup run.
 *
 * @param opts - The same probe options the original run used
 * @returns The container-runtime result
 */
export async function checkContainerRuntime(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return {
      ok: true,
      tool: "container runtime",
      message: "Skipped (VIBE_SKIP_PREREQ_CHECK)",
    };
  }
  return (await probeContainerRuntime(resolved)).result;
}

export async function checkContainerPrerequisites(
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult[]> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return [{
      ok: true,
      tool: "container",
      message: "Skipped (VIBE_SKIP_PREREQ_CHECK)",
    }];
  }

  const { result: runtimeResult, descriptor } = await probeContainerRuntime(
    resolved,
  );
  if (!descriptor) return [runtimeResult];

  const repoRoot = resolved.repoRoot ?? defaultRepoRoot();
  /** The image result for a deployment whose tag cannot be resolved at all. */
  const notBuildable = (error: unknown): PrerequisiteResult => ({
    ok: false,
    tool: "worker image",
    message: `The worker image is not buildable: ${(error as Error).message}`,
    hint:
      `Restore the container definition under ${
        repoRoot.replace(/[/\\]+$/, "")
      }/container/ (Containerfile, entrypoint.sh, tools.json, providers) — ` +
      `the worker runs only inside the image it builds from them.`,
  });

  // The deployment's own selections, exactly as the launcher reads them:
  // without them this check names a tag no host that selects tools or
  // providers ever builds, and reports a built image as missing (#743).
  let selection: DeploymentImageSelection;
  try {
    selection = await readDeploymentImageSelection({
      repoRoot,
      env: resolved.env,
    });
  } catch (error) {
    return [runtimeResult, notBuildable(error)];
  }

  // A configured extension is reported where the operator already looks
  // (Issue #982). It is checked *before* the tag is resolved because the tag
  // covers the extension directory's contents: an absent directory would
  // otherwise surface as an unbuildable image, pointing at the committed
  // container definition rather than at the extension the operator has yet to
  // sync.
  const extension = selection.containerExtension;
  if (extension) {
    try {
      await preflightContainerExtension(extension);
    } catch (error) {
      return [runtimeResult, {
        ok: false,
        tool: "container extension",
        message: (error as Error).message,
        hint:
          `container_extension names ${extension.path}; sync this deployment's ` +
          `private extension into it. The image tag covers the directory's ` +
          `contents, so no worker image can be named until it is there.`,
      }];
    }
  }

  let image: string;
  try {
    image = await resolveContainerImageReference(repoRoot, selection.options);
  } catch (error) {
    return [runtimeResult, notBuildable(error)];
  }

  const runner = resolved.runCommand ?? defaultRunCommand;
  let present = false;
  try {
    const inspect = await runner([
      descriptor.executable,
      ...descriptor.dialect.imageInspectArgs,
      image,
    ]);
    present = inspect.success;
  } catch {
    // An inspect that cannot run leaves the image "not built yet" — the
    // launcher builds it on first run, so this is not a host gap.
    present = false;
  }

  return [
    runtimeResult,
    // The extension line names the tag the layered build produces, which is
    // the tag the image line below reports on: a deployment that configures an
    // extension never sees a tag no host of theirs builds (Issue #982).
    ...(extension
      ? [{
        ok: true,
        tool: "container extension",
        message:
          `container_extension ${extension.path} is readable — the layered ` +
          `image is ${image}`,
      }]
      : []),
    {
      ok: true,
      tool: "worker image",
      message: present
        ? `Worker image ${image} is built`
        : `Worker image ${image} is not built yet — the launcher builds it on ` +
          `first run`,
    },
  ];
}

/**
 * Mark a container-owned tool's result as informational.
 *
 * The image owns these tools, so a container host that lacks them is correctly
 * provisioned, not broken — the result is reported and never fatal.
 */
function asContainerOwned(result: PrerequisiteResult): PrerequisiteResult {
  if (result.ok) return { ...result, informational: true };
  return {
    ...result,
    informational: true,
    message: `${result.message} on the host — the container image provides it`,
    hint: "No action needed: container-only is the supported run mode.",
  };
}

/**
 * Tools the container image owns — informational in container mode.
 *
 * `claude` is deliberately NOT here (Issue #4161): the image carries its own
 * copy for the worker, but setup needs the host CLI to mint the worker's
 * OAuth token (`claude setup-token`) and to validate it. A container-mode
 * host that runs Claude cannot finish setup without it, so the check stays
 * fatal and the auto-install driver offers the Homebrew cask. A host that
 * runs another vendor's agent never reaches that check at all — it is gated
 * on the configured providers (Issue #730), not listed here, because a
 * provider's own tooling is not "container-owned" for the host that runs it.
 */
const CONTAINER_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "jq",
  "timeout",
]);

/**
 * Apply the mode's classification to one raw result.
 *
 * The single place the classification lives, so no caller can classify a tool
 * one way in the aggregate and another way after an install (Issue #4149).
 * Container is the only mode (Issue #4): the image-owned tools are
 * informational, everything else is host-fatal.
 *
 * @param result - A raw check result, before any classification
 * @param _runMode - The resolved run mode (container)
 * @returns The result, wrapped as informational when the image provides it
 */
function classifyForMode(
  result: PrerequisiteResult,
  _runMode: RunMode,
): PrerequisiteResult {
  return CONTAINER_OWNED_TOOLS.has(result.tool)
    ? asContainerOwned(result)
    : result;
}

/**
 * Report whether one result can fail setup.
 *
 * Belt and braces over the `informational` flag: the classification follows the
 * mode, so a result assembled without the flag still cannot fail on a tool
 * the image provides.
 *
 * @param result - The result to classify
 * @param _runMode - The resolved run mode (container)
 * @returns True when a failure of this result must fail setup
 */
export function isFatalInMode(
  result: PrerequisiteResult,
  _runMode: RunMode,
): boolean {
  if (result.informational) return false;
  return !CONTAINER_OWNED_TOOLS.has(result.tool);
}

/** The single-tool checks {@link recheckPrerequisite} can re-run. */
const SINGLE_TOOL_CHECKS: Readonly<
  Record<string, (opts: PrerequisiteOptions) => Promise<PrerequisiteResult>>
> = {
  git: checkGit,
  gh: checkGhAuth,
  deno: checkDeno,
  claude: checkClaudeCli,
  jq: checkJq,
  timeout: checkTimeout,
  python: checkPython,
  rust: checkRust,
  "c linker": checkCLinker,
  "container runtime": checkContainerRuntime,
};

/**
 * Re-run the probe for a single tool (Issue #4135).
 *
 * The interactive installer calls this after an install so the fresh probe —
 * never "the command exited zero" — decides whether the prerequisite is now
 * satisfied (Issue #3234). The result keeps the classification the resolved
 * mode gives it, exactly as {@link checkAllPrerequisites} reports it.
 *
 * @param tool - Tool name as the probe reports it (`jq`, `gh`, …)
 * @param opts - The same probe options the original run used
 * @returns The fresh result, or `null` when the tool has no single-tool check
 */
export async function recheckPrerequisite(
  tool: string,
  opts: PrerequisiteOptions = {},
): Promise<PrerequisiteResult | null> {
  const check = SINGLE_TOOL_CHECKS[tool.trim().toLowerCase()];
  if (!check) return null;
  const resolved = resolveOptions(opts);
  return classifyForMode(await check(resolved), resolved.runMode);
}

/**
 * Aggregate prerequisite results into a single pass/fail.
 *
 * Only the results the resolved mode needs on the host decide the outcome;
 * everything else is informational and never fails the run (Issues #4117,
 * #4149).
 *
 * @param results - Every prerequisite result from one probe
 * @param runMode - The resolved run mode; defaults to `container`, the only one
 * @returns True when every result fatal in this mode passed
 */
export function aggregatePrerequisiteOk(
  results: readonly PrerequisiteResult[],
  runMode: RunMode = DEFAULT_RUN_MODE,
): boolean {
  return results.filter((r) => isFatalInMode(r, runMode)).every((r) => r.ok);
}

/**
 * Configure git identity (user.name and user.email) from GitHub CLI.
 *
 * Reads the authenticated user's profile via `gh api user` and configures
 * git globally if user.name or user.email are not already set.
 *
 * When the GitHub profile has no public email, falls back to the
 * `<login>@users.noreply.github.com` address.
 */
export async function configureGitIdentity(
  opts: PrerequisiteOptions = {},
): Promise<GitIdentityResult> {
  const resolved = resolveOptions(opts);
  if (resolved.skipPrereqCheck) {
    return { ok: true, message: "Skipped (VIBE_SKIP_PREREQ_CHECK)" };
  }

  const runner = resolved.runCommand ?? defaultRunCommand;

  // Check if git identity is already configured
  const nameResult = await runner([
    "git",
    "config",
    "--global",
    "--get",
    "user.name",
  ]);
  const emailResult = await runner([
    "git",
    "config",
    "--global",
    "--get",
    "user.email",
  ]);

  if (
    nameResult.success && nameResult.stdout && emailResult.success &&
    emailResult.stdout
  ) {
    return {
      ok: true,
      message:
        `Git identity already configured: ${nameResult.stdout} <${emailResult.stdout}>`,
    };
  }

  // Fetch user info from GitHub
  const ghResult = await runner(["gh", "api", "user"]);
  if (!ghResult.success) {
    return {
      ok: false,
      message: "Failed to fetch GitHub user info — ensure gh is authenticated",
    };
  }

  let userInfo: { login?: string; name?: string; email?: string };
  try {
    userInfo = JSON.parse(ghResult.stdout);
  } catch {
    return { ok: false, message: "Failed to parse GitHub user info response" };
  }

  const login = userInfo.login ?? "";
  const userName = userInfo.name || login;
  const userEmail = userInfo.email || `${login}@users.noreply.github.com`;

  // Set git user.name if not already set
  if (!nameResult.success || !nameResult.stdout) {
    const setNameResult = await runner([
      "git",
      "config",
      "--global",
      "user.name",
      userName,
    ]);
    if (!setNameResult.success) {
      return { ok: false, message: "Failed to set git user.name" };
    }
  }

  // Set git user.email if not already set
  if (!emailResult.success || !emailResult.stdout) {
    const setEmailResult = await runner([
      "git",
      "config",
      "--global",
      "user.email",
      userEmail,
    ]);
    if (!setEmailResult.success) {
      return { ok: false, message: "Failed to set git user.email" };
    }
  }

  return {
    ok: true,
    message: `Git identity configured: ${userName} <${userEmail}>`,
  };
}

/**
 * Probe the container software the resolved mode cares about.
 *
 * Container mode needs a working runtime *and* a present-or-buildable image,
 * so both are probed and both are host-fatal. Containment is mandatory
 * (Issue #4): there is no other mode.
 */
async function checkContainerSoftware(
  resolved: ResolvedPrerequisiteOptions,
): Promise<PrerequisiteResult[]> {
  return await checkContainerPrerequisites(resolved);
}

/**
 * Run all prerequisite checks for the resolved run mode.
 *
 * Setup's own tools (`git`, an authenticated `gh`, `deno`) are host-fatal;
 * container mode makes the container runtime and worker image fatal and `jq`
 * and `timeout` informational (Issue #4117) — the image provides them.
 */
export async function checkAllPrerequisites(
  opts: PrerequisiteOptions = {},
): Promise<AllPrerequisitesResult> {
  const resolved = resolveOptions(opts);

  if (resolved.skipPrereqCheck) {
    return {
      ok: true,
      results: [{
        ok: true,
        tool: "all",
        message: "Skipped prerequisite checks",
      }],
    };
  }

  const [setupTools, containerResults, agentTools] = await Promise.all([
    Promise.all([
      checkGit(resolved),
      checkGhAuth(resolved),
      checkDeno(resolved),
      // What the host installer needs to build the Rust program (Issue #6364).
      checkPython(resolved),
      checkRust(resolved),
      checkCLinker(resolved),
    ]),
    checkContainerSoftware(resolved),
    Promise.all([
      checkClaudeCli(resolved),
      checkJq(resolved),
      checkTimeout(resolved),
    ]),
  ]);

  const results = [...setupTools, ...containerResults, ...agentTools]
    .map((result) => classifyForMode(result, resolved.runMode));
  return { ok: aggregatePrerequisiteOk(results, resolved.runMode), results };
}
