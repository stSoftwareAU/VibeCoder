/**
 * A second setup run changes nothing on the host (Issue #6443).
 *
 * Starts the real `setup.sh` and `setup.ps1` as subprocesses, without a
 * terminal, twice each, and compares every file on the sandboxed host after
 * run one and after run two by content and mode.
 *
 * It sees only what the scripts do. It imports no setup module, so it keeps
 * working as each step moves to Rust (Issue #6240).
 *
 * Setup writes hooks into the checkout it runs from, so each case runs from a
 * copy of this checkout's files (ignored ones and the `NOT_COPIED` trees left
 * out), never from the checkout itself. `gh` and the container runtimes are
 * stubs that log every call and answer only the login lookup; the
 * repository-side steps therefore warn and carry on, and their own repeat runs
 * are not covered here. The proxy variables point at a closed port, so neither
 * setup run reaches the network. The opt-in `screenshot` step asks the npm
 * registry for package ages, so it is left off.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals } from "@std/assert";
import { realVibecoderPath } from "./support/log_dir_program.ts";
import { resolvePowerShell } from "./support/pwsh.ts";

const SETUP_SH = new URL("../../../setup.sh", import.meta.url).pathname;
const SETUP_PS1 = new URL("../../../setup.ps1", import.meta.url).pathname;
const REPO_ROOT = new URL("../../../", import.meta.url).pathname;

const PWSH = await resolvePowerShell();

/** Trees setup never reads, left out of the copy to keep it small. */
const NOT_COPIED = [":!docs", ":!evals", ":!worker/deno/tests"];

/**
 * What PowerShell itself keeps under HOME whatever script it runs. Its
 * startup profile changes on every start, and no setup step writes it.
 */
const POWERSHELL_OWN = [
  "home/.cache/powershell",
  "home/.dotnet",
  "home/.local/share/powershell",
];

/** Logs each call, then answers the login lookup and refuses the rest. */
const STUB = `#!/bin/bash
printf '%s %s\\n' "\${0##*/}" "$*" >> "$VIBE_TEST_STUB_LOG"
if [[ "\${0##*/} $*" == "gh api user --jq .login" ]]; then
  echo stub-login
  exit 0
fi
echo "stub \${0##*/}: no answer for: $*" >&2
exit 1
`;

/**
 * The fixture: a setup whose last step writes different bytes, or a
 * different mode, on every run. It runs the real setup command it is given,
 * then that step.
 */
const CHURNING_SETUP = `#!/bin/bash
set -euo pipefail
"$@"
echo run >> "$VIBE_TEST_RUN_COUNT"
run="$(grep -c run "$VIBE_TEST_RUN_COUNT")"
printf '%*s\\n' "$run" '' >> "$CONFIG_FILE"
printf '# run %s\\n' "$run" >> "$VIBE_TEST_CHECKOUT/.git/hooks/pre-commit"
printf '# run %s\\n' "$run" >> "$VIBE_CREDENTIAL_DIR/claude/provider.env"
chmod "6\${run}0" "$VIBE_CREDENTIAL_DIR/gh/hosts.yml"
rm -f "$VIBE_CREDENTIAL_DIR"/stamp-*
: > "$VIBE_CREDENTIAL_DIR/stamp-$run"
`;

/** What one temporary host holds, and how to start a process on it. */
interface Host {
  /** Everything setup can write: home, config, credentials, checkout, tmp. */
  root: string;
  /** Test machinery setup does not own: stubs, their log, Deno's cache. */
  machinery: string;
  env: Record<string, string>;
}

/** Path under the host root → type, mode and content. */
type Snapshot = Map<string, string>;

