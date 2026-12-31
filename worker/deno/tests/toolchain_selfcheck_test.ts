/**
 * Tests for the container start-up toolchain self-check (Issue #1956).
 *
 * Every case drives the real {@link checkContainerToolchains} over a real
 * manifest and asserts on the verdict it returns — the probes themselves are
 * either genuine subprocesses (the end-to-end cases, which run stub commands
 * from a temporary directory) or an injected runner, never a source-text
 * inspection.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  checkContainerToolchains,
  TOOLCHAIN_SELFCHECK_EXIT_STATUS,
  TOOLCHAIN_SELFCHECK_FAILURE_MARKER,
  type ToolchainProbe,
  toolchainProbes,
} from "../lib/toolchain_selfcheck.ts";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { CONTAINER_IMAGE_STAMP_ENV } from "../lib/container_stamp.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);

/** An environment that reports the worker is running inside the image. */
const IN_IMAGE = (name: string): string | undefined =>
  name === CONTAINER_IMAGE_STAMP_ENV ? "claude" : undefined;

/** An environment with no image stamp — a developer's own host. */
const ON_HOST = (_name: string): string | undefined => undefined;

/**
 * The committed manifest with its toolchain list replaced.
 *
 * Built from the real file rather than a hand-written stub so every fixture
 * goes through the same strict parser production does — a fixture the parser
 * would reject can never make this suite pass.
 */
const COMMITTED_MANIFEST = JSON.parse(
  await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
) as Record<string, unknown>;

/** A manifest carrying exactly the toolchains described. */
function manifestText(
  toolchains: Array<Record<string, unknown>>,
): string {
  return JSON.stringify({ ...COMMITTED_MANIFEST, toolchains });
}

/** Per-architecture digests a fixture entry carries — never fetched. */
const FIXTURE_SHA256 = {
  amd64: "a".repeat(64),
  arm64: "b".repeat(64),
};

/** A command toolchain entry the manifest parser accepts. */
function commandToolchain(
  id: string,
  version: string,
  command = id,
): Record<string, unknown> {
  return {
    id,
    version,
    versionArg: `${id.toUpperCase().replace(/-/g, "_")}_VERSION`,
    commands: [command],
    versionCommand: command,
    source: `https://example.invalid/${id}`,
    repos: ["stSoftwareAU/VibeCoder"],
    sha256: FIXTURE_SHA256,
  };
}

/** A library toolchain entry — a Python module, not a command. */
function moduleToolchain(
  id: string,
  version: string,
  module: string,
): Record<string, unknown> {
  return {
    id,
    version,
    versionArg: `${id.toUpperCase().replace(/-/g, "_")}_VERSION`,
    modules: [module],
    versionModule: module,
    source: `https://example.invalid/${id}`,
    repos: ["stSoftwareAU/VibeCoder"],
    sha256: FIXTURE_SHA256,
  };
}

/** Run the check over an inline manifest with an injected probe runner. */
function check(
  toolchains: Array<Record<string, unknown>>,
  runProbe: (probe: ToolchainProbe) => Promise<
    { code: number; stdout: string; stderr: string; timedOut?: boolean }
  >,
  env = IN_IMAGE,
) {
  return checkContainerToolchains({
    repoRoot: "/nowhere",
    env,
    readManifest: () => Promise.resolve(manifestText(toolchains)),
    runProbe,
  });
}

// ---------------------------------------------------------------------------
// Probe derivation — the probe list comes from the manifest, never a copy
// ---------------------------------------------------------------------------

