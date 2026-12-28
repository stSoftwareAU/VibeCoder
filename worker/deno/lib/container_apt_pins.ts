/**
 * Container apt pin check (Issue #6279).
 *
 * The image pins its one apt package exactly (`sudo=${SUDO_VERSION}`). Debian
 * keeps only the newest version of a package in each suite, so when a new
 * security update lands the pinned version leaves the mirror and every
 * `container-build` job fails with `E: Version '…' for 'sudo' was not found`.
 * That happened on 2026-11-23 (#5448) and again on 2026-12-23, both times
 * found by CI on feature PRs that had not touched the pin.
 *
 * This module finds every exact apt pin in a Containerfile and asks apt,
 * inside the image the pin installs into, whether that exact version still
 * resolves against the image's configured mirror. It is used by:
 *
 * - the `container-apt-pins` command, which the scheduled
 *   `.github/workflows/container-apt-pins.yml` job runs through a container
 *   runtime and which files one deduplicated refresh issue for a vanished pin;
 * - the pre-push gate, for a push that changes a Containerfile, through the
 *   running image's own apt.
 *
 * The check is a dry run: `apt-get install -s` with the package lists in a
 * temporary directory, so it needs no root, writes nothing outside that
 * directory and installs nothing. Exact pins stay the rule: a package an
 * `apt-get install` names without a version is reported as unpinned rather
 * than checked.
 *
 * No value imports: the pre-push hook loads this module, and its runtime
 * cannot resolve the import map.
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

/** One exact apt pin found in a Containerfile. */
export interface AptPin {
  /** Debian binary package name, e.g. `sudo`. */
  readonly package: string;
  /** Exact version, with every build argument resolved. */
  readonly version: string;
  /** The image the pin installs into: the resolved `FROM` of its stage. */
  readonly image: string;
  /** 1-based line of the `RUN` instruction, for messages. */
  readonly line: number;
}

/** The pins of one Containerfile, or why they could not be read. */
export type AptPinParse =
  | { ok: true; pins: AptPin[] }
  | { ok: false; error: string };

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]+$/;
const DEBIAN_VERSION = /^[A-Za-z0-9.+~:-]+$/;

/** Strip one layer of matching single or double quotes. */
function unquote(value: string): string {
  const v = value.trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/** Resolve `${NAME}` and `$NAME` from `args`; null when one is not known. */
function expand(
  text: string,
  args: ReadonlyMap<string, string>,
): string | null {
  let unresolved = false;
  const out = text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_m, braced: string | undefined, bare: string | undefined) => {
      const value = args.get(braced ?? bare ?? "");
      if (value === undefined) {
        unresolved = true;
        return "";
      }
      return value;
    },
  );
  return unresolved ? null : out;
}

