/**
 * Playwright MCP and screenshot support setup for VibeCoder.
 *
 * Sets up Playwright MCP server for capturing screenshots of UI changes.
 * Requires Deno 2+ for npm: specifier support.
 *
 * Issue #923: Migrate setup scripts to Deno TypeScript.
 * Issue #2308: Pin @playwright/mcp version and scope Deno permissions
 *   so a hijacked publish cannot read worker secrets or load native code.
 * Issue #2799: Gate the pinned `npm:` specifiers with an explicit registry
 *   `time`-based age check at setup time. These versions live in `.ts`
 *   string literals, so neither Deno's native `minimumDependencyAge`
 *   quarantine (declared imports only) nor Renovate (its `deno` manager is
 *   disabled and its `npm` manager parses `package.json`, not `.ts` literals)
 *   covers them — the age gate below is the only automated quarantine.
 * Issue #4069: The container image bakes Playwright's Chromium, so the
 *   browser resolves from the image and nothing downloads one at container
 *   start or mid-run. Browser profile/state goes to a disposable location,
 *   never to the mounted host checkout.
 */

import { fileURLToPath } from "node:url";
import {
  isSharedTmpPath,
  sharedTmpStateDir,
} from "../lib/private_cache_dir.ts";
import { runGitArgv } from "../lib/git_timeout.ts";
import {
  PLAYWRIGHT_INSTALLER_VERSION,
  PLAYWRIGHT_MCP_VERSION,
} from "./playwright_bundle.ts";
import {
  DEFAULT_NPM_QUARANTINE_HOURS,
  defaultNpmAgeDeps,
  type NpmAgeFetchDeps,
  type NpmQuarantineReport,
  type QuarantinedPackage,
  verifyNpmPackagesQuarantine,
} from "../lib/npm_package_age.ts";

/**
 * Pinned version of @playwright/mcp.
 *
 * Issue #2308: do NOT use `@latest`. Bumping the shared bundle pin is the deliberate,
 * reviewable knob — matching the SHA-pinning discipline already applied to
 * GitHub Actions.
 *
 * Issue #2799: this specifier is gated by the explicit npm-registry age check
 * in {@link verifyScreenshotNpmQuarantine}, NOT by Renovate — Renovate never
 * sees a version embedded in a `.ts` string literal.
 */
export { PLAYWRIGHT_MCP_VERSION } from "./playwright_bundle.ts";

/**
 * Environment variables the Playwright MCP process must NOT be able to read.
 *
 * Issue #2308: the worker exposes high-value secrets through the environment
 * (ImgBB API key, GitHub App credentials, SSH command, Anthropic API key).
 * Deno's `--deny-env=<list>` takes precedence over `--allow-env`, so even a
 * compromised release cannot read these via `Deno.env.get()`.
 *
 * Issue #1288: that qualifier — "via `Deno.env.get()`" — was the whole hole.
 * `--deny-env` is a permission check *inside* the Deno runtime; it does not
 * remove the value from the process environment, and `--allow-run` on the
 * next line lets the server spawn a child that inherits it verbatim
 * (`printenv GH_TOKEN` walks straight past the deny list). So every name here
 * is also **blanked in the server's own environment** by
 * {@link generateMcpConfig}, which is what a child actually inherits. The
 * flag stays as defence in depth for the in-process read.
 */
export const PLAYWRIGHT_MCP_DENIED_ENV: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GIT_SSH_COMMAND",
  "VIBE_IMGBB_API_KEY",
];

/**
 * Hosts serving cloud instance-metadata (IMDS) endpoints.
 *
 * Issue #1292: the generated config carries neither `--allowed-origins` nor
 * `--blocked-origins`, and `@playwright/mcp` defaults to allowing every
 * origin. The navigation target is attacker-influenced — issue and PR text
 * drives the agent — so a prompt injection could `browser_navigate` to
 * `http://169.254.169.254/latest/meta-data/`, screenshot the instance
 * credentials into `docs/evidence/`, and have the worker publish that image
 * on a public PR. Blocking these hosts closes the carrier.
 *
 * A blocklist, not an allowlist: loopback is navigable by design (the prompts
 * tell the agent to serve local pages on `127.0.0.1`) and so is any
 * documentation host a UI task legitimately needs.
 */
export const PLAYWRIGHT_MCP_BLOCKED_HOSTS: readonly string[] = [
  "169.254.169.254", // AWS / Azure / GCP / OpenStack / DigitalOcean IMDS
  "169.254.170.2", // AWS ECS task metadata
  "[fd00:ec2::254]", // AWS IMDS over IPv6
  "metadata.google.internal", // GCP
  "metadata.goog", // GCP alias
  "100.100.100.100", // Alibaba Cloud
];