Deno.test("toolchainProbes - the committed manifest yields one probe per toolchain", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
  );
  const probes = toolchainProbes(manifest);

  assert(probes.length > 0, "the committed manifest must pin toolchains");
  for (const toolchain of manifest.toolchains) {
    assert(
      probes.some((probe) => probe.id === toolchain.id),
      `${toolchain.id} is pinned but never probed`,
    );
  }
  for (const probe of probes) {
    assert(
      probe.argv.length > 0,
      `${probe.id} yielded no probe argv — the self-check would skip it`,
    );
    assert(probe.version !== "", `${probe.id} yielded no pinned version`);
  }

  // The two shapes the manifest carries, by the toolchains that carry them.
  const actionlint = probes.find((probe) => probe.id === "actionlint");
  assert(actionlint, "actionlint must be probed");
  assertEquals(actionlint.kind, "command");
  assertEquals(actionlint.argv, ["actionlint", "--version"]);

  // A command with no version flag probes with the manifest's own arguments
  // (Issues #2070–#2073): a bare `--version` made markdownlint-cli2 lint the
  // checkout, and the probe's exit status became main's lint status.
  const markdownlint = probes.find((probe) => probe.id === "markdownlint-cli2");
  assert(markdownlint, "markdownlint-cli2 must be probed");
  assertEquals(markdownlint.argv, [
    "markdownlint-cli2",
    "--no-globs",
    "--version",
  ]);

  const pyyaml = probes.find((probe) => probe.id === "pyyaml");
  assert(pyyaml, "pyyaml must be probed");
  assertEquals(pyyaml.kind, "module");
  assertEquals(pyyaml.argv[0], "python3");
  assertStringIncludes(pyyaml.argv.join(" "), "import yaml");
});

Deno.test("toolchainProbes - versionArgs replace --version, verbatim and in order", () => {
  const manifest = parseContainerManifest(manifestText([{
    ...commandToolchain("globby", "3.1.4"),
    versionArgs: ["--no-globs", "--version"],
  }]));

  const [probe] = toolchainProbes(manifest);
  assertEquals(probe?.argv, ["globby", "--no-globs", "--version"]);
});

Deno.test("toolchainProbes - a toolchain declaring both surfaces is probed through both", () => {
  // The manifest allows an entry to supply commands AND importable modules.
  // Probing only the first would leave the PyYAML fault this check exists for
  // unverified on exactly such an entry.
  const manifest = parseContainerManifest(manifestText([{
    id: "both",
    version: "2.0.0",
    versionArg: "BOTH_VERSION",
    commands: ["both"],
    versionCommand: "both",
    modules: ["both_mod"],
    versionModule: "both_mod",
    source: "https://example.invalid/both",
    repos: ["stSoftwareAU/VibeCoder"],
    sha256: FIXTURE_SHA256,
  }]));

  const probes = toolchainProbes(manifest);
  assertEquals(probes.length, 2);
  assertEquals(probes.map((probe) => probe.kind), ["command", "module"]);
});

Deno.test("checkContainerToolchains - a pin that is a prefix of the installed version fails", () => {
  // `1.7.1` appears inside `1.7.12`, so a plain substring test would report
  // the one version mismatch this check exists to catch as healthy.
  return check(
    [commandToolchain("actionlint", "1.7.1")],
    () => Promise.resolve({ code: 0, stdout: "1.7.12\n", stderr: "" }),
  ).then((verdict) => {
    assertEquals(verdict.ok, false);
    assertEquals(verdict.failed, ["actionlint"]);
  });
});

Deno.test("checkContainerToolchains - the pinned version is matched as a whole token", async () => {
  // …and the same rule must not reject a version that really is reported,
  // whatever punctuation surrounds it.
  const verdict = await check(
    [commandToolchain("gitleaks", "8.30.1")],
    () =>
      Promise.resolve({
        code: 0,
        stdout: "gitleaks version 8.30.1\n",
        stderr: "",
      }),
  );
  assertEquals(verdict.ok, true);
});

Deno.test("checkContainerToolchains - a conventional letter prefix does not hide the pinned version (Issues #2070–#2073)", async () => {
  // `node --version` prints `v24.19.0`. Treating the `v` as part of the token
  // rejected a correctly built image on every host in the fleet.
  const verdict = await check(
    [commandToolchain("node", "24.19.0")],
    () => Promise.resolve({ code: 0, stdout: "v24.19.0\n", stderr: "" }),
  );
  assertEquals(verdict.ok, true, verdict.lines.join("\n"));
});

Deno.test("checkContainerToolchains - a digit or dot before the pin still makes it a different version", async () => {
  for (const reported of ["11.7.12\n", "0.1.7.12\n", "v11.7.12\n"]) {
    const verdict = await check(
      [commandToolchain("actionlint", "1.7.12")],
      () => Promise.resolve({ code: 0, stdout: reported, stderr: "" }),
    );
    assertEquals(verdict.ok, false, `${reported} must not pass for 1.7.12`);
  }
});