/** The Containerfile's logical lines (continuations joined), with start lines. */
function logicalLines(text: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  const physical = text.split("\n");
  let current = "";
  let start = 0;
  for (let i = 0; i < physical.length; i++) {
    const raw = (physical[i] ?? "").replace(/\r$/, "");
    if (current === "") {
      if (/^\s*#/.test(raw)) continue;
      start = i + 1;
    } else if (/^\s*#/.test(raw)) {
      // A comment inside a continued instruction is dropped by the builder.
      continue;
    }
    if (raw.endsWith("\\")) {
      current += raw.slice(0, -1) + " ";
      continue;
    }
    current += raw;
    if (current.trim() !== "") out.push({ text: current.trim(), line: start });
    current = "";
  }
  if (current.trim() !== "") out.push({ text: current.trim(), line: start });
  return out;
}

/**
 * The package words of each `apt-get install` / `apt install` command in a
 * `RUN` body: the words after `install` that are not options.
 */
function aptInstallWords(body: string): string[][] {
  const commands: string[][] = [];
  for (const segment of body.split(/&&|\|\||[;|]/)) {
    const words = segment.trim().split(/\s+/).filter((w) => w !== "");
    const apt = words.findIndex((w) => w === "apt-get" || w === "apt");
    if (apt < 0) continue;
    const install = words.indexOf("install", apt + 1);
    if (install < 0) continue;
    commands.push(
      words.slice(install + 1).filter((w) => !w.startsWith("-")),
    );
  }
  return commands;
}

/**
 * Every exact apt pin in `text`, a Containerfile.
 *
 * Build arguments are resolved from their `ARG` defaults as the file reads in
 * order; a stage's image is its `FROM`, followed through stage aliases. A
 * package installed without an exact version (unless `allowUnpinned`), a pin
 * that names an unknown
 * build argument, or a name or version apt would not accept is an error: the
 * check never passes a pin it could not read.
 */
export function parseContainerAptPins(
  text: string,
  opts: {
    /**
     * Skip a package installed without a version instead of failing. The
     * pre-push gate sets it: it checks the pins of any repository's
     * Containerfile, and whether a repository pins at all is its own policy.
     */
    allowUnpinned?: boolean;
  } = {},
): AptPinParse {
  const args = new Map<string, string>();
  const stages = new Map<string, string>();
  const pins: AptPin[] = [];
  let image: string | null = null;
  for (const { text: instruction, line } of logicalLines(text)) {
    const arg = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i.exec(
      instruction,
    );
    if (arg) {
      if (arg[1] !== undefined && arg[2] !== undefined) {
        args.set(arg[1], unquote(arg[2]));
      }
      continue;
    }
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(
      instruction,
    );
    if (from) {
      const ref = expand(from[1] ?? "", args);
      if (ref === null) {
        image = null;
      } else {
        image = stages.get(ref.toLowerCase()) ?? ref;
      }
      if (from[2] !== undefined && image !== null) {
        stages.set(from[2].toLowerCase(), image);
      }
      continue;
    }
    const run = /^RUN\s+(.*)$/is.exec(instruction);
    if (!run) continue;
    for (const words of aptInstallWords(run[1] ?? "")) {
      for (const word of words) {
        const spec = expand(unquote(word), args);
        if (spec === null) {
          return {
            ok: false,
            error: `line ${line}: apt package ${word} names a build ` +
              "argument with no default",
          };
        }
        const eq = spec.indexOf("=");
        if (eq < 0) {
          if (opts.allowUnpinned) continue;
          return {
            ok: false,
            error: `line ${line}: apt package ${spec} is not pinned to an ` +
              "exact version (Issue #6279: pins stay exact)",
          };
        }
        const name = spec.slice(0, eq);
        const version = spec.slice(eq + 1);
        if (!PACKAGE_NAME.test(name) || !DEBIAN_VERSION.test(version)) {
          return {
            ok: false,
            error: `line ${line}: ${spec} is not a package=version pin ` +
              "apt accepts",
          };
        }
        if (image === null) {
          return {
            ok: false,
            error: `line ${line}: the image ${name} installs into could ` +
              "not be resolved from its FROM line",
          };
        }
        pins.push({ package: name, version, image, line });
      }
    }
  }
  return { ok: true, pins };
}

/**
 * The dry run, as one `sh -c` script; the pins are its positional arguments,
 * never part of the script text. Exit 90 means the package lists could not be
 * fetched, so nothing was checked; any other non-zero status is apt's own.
 * `--error-on=any` makes a failed list download fail the update, which apt
 * otherwise reports as a warning and exit 0. The configured sources are read
 * through `apt-config` (so `APT_CONFIG` applies) and fetched over https; the
 * dpkg status is an empty file, so an installed version does not count.
 */
export const APT_PIN_CHECK_SCRIPT = [
  "set -u",
  'd="$(mktemp -d)" || exit 90',
  "trap 'rm -rf \"$d\"' EXIT",
  'mkdir -p "$d/lists/partial" "$d/cache/archives/partial" "$d/sources.d" ||',
  "  exit 90",
  // The configured sources, rewritten to https so the fetch is a CONNECT on
  // port 443, which the worker's egress proxy allows (Issue #6279).
  'eval "$(apt-config shell SP Dir::Etc::sourceparts/d SL Dir::Etc::sourcelist/f)"',
  'for f in "${SP:-/nonexistent}"*.sources "${SP:-/nonexistent}"*.list; do',
  '  [ -f "$f" ] || continue',
  '  sed \'s#http://#https://#g\' "$f" >"$d/sources.d/${f##*/}" || exit 90',
  "done",
  'if [ -f "${SL:-/nonexistent}" ]; then',
  '  sed \'s#http://#https://#g\' "$SL" >"$d/sources.list" || exit 90',
  'else : >"$d/sources.list"; fi',
  // An empty dpkg status: a version the image already has installed must not
  // count as available when the mirror no longer carries it.
  ': >"$d/status" || exit 90',
  "apt_dry() {",
  '  apt-get -o "Dir::State::Lists=$d/lists" -o "Dir::Cache=$d/cache" \\',
  '    -o "Dir::Cache::Archives=$d/cache/archives" \\',
  '    -o "Dir::Etc::SourceParts=$d/sources.d" \\',
  '    -o "Dir::Etc::SourceList=$d/sources.list" \\',
  '    -o "Dir::State::status=$d/status" \\',
  '    -o Debug::NoLocking=true -q "$@"',
  "}",
  'apt_dry --error-on=any update >"$d/update.log" 2>&1 || {',
  '  cat "$d/update.log" >&2; exit 90; }',
  'apt_dry install -s --no-install-recommends "$@" >/dev/null',
].join("\n");

/**
 * The mirror hosts the image's apt sources name (`deb.debian.org` serves both
 * the main and the security archive). The worker's egress allowlist must hold
 * each, or the pre-push dry run can only warn; a test ties the two.
 */
export const APT_MIRROR_HOSTS: readonly string[] = ["deb.debian.org"];

/** Exit status {@link APT_PIN_CHECK_SCRIPT} uses for "lists not fetched". */
export const APT_LISTS_UNREACHABLE_EXIT = 90;

/** What one check of a set of pins found. */
export type AptPinOutcome =
  | { kind: "ok" }
  | { kind: "missing"; missing: AptPin[]; detail: string }
  | { kind: "unreachable"; detail: string }
  | { kind: "error"; detail: string };

/** The last few non-empty lines of `text`, for a message. */
function tail(text: string, lines = 8): string {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "")
    .slice(-lines).join("\n");
}