/**
 * Build the `--blocked-origins` value: a semicolon-separated origin list.
 *
 * `@playwright/mcp` matches each entry as a glob — a bare host becomes
 * `*://host/**` (any scheme, default port only), and `http://host:*` becomes
 * `http://host:*` + path (any port). Neither form covers the other, so every
 * host is emitted in all three.
 *
 * Note the package's own caveat: origin filtering is defence in depth, not a
 * security boundary, and it does not follow redirects.
 *
 * @param hosts - Hosts to block (default: {@link PLAYWRIGHT_MCP_BLOCKED_HOSTS}).
 * @returns The semicolon-separated origin list.
 * @throws Error when a host contains the `;` separator — that would split one
 *   entry into two origins that match nothing, leaving a list that looks
 *   complete and blocks nothing.
 */
export function blockedOriginsValue(
  hosts: readonly string[] = PLAYWRIGHT_MCP_BLOCKED_HOSTS,
): string {
  const unexpressible = hosts.find((host) => host.includes(";"));
  if (unexpressible !== undefined) {
    throw new Error(
      `Cannot block "${unexpressible}": a semicolon in the host splits the ` +
        `origin list, which would silently disable the guard.`,
    );
  }
  return hosts
    .flatMap((host) => [host, `http://${host}:*`, `https://${host}:*`])
    .join(";");
}

/**
 * Hosts the Playwright MCP **server process** must never open a socket to.
 *
 * Issue #1386 scoped the server's `--allow-net` to a loopback host allowlist.
 * That grant is no longer expressible: `@playwright/mcp` binds a browser
 * server on a **unix domain socket** whose name carries a random guid
 * (`makeSocketPath` in `playwright-core` →
 * `$TMPDIR/pw-<user-hash>/browser/browser@<guid>.sock`), and Deno scopes a
 * unix socket by its exact absolute path only — there is no directory or
 * glob form, and the guid is fresh per browser. A host-scoped allowlist
 * therefore failed every `browser_navigate` in the container with
 * `NotCapable: … Requires net access to "unix:/tmp/pw-…/browser@….sock"`.
 *
 * What is still expressible is the deny side, and Deno's deny list beats its
 * allow list: the server process gets `--allow-net`, and `--deny-net` takes
 * the cloud metadata endpoints back off it — the highest-value target for a
 * compromised server or a prompt-injected session, and the same list
 * `--blocked-origins` uses ({@link PLAYWRIGHT_MCP_BLOCKED_HOSTS}).
 *
 * Residual risk, stated plainly: this is weaker than the allowlist it
 * replaces — the server process can reach any host that is not named here.
 * The boundaries that remain are the container's egress boundary, the
 * `--blocked-origins` guard on what the browser may request, and the denied
 * credential paths and environment variables that keep a compromised server
 * from having anything worth exfiltrating.
 */
export function deniedNetValue(
  hosts: readonly string[] = PLAYWRIGHT_MCP_BLOCKED_HOSTS,
): string {
  if (hosts.length === 0) {
    throw new Error(
      "Cannot build --deny-net: the blocked-host list is empty. Dropping " +
        "the flag would leave the MCP server process able to reach the " +
        "cloud metadata endpoints.",
    );
  }
  const unexpressible = hosts.find((host) => /[,\s]/.test(host));
  if (unexpressible !== undefined) {
    throw new Error(
      `Cannot deny "${unexpressible}": a comma or whitespace in the host ` +
        `breaks Deno's permission list, which would silently disable the ` +
        `guard. Name one host (or host:port) per entry.`,
    );
  }
  return hosts.join(",");
}

/**
 * Where the container image bakes Playwright's browsers (Issue #4069).
 *
 * `container/Containerfile` installs Chromium here at build time and sets
 * `PLAYWRIGHT_BROWSERS_PATH` to the same path, so the MCP server resolves the
 * in-image browser and never downloads one. The value is restated in
 * `container/tools.json`; `container_manifest_test.ts` fails the gate when the
 * two drift apart.
 */
export const CONTAINER_BROWSERS_PATH = "/opt/playwright-browsers";

/**
 * Disposable directory the browser writes its profile/state to.
 *
 * Deliberately outside the mounted checkout: inside the container `/tmp` is a
 * `tmpfs` the launcher mounts (see `container_launch.ts`), so the profile dies
 * with the container instead of leaking browser state into the repository or
 * onto the host.
 */
export const BROWSER_PROFILE_DIR_NAME = "vibe-playwright-profile";
/** Directory name for the MCP server's scratch output (snapshots, unnamed screenshots). */
export const BROWSER_OUTPUT_DIR_NAME = "vibe-playwright-output";

/** Where the Playwright MCP browser runs from, and what it writes. */
export interface BrowserEnvironment {
  /** Baked browsers directory, or undefined when the image has none. */
  browsersPath?: string;
  /** Disposable directory the browser writes its profile/state to. */
  profileDir: string;
  /** True when the browser came from the image — nothing to download. */
  baked: boolean;
}

/** Injectable seams so the resolver is testable off a real container. */
export interface BrowserEnvironmentDeps {
  /** Environment reader (default: `Deno.env.get`). */
  getEnv?: (name: string) => string | undefined;
  /** Directory-existence probe (default: `Deno.statSync`). */
  dirExists?: (path: string) => boolean;
  /** Host platform (default: `Deno.build.os`). */
  os?: typeof Deno.build.os;
}