Deno.test("checkContainerToolchains - a letter after the pin still makes it a different version", async () => {
  for (const reported of ["1.7.1rc1\n", "1.7.1a\n", "v1.7.1b2\n"]) {
    const verdict = await check(
      [commandToolchain("actionlint", "1.7.1")],
      () => Promise.resolve({ code: 0, stdout: reported, stderr: "" }),
    );
    assertEquals(verdict.ok, false, `${reported} must not pass for 1.7.1`);
  }
});

// ---------------------------------------------------------------------------
// The committed manifest against what the image really prints
// ---------------------------------------------------------------------------

/** The committed entry for `id`; a fixture is built from it, never typed. */
function committedToolchain(id: string): Record<string, unknown> {
  const toolchains = COMMITTED_MANIFEST["toolchains"] as Array<
    Record<string, unknown>
  >;
  const entry = toolchains.find((toolchain) => toolchain["id"] === id);
  assert(entry, `container/tools.json pins no "${id}" toolchain`);
  return entry;
}

/**
 * What each pinned toolchain's probe printed inside the fleet image
 * (vibe-coder:6824bdd1574c, 2026-09-15). The banner shapes were captured from
 * that image; these entries' version tokens were moved to the manifest pins
 * for Issue #6017 without a recapture, and the image build's own probe checks
 * the real output.
 *
 * The version-token rule is judged against THESE shapes, not against what a
 * `--version` flag is assumed to print: the `v` on node's and
 * markdownlint-cli2's output is what took the fleet down (Issues
 * #2070–#2073), and no fixture carried it. A toolchain added to
 * `container/tools.json` must add its real output here — the test below
 * refuses a manifest entry with no fixture — so the rule can never again be
 * shipped untested against a shape the image actually prints.
 *
 * Keyed by toolchain id, then by probe kind (`command` output from
 * `<versionCommand> --version`, or the entry's own `versionArgs`; `module`
 * output from the python3 probe).
 */
const REAL_IMAGE_OUTPUT: Record<
  string,
  Partial<Record<ToolchainProbe["kind"], string>>
> = {
  shellcheck: {
    command: "ShellCheck - shell script analysis tool\nversion: 0.11.0\n" +
      "license: GNU General Public License, version 3\n" +
      "website: https://www.shellcheck.net\n",
  },
  actionlint: {
    command: "1.7.12\ninstalled by downloading from release page\n" +
      "built with go1.26.1 compiler for linux/arm64\n",
  },
  "cargo-deny": { command: "cargo-deny 0.22.3\n" },
  gitleaks: { command: "gitleaks version 8.30.1\n" },
  pwsh: { command: "PowerShell 7.7.1\n" },
  "bats-core": { command: "Bats 1.14.0\n" },
  codespell: { command: "2.4.3\n" },
  // `uv --version` prints "uv <version> (<commit> <date>)" (Deno migration
  // phase 0). Not yet captured from a built image: the downloaded binary was
  // not run where this was written, so only the leading token the fragment
  // itself checks is recorded, built from the committed entry so a bump
  // cannot leave it stale. The image build's own probe checks the real output.
  uv: { command: `uv ${String(committedToolchain("uv")["version"])}\n` },
  // `node --version` prints `v<version>`; 24.24.0's output was not captured
  // from a built image here.
  node: { command: `v${String(committedToolchain("node")["version"])}\n` },
  npm: { command: "12.2.3\n" },
  "markdownlint-cli2": {
    command: "markdownlint-cli2 v0.25.0 (markdownlint v0.42.2)\n" +
      "Finding: --version\nLinting: 0 files\nSummary: 0 issues in 0 files\n",
  },
  // `cspell --version` prints the bare version (Issue #3689).
  cspell: { command: "10.7.0\n" },
  // The CLI reports the bare version (also observed in the 0.31.0 smoke):
  // prints the bare version, so the manifest entry needs no versionArgs.
  graft: { command: "0.31.0\n" },
  rust: { command: "cargo 1.99.1 (5f94df478 2026-08-27)\n" },
  semgrep: { command: "1.190.0\n" },
  pyyaml: { module: "6.0.5\n" },
  // The bare-version shape was captured by running the 1.6.2 tarball
  // (Issue #2153); the version token follows the 1.6.7 pin (Issue #6017),
  // whose binary was not run here.
  codegraph: { command: "1.6.7\n" },
  // The `rtk <version>` banner shape was captured from the 1.0.1 binary
  // (Issue #2381); the version token follows the 1.4.0 pin (Issue #6017),
  // whose binary was not run here.
  rtk: { command: "rtk 1.4.0\n" },
  // The wrapper container/toolchains/tokeneconomizer.sh installs prints
  // "tokeneconomizer <version> (commit <commit>)" for --version. Captured by
  // running the real fragment against the real pinned archive (Issue #4955);
  // built from the committed entry so a bump cannot leave it stale.
  tokeneconomizer: {
    command: `tokeneconomizer ${
      String(committedToolchain("tokeneconomizer")["version"])
    } (commit ${String(committedToolchain("tokeneconomizer")["commit"])})\n`,
  },
  // `aws --version` prints "aws-cli/<version> Python/... Linux/... exe/<arch>
  // ..." (Issue #5109). The runtime fields vary by build, so only the leading
  // token the fragment itself checks is recorded; built from the committed
  // entry so a bump cannot leave it stale.
  "aws-cli": {
    command: `aws-cli/${
      String(committedToolchain("aws-cli")["version"])
    } Python/3 Linux/6 exe/x86_64\n`,
  },
  // `aws-emulator --version` prints three lines: Version, Release date and
  // Commit (Issue #5109). Only the version line is pinned, so the other two
  // are omitted.
  "aws-emulator": {
    command: `Version: ${
      String(committedToolchain("aws-emulator")["version"])
    }\n`,
  },
  // `tofu --version` prints "OpenTofu v<version>" then "on <os>_<arch>".
  // Captured by running the pinned amd64 binary; built from the committed
  // entry so a bump cannot leave it stale.
  opentofu: {
    command: `OpenTofu v${
      String(committedToolchain("opentofu")["version"])
    }\non linux_amd64\n`,
  },
};