/**
 * Read the dry run's exit status and stderr. A pin apt names as
 * `Version '<v>' for '<p>' was not found` or `Unable to locate package <p>` is
 * missing; any other failure (an unmet dependency, apt refusing to run) is an
 * error, since the build would not install the pins either.
 */
export function classifyAptPinCheck(
  pins: readonly AptPin[],
  code: number,
  stderr: string,
): AptPinOutcome {
  if (code === 0) return { kind: "ok" };
  if (code === APT_LISTS_UNREACHABLE_EXIT) {
    return { kind: "unreachable", detail: tail(stderr) };
  }
  const lines = new Set(stderr.split("\n").map((l) => l.trim()));
  const missing = pins.filter((pin) =>
    stderr.includes(
      `Version '${pin.version}' for '${pin.package}' was not found`,
    ) || lines.has(`E: Unable to locate package ${pin.package}`)
  );
  if (missing.length > 0) {
    return { kind: "missing", missing, detail: tail(stderr) };
  }
  return {
    kind: "error",
    detail: tail(stderr) || `apt-get exited with status ${code}`,
  };
}

/** Runs {@link APT_PIN_CHECK_SCRIPT} with `args` in `image`. */
export type AptScriptRunner = (
  image: string,
  script: string,
  args: string[],
) => Promise<{ code: number; stderr: string }>;

/** Budget for one dry run: the update downloads the suites' package lists. */
export const APT_PIN_CHECK_TIMEOUT_MS = 300_000;