function defaultGetEnv(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    // No --allow-env: treat as unset rather than aborting setup.
    return undefined;
  }
}

function defaultDirExists(path: string): boolean {
  try {
    return Deno.statSync(path).isDirectory;
  } catch {
    return false;
  }
}

/**
 * Disposable profile location for the host platform.
 *
 * Issue #1242: on POSIX the name carries a per-account suffix. The fixed
 * `/tmp/vibe-playwright-profile` was the same path for every account on the
 * host, so any local user could create it first and own the profile the
 * browser then runs from.
 */
function defaultProfileDir(
  os: typeof Deno.build.os,
  getEnv: (name: string) => string | undefined,
): string {
  if (os === "windows") {
    const temp = getEnv("TEMP") ?? getEnv("TMP") ?? "C:\\Windows\\Temp";
    return `${temp.replace(/[\\/]+$/, "")}\\${BROWSER_PROFILE_DIR_NAME}`;
  }
  return sharedTmpStateDir(BROWSER_PROFILE_DIR_NAME, getEnv);
}

/**
 * Resolve where the Playwright browser comes from and where it may write.
 *
 * A browsers directory that exists is a baked one: inside the container image
 * `PLAYWRIGHT_BROWSERS_PATH` points at {@link CONTAINER_BROWSERS_PATH} and
 * Chromium is already there, so setup installs nothing. On a host with no
 * baked browser the caller still gets a disposable profile directory.
 *
 * @param deps - Injectable environment/filesystem seams (testing).
 * @returns The resolved browser environment.
 */
export function resolveBrowserEnvironment(
  deps: BrowserEnvironmentDeps = {},
): BrowserEnvironment {
  const getEnv = deps.getEnv ?? defaultGetEnv;
  const dirExists = deps.dirExists ?? defaultDirExists;
  const os = deps.os ?? Deno.build.os;

  const declared = getEnv("PLAYWRIGHT_BROWSERS_PATH")?.trim();
  const candidate = declared && declared !== ""
    ? declared
    : CONTAINER_BROWSERS_PATH;
  const baked = dirExists(candidate);

  const override = getEnv("VIBE_BROWSER_PROFILE_DIR")?.trim();
  if (override && !isAbsolutePath(override, os)) {
    // Issue #1293: a relative value resolves against the MCP server's working
    // directory — the clone — so both the profile and the per-navigation
    // accessibility snapshots would land in the tree and in the next commit.
    throw new Error(
      `VIBE_BROWSER_PROFILE_DIR="${override}" is not an absolute path. A ` +
        `relative value resolves against the clone, so browser state would ` +
        `be written into the repository. Point it at a disposable absolute ` +
        `location such as ${defaultProfileDir(os, getEnv)}.`,
    );
  }
  const profileDir = override && override !== ""
    ? override
    : defaultProfileDir(os, getEnv);

  return { browsersPath: baked ? candidate : undefined, profileDir, baked };
}

/**
 * Path semantics for a platform (Issue #1293).
 *
 * The guard below compares two directories, so it has to agree with the
 * platform on what separates a segment and on whether two spellings name the
 * same directory. Hand-rolled rather than pulled from `@std/path`: nothing in
 * `worker/deno` imports it, and `deno_lock_declared_deps_test.ts` keeps it out
 * of the lockfile (Issue #3661) — the same call `disk_space.ts` and
 * `stale_workdir.ts` already made for their own path helpers.
 */
interface PathRules {
  /** Matches one or more separators. */
  separator: RegExp;
  /** Rewrite alternative spellings the OS accepts into the plain one. */
  canonicalise: (path: string) => string;
  /** Root prefix of an absolute path, or `""` when the path is relative. */
  root: (path: string) => string;
  /** Canonical form of a segment for comparison. */
  fold: (segment: string) => string;
}

const POSIX_PATH_RULES: PathRules = {
  separator: /\/+/,
  canonicalise: (path) => path,
  root: (path) => (path.startsWith("/") ? "/" : ""),
  fold: (segment) => segment,
};

const WINDOWS_PATH_RULES: PathRules = {
  separator: /[\\/]+/,
  // `\\?\C:\x` and `\\.\C:\x` are the same directory as `C:\x`, and
  // `\\?\UNC\host\share` the same as `\\host\share`. Left in place the device
  // prefix parses as a UNC root of its own, so the checkout and the profile
  // would look like they sit on different volumes and never compare.
  canonicalise: (path) =>
    path
      .replace(/^[\\/]{2}[?.][\\/]+UNC[\\/]+/i, "\\\\")
      .replace(/^[\\/]{2}[?.][\\/]+/, ""),
  // A drive-qualified path (`C:\x`, `c:/x`) or a UNC share (`\\host\share`).
  // A drive-less rooted path such as `\x` is deliberately NOT absolute: which
  // drive it lands on depends on the process, so it cannot be compared.
  root: (path) =>
    path.match(/^[A-Za-z]:[\\/]/)?.[0] ??
      path.match(/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/)?.[0] ?? "",
  // Windows paths are case-insensitive and it strips trailing dots and spaces
  // from a component, so `C:\Repo`, `c:\repo` and `c:\repo. ` are one
  // directory and must compare equal.
  fold: (segment) => segment.replace(/[. ]+$/, "").toLowerCase(),
};