Deno.test("checkContainerToolchains - every probe of the committed manifest passes against what the image really prints", async () => {
  const committed = COMMITTED_MANIFEST["toolchains"] as Array<
    Record<string, unknown>
  >;
  const probed = new Set<string>();
  const verdict = await check(committed, (probe) => {
    probed.add(`${probe.id}/${probe.kind}`);
    const fixture = REAL_IMAGE_OUTPUT[probe.id]?.[probe.kind];
    if (fixture === undefined) {
      throw new Error(
        `container/tools.json pins "${probe.id}" (${probe.kind} probe) but ` +
          "REAL_IMAGE_OUTPUT carries no fixture for it — capture what the " +
          "image prints and record it here",
      );
    }
    return Promise.resolve({ code: 0, stdout: fixture, stderr: "" });
  });

  assertEquals(verdict.failed, [], verdict.lines.join("\n"));
  assertEquals(verdict.ok, true);

  // Every fixture belongs to a toolchain the manifest still pins, so a
  // toolchain removed from the manifest takes its fixture with it.
  for (const [id, byKind] of Object.entries(REAL_IMAGE_OUTPUT)) {
    for (const kind of Object.keys(byKind)) {
      assert(
        probed.has(`${id}/${kind}`),
        `REAL_IMAGE_OUTPUT carries "${id}" (${kind}) but container/tools.json no longer pins it`,
      );
    }
  }
});

Deno.test("checkContainerToolchains - a manifest with no toolchains key blames the manifest, not the image", async () => {
  // The parser rejects `"toolchains": []` but takes an ABSENT key as none, so
  // this is the shape that would otherwise report "0 toolchains verified" as
  // a pass.
  const { toolchains: _dropped, ...withoutToolchains } = COMMITTED_MANIFEST;
  const verdict = await checkContainerToolchains({
    repoRoot: "/nowhere",
    env: IN_IMAGE,
    readManifest: () => Promise.resolve(JSON.stringify(withoutToolchains)),
    runProbe: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  });

  assertEquals(verdict.ok, false);
  assertEquals(verdict.fault, "manifest");
  // No marker: the launchers rebuild on the failing ids, and a rebuilt image
  // would meet exactly the same manifest.
  assertEquals(verdict.marker, undefined);
  assertStringIncludes(verdict.reason ?? "", "pins no toolchain");
});

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