async function runSh(
  cmd: string,
  args: string[],
): Promise<{ code: number; stderr: string }> {
  try {
    const out = await new Deno.Command(cmd, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "piped",
      signal: AbortSignal.timeout(APT_PIN_CHECK_TIMEOUT_MS),
    }).output();
    return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
  } catch (error) {
    // A timeout or a missing binary: nothing was checked.
    return {
      code: APT_LISTS_UNREACHABLE_EXIT,
      stderr: `${cmd} could not run: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/**
 * Runs the dry run with this machine's own apt, ignoring `image`: for a caller
 * already inside the image (the worker container), whose apt sources are the
 * image's.
 */
export const localAptRunner: AptScriptRunner = (_image, script, args) =>
  runSh("sh", ["-c", script, "apt-pin-check", ...args]);

/**
 * Runs the dry run in a fresh container of `image` through `runtime`
 * (`docker` or `podman`), as an unprivileged user.
 */
export function containerAptRunner(runtime: string): AptScriptRunner {
  return (image, script, args) =>
    runSh(runtime, [
      "run",
      "--rm",
      "--user",
      "65534:65534",
      image,
      "sh",
      "-c",
      script,
      "apt-pin-check",
      ...args,
    ]);
}

/**
 * Check every pin against the mirror of the image it installs into, one dry
 * run per image. The first outcome that is not `ok` is returned, except that
 * missing pins of every image are reported together.
 */
export async function checkAptPins(
  pins: readonly AptPin[],
  run: AptScriptRunner,
): Promise<AptPinOutcome> {
  const byImage = new Map<string, AptPin[]>();
  for (const pin of pins) {
    byImage.set(pin.image, [...(byImage.get(pin.image) ?? []), pin]);
  }
  const missing: AptPin[] = [];
  const details: string[] = [];
  for (const [image, group] of byImage) {
    const result = await run(
      image,
      APT_PIN_CHECK_SCRIPT,
      group.map((p) => `${p.package}=${p.version}`),
    );
    const outcome = classifyAptPinCheck(group, result.code, result.stderr);
    if (outcome.kind === "missing") {
      missing.push(...outcome.missing);
      details.push(outcome.detail);
    } else if (outcome.kind !== "ok") {
      return outcome;
    }
  }
  return missing.length > 0
    ? { kind: "missing", missing, detail: details.join("\n") }
    : { kind: "ok" };
}

/** One-line description of a pin, e.g. `sudo=1.9.16p2-3+deb13u9 (line 435)`. */
export function describePin(pin: AptPin): string {
  return `${pin.package}=${pin.version} (line ${pin.line})`;
}

/** Title of the one refresh issue; stable, so a second run finds it. */
export const APT_PIN_REFRESH_ISSUE_TITLE =
  "Container image apt pin is no longer on the Debian mirror";

/** Title and body of the refresh issue for `missing` pins. */
export function buildAptPinRefreshIssue(
  missing: readonly AptPin[],
  containerfile: string,
  runUrl?: string,
): { title: string; body: string } {
  const list = missing.map((p) => `- \`${describePin(p)}\``).join("\n");
  const run = runUrl && runUrl.trim() !== ""
    ? `**Failing run:** ${runUrl.trim()}\n\n`
    : "";
  const body = `The scheduled container apt pin check found pinned ` +
    `packages in \`${containerfile}\` that the image's Debian mirror no ` +
    `longer carries:\n\n${list}\n\n` + run +
    `Until they are refreshed, every \`container-build\` job fails, ` +
    `including on pull requests that never touched the pins (Issue #6279).\n\n` +
    `## What to do\n\n` +
    `1. Find the version the mirror carries now, inside the base image: ` +
    "`apt-get update && apt-cache policy <package>`.\n" +
    `2. Update the pin's \`ARG\` to that exact version. Keep exact pins: ` +
    `do not fall back to an unpinned or floating version.\n` +
    `3. Confirm with \`deno run --allow-read --allow-run worker/deno/mod.ts ` +
    `container-apt-pins --runtime docker\` from the repository root.\n` +
    `4. Close this issue once the fix lands.\n\n` +
    `_Filed automatically by the scheduled container apt pin check._\n`;
  return { title: APT_PIN_REFRESH_ISSUE_TITLE, body };
}

/** The basename rule for files the pre-push gate reads pins from. */
export function isContainerDefinition(path: string): boolean {
  const base = path.split("/").pop() ?? "";
  return /^(?:Containerfile|Dockerfile)$/.test(base) ||
    /\.(?:Containerfile|Dockerfile)$/.test(base);
}