function pathRules(os: typeof Deno.build.os): PathRules {
  return os === "windows" ? WINDOWS_PATH_RULES : POSIX_PATH_RULES;
}

/** True when `path` names a location the platform can resolve on its own. */
function isAbsolutePath(path: string, os: typeof Deno.build.os): boolean {
  const rules = pathRules(os);
  return rules.root(rules.canonicalise(path)) !== "";
}

/**
 * Canonical `[root, ...segments]` for an absolute path: alternative spellings
 * rewritten, `.` dropped, `..` applied, separators collapsed, and each part
 * folded for comparison.
 */
function pathParts(rawPath: string, rules: PathRules): string[] {
  const path = rules.canonicalise(rawPath);
  const root = rules.root(path);
  const segments: string[] = [];
  for (const segment of path.slice(root.length).split(rules.separator)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(rules.fold(segment));
  }
  return [rules.fold(root.split(rules.separator).join("/")), ...segments];
}

/**
 * True when `child` is `root` itself or sits beneath it.
 *
 * Compares whole segments, so `/workspace-scratch` is not inside `/workspace`
 * — the trap a string-prefix test walks straight into.
 */
function isPathInside(
  child: string,
  root: string,
  os: typeof Deno.build.os,
): boolean {
  const rules = pathRules(os);
  const childParts = pathParts(child, rules);
  const rootParts = pathParts(root, rules);
  return childParts.length >= rootParts.length &&
    rootParts.every((part, index) => part === childParts[index]);
}

/**
 * Credential stores the Playwright MCP server has no business touching.
 *
 * Issue #1288: `--allow-read` / `--allow-write` are granted unscoped, so a
 * hijacked publish can read `~/.config/gh/hosts.yml` or `~/.ssh/id_*` without
 * going near the environment at all. Deny-listing the credential stores is
 * the targeted counterpart to {@link PLAYWRIGHT_MCP_DENIED_ENV}: an allowlist
 * of every path the server legitimately reads varies with the host layout
 * (Deno cache, npm cache, fontconfig, the clone) and a near miss breaks every
 * screenshot, whereas these paths are never legitimate reads.
 *
 * Residual risk, stated plainly: like every Deno permission this binds the
 * server process only. Launching Chromium requires `--allow-run`, and
 * Chromium can read a `file://` URL itself, so the container boundary — not
 * this list — is what bounds a spawned child.
 *
 * @param deps - Injectable environment seam (testing).
 * @returns Absolute paths to deny, in a stable order and without duplicates.
 */