Deno.test("checkContainerToolchains - a healthy image passes and names every toolchain", async () => {
  const verdict = await check(
    [
      commandToolchain("actionlint", "1.7.12"),
      moduleToolchain("pyyaml", "6.0.3", "yaml"),
    ],
    (probe) =>
      Promise.resolve(
        probe.kind === "command"
          ? { code: 0, stdout: `${probe.id} ${probe.version}\n`, stderr: "" }
          : { code: 0, stdout: `${probe.version}\n`, stderr: "" },
      ),
  );

  assertEquals(verdict.ok, true);
  assertEquals(verdict.failed, []);
  assertEquals(verdict.results.length, 2);
  assertStringIncludes(verdict.lines.join("\n"), "ok actionlint 1.7.12");
  assertStringIncludes(verdict.lines.join("\n"), "ok pyyaml 6.0.3");
});

Deno.test("checkContainerToolchains - a binary that cannot execute fails, naming it", async () => {
  const verdict = await check(
    [
      commandToolchain("actionlint", "1.7.12"),
      commandToolchain("shellcheck", "0.11.0"),
    ],
    (probe) =>
      Promise.resolve(
        probe.id === "actionlint"
          ? {
            code: 126,
            stdout: "",
            stderr: "cannot execute binary file: Exec format error",
          }
          : { code: 0, stdout: "version: 0.11.0\n", stderr: "" },
      ),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.fault, "image");
  assertEquals(verdict.failed, ["actionlint"]);
  assertStringIncludes(verdict.reason ?? "", "actionlint");
  assertStringIncludes(
    verdict.lines.join("\n"),
    "Exec format error",
  );
  // The healthy toolchain is still reported, so the log is a full account.
  assertStringIncludes(verdict.lines.join("\n"), "ok shellcheck 0.11.0");
});

Deno.test("checkContainerToolchains - a module python3 cannot import fails, naming it", async () => {
  const verdict = await check(
    [moduleToolchain("pyyaml", "6.0.3", "yaml")],
    () =>
      Promise.resolve({
        code: 1,
        stdout: "",
        stderr: "ModuleNotFoundError: No module named 'yaml'",
      }),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["pyyaml"]);
  assertStringIncludes(verdict.reason ?? "", "pyyaml");
});

Deno.test("checkContainerToolchains - a toolchain reporting the wrong version fails", async () => {
  const verdict = await check(
    [commandToolchain("bats-core", "1.14.0", "bats")],
    () => Promise.resolve({ code: 0, stdout: "Bats 1.11.0\n", stderr: "" }),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["bats-core"]);
  assertStringIncludes(verdict.lines.join("\n"), "1.11.0");
});

Deno.test("checkContainerToolchains - a module reporting the wrong version fails", async () => {
  const verdict = await check(
    [moduleToolchain("pyyaml", "6.0.3", "yaml")],
    () => Promise.resolve({ code: 0, stdout: "5.4.1\n", stderr: "" }),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["pyyaml"]);
});

Deno.test("checkContainerToolchains - a probe that times out fails rather than hanging the run", async () => {
  const verdict = await check(
    [commandToolchain("pwsh", "7.6.5")],
    () =>
      Promise.resolve({ code: 124, stdout: "", stderr: "", timedOut: true }),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["pwsh"]);
  assertStringIncludes(verdict.lines.join("\n"), "timed out");
});

Deno.test("checkContainerToolchains - the version match is on the whole output, not an exact line", async () => {
  // shellcheck prints a banner first and the version on a later line.
  const verdict = await check(
    [commandToolchain("shellcheck", "0.11.0")],
    () =>
      Promise.resolve({
        code: 0,
        stdout:
          "ShellCheck - shell script analysis tool\nversion: 0.11.0\nlicense: GPLv3\n",
        stderr: "",
      }),
  );

  assertEquals(verdict.ok, true);
});

Deno.test("checkContainerToolchains - every failing toolchain is named, not just the first", async () => {
  const verdict = await check(
    [
      commandToolchain("actionlint", "1.7.12"),
      commandToolchain("gitleaks", "8.30.1"),
      moduleToolchain("pyyaml", "6.0.3", "yaml"),
    ],
    (probe) =>
      Promise.resolve(
        probe.id === "gitleaks"
          ? { code: 0, stdout: "gitleaks version 8.30.1\n", stderr: "" }
          : { code: 127, stdout: "", stderr: "not found" },
      ),
  );

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["actionlint", "pyyaml"]);
  assertStringIncludes(
    verdict.marker ?? "",
    `${TOOLCHAIN_SELFCHECK_FAILURE_MARKER} actionlint pyyaml`,
  );
});