/** Run a command to completion and return its stdout, or throw with stderr. */
async function capture(
  command: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const output = await new Deno.Command(command, { args, cwd, stdin: "null" })
    .output();
  if (!output.success) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${
        new TextDecoder().decode(output.stderr)
      }`,
    );
  }
  return new TextDecoder().decode(output.stdout);
}

/** Copy this checkout's files, uncommitted edits included, and `git init` it. */
async function copyCheckout(destination: string): Promise<void> {
  const listed = await capture("git", [
    "-C",
    REPO_ROOT,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...NOT_COPIED,
  ]);
  for (const file of listed.split("\0").filter((name) => name !== "")) {
    const target = `${destination}/${file}`;
    await Deno.mkdir(target.slice(0, target.lastIndexOf("/")), {
      recursive: true,
    });
    try {
      await Deno.copyFile(`${REPO_ROOT}${file}`, target);
    } catch (error) {
      // Tracked, but deleted in the working tree.
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await capture("git", ["init", "--quiet", destination]);
}

/**
 * A Deno cache that reads this host's modules, fetching the locked ones first,
 * but keeps the compiled copies of the temporary checkout to itself.
 */
async function linkDenoCache(directory: string): Promise<void> {
  // Setup runs without a network, so cache the locked modules first: a CI
  // shard may start with only some of them.
  await capture(
    Deno.execPath(),
    ["install", "--frozen", "--lock=deno.lock"],
    `${REPO_ROOT}worker/deno`,
  );
  const info = JSON.parse(await capture(Deno.execPath(), ["info", "--json"]));
  await Deno.mkdir(directory);
  for (
    const [name, source] of [
      ["remote", info.modulesCache],
      ["npm", info.npmCache],
    ]
  ) {
    try {
      await Deno.stat(source);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    await Deno.symlink(source, `${directory}/${name}`);
  }
}

/** Build a host setup has never run on. */
async function makeHost(temporary: string): Promise<Host> {
  const root = `${temporary}/host`;
  const machinery = `${temporary}/machinery`;
  const bin = `${machinery}/bin`;
  const checkout = `${root}/checkout`;
  for (const name of ["home/.vibe-coder/bin", "config", "tmp", "checkout"]) {
    await Deno.mkdir(`${root}/${name}`, { recursive: true });
  }
  await Deno.mkdir(bin, { recursive: true });
  await copyCheckout(checkout);
  await linkDenoCache(`${machinery}/deno`);
  for (const name of ["gh", "docker", "podman", "container"]) {
    await Deno.writeTextFile(`${bin}/${name}`, STUB, { mode: 0o755 });
  }
  await Deno.symlink(Deno.execPath(), `${bin}/deno`);
  // Where a set-up host already has the host program.
  await Deno.symlink(
    realVibecoderPath(),
    `${root}/home/.vibe-coder/bin/vibecoder`,
  );
  await Deno.writeTextFile(`${machinery}/churning-setup.sh`, CHURNING_SETUP);

  const closedProxy = "http://127.0.0.1:9";
  return {
    root,
    machinery,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: `${root}/home`,
      TMPDIR: `${root}/tmp`,
      CONFIG_FILE: `${root}/config/.config.json`,
      VIBE_CREDENTIAL_DIR: `${root}/credentials`,
      DENO_DIR: `${machinery}/deno`,
      VIBE_SKIP_AUTH_CHECK: "true",
      VIBE_SKIP_PREREQ_CHECK: "true",
      VIBE_REPOS: "stub-org/stub-repo",
      VIBE_ALLOWED_AUTHOR: "stub-author",
      VIBE_LAUNCHAGENT_GH_TOKEN: "stub-gh-token",
      VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY: "stub-provider-key",
      HTTP_PROXY: closedProxy,
      HTTPS_PROXY: closedProxy,
      http_proxy: closedProxy,
      https_proxy: closedProxy,
      VIBE_TEST_STUB_LOG: `${machinery}/calls.log`,
      VIBE_TEST_RUN_COUNT: `${machinery}/runs`,
      VIBE_TEST_CHECKOUT: checkout,
    },
  };
}

/** Every entry under `root`, less what PowerShell keeps for itself. */
async function snapshot(root: string): Promise<Snapshot> {
  const found: Snapshot = new Map();
  async function walk(directory: string): Promise<void> {
    for await (const entry of Deno.readDir(`${root}/${directory}`)) {
      const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (POWERSHELL_OWN.includes(path)) continue;
      const info = await Deno.lstat(`${root}/${path}`);
      const mode = ((info.mode ?? 0) & 0o7777).toString(8);
      if (info.isSymlink) {
        found.set(path, `link ${await Deno.readLink(`${root}/${path}`)}`);
      } else if (info.isDirectory) {
        found.set(path, `dir ${mode}`);
        await walk(path);
      } else if (info.isFile) {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          await Deno.readFile(`${root}/${path}`),
        );
        const hex = Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, "0")).join("");
        found.set(path, `file ${mode} ${hex}`);
      } else {
        found.set(path, "other");
      }
    }
  }
  await walk("");
  return found;
}

/** What differs between two snapshots, one line per path. */
function changes(before: Snapshot, after: Snapshot): string[] {
  const found: string[] = [];
  for (const [path, now] of after) {
    const was = before.get(path);
    if (was === undefined) found.push(`added ${path}`);
    else if (was !== now) found.push(`changed ${path}: ${was} -> ${now}`);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) found.push(`removed ${path}`);
  }
  return found.sort();
}

/** One setup run, without a terminal; it must succeed. */
async function runSetup(host: Host, command: string[]): Promise<void> {
  const [program = "", ...args] = command;
  const output = await new Deno.Command(program, {
    args,
    clearEnv: true,
    env: host.env,
    cwd: `${host.root}/home`,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120_000),
  }).output();
  const decoder = new TextDecoder();
  assertEquals(
    output.code,
    0,
    `${command.join(" ")}\n${decoder.decode(output.stdout)}\n${
      decoder.decode(output.stderr)
    }`,
  );
}

/** Run `command` twice on a fresh host; report what each run changed. */
async function runTwice(
  commandFor: (host: Host) => string[],
): Promise<{ first: string[]; second: string[]; calls: string }> {
  const temporary = await Deno.makeTempDir({ prefix: "setup-repeat-6443-" });
  try {
    const host = await makeHost(temporary);
    const command = commandFor(host);
    const before = await snapshot(host.root);
    await runSetup(host, command);
    const afterOne = await snapshot(host.root);
    await runSetup(host, command);
    const afterTwo = await snapshot(host.root);
    return {
      first: changes(before, afterOne),
      second: changes(afterOne, afterTwo),
      calls: await Deno.readTextFile(`${host.machinery}/calls.log`),
    };
  } finally {
    await Deno.remove(temporary, { recursive: true });
  }
}

/** The script's place in the host's copy of the checkout. */
function inCopy(host: Host, script: string): string {
  return script.replace(REPO_ROOT, `${host.env.VIBE_TEST_CHECKOUT}/`);
}

/** The interpreter, or a failure: a skipped case is not a passed one. */
function powershell(): string {
  if (PWSH === null) {
    throw new Error(
      "no PowerShell 7 on this host; install it or set VIBE_PWSH to its " +
        "absolute path — this case must not skip (Issue #6443)",
    );
  }
  return PWSH;
}

const SCRIPTS = [
  {
    name: "setup.sh",
    command: (host: Host) => ["/bin/bash", inCopy(host, SETUP_SH)],
  },
  {
    name: "setup.ps1",
    command: (host: Host) => [
      powershell(),
      "-NoProfile",
      "-NonInteractive",
      "-File",
      inCopy(host, SETUP_PS1),
    ],
  },
];

for (const { name, command } of SCRIPTS) {
  Deno.test(`${name} - a second run changes nothing on the host (Issue #6443)`, async () => {
    const { first, second, calls } = await runTwice(command);

    // Positive control: run one wrote files, so the comparison sees writes.
    for (
      const path of [
        "config/.config.json",
        "credentials/claude/provider.env",
        "credentials/gh/hosts.yml",
        "checkout/.git/hooks/pre-commit",
        "checkout/.git/info/exclude",
      ]
    ) {
      assert(
        first.some((line) =>
          line === `added ${path}` || line.startsWith(`changed ${path}:`)
        ),
        `run one did not write ${path}:\n${first.join("\n")}`,
      );
    }
    assert(
      calls.split("\n").some((line) => line.startsWith("gh ")),
      "the gh stub was never called",
    );

    assertEquals(
      second,
      [],
      "a setup step rewrote these on a repeat run:\n" + second.join("\n"),
    );
  });

  Deno.test(`${name} - a step that rewrites files on every run is reported (Issue #6443)`, async () => {
    const { second } = await runTwice((host) => [
      "/bin/bash",
      `${host.machinery}/churning-setup.sh`,
      ...command(host),
    ]);

    assertEquals(second.map((line) => line.split(":")[0]), [
      "added credentials/stamp-2",
      "changed checkout/.git/hooks/pre-commit",
      "changed config/.config.json",
      "changed credentials/claude/provider.env",
      "changed credentials/gh/hosts.yml",
      "removed credentials/stamp-1",
    ]);
    // A mode-only change: the same hash either side.
    const hosts = second.find((line) => line.includes("gh/hosts.yml"));
    assert(
      /: file 610 ([0-9a-f]{64}) -> file 620 \1$/.test(hosts ?? ""),
      `expected a mode-only change, got: ${hosts}`,
    );
  });
}