export function resolveDeniedPaths(
  deps: Pick<BrowserEnvironmentDeps, "getEnv"> = {},
): string[] {
  const getEnv = deps.getEnv ?? defaultGetEnv;
  const home = getEnv("HOME")?.trim().replace(/[\\/]+$/, "");
  const paths = [
    ...(home
      ? [
        `${home}/.ssh`,
        `${home}/.config/gh`,
        `${home}/.aws`,
        `${home}/.gnupg`,
        `${home}/.netrc`,
        `${home}/.git-credentials`,
      ]
      : []),
    // Relocated stores: the container points these away from HOME.
    ...["GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "GITHUB_APP_PRIVATE_KEY_PATH"]
      .map((name) => getEnv(name)?.trim())
      .filter((value): value is string => !!value && value !== ""),
  ];
  return [...new Set(paths)];
}

/** Configuration for screenshot setup. */
export interface ScreenshotConfig {
  /** Root directory of the VibeCoder project. */
  scriptDir: string;
  /** Directory for .mcp.json (default: scriptDir). */
  mcpConfigDir?: string;
  /** Directory name for screenshots (default: docs/evidence). */
  screenshotDir?: string;
  /** Skip browser installation (for testing). */
  skipInstall?: boolean;
  /** Command runner override (testing). */
  runCommand?: (cmd: string[]) => Promise<CommandOutput>;
  /**
   * Quarantine window (hours) for the pinned `npm:` specifiers
   * (Issue #2799). Defaults to {@link DEFAULT_NPM_QUARANTINE_HOURS} (24h).
   */
  quarantineHours?: number;
  /**
   * Injectable npm age-check deps (testing). When omitted, the real npm
   * registry fetcher and the system clock are used.
   */
  npmAgeDeps?: NpmAgeFetchDeps;
  /**
   * Resolved browser environment (Issue #4069). When omitted it is resolved
   * from the process environment and filesystem by
   * {@link resolveBrowserEnvironment}.
   */
  browserEnvironment?: BrowserEnvironment;
  /**
   * Paths the MCP server may neither read nor write (Issue #1288). When
   * omitted they are resolved from the process environment by
   * {@link resolveDeniedPaths}.
   */
  deniedPaths?: readonly string[];
  /**
   * Hosts the MCP server process may never open a socket to (Issue #1386).
   * Defaults to {@link PLAYWRIGHT_MCP_BLOCKED_HOSTS}.
   */
  deniedNetHosts?: readonly string[];
  /**
   * Host platform (default: `Deno.build.os`). Decides the path semantics the
   * profile-directory guard compares with (Issue #1293).
   */
  os?: typeof Deno.build.os;
}

/** Result of a screenshot setup operation. */
export interface ScreenshotResult {
  ok: boolean;
  message: string;
}

interface CommandOutput {
  success: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Runs a command whose binary is the head of the argv.
 *
 * Issue #1553: a `git` argv is delegated to the chokepoint so it keeps the
 * timeout, the audit journal and the work-volume fault detector; every other
 * binary is spawned here.
 */
async function defaultRunCommand(cmd: string[]): Promise<CommandOutput> {
  if (cmd[0] === "git") return await runGitArgv(cmd);
  const command = new Deno.Command(cmd[0]!, {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  const decoder = new TextDecoder();
  return {
    success: output.success,
    stdout: decoder.decode(output.stdout).trim(),
    stderr: decoder.decode(output.stderr).trim(),
  };
}

/**
 * Check if Deno 2+ is available (required for npm: specifiers).
 */
export async function checkDenoVersion(
  runCommand?: (cmd: string[]) => Promise<CommandOutput>,
): Promise<{ ok: boolean; version?: string }> {
  const runner = runCommand ?? defaultRunCommand;
  try {
    const result = await runner(["deno", "--version"]);
    if (!result.success) return { ok: false };

    const firstLine = result.stdout.split("\n")[0] ?? "";
    const versionMatch = firstLine.match(/deno (\d+)/);
    if (!versionMatch) return { ok: false };

    const major = parseInt(versionMatch[1]!, 10);
    if (major < 2) return { ok: false };

    return { ok: true, version: firstLine };
  } catch {
    return { ok: false };
  }
}

/**
 * Check Linux browser dependencies for headless Chrome.
 *
 * The `os` seam defaults to the host platform (`Deno.build.os`); tests inject
 * `"linux"` to exercise the `dpkg` probe loop on a non-Linux runner without
 * touching the real environment.
 */
export async function checkLinuxBrowserDeps(
  runCommand?: (cmd: string[]) => Promise<CommandOutput>,
  os: typeof Deno.build.os = Deno.build.os,
): Promise<{ ok: boolean; missing: string[] }> {
  if (os !== "linux") {
    return { ok: true, missing: [] };
  }

  const runner = runCommand ?? defaultRunCommand;
  const requiredPackages = [
    "libnss3",
    "libnspr4",
    "libatk1.0-0",
    "libatk-bridge2.0-0",
    "libcups2",
    "libdrm2",
    "libxkbcommon0",
    "libxcomposite1",
    "libxdamage1",
    "libxfixes3",
    "libxrandr2",
    "libgbm1",
    "libasound2",
  ];

  const missing: string[] = [];

  // Check if dpkg is available
  const dpkgCheck = await runner(["which", "dpkg"]);
  if (!dpkgCheck.success) {
    // Cannot check — assume OK
    return { ok: true, missing: [] };
  }

  for (const pkg of requiredPackages) {
    const result = await runner(["dpkg", "-s", pkg]);
    if (!result.success) {
      missing.push(pkg);
    }
  }

  return { ok: missing.length === 0, missing };
}

/**
 * Generate the MCP configuration JSON for Playwright.
 *
 * Issue #2308: the spawn args drop `--allow-all` for explicit allow-flags
 * (deliberately excluding `--allow-ffi`) and use `--deny-env` to block
 * Playwright MCP from reading worker secrets, even if the package itself is
 * compromised. The npm specifier is pinned to {@link PLAYWRIGHT_MCP_VERSION}
 * so the registry's `@latest` tag cannot auto-roll us onto a hijacked
 * publish.
 *
 * Issue #4069: when the browser is baked into the container image the server
 * is pointed at it explicitly through `PLAYWRIGHT_BROWSERS_PATH`, and the
 * browser profile is written to a disposable directory rather than into the
 * mounted checkout.
 *
 * Issue #1288: permission flags bind the server process, not the children it
 * spawns under `--allow-run`, so the secrets are additionally blanked in the
 * `env` block the client hands the server — that is what a child inherits —
 * and the credential stores in {@link resolveDeniedPaths} are denied so the
 * otherwise unscoped `--allow-read` / `--allow-write` cannot reach them.
 *
 * Issue #1293: the containment check resolves `.`/`..`, honours the platform's
 * separators and case rules, and refuses a non-absolute path outright — a raw
 * string prefix against a hard-coded `/` never fired on Windows and a `..`
 * walk passed straight through it.
 *
 * @param config - Screenshot setup configuration.
 * @returns The `.mcp.json` document, pretty-printed.
 * @throws Error when the resolved profile directory sits inside the mounted
 *   checkout, or when either directory is not absolute — browser state must
 *   never be written there.
 */
export function generateMcpConfig(config: ScreenshotConfig): string {
  const mcpDir = config.mcpConfigDir ?? config.scriptDir;
  const denyEnv = PLAYWRIGHT_MCP_DENIED_ENV.join(",");
  const os = config.os ?? Deno.build.os;
  const browser = config.browserEnvironment ??
    resolveBrowserEnvironment({ os });

  assertDisposableProfileDir(browser.profileDir, mcpDir, os);
  // The server's output directory is scratch beside the profile, NOT the
  // checkout's docs/evidence (Issue #4355): on every `browser_navigate` the
  // server writes an accessibility snapshot (`page-<ts>.yml`) into
  // --output-dir, which would land those files in the repository and in
  // the next commit. Screenshots the agent names explicitly
  // (`filename: docs/evidence/<name>.png`) resolve against the server's
  // working directory — the clone — so evidence still lands where the
  // gate and the PR expect it.
  const outputDir = defaultOutputDir(browser.profileDir);

  // Issue #1288: an empty deny list must drop the flag — `--deny-read=` with
  // no value denies every read and breaks the server outright.
  const deniedPaths = [...(config.deniedPaths ?? resolveDeniedPaths())];
  // Deno splits permission lists on commas, so a path containing one would
  // silently deny two paths that do not exist. Fail loud rather than emit a
  // deny list that looks complete and protects nothing.
  const unexpressible = deniedPaths.find((path) => path.includes(","));
  if (unexpressible !== undefined) {
    throw new Error(
      `Cannot deny "${unexpressible}": a comma in the path breaks Deno's ` +
        `permission list, which would silently disable the guard. Move the ` +
        `credential store to a path without a comma.`,
    );
  }

  // Issue #1386: the server process keeps --allow-net, because the browser
  // server it binds listens on a unix socket whose name Deno cannot be told
  // in advance (see deniedNetValue), and --deny-net takes the cloud metadata
  // endpoints back off that grant. Built before the args so an unexpressible
  // host fails loud instead of emitting a flag that denies nothing.
  const deniedNet = deniedNetValue(config.deniedNetHosts);

  const args = [
    "run",
    // Issue #3020: the MCP client spawns this server with the product
    // checkout as its cwd, so without these flags Deno auto-discovers that
    // repo's deno.json and writes the npm entries this tooling pulls in
    // (@playwright/mcp, playwright, playwright-core, fsevents) into the
    // product's deno.lock — and, with nodeModulesDir: "auto", a node_modules
    // directory in the clone. Worker tooling is not a product dependency.
    // The guard shims (gh_guard_shim.ts) already launch with the same two
    // flags for the same reason.
    "--no-config",
    "--no-lock",
    ...(browser.baked ? ["--cached-only"] : []),
    "--preload",
    new URL("./playwright_fs_preload.ts", import.meta.url).href,
    "--allow-read",
    "--allow-write",
    ...(deniedPaths.length > 0
      ? [
        `--deny-read=${deniedPaths.join(",")}`,
        `--deny-write=${deniedPaths.join(",")}`,
      ]
      : []),
    "--allow-net",
    `--deny-net=${deniedNet}`,
    "--allow-env",
    `--deny-env=${denyEnv}`,
    "--allow-run",
    "--allow-sys",
    `npm:@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
    "--headless",
    // The server defaults to the `chrome` channel (Google Chrome), which
    // neither the image nor `playwright install chromium` provides — every
    // screenshot in the container failed with "Chromium distribution
    // 'chrome' is not found at /opt/google/chrome/chrome" (Issue #4355).
    // Name the Chromium that is actually installed.
    "--browser",
    "chromium",
  ];

  // Inside the container the OS-level sandbox needs user namespaces the
  // runtime may not grant; the container boundary is the isolation that
  // matters there. On a host (no baked browser) Chromium keeps its sandbox.
  if (browser.baked) args.push("--no-sandbox");

  args.push("--user-data-dir", browser.profileDir);
  args.push("--output-dir", outputDir);
  // Issue #1292: the navigation target comes from attacker-writable issue and
  // PR text, so the cloud metadata endpoints are blocked before the agent can
  // point the browser at them and screenshot instance credentials into a
  // public PR.
  args.push("--blocked-origins", blockedOriginsValue());

  // Issue #1288: the child inherits the environment, not the permission
  // flags, so blank the secrets here — this map is what the MCP client hands
  // the server, and it is what `printenv` in a grandchild sees. Verified
  // against the Claude Code client: it MERGES this map over the inherited
  // environment (a value set here overrides the real one, and PATH/HOME
  // still reach the server), so blanking removes the secret without
  // stripping the environment the browser needs to launch.
  const playwright: Record<string, unknown> = {
    command: "deno",
    args: [
      // Only the verifier reads the trusted worker config for its pinned import.
      // The MCP child still uses --no-config and neither process writes a lock.
      ...args.slice(
        0,
        args.indexOf(`npm:@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`),
      ).map((arg) =>
        arg === "--no-config"
          ? `--config=${
            fileURLToPath(new URL("../deno.json", import.meta.url))
          }`
          : arg
      ),
      new URL("./playwright_mcp_launcher.ts", import.meta.url).href,
      ...args,
    ],
    env: {
      ...Object.fromEntries(PLAYWRIGHT_MCP_DENIED_ENV.map((n) => [n, ""])),
      ...(browser.browsersPath
        ? { PLAYWRIGHT_BROWSERS_PATH: browser.browsersPath }
        : {}),
    },
  };

  return JSON.stringify({ mcpServers: { playwright } }, null, 2);
}

/**
 * Fail loud when the browser profile would be written to the mounted
 * checkout (Issue #4069) — that is host state, not disposable scratch.
 */
/**
 * Scratch output directory beside the browser profile (Issue #4355).
 *
 * Issue #1242: a sibling of a per-account profile directory must be
 * per-account too. A bare sibling under the shared temporary root would put
 * the server's snapshot output back on the path every account shares, which
 * is the fault the profile directory just left.
 *
 * @param profileDir - The resolved browser profile directory.
 * @param getEnv - Environment reader deciding whether the parent is the
 *   shared temporary root; injectable so a test need not export `TMPDIR`.
 */
export function defaultOutputDir(
  profileDir: string,
  getEnv: (name: string) => string | undefined = defaultGetEnv,
): string {
  const sep = profileDir.includes("\\") && !profileDir.includes("/")
    ? "\\"
    : "/";
  const parent = profileDir.replace(/[\\/]+[^\\/]*$/, "");
  if (sep === "/" && isSharedTmpPath(parent, getEnv)) {
    return sharedTmpStateDir(
      BROWSER_OUTPUT_DIR_NAME,
      (key) => key === "TMPDIR" ? parent : undefined,
    );
  }
  return `${parent}${sep}${BROWSER_OUTPUT_DIR_NAME}`;
}

function assertDisposableProfileDir(
  profileDir: string,
  mcpDir: string,
  os: typeof Deno.build.os,
): void {
  // Issue #1293: both paths must be absolute before containment means
  // anything. A relative one is resolved by whoever consumes it — the MCP
  // server resolves the profile against the clone — so it cannot be compared
  // here and must not be waved through.
  if (!isAbsolutePath(profileDir, os)) {
    throw new Error(
      `Browser profile directory "${profileDir}" is not an absolute path, ` +
        `so it resolves against the clone and browser state would be written ` +
        `into the repository. Point VIBE_BROWSER_PROFILE_DIR at a disposable ` +
        `absolute location such as /tmp/${BROWSER_PROFILE_DIR_NAME}.`,
    );
  }

  const root = mcpDir.trim();
  if (root === "") return;
  if (!isAbsolutePath(root, os)) {
    throw new Error(
      `Checkout directory "${mcpDir}" is not an absolute path, so the ` +
        `browser profile cannot be proven to sit outside it. Pass an ` +
        `absolute directory.`,
    );
  }

  if (isPathInside(profileDir, root, os)) {
    throw new Error(
      `Browser profile directory "${profileDir}" is inside the mounted ` +
        `checkout "${mcpDir}". Point VIBE_BROWSER_PROFILE_DIR at a ` +
        `disposable location such as /tmp/${BROWSER_PROFILE_DIR_NAME}.`,
    );
  }
}

/**
 * Pinned version of the `playwright` browser-installer package.
 *
 * Issue #2308: the install helper runs once at setup time under operator
 * control (not on every screenshot), so its supply-chain blast radius is
 * smaller than the MCP server's — but the version is still pinned so a
 * hijacked `@latest` cannot land silently on the next `setup.sh` run.
 *
 * Issue #2799: the installer runs with `--allow-all`, so a freshly-published
 * (potentially hijacked) version is the highest-value thing to gate. Renovate
 * does NOT cover this specifier — it is gated by the explicit registry age
 * check in {@link verifyScreenshotNpmQuarantine}, run before the install.
 *
 * The stable installer supplies verified revision 1260. MCP keeps its exact
 * alpha driver dependency, but the launcher verifies the binary and passes
 * --executable-path explicitly; its vulnerable default revision is not used.
 */
export { PLAYWRIGHT_INSTALLER_VERSION } from "./playwright_bundle.ts";

/** The pinned third-party npm specifiers screenshot setup shells out to. */
export function playwrightQuarantinedPackages(): QuarantinedPackage[] {
  return [
    { name: "@playwright/mcp", version: PLAYWRIGHT_MCP_VERSION },
    { name: "playwright", version: PLAYWRIGHT_INSTALLER_VERSION },
  ];
}

/**
 * Run the npm-registry `time`-based quarantine gate over the pinned Playwright
 * specifiers (Issue #2799). Fail-closed (Issue #3711): a version that is
 * definitively newer than the window is refused, and so is one whose age could
 * not be verified — the installer runs under `--allow-all`, so a lookup that
 * could not be performed must not stand in for one that passed.
 */
export function verifyScreenshotNpmQuarantine(
  config: ScreenshotConfig,
): Promise<NpmQuarantineReport> {
  const deps = config.npmAgeDeps ?? defaultNpmAgeDeps();
  const hours = config.quarantineHours ?? DEFAULT_NPM_QUARANTINE_HOURS;
  return verifyNpmPackagesQuarantine(
    playwrightQuarantinedPackages(),
    hours,
    deps,
  );
}

/**
 * Install Playwright browsers for screenshot support.
 *
 * The installer legitimately needs broad permissions (downloads browser
 * binaries, writes to the playwright cache, runs subprocesses to verify
 * the install). Pinning the npm specifier is the supply-chain mitigation.
 */
export async function installPlaywrightBrowsers(
  runCommand?: (cmd: string[]) => Promise<CommandOutput>,
): Promise<ScreenshotResult> {
  const runner = runCommand ?? defaultRunCommand;
  const result = await runner([
    "deno",
    "run",
    "--allow-all",
    `npm:playwright@${PLAYWRIGHT_INSTALLER_VERSION}`,
    "install",
    "chromium",
  ]);

  if (result.success) {
    return {
      ok: true,
      message: "Playwright Chromium browser installed successfully",
    };
  }

  return {
    ok: false,
    message:
      `Failed to install Playwright browsers. Install manually with: deno run --allow-all npm:playwright@${PLAYWRIGHT_INSTALLER_VERSION} install chromium`,
  };
}

/**
 * Setup Playwright MCP server for screenshot support (idempotent).
 */
export async function setupPlaywrightMcp(
  config: ScreenshotConfig,
): Promise<ScreenshotResult> {
  // Check Deno version first
  const denoCheck = await checkDenoVersion(config.runCommand);
  if (!denoCheck.ok) {
    return {
      ok: false,
      message: "Deno 2+ is required for screenshot support",
    };
  }

  // Issue #2799: quarantine the pinned `npm:` specifiers before using them.
  // Issue #3711: an unreachable or failing registry is fatal too — an
  // unverifiable age refuses setup instead of silently passing the gate.
  const quarantine = await verifyScreenshotNpmQuarantine(config);
  if (!quarantine.ok) {
    const refused = quarantine.refused
      .map((v) => `${v.package}@${v.version}`)
      .join(", ");
    const detail = quarantine.refused.map((v) => v.reason).join(" ");
    return {
      ok: false,
      message:
        `Refusing screenshot setup: pinned npm package(s) did not clear the ` +
        `dependency-update quarantine window: ${refused}. ${detail} ` +
        `Wait for the version(s) to age past the window, pin an older, ` +
        `verified release, or re-run once the npm registry is reachable.`,
    };
  }

  // Issue #4069: a baked browser brings its own system libraries, so the
  // dpkg probe is a host-only concern.
  const browser = config.browserEnvironment ??
    resolveBrowserEnvironment({ os: config.os ?? Deno.build.os });
  if (Deno.build.os === "linux" && !browser.baked) {
    const browserDeps = await checkLinuxBrowserDeps(config.runCommand);
    if (!browserDeps.ok) {
      // Non-fatal warning — continue setup
      console.warn(
        `Some browser dependencies may be missing: ${
          browserDeps.missing.join(", ")
        }`,
      );
    }
  }

  const mcpDir = config.mcpConfigDir ?? config.scriptDir;
  const mcpConfigFile = `${mcpDir}/.mcp.json`;
  const newConfig = generateMcpConfig({
    ...config,
    browserEnvironment: browser,
  });

  // Check if config already exists with same content (idempotent)
  try {
    const existingContent = await Deno.readTextFile(mcpConfigFile);
    if (existingContent.trim() === newConfig.trim()) {
      return {
        ok: true,
        message: `MCP configuration already up to date: ${mcpConfigFile}`,
      };
    }

    // Try to merge with existing config
    try {
      const existing = JSON.parse(existingContent);
      const newObj = JSON.parse(newConfig);
      if (existing.mcpServers) {
        const merged = {
          ...existing,
          mcpServers: { ...existing.mcpServers, ...newObj.mcpServers },
        };
        await Deno.writeTextFile(
          mcpConfigFile,
          JSON.stringify(merged, null, 2),
        );
        return {
          ok: true,
          message: `Updated MCP configuration: ${mcpConfigFile}`,
        };
      }
    } catch {
      // Existing file is not valid JSON — overwrite
    }
  } catch {
    // File doesn't exist — create new
  }

  // Write new config
  await Deno.writeTextFile(mcpConfigFile, newConfig);

  // Issue #4069: the container image already carries Chromium, so there is
  // nothing to download — installing again would fetch a second copy.
  if (browser.baked) {
    return {
      ok: true,
      message: `Screenshot support setup complete: ${mcpConfigFile} ` +
        `(Chromium from the image at ${browser.browsersPath}, no download)`,
    };
  }

  // Install browsers unless skipped
  if (!config.skipInstall) {
    await installPlaywrightBrowsers(config.runCommand);
  }

  return {
    ok: true,
    message: `Screenshot support setup complete: ${mcpConfigFile}`,
  };
}