// ---------------------------------------------------------------------------
// Boundaries — what the check refuses to judge
// ---------------------------------------------------------------------------

Deno.test("checkContainerToolchains - outside the image there is no image to verify", async () => {
  let probed = 0;
  const verdict = await check(
    [commandToolchain("actionlint", "1.7.12")],
    () => {
      probed += 1;
      return Promise.resolve({ code: 127, stdout: "", stderr: "not found" });
    },
    ON_HOST,
  );

  assertEquals(verdict.ok, true);
  assertEquals(probed, 0, "a host run must not probe the image's toolchains");
  assert(verdict.skipped, "the verdict must say why nothing was probed");
});

Deno.test("checkContainerToolchains - an unreadable manifest fails loud rather than passing", async () => {
  const verdict = await checkContainerToolchains({
    repoRoot: "/nowhere",
    env: IN_IMAGE,
    readManifest: () => Promise.reject(new Error("no such file")),
    runProbe: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  });

  assertEquals(verdict.ok, false);
  assertEquals(verdict.fault, "manifest");
  assertStringIncludes(verdict.reason ?? "", "no such file");
});

Deno.test("checkContainerToolchains - a manifest pinning no toolchain fails loud", async () => {
  let probed = 0;
  const verdict = await check([], () => {
    probed += 1;
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  });

  assertEquals(verdict.ok, false);
  assertEquals(probed, 0);
  // The manifest parser is the one that refuses it — a manifest that pins
  // nothing is not a manifest this check quietly passes.
  assertStringIncludes(
    verdict.reason ?? "",
    "toolchains must list at least one entry",
  );
  assertEquals(verdict.fault, "manifest");
});

// ---------------------------------------------------------------------------
// End to end — real subprocesses, no injected runner
// ---------------------------------------------------------------------------

/** Write an executable stub command into `dir`. */
async function stubCommand(
  dir: string,
  name: string,
  body: string,
): Promise<void> {
  const path = `${dir}/${name}`;
  await writeExecutableScript(path, `#!/bin/bash\n${body}\n`);
}

Deno.test("checkContainerToolchains - runs the real probes against real commands", async () => {
  const dir = await Deno.makeTempDir({ prefix: "toolchain-selfcheck-" });
  try {
    await stubCommand(dir, "vibe-good", 'echo "vibe-good 9.9.9"');
    await stubCommand(dir, "vibe-bad", 'echo "vibe-bad 1.0.0"');

    const env = (name: string): string | undefined => {
      if (name === CONTAINER_IMAGE_STAMP_ENV) return "claude";
      if (name === "PATH") return `${dir}:${Deno.env.get("PATH") ?? ""}`;
      return undefined;
    };

    const verdict = await checkContainerToolchains({
      repoRoot: "/nowhere",
      env,
      readManifest: () =>
        Promise.resolve(manifestText([
          commandToolchain("vibe-good", "9.9.9"),
          commandToolchain("vibe-bad", "9.9.9"),
        ])),
      probeEnv: { PATH: `${dir}:${Deno.env.get("PATH") ?? ""}` },
    });

    assertEquals(verdict.ok, false);
    assertEquals(verdict.failed, ["vibe-bad"]);
    assertStringIncludes(verdict.lines.join("\n"), "ok vibe-good 9.9.9");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkContainerToolchains - a missing command is a failure, not a skip", async () => {
  const verdict = await checkContainerToolchains({
    repoRoot: "/nowhere",
    env: IN_IMAGE,
    readManifest: () =>
      Promise.resolve(
        manifestText([commandToolchain("vibe-absent", "1.0.0")]),
      ),
  });

  assertEquals(verdict.ok, false);
  assertEquals(verdict.failed, ["vibe-absent"]);
});

Deno.test("TOOLCHAIN_SELFCHECK_EXIT_STATUS - is outside the runtime CLI's own range", () => {
  assertEquals(TOOLCHAIN_SELFCHECK_EXIT_STATUS, 89);
  assert(
    ![0, 1, 76, 87, 88, 125, 126, 127].includes(
      TOOLCHAIN_SELFCHECK_EXIT_STATUS,
    ),
    "the self-check status must not collide with a status already in use",
  );
});
