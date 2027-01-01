/**
 * Tests for the pre-push gate (Issue #3394).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { runPrePushGateCli } from "../lib/pre_push_gate_cli.ts";
import { runImpactedSnapshot } from "../lib/deno_impacted_snapshot.ts";
import { productionBabysitterRepairDeps } from "../commands/babysitter_repair.ts";
import { runBabysitterTreeGate } from "../lib/babysitter_tree_gate.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { MAX_REPO_FILE_BYTES } from "../lib/repo_file_read.ts";
import {
  createRepoFormatterDeps,
  formatBranchChanges,
} from "../lib/repo_formatters.ts";
import {
  defaultPrePushGit,
  findMarkdownlintBinary,
  listPushedFiles,
  loadDenoScopes,
  loadDenoUnitTestRoots,
  loadDirectoryListingTests,
  loadMarkdownlintGlobExclusions,
  loadReferencedUnitTests,
  loadUnitTestTaskScopes,
  needsFullUnitSuite,
  parsePrePushRefs,
  planChangedFileChecks,
  PrePushGateInfrastructureError,
  type PrePushGit,
  repoCiRunsCspell,
  repoShellcheckPolicy,
  runAffectedShellcheckChecks,
  runningImageShellcheckPin,
  runPrePushGate,
  unfollowableImportRoots,
  workflowRunsCspell,
} from "../lib/pre_push_gate.ts";
import {
  type PreFlightCommandResult,
  PreFlightGateError,
  type PreFlightRunner,
  tokeniseCommand,
} from "../lib/pre_flight_gate.ts";
import {
  type CiCargoCheck,
  type CiCargoScan,
  repoCiCargoChecks,
  scanWorkflowForCargoChecks,
} from "../lib/ci_cargo_checks.ts";
import { TIMEOUT_EXIT_CODE } from "../lib/git_timeout.ts";
import {
  gateUnpushedCommits,
  PRE_PUSH_GATE_REASON_HEAD_CHARS,
  PRE_PUSH_GATE_REASON_TAIL_CHARS,
} from "../lib/git_push.ts";
import { redactedHeadTail } from "../lib/redacted_text.ts";
import {
  STUB_SHELLCHECK_VERSION,
  stubShellcheck,
} from "./support/shellcheck_support.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
  runShieldedGit,
} from "./support/no_host_git_config.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const ZERO = "0".repeat(40);

Deno.test("ShellCheck policy bounds workflow and delegated script reads", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(`${root}/outside`, SHELLCHECK_WORKFLOW(""));
    await Deno.symlink(`${root}/outside`, `${root}/${path}`);
    assertEquals(await repoShellcheckPolicy(root, [path]), {
      ok: true,
      value: null,
    });
    await Deno.remove(`${root}/${path}`);
    await Deno.writeTextFile(`${root}/${path}`, "x".repeat(1024 * 1024 + 1));
    assert(!(await repoShellcheckPolicy(root, [path])).ok);
    await Deno.writeTextFile(
      `${root}/${path}`,
      "jobs:\n  lint:\n    steps:\n      - run: ./check.sh\n",
    );
    await Deno.symlink(`${root}/outside`, `${root}/check.sh`);
    assert(!(await repoShellcheckPolicy(root, [path, "check.sh"])).ok);
    await Deno.remove(`${root}/check.sh`);
    await Deno.writeTextFile(`${root}/check.sh`, "x".repeat(1024 * 1024 + 1));
    assert(!(await repoShellcheckPolicy(root, [path, "check.sh"])).ok);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("unsupported ShellCheck policy ignores Dockerfile but blocks executable shell shebang", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/${path}`,
      "jobs:\n  lint:\n    steps:\n      - uses: unknown/shellcheck@v1\n",
    );
    await Deno.writeTextFile(`${root}/Dockerfile`, "FROM alpine\n");
    await Deno.writeTextFile(`${root}/script`, "#!/bin/bash\necho $1\n", {
      mode: 0o755,
    });
    const tracked = [path, "Dockerfile", "script"];
    assert(
      (await runAffectedShellcheckChecks({
        cwd: root,
        changed: ["Dockerfile"],
        tracked,
      })).ok,
    );
    assert(
      !(await runAffectedShellcheckChecks({
        cwd: root,
        changed: ["script"],
        tracked,
      })).ok,
    );
    await Deno.remove(`${root}/script`);
    assert(
      (await runAffectedShellcheckChecks({
        cwd: root,
        changed: ["script"],
        tracked,
      })).ok,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("parsePrePushRefs: valid line, blank lines ignored", () => {
  const result = parsePrePushRefs(
    `\nrefs/heads/m ${SHA_A} refs/heads/m ${SHA_B}\n\n`,
  );
  assert(result.ok);
  assertEquals(result.value, [{
    localRef: "refs/heads/m",
    localSha: SHA_A,
    remoteRef: "refs/heads/m",
    remoteSha: SHA_B,
  }]);
});

Deno.test("parsePrePushRefs: deletes are dropped", () => {
  const result = parsePrePushRefs(
    `(delete) ${ZERO} refs/heads/gone ${SHA_B}\n`,
  );
  assert(result.ok);
  assertEquals(result.value, []);
});

Deno.test("parsePrePushRefs: malformed input fails closed", () => {
  assert(!parsePrePushRefs("refs/heads/m abc refs/heads/m def").ok);
  assert(!parsePrePushRefs(`refs/heads/m ${SHA_A} refs/heads/m`).ok);
  assert(!parsePrePushRefs(`a ${SHA_A} b ${SHA_B} extra`).ok);
});

Deno.test("planChangedFileChecks: doc-only change plans fmt and markdownlint, no lint", () => {
  const result = planChangedFileChecks(
    ["README.md"],
    ["deno.json", ".markdownlint-cli2.jsonc", "README.md"],
    { repoRoot: "/r", markdownlintBinary: "/r/node_modules/.bin/mdl" },
  );
  assert(result.ok);
  const commands = result.value.map((c) => c.command);
  assertEquals(commands, [
    "deno fmt --check --permit-no-files 'README.md'",
    "'/r/node_modules/.bin/mdl' --no-globs 'README.md'",
  ]);
  assert(result.value.every((c) => c.cwd === "/r"));
});

Deno.test("planChangedFileChecks: root config negations are re-applied after --no-globs", () => {
  const result = planChangedFileChecks(
    ["README.md"],
    [".markdownlint-cli2.jsonc", "README.md"],
    {
      repoRoot: "/r",
      markdownlintBinary: "/r/mdl",
      markdownlintExclusions: ["!target/**", "#vendor"],
    },
  );
  assert(result.ok);
  assertEquals(
    result.value.map((c) => c.command),
    ["'/r/mdl' --no-globs 'README.md' '!target/**' '#vendor'"],
  );
});

/** A temp repo root holding `files` (name to text), for the config loader. */
async function markdownlintRoot(
  files: Record<string, string>,
): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "vibe-mdl-globs-" });
  for (const [name, text] of Object.entries(files)) {
    await Deno.writeTextFile(`${root}/${name}`, text);
  }
  return root;
}

Deno.test("loadMarkdownlintGlobExclusions: jsonc keeps only string negations", async () => {
  const root = await markdownlintRoot({
    ".markdownlint-cli2.jsonc":
      '// CI config\n{ "globs": ["**/*.md", "!target/**", "#vendor/**", 3] }\n',
  });
  try {
    assertEquals(
      await loadMarkdownlintGlobExclusions(root, [".markdownlint-cli2.jsonc"]),
      ["!target/**", "#vendor/**"],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadMarkdownlintGlobExclusions: yaml config is read when jsonc is absent", async () => {
  const root = await markdownlintRoot({
    ".markdownlint-cli2.yaml": 'globs:\n  - "**/*.md"\n  - "!target/**"\n',
  });
  try {
    assertEquals(
      await loadMarkdownlintGlobExclusions(root, [".markdownlint-cli2.yaml"]),
      ["!target/**"],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadMarkdownlintGlobExclusions: an untracked config is not read", async () => {
  const root = await markdownlintRoot({
    ".markdownlint-cli2.jsonc": '{ "globs": ["!target/**"] }\n',
  });
  try {
    assertEquals(await loadMarkdownlintGlobExclusions(root, []), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadMarkdownlintGlobExclusions: an unparseable config gives no exclusions", async () => {
  const root = await markdownlintRoot({
    ".markdownlint-cli2.jsonc": '{ "globs": [',
  });
  try {
    assertEquals(
      await loadMarkdownlintGlobExclusions(root, [".markdownlint-cli2.jsonc"]),
      [],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadMarkdownlintGlobExclusions: jsonc takes precedence over yaml", async () => {
  const root = await markdownlintRoot({
    ".markdownlint-cli2.jsonc": '{ "globs": ["!a/**"] }\n',
    ".markdownlint-cli2.yaml": 'globs:\n  - "!b/**"\n',
  });
  try {
    assertEquals(
      await loadMarkdownlintGlobExclusions(root, [
        ".markdownlint-cli2.jsonc",
        ".markdownlint-cli2.yaml",
      ]),
      ["!a/**"],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("planChangedFileChecks: nested deno root uses its own cwd and relative paths", () => {
  const result = planChangedFileChecks(
    ["sub/a.ts", "top.md"],
    ["sub/deno.json", "sub/a.ts"],
    { repoRoot: "/r", markdownlintBinary: null },
  );
  assert(result.ok);
  assertEquals(result.value.map((c) => [c.cwd, c.command]), [
    ["/r/sub", "deno fmt --check --permit-no-files 'a.ts'"],
    ["/r/sub", "deno lint --permit-no-files 'a.ts'"],
  ]);
});

Deno.test("planChangedFileChecks: cargo fmt when a .rs file changes", () => {
  const result = planChangedFileChecks(["crate/src/lib.rs"], [
    "crate/Cargo.toml",
  ], { repoRoot: "/r", markdownlintBinary: null });
  assert(result.ok);
  assertEquals(result.value.map((c) => [c.cwd, c.command]), [
    ["/r/crate", "cargo fmt --all --check"],
  ]);
});

Deno.test("planChangedFileChecks: a Cargo root with no changed .rs file gets no cargo fmt", () => {
  const tracked = ["Cargo.toml", "src/lib.rs", "README.md"];
  const opts = { repoRoot: "/r", markdownlintBinary: null };
  const untouched = planChangedFileChecks(["README.md"], tracked, opts);
  assert(untouched.ok);
  assert(untouched.value.every((c) => !c.command.includes("cargo")));
  const touched = planChangedFileChecks(["src/lib.rs"], tracked, opts);
  assert(touched.ok);
  assert(touched.value.some((c) => c.command === "cargo fmt --all --check"));
});

Deno.test("planChangedFileChecks: a uv project is gated once when a Python file, manifest or lock changes", () => {
  const tracked = ["tools/uv.lock", "tools/pyproject.toml", "tools/a.py"];
  const opts = { repoRoot: "/r", markdownlintBinary: null };
  for (
    const changed of [
      ["tools/a.py"],
      ["tools/pyproject.toml", "tools/uv.lock"],
      ["tools/pkg/.python-version"],
    ]
  ) {
    const result = planChangedFileChecks(changed, tracked, opts);
    assert(result.ok);
    assertEquals(result.value.map((c) => [c.cwd, c.command]), [
      ["/r/tools", "vibecoder python-gate"],
    ], changed.join());
  }
});

Deno.test("planChangedFileChecks: a deleted Python file still gates its uv project", () => {
  const result = planChangedFileChecks([], ["uv.lock"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cargoChanged: ["gone.py"],
  });
  assert(result.ok);
  assertEquals(result.value.map((c) => c.command), ["vibecoder python-gate"]);
});

Deno.test("planChangedFileChecks: Python outside a uv project gets no python-gate", () => {
  const opts = { repoRoot: "/r", markdownlintBinary: null };
  for (
    const [changed, tracked] of [
      [["other/b.py"], ["tools/uv.lock"]],
      [["a.py", "pyproject.toml"], ["pyproject.toml"]],
      [["tools/notes.txt"], ["tools/uv.lock"]],
    ]
  ) {
    const result = planChangedFileChecks(changed!, tracked!, opts);
    assert(result.ok);
    assertEquals(result.value, []);
  }
});

Deno.test("planChangedFileChecks: markdownlint configured but binary missing is an error", () => {
  const result = planChangedFileChecks(["a.md"], [".markdownlint-cli2.jsonc"], {
    repoRoot: "/r",
    markdownlintBinary: null,
  });
  assert(!result.ok);
  assert(result.error.includes("could not be found"));
});

Deno.test("planChangedFileChecks: no markdownlint config means no markdownlint check", () => {
  const result = planChangedFileChecks(["a.md"], ["deno.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
  });
  assert(result.ok);
  assertEquals(result.value.length, 1);
  assert(result.value[0]!.command.startsWith("deno fmt"));
});

Deno.test("planChangedFileChecks: unquotable path is an error naming the file", () => {
  const name = `we'ird"name.ts`;
  const result = planChangedFileChecks([name], ["deno.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
  });
  assert(!result.ok);
  assert(result.error.includes("we'ird"));
});

Deno.test("planChangedFileChecks: files outside the deno fmt/lint include are not checked", () => {
  const denoScopes = {
    ".": { fmt: { include: ["src/"] }, lint: { include: ["src/"] } },
  };
  const opts = { repoRoot: "/r", markdownlintBinary: null, denoScopes };
  const outOfScope = planChangedFileChecks(
    ["README.md", "scripts/x.ts"],
    ["deno.json", "README.md"],
    opts,
  );
  assert(outOfScope.ok);
  assertEquals(outOfScope.value, []);

  const mixed = planChangedFileChecks(
    ["README.md", "src/a.ts"],
    ["deno.json"],
    opts,
  );
  assert(mixed.ok);
  assertEquals(mixed.value.map((c) => c.command), [
    "deno fmt --check --permit-no-files 'src/a.ts'",
    "deno lint --permit-no-files 'src/a.ts'",
  ]);
});

Deno.test("planChangedFileChecks: an include of the config directory still plans deno fmt and lint", () => {
  for (const entry of [".", "./"]) {
    const result = planChangedFileChecks(
      ["README.md", "src/a.ts"],
      ["deno.json"],
      {
        repoRoot: "/r",
        markdownlintBinary: null,
        denoScopes: {
          ".": { fmt: { include: [entry] }, lint: { include: [entry] } },
        },
      },
    );
    assert(result.ok);
    assertEquals(result.value.map((c) => c.command), [
      "deno fmt --check --permit-no-files 'README.md' 'src/a.ts'",
      "deno lint --permit-no-files 'src/a.ts'",
    ]);
  }
});

Deno.test("planChangedFileChecks: a nested root filters against its own scope, relative to it", () => {
  const result = planChangedFileChecks(
    ["worker/deno/lib/a.ts", "worker/deno/README.md"],
    ["worker/deno/deno.json"],
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      denoScopes: { "worker/deno": { fmt: { include: ["lib/"] } } },
    },
  );
  assert(result.ok);
  assertEquals(result.value.map((c) => c.command), [
    "deno fmt --check --permit-no-files 'lib/a.ts'",
    "deno lint --permit-no-files 'lib/a.ts'",
  ]);
});

// ---- runPrePushGate against a real git repo --------------------------------

const GIT_ENV = [
  "-c",
  "user.email=t@e",
  "-c",
  "user.name=t",
  ...NO_HOST_HOOKS_ARGS,
];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...GIT_ENV, ...args],
    env: NO_HOST_GIT_CONFIG,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(new TextDecoder().decode(out.stderr));
  }
  return new TextDecoder().decode(out.stdout).trim();
}

/** Bare remote + clone with a pushed initial commit, then one local doc commit. */
async function makeRepoWithDocCommit(): Promise<
  { root: string; clone: string; stdin: string }
> {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-gate-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;
  await git(root, "init", "-q", "--bare", "-b", "main", remote);
  await git(root, "clone", "-q", remote, clone);
  await Deno.writeTextFile(`${clone}/deno.json`, "{}\n");
  await Deno.writeTextFile(`${clone}/.markdownlint-cli2.jsonc`, "{}\n");
  await git(clone, "add", ".");
  await git(clone, "commit", "-qm", "init");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  await Deno.writeTextFile(`${clone}/README.md`, "#Bad\n");
  await git(clone, "add", ".");
  await git(clone, "commit", "-qm", "docs");
  const sha = await git(clone, "rev-parse", "HEAD");
  return {
    root,
    clone,
    stdin: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
  };
}

const SHELLCHECK_WORKFLOW = (
  flags: string,
  version = STUB_SHELLCHECK_VERSION,
) =>
  `jobs:\n  lint:\n    env:\n      SHELLCHECK_VERSION: "${version}"\n    steps:\n      - run: |\n          find . -name "*.sh" -type f -exec shellcheck ${flags} {} +\n`;

const LEGACY_SHELLCHECK_ACTION_WORKFLOW = `jobs:
  lint:
    steps:
      - uses: ludeeus/action-shellcheck@00b27aa7cb85167568cb48a3838b75f4265f2bca
        with:
          scandir: .
          severity: warning
`;

const SYNCED_SHELLCHECK_WORKFLOW =
  WORKFLOW_SPECS.find((spec) => spec.id === "shellcheck")!.template;
const SYNCED_SHELLCHECK_VERSION = /SHELLCHECK_VERSION: "([0-9.]+)"/.exec(
  SYNCED_SHELLCHECK_WORKFLOW,
)![1]!;

Deno.test("ShellCheck discovers continued commands and refuses indirect invocations", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    const continued = SHELLCHECK_WORKFLOW("-e SC1091").replace(
      "-type f -exec",
      "-type f \\\n          -exec",
    );
    await Deno.writeTextFile(`${root}/${path}`, continued);
    const supported = await repoShellcheckPolicy(root, [path]);
    assert(supported.ok && supported.value !== null);
    assertEquals(supported.value.flags, ["-e", "SC1091"]);
    for (
      const command of [
        "docker run --rm koalaman/shellcheck:stable scripts/*.sh",
        "docker run --rm docker.io/koalaman/shellcheck:stable scripts/x.sh",
        "docker run --rm koalaman/shellcheck@sha256:abcdef scripts/x.sh",
        "docker container run --rm koalaman/shellcheck:stable scripts/x.sh",
        "bash -ec 'shellcheck scripts/x.sh'",
        "bash -e -c 'shellcheck scripts/x.sh'",
        "bash -c 'shellcheck scripts/*.sh'",
      ]
    ) {
      await Deno.writeTextFile(
        `${root}/${path}`,
        SHELLCHECK_WORKFLOW("").replace(/find .*$/m, command),
      );
      const result = await repoShellcheckPolicy(root, [path]);
      assert(!result.ok, command);
    }
    await Deno.writeTextFile(
      `${root}/check.sh`,
      "find . -name '*.sh' -type f \\\n -exec shellcheck {} +\n",
    );
    await Deno.writeTextFile(
      `${root}/${path}`,
      "jobs:\n  lint:\n    steps:\n      - run: ./check.sh\n",
    );
    const delegated = await repoShellcheckPolicy(root, [path, "check.sh"]);
    assert(!delegated.ok);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck skips scripts under symlinked parents and missing directory paths", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${clone}/h`);
    await commitShellcheckFiles(clone, { "h/x.sh": "echo ok\n" });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.remove(`${clone}/h`, { recursive: true });
    await Deno.mkdir(`${root}/outside`);
    await Deno.writeTextFile(`${root}/outside/x.sh`, "echo $1\n");
    await Deno.symlink(`${root}/outside`, `${clone}/h`);
    const seen: string[] = [];
    const opts = {
      cwd: clone,
      changed: ["h/x.sh"],
      tracked: [".github/workflows/validate-scripts.yml", "h/x.sh"],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    };
    const checked = await runAffectedShellcheckChecks(opts);
    assert(checked.ok);
    assertEquals(seen, []);
    const rechecked = await runAffectedShellcheckChecks({
      ...opts,
      changed: [".shellcheckrc"],
    });
    assert(rechecked.ok);
    assertEquals(seen, []);
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "replace directory with symlink");
    const pushed = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(pushed.ok, pushed.ok ? "" : pushed.error.message);
    assertEquals(seen, []);
    await Deno.remove(`${clone}/h`);
    await Deno.writeTextFile(`${clone}/h`, "replacement");
    const missing = await runAffectedShellcheckChecks(opts);
    assert(missing.ok);
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "replace directory with file");
    const replaced = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(replaced.ok, replaced.ok ? "" : replaced.error.message);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck policy rejects inherited options for action and find", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    for (
      const body of [
        SYNCED_SHELLCHECK_WORKFLOW + "\nenv:\n  SHELLCHECK_OPTS: -e SC2086\n",
        SHELLCHECK_WORKFLOW("").replace(
          "- run: |",
          "- env:\n          SHELLCHECK_OPTS: -e SC2086\n        run: |",
        ),
      ]
    ) {
      await Deno.writeTextFile(`${root}/${path}`, body);
      const result = await repoShellcheckPolicy(root, [path]);
      assert(!result.ok);
      assert(result.error.includes("SHELLCHECK_OPTS"));
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck action checks its scripts and skips symlinks on change and recheck", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/check.yml`,
      SYNCED_SHELLCHECK_WORKFLOW,
    );
    await Deno.writeTextFile(`${clone}/util.bash`, "echo $1\n");
    await Deno.writeTextFile(
      `${clone}/deploy`,
      "#!/usr/bin/env bash\necho $1\n",
      { mode: 0o755 },
    );
    await Deno.chmod(`${clone}/deploy`, 0o755);
    await Deno.writeTextFile(`${root}/outside`, "echo $1\n");
    await Deno.symlink(`${root}/outside`, `${clone}/x.sh`);
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "scripts");
    const tracked = [
      ".github/workflows/check.yml",
      "util.bash",
      "deploy",
      "x.sh",
    ];
    for (
      const changed of [["util.bash", "deploy", "x.sh"], [".shellcheckrc"]]
    ) {
      const seen: string[] = [];
      const result = await runAffectedShellcheckChecks({
        cwd: clone,
        changed,
        tracked,
        ...stubShellcheck(SYNCED_SHELLCHECK_VERSION),
        runner: recordingRunner(() => false, seen),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(seen.some((c) => c.includes("util.bash")));
      assert(seen.some((c) => c.includes("deploy")));
      assert(!seen.some((c) => c.includes("x.sh")));
    }
    const seen: string[] = [];
    const pushed = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(SYNCED_SHELLCHECK_VERSION),
      runner: recordingRunner(() => false, seen),
    });
    assert(pushed.ok, pushed.ok ? "" : pushed.error.message);
    assert(seen.some((c) => c.includes("util.bash")));
    assert(seen.some((c) => c.includes("deploy")));
    assert(!seen.some((c) => c.includes("x.sh")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate skips committed script symlinks on change and config recheck", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "real.sh": "#!/bin/sh\necho ok\n" });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(`${root}/outside`, "echo $1\n");
    await Deno.symlink(`${root}/outside`, `${clone}/x.sh`);
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "symlink");
    for (const recheck of [false, true]) {
      if (recheck) {
        await git(clone, "push", "-q", "origin", "HEAD:main");
        await Deno.writeTextFile(`${clone}/.shellcheckrc`, "disable=SC2086\n");
        await git(clone, "add", "-A");
        await git(clone, "commit", "-qm", "config");
      }
      const seen: string[] = [];
      const result = await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
        preFlightCommands: [],
        ...stubShellcheck(),
        runner: recordingRunner(() => false, seen),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(!seen.some((c) => c.includes("x.sh")));
      if (recheck) assert(seen.some((c) => c.includes("real.sh")));
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: a merge lists the paths it resolved, never the files it brings in from the base (PR #4898 review)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-merge-" });
  try {
    await git(root, "init", "-q", "-b", "main");
    await Deno.writeTextFile(`${root}/c.txt`, "1\n");
    await Deno.writeTextFile(`${root}/deno.json`, "{}\n");
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/.github/workflows/check.yml`,
      SYNCED_SHELLCHECK_WORKFLOW,
    );
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "init");
    await git(root, "checkout", "-q", "-b", "feat");
    await Deno.writeTextFile(`${root}/c.txt`, "feat\n");
    await Deno.writeTextFile(`${root}/own.sh`, "#!/bin/sh\necho ok\n");
    await Deno.writeTextFile(`${root}/own.ts`, "export const own = 1;\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "own change");
    await git(root, "checkout", "-q", "main");
    await Deno.writeTextFile(`${root}/c.txt`, "main\n");
    await Deno.writeTextFile(`${root}/base_bad.sh`, "#!/bin/sh\necho $1\n");
    await Deno.writeTextFile(`${root}/base_bad.ts`, "export const bad=1\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "base moves on");
    await git(root, "checkout", "-q", "feat");
    // The merge conflicts on c.txt; the resolution is the merge's own change.
    let conflicted = false;
    try {
      await git(root, "merge", "--no-commit", "main");
    } catch {
      conflicted = true;
    }
    assert(conflicted, "the fixture must conflict on c.txt");
    await Deno.writeTextFile(`${root}/c.txt`, "resolved\n");
    // A file only the merge commit introduces: no ordinary commit lists it, so
    // it appears solely when the merge's own diff is requested.
    await Deno.writeTextFile(`${root}/merge_only.sh`, "#!/bin/sh\necho ok\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "merge main");
    const files = await listPushedFiles(
      [{ localRef: "HEAD", localSha: "HEAD", remoteRef: "x", remoteSha: "0" }],
      root,
      defaultPrePushGit,
      "main",
    );
    assert(files.ok);
    assertEquals(files.value, ["c.txt", "merge_only.sh", "own.sh", "own.ts"]);
    const seen: string[] = [];
    const gate = await runPrePushGate({
      cwd: root,
      stdin: prePushInput(await git(root, "rev-parse", "HEAD")),
      baseRef: "main",
      preFlightCommands: [],
      ...stubShellcheck(SYNCED_SHELLCHECK_VERSION),
      runner: recordingRunner((command) => command.includes("base_bad"), seen),
    });
    assert(gate.ok, gate.ok ? "" : gate.error.message);
    assert(seen.some((command) => command.includes("own.sh")));
    assert(!seen.some((command) => command.includes("base_bad")));
    const formatted: string[] = [];
    const deps = createRepoFormatterDeps();
    deps.runCommand = (command) => {
      formatted.push(command.join(" "));
      return Promise.resolve({ exitCode: 0, output: "" });
    };
    const result = await formatBranchChanges(root, "main", deps);
    assertEquals(result.gitError, undefined);
    assert(formatted.some((command) => command.includes("own.ts")));
    assert(!formatted.some((command) => command.includes("base_bad")));
    assertEquals(
      await Deno.readTextFile(`${root}/base_bad.ts`),
      "export const bad=1\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck refuses an oversized configuration without reading it", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "real.sh": "#!/bin/sh\necho ok\n" });
    const config = await Deno.open(`${clone}/.shellcheckrc`, {
      write: true,
      create: true,
    });
    try {
      await config.truncate(1024 * 1024 + 1);
    } finally {
      config.close();
    }
    const seen: string[] = [];
    const result = await runAffectedShellcheckChecks({
      cwd: clone,
      changed: ["real.sh"],
      tracked: [
        ".github/workflows/validate-scripts.yml",
        "real.sh",
        ".shellcheckrc",
      ],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(!result.ok);
    assertStringIncludes(result.error.message, "exceeds policy size limit");
    assertEquals(seen, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck refuses a symlinked configuration without reading its target", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "real.sh": "#!/bin/sh\necho ok\n" });
    await Deno.writeTextFile(`${root}/outside`, "disable=SC2086\n");
    await Deno.symlink(`${root}/outside`, `${clone}/.shellcheckrc`);
    const seen: string[] = [];
    const result = await runAffectedShellcheckChecks({
      cwd: clone,
      changed: ["real.sh"],
      tracked: [
        ".github/workflows/validate-scripts.yml",
        "real.sh",
        ".shellcheckrc",
      ],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(!result.ok);
    assert(result.error.message.includes("not a regular file"));
    assertEquals(seen, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ShellCheck refuses a configuration below a symlinked directory", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(
      clone,
      { "real.sh": "echo ok\n" },
      "--rcfile h/shellcheckrc",
    );
    await Deno.mkdir(`${root}/outside`);
    await Deno.writeTextFile(
      `${root}/outside/shellcheckrc`,
      "disable=SC2086\n",
    );
    await Deno.symlink(`${root}/outside`, `${clone}/h`);
    const seen: string[] = [];
    const result = await runAffectedShellcheckChecks({
      cwd: clone,
      changed: ["real.sh"],
      tracked: [
        ".github/workflows/validate-scripts.yml",
        "real.sh",
        "h/shellcheckrc",
      ],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(!result.ok);
    assert(result.error.message.includes("not a regular file"));
    assertEquals(seen, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function commitShellcheckFiles(
  clone: string,
  files: Record<string, string>,
  flags = "-e SC1091 -e SC2034",
  version = STUB_SHELLCHECK_VERSION,
): Promise<string> {
  // Keep the unrelated doc commit on the remote so these fixtures need only
  // ShellCheck, as in the CI test shard which does not install markdownlint.
  await git(clone, "push", "-q", "origin", "HEAD:main");
  await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
  await Deno.writeTextFile(
    `${clone}/.github/workflows/validate-scripts.yml`,
    SHELLCHECK_WORKFLOW(flags, version),
  );
  for (const [path, contents] of Object.entries(files)) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    await Deno.mkdir(`${clone}/${dir}`, { recursive: true });
    await Deno.writeTextFile(`${clone}/${path}`, contents);
  }
  await git(clone, "add", "-A");
  await git(clone, "commit", "-qm", "add ShellCheck policy and scripts");
  return await git(clone, "rev-parse", "HEAD");
}

function prePushInput(tip: string): string {
  return `refs/heads/main ${tip} refs/heads/main ${ZERO}\n`;
}

function recordingRunner(
  failWhen: (command: string) => boolean,
  seen: string[],
): PreFlightRunner {
  return (command) => {
    seen.push(command);
    return Promise.resolve({
      started: true,
      code: failWhen(command) ? 1 : 0,
      stdout: "",
      stderr: failWhen(command) ? "boom" : "",
    });
  };
}

Deno.test("listPushedFiles: only files introduced by unpushed commits", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    const refs = parsePrePushRefs(stdin);
    assert(refs.ok);
    const files = await listPushedFiles(refs.value, clone, async (a, c) => {
      const out = await new Deno.Command("git", {
        args: a,
        env: NO_HOST_GIT_CONFIG,
        cwd: c,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const d = new TextDecoder();
      return {
        code: out.code,
        stdout: d.decode(out.stdout),
        stderr: d.decode(out.stderr),
      };
    });
    assert(files.ok);
    assertEquals(files.value, ["README.md"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: baseRef lists pushed commits ahead of the base; an option-like baseRef is refused (#3689)", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    // Model a WIP checkpoint push: origin/main now holds the docs commit. A
    // ref update, not a real push, so an ambient pre-push hook cannot refuse it.
    await git(clone, "update-ref", "refs/remotes/origin/main", "HEAD");
    const initSha = await git(clone, "rev-parse", "HEAD~1");
    const refs = parsePrePushRefs(stdin);
    assert(refs.ok);
    const run: PrePushGit = async (a, c) => {
      const out = await new Deno.Command("git", {
        args: a,
        env: NO_HOST_GIT_CONFIG,
        cwd: c,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const d = new TextDecoder();
      return {
        code: out.code,
        stdout: d.decode(out.stdout),
        stderr: d.decode(out.stderr),
      };
    };
    // Already on origin (a WIP checkpoint push): the default range is empty.
    const unpushedOnly = await listPushedFiles(refs.value, clone, run);
    assert(unpushedOnly.ok);
    assertEquals(unpushedOnly.value, []);
    // The whole-branch range still sees it.
    const ahead = await listPushedFiles(refs.value, clone, run, initSha);
    assert(ahead.ok);
    assertEquals(ahead.value, ["README.md"]);
    const unsafe = await listPushedFiles(refs.value, clone, run, "--all");
    assert(!unsafe.ok);
    assert(unsafe.error.includes("unsafe base ref"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: a committed symlink is not a regular file and is skipped", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.writeTextFile(`${clone}/target.md`, "# Target\n");
    await Deno.symlink("target.md", `${clone}/link.md`);
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "symlink");
    const sha = await git(clone, "rev-parse", "HEAD");
    const refs = parsePrePushRefs(
      `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
    );
    assert(refs.ok);
    const files = await listPushedFiles(refs.value, clone, async (a, c) => {
      const out = await new Deno.Command("git", {
        args: a,
        env: NO_HOST_GIT_CONFIG,
        cwd: c,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const d = new TextDecoder();
      return {
        code: out.code,
        stdout: d.decode(out.stdout),
        stderr: d.decode(out.stderr),
      };
    });
    assert(files.ok);
    assert(files.value.includes("target.md"));
    assert(!files.value.includes("link.md"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: a file behind a directory later replaced by a symlink is skipped (#4909)", async () => {
  const outside = await Deno.makeTempDir({ prefix: "vibe-pp-outside-" });
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.writeTextFile(`${outside}/file.json`, "{}\n");
    await Deno.mkdir(`${clone}/dir`);
    await Deno.writeTextFile(`${clone}/dir/file.json`, "{}\n");
    await Deno.mkdir(`${clone}/keep`);
    await Deno.writeTextFile(`${clone}/keep/ok.md`, "# Ok\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "nested");
    await git(clone, "rm", "-rq", "dir");
    await Deno.symlink(outside, `${clone}/dir`);
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "replace dir with symlink");
    const sha = await git(clone, "rev-parse", "HEAD");
    const refs = parsePrePushRefs(
      `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
    );
    assert(refs.ok);
    const files = await listPushedFiles(refs.value, clone, async (a, c) => {
      const out = await new Deno.Command("git", {
        args: a,
        env: NO_HOST_GIT_CONFIG,
        cwd: c,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const d = new TextDecoder();
      return {
        code: out.code,
        stdout: d.decode(out.stdout),
        stderr: d.decode(out.stderr),
      };
    });
    assert(files.ok);
    assertEquals(files.value, ["README.md", "keep/ok.md"]);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("runPrePushGate excludes files behind a replaced directory symlink (#4909)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${root}/outside`);
    await Deno.writeTextFile(`${root}/outside/notes.md`, "# Outside\n");
    await Deno.mkdir(`${clone}/dir`);
    await Deno.writeTextFile(`${clone}/dir/notes.md`, "# Inside\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "nested");
    await git(clone, "rm", "-rq", "dir");
    await Deno.symlink(`${root}/outside`, `${clone}/dir`);
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "replace directory");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      findMarkdownlint: () => Promise.resolve("/fake/markdownlint"),
      findCspell: () => Promise.resolve("/fake/cspell"),
      runner: recordingRunner(() => false, seen),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(seen.some((command) => command.includes("README.md")));
    assert(!seen.some((command) => command.includes("dir/notes.md")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: a symlinked checkout retains real files and skips escaping paths (#4909)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-linked-" });
  try {
    const clone = `${root}/clone`;
    const outside = `${root}/outside`;
    const link = `${root}/link`;
    await Deno.mkdir(`${clone}/keep`, { recursive: true });
    await Deno.mkdir(outside);
    await Deno.writeTextFile(`${clone}/README.md`, "# Readme\n");
    await Deno.writeTextFile(`${clone}/keep/ok.md`, "# Ok\n");
    await Deno.writeTextFile(`${outside}/file.json`, "{}\n");
    await Deno.symlink(outside, `${clone}/dir`);
    await Deno.symlink(clone, link);
    const refs = parsePrePushRefs(
      `refs/heads/main ${SHA_A} refs/heads/main ${ZERO}\n`,
    );
    assert(refs.ok);
    const files = await listPushedFiles(
      refs.value,
      link,
      () =>
        Promise.resolve({
          code: 0,
          stdout: "README.md\0keep/ok.md\0dir/file.json\0",
          stderr: "",
        }),
    );
    assert(files.ok);
    assertEquals(files.value, ["README.md", "keep/ok.md"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("listPushedFiles: an unresolvable checkout returns an Err naming the cause (#4909)", async () => {
  const missing = `${await Deno.makeTempDir({ prefix: "vibe-pp-gone-" })}/gone`;
  let expected = "";
  try {
    await Deno.realPath(missing);
  } catch (err) {
    assertInstanceOf(err, Error);
    expected = err.message;
  }
  assert(expected !== "");
  const sha = "a".repeat(40);
  const refs = parsePrePushRefs(
    `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
  );
  assert(refs.ok);
  const files = await listPushedFiles(
    refs.value,
    missing,
    () => Promise.resolve({ code: 0, stdout: "README.md\0", stderr: "" }),
  );
  assert(!files.ok);
  assertEquals(
    files.error,
    `could not resolve checkout ${JSON.stringify(missing)}: ${expected}`,
  );
  await Deno.remove(missing.slice(0, -"/gone".length), { recursive: true });
});

Deno.test("runPrePushGate: doc-only push blocked by failing markdownlint", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    const seen: string[] = [];
    const run = (fail: boolean) =>
      runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        runner: recordingRunner(
          (c) => fail && c.includes("/fake/mdl"),
          seen,
        ),
        findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      });

    const blocked = await run(true);
    assert(!blocked.ok);
    assertInstanceOf(blocked.error, PreFlightGateError);
    assertEquals(blocked.error.reason, "non-zero-exit");
    assert(blocked.error.command.includes("/fake/mdl"));

    const accepted = await run(false);
    assert(accepted.ok);
    assertEquals(accepted.value.checksRun.length, 2);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// The real markdownlint-cli2 as the production runner finds it, or null.
const markdownlintBinary = await findMarkdownlintBinary(
  Deno.cwd(),
  Deno.env.get("PATH") ?? "",
);

Deno.test(
  "runPrePushGate: markdownlint ignores Graft cards under .git (Issue #5238)",
  {
    // The CI test shard does not install markdownlint-cli2 (see
    // commitShellcheckFiles), so skip when no runnable binary is found.
    ignore: markdownlintBinary === null,
  },
  async () => {
    assert(markdownlintBinary !== null);
    const binary = markdownlintBinary;
    const root = await Deno.makeTempDir({ prefix: "vibe-pp-graft-" });
    try {
      const remote = `${root}/remote.git`;
      const clone = `${root}/clone`;
      await git(root, "init", "-q", "--bare", "-b", "main", remote);
      await git(root, "clone", "-q", remote, clone);
      await Deno.writeTextFile(
        `${clone}/.markdownlint-cli2.jsonc`,
        '{ "globs": ["**/*.md"] }\n',
      );
      await git(clone, "add", ".markdownlint-cli2.jsonc");
      await git(clone, "commit", "-qm", "init");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      const pushed = await git(clone, "rev-parse", "HEAD");
      // Untracked, so only the config glob can reach it; the push never sees it.
      await Deno.writeTextFile(`${clone}/other.md`, "#Bad\n");
      await Deno.mkdir(`${clone}/.git/graft`, { recursive: true });
      await Deno.writeTextFile(
        `${clone}/.git/graft/card.md`,
        "# Card\n\nVec<u64> <b>x</b>\n",
      );
      await Deno.writeTextFile(`${clone}/good.md`, "# Good\n\nText.\n");
      await git(clone, "add", "good.md");
      await git(clone, "commit", "-qm", "good docs");
      const tip = await git(clone, "rev-parse", "HEAD");
      const runGate = (sha: string) =>
        runPrePushGate({
          cwd: clone,
          stdin: `refs/heads/main ${sha} refs/heads/main ${pushed}\n`,
          preFlightCommands: [],
          findMarkdownlint: () => Promise.resolve(binary),
        });

      const ok = await runGate(tip);
      assert(ok.ok, ok.ok ? "" : ok.error.message);
      assert(
        ok.value.checksRun.some((c) =>
          c.includes("--no-globs") && c.includes("good.md")
        ),
      );

      await Deno.writeTextFile(`${clone}/bad.md`, "#Bad\n");
      await git(clone, "add", "bad.md");
      await git(clone, "commit", "-qm", "bad docs");
      const badTip = await git(clone, "rev-parse", "HEAD");
      const blocked = await runGate(badTip);
      assert(!blocked.ok);
      assertInstanceOf(blocked.error, PreFlightGateError);
      assert(blocked.error.command.includes("bad.md"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "runPrePushGate: markdownlint keeps a config's negated globs under --no-globs (Issue #5238)",
  {
    // The CI test shard does not install markdownlint-cli2 (see
    // commitShellcheckFiles), so skip when no runnable binary is found.
    ignore: markdownlintBinary === null,
  },
  async () => {
    assert(markdownlintBinary !== null);
    const binary = markdownlintBinary;
    const root = await Deno.makeTempDir({ prefix: "vibe-pp-vendor-" });
    try {
      const remote = `${root}/remote.git`;
      const clone = `${root}/clone`;
      await git(root, "init", "-q", "--bare", "-b", "main", remote);
      await git(root, "clone", "-q", remote, clone);
      await Deno.writeTextFile(
        `${clone}/.markdownlint-cli2.jsonc`,
        '{ "globs": ["**/*.md", "!vendor/**"] }\n',
      );
      await git(clone, "add", ".markdownlint-cli2.jsonc");
      await git(clone, "commit", "-qm", "init");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      const pushed = await git(clone, "rev-parse", "HEAD");
      await Deno.mkdir(`${clone}/vendor`, { recursive: true });
      await Deno.writeTextFile(`${clone}/vendor/x.md`, "#Bad\n");
      await Deno.writeTextFile(`${clone}/good.md`, "# Good\n\nText.\n");
      await git(clone, "add", "good.md", "vendor/x.md");
      await git(clone, "commit", "-qm", "docs and vendored docs");
      const tip = await git(clone, "rev-parse", "HEAD");
      const result = await runPrePushGate({
        cwd: clone,
        stdin: `refs/heads/main ${tip} refs/heads/main ${pushed}\n`,
        preFlightCommands: [],
        findMarkdownlint: () => Promise.resolve(binary),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(
        result.value.checksRun.some((c) => c.includes("'!vendor/**'")),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

for (const extension of ["cjs", "mjs"]) {
  Deno.test(
    `runPrePushGate: markdownlint preserves ${extension} exclusions (Issue #5238)`,
    {
      // The CI test shard does not install markdownlint-cli2 (see
      // commitShellcheckFiles), so skip when no runnable binary is found.
      ignore: markdownlintBinary === null,
    },
    async () => {
      assert(markdownlintBinary !== null);
      const binary = markdownlintBinary;
      const root = await Deno.makeTempDir({ prefix: "vibe-pp-vendor-" });
      try {
        const remote = `${root}/remote.git`;
        const clone = `${root}/clone`;
        await git(root, "init", "-q", "--bare", "-b", "main", remote);
        await git(root, "clone", "-q", remote, clone);
        await Deno.writeTextFile(
          `${clone}/.markdownlint-cli2.${extension}`,
          `${
            extension === "cjs" ? "module.exports =" : "export default"
          } { globs: ["**/*.md", "!vendor/**"] };\n`,
        );
        await git(clone, "add", `.markdownlint-cli2.${extension}`);
        await git(clone, "commit", "-qm", "init");
        await git(clone, "push", "-q", "origin", "HEAD:main");
        const pushed = await git(clone, "rev-parse", "HEAD");
        await Deno.mkdir(`${clone}/vendor`, { recursive: true });
        await Deno.writeTextFile(`${clone}/vendor/x.md`, "#Bad\n");
        await Deno.writeTextFile(`${clone}/good.md`, "# Good\n\nText.\n");
        await git(clone, "add", "good.md", "vendor/x.md");
        await git(clone, "commit", "-qm", "docs and vendored docs");
        const tip = await git(clone, "rev-parse", "HEAD");
        const result = await runPrePushGate({
          cwd: clone,
          stdin: `refs/heads/main ${tip} refs/heads/main ${pushed}\n`,
          preFlightCommands: [],
          findMarkdownlint: () => Promise.resolve(binary),
        });
        assert(result.ok, result.ok ? "" : result.error.message);
        await Deno.mkdir(`${clone}/.git/graft`, { recursive: true });
        await Deno.writeTextFile(`${clone}/.git/graft/card.md`, "#Bad\n");
        await Deno.writeTextFile(`${clone}/other.md`, "#Bad\n");
        const isolated = await runPrePushGate({
          cwd: clone,
          stdin: `refs/heads/main ${tip} refs/heads/main ${pushed}\n`,
          preFlightCommands: [],
          findMarkdownlint: () => Promise.resolve(binary),
        });
        assert(isolated.ok, isolated.ok ? "" : isolated.error.message);
        await Deno.writeTextFile(`${clone}/bad.md`, "#Bad\n");
        await git(clone, "add", "bad.md");
        await git(clone, "commit", "-qm", "invalid unexcluded Markdown");
        const badTip = await git(clone, "rev-parse", "HEAD");
        const blocked = await runPrePushGate({
          cwd: clone,
          stdin: `refs/heads/main ${badTip} refs/heads/main ${pushed}\n`,
          preFlightCommands: [],
          findMarkdownlint: () => Promise.resolve(binary),
        });
        assert(!blocked.ok);
        assertInstanceOf(blocked.error, PreFlightGateError);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test("runPrePushGate: deleted scripts are not passed to ShellCheck", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "gone.sh": "#!/bin/sh\ntrue\n" });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.remove(`${clone}/gone.sh`);
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "delete shell script");
    const tip = await git(clone, "rev-parse", "HEAD");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      runner: recordingRunner(() => false, seen),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun, []);
    assert(!seen.some((command) => command.includes("shellcheck")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: paths outside CI's .sh selection are excluded", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "baseline.sh": "#!/bin/sh\ntrue\n" });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(`${clone}/notes.txt`, "not a shell script\n");
    await git(clone, "add", "notes.txt");
    await git(clone, "commit", "-qm", "change a non-shell path");
    const tip = await git(clone, "rev-parse", "HEAD");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      runner: recordingRunner(() => false, seen),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun, []);
    assert(!seen.some((command) => command.includes("shellcheck")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate selects nearest tracked config and respects explicit rcfile", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${clone}/scripts/deep`, { recursive: true });
    let tip = await commitShellcheckFiles(clone, {
      "a.sh": "#!/bin/sh\ntrue\n",
      "scripts/b.sh": "#!/bin/sh\ntrue\n",
      "scripts/deep/c.sh": "#!/bin/sh\ntrue\n",
      ".shellcheckrc": "disable=SC2086\n",
      "scripts/.shellcheckrc": "disable=SC2034\n",
    });
    const run = (sha: string) =>
      runPrePushGate({
        cwd: clone,
        stdin: prePushInput(sha),
        preFlightCommands: [],
        ...stubShellcheck(),
        runner: recordingRunner(() => false, []),
      });
    const result = await run(tip);
    assert(result.ok, result.ok ? "" : result.error.message);
    const commands = result.value.checksRun.filter((c) =>
      c.includes("shellcheck")
    );
    for (
      const [script, config] of [["a.sh", ".shellcheckrc"], [
        "scripts/b.sh",
        "scripts/.shellcheckrc",
      ], ["scripts/deep/c.sh", "scripts/.shellcheckrc"]]
    ) {
      assert(
        commands.some((c) =>
          c.includes(`'${script}'`) && c.includes(`'--rcfile' '${config}'`)
        ),
        commands.join("\n"),
      );
    }
    await Deno.writeTextFile(
      `${clone}/.github/workflows/validate-scripts.yml`,
      SHELLCHECK_WORKFLOW("--rcfile .shellcheckrc"),
    );
    await git(clone, "add", ".github/workflows/validate-scripts.yml");
    await git(clone, "commit", "-qm", "explicit config");
    tip = await git(clone, "rev-parse", "HEAD");
    const explicit = await run(tip);
    assert(explicit.ok, explicit.ok ? "" : explicit.error.message);
    for (
      const command of explicit.value.checksRun.filter((c) =>
        c.includes("shellcheck")
      )
    ) {
      assertEquals(command.match(/--rcfile/g)?.length, 1);
      assert(!command.includes("--norc"));
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a changed ShellCheck config rechecks every tracked script", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, {
      "one.sh": "#!/bin/sh\necho $1\n",
      "two scripts.sh": "#!/bin/sh\ntrue\n",
    });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(`${clone}/.shellcheckrc`, "disable=SC2086\n");
    await git(clone, "add", ".shellcheckrc");
    await git(clone, "commit", "-qm", "change ShellCheck config");
    const tip = await git(clone, "rev-parse", "HEAD");
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, []),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    const command = result.value.checksRun.filter((value) =>
      value.includes("shellcheck")
    ).join("\n");
    assert(command);
    assert(command.includes("one.sh"), command);
    assert(command.includes("two scripts.sh"), command);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: nested ShellCheck config changes recheck tracked scripts", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${clone}/scripts`, { recursive: true });
    await Deno.mkdir(`${clone}/other`, { recursive: true });
    await commitShellcheckFiles(clone, {
      "scripts/one.sh": "#!/bin/sh\necho $1\n",
      "other/two.sh": "#!/bin/sh\ntrue\n",
    });
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.mkdir(`${clone}/scripts`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/scripts/.shellcheckrc`,
      "disable=SC2086\n",
    );
    await git(clone, "add", "scripts/.shellcheckrc");
    await git(clone, "commit", "-qm", "change nested ShellCheck config");
    const tip = await git(clone, "rev-parse", "HEAD");
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, []),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    const command = result.value.checksRun.filter((value) =>
      value.includes("shellcheck")
    ).join("\n");
    assert(command);
    assert(command.includes("scripts/one.sh"), command);
    assert(command.includes("other/two.sh"), command);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: unsupported ShellCheck workflow is an incomplete infrastructure result", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(
      clone,
      { "script.sh": "#!/bin/sh\ntrue\n" },
      "*.sh",
    );
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("unsupported"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: an indirect repository ShellCheck gate is run, not silently skipped (Issue #5046)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, {
      "script.sh": "#!/bin/sh\ntrue\n",
    });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/validate-scripts.yml`,
      "jobs:\n  lint:\n    steps:\n      - run: ./quality.sh\n",
    );
    await Deno.writeTextFile(
      `${clone}/quality.sh`,
      "#!/bin/bash\nshellcheck -e SC1091 *.sh\n",
    );
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "delegate shellcheck to gate script");
    const tip = await git(clone, "rev-parse", "HEAD");
    // Issue #5046: the delegated script is run as CI runs it, not refused.
    const seen: string[] = [];
    const stepRun = "bash --noprofile --norc -eo pipefail ";
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner((command) => command.startsWith(stepRun), seen),
    });
    assert(seen.some((c) => c.startsWith(stepRun)), JSON.stringify(seen));
    assert(!result.ok);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a missing rcfile is an incomplete infrastructure result", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(
      clone,
      { "script.sh": "#!/bin/sh\ntrue\n" },
      "--rcfile missing-shellcheckrc",
    );
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(
      result.error.message.includes("cannot read ShellCheck configuration"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a missing ShellCheck tool recovers and revalidates", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(clone, {
      "clean.sh": "#!/bin/sh\ntrue\n",
    });
    const stub = stubShellcheck();
    const missing = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stub,
      findShellcheck: () => Promise.resolve(null),
    });
    assert(!missing.ok);
    assertInstanceOf(missing.error, PrePushGateInfrastructureError);
    assert(missing.error.message.includes("could not be found"));

    const seen: string[] = [];
    const recovered = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stub,
      runner: recordingRunner(() => false, seen),
    });
    assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    assert(
      seen.some((command) =>
        command.includes("/stub/shellcheck") && command.includes("clean.sh")
      ),
      seen.join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI and worker ShellCheck version mismatch is incomplete", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(
      clone,
      { "clean.sh": "#!/bin/sh\ntrue\n" },
    );
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stubShellcheck("9.9.9"),
      runner: recordingRunner(() => false, seen),
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("version mismatch"));
    assert(
      result.error.message.includes(`CI requires ${STUB_SHELLCHECK_VERSION}`),
    );
    assert(result.error.message.includes("worker has 9.9.9"));
    assertEquals(seen, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** A container manifest pinning only ShellCheck. */
const shellcheckManifest = (version: string) =>
  JSON.stringify({ toolchains: [{ id: "shellcheck", version }] });

Deno.test("runPrePushGate: a branch that raises the image's ShellCheck pin is pushed from the old image, for CI's candidate image to check (Issue #6017)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(clone, {
      "changed.sh": "#!/bin/sh\ntrue\n",
      "container/tools.json": shellcheckManifest(STUB_SHELLCHECK_VERSION),
    });
    const push = (
      opts: {
        fails?: boolean;
        image?: string | null;
        installed?: string;
        seen?: string[];
      },
    ) =>
      runPrePushGate({
        cwd: clone,
        stdin: prePushInput(tip),
        preFlightCommands: [],
        ...stubShellcheck(opts.installed ?? "0.11.0"),
        imageShellcheckPin: () =>
          Promise.resolve(opts.image === undefined ? "0.11.0" : opts.image),
        runner: recordingRunner(
          (command) =>
            opts.fails === true && command.includes("/stub/shellcheck"),
          opts.seen ?? [],
        ),
      });

    const seen: string[] = [];
    const moved = await push({ seen });
    assert(moved.ok, moved.ok ? "" : moved.error.message);
    // The old image still lints, and the outstanding version is reported.
    assert(seen.some((command) => command.includes("/stub/shellcheck")));
    assert(
      moved.value.checksRun.some((check) =>
        check.includes(`ShellCheck ${STUB_SHELLCHECK_VERSION}`) &&
        check.includes("candidate image") && check.includes("0.11.0")
      ),
      moved.value.checksRun.join("\n"),
    );

    // A finding under the old version is a real lint failure, not a pass.
    const finding = await push({ fails: true });
    assert(!finding.ok);
    assertInstanceOf(finding.error, PreFlightGateError);

    // Anything that is not the unmodified image keeps the version check: a
    // host run (no image pin), a binary replaced inside the image, or an
    // unreadable version.
    for (
      const opts of [
        { image: null },
        { installed: "0.10.0" },
        { installed: "unknown" },
      ]
    ) {
      const refused = await push(opts);
      assert(!refused.ok, JSON.stringify(opts));
      assertInstanceOf(refused.error, PrePushGateInfrastructureError);
      assertStringIncludes(refused.error.message, "version mismatch");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI pin the branch's own container manifest does not deliver is still a version mismatch (Issue #6017)", async () => {
  for (
    const manifest of [shellcheckManifest("0.11.0"), "not json", undefined]
  ) {
    const { root, clone } = await makeRepoWithDocCommit();
    try {
      const tip = await commitShellcheckFiles(clone, {
        "changed.sh": "#!/bin/sh\ntrue\n",
        ...(manifest === undefined ? {} : { "container/tools.json": manifest }),
      });
      const seen: string[] = [];
      const result = await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(tip),
        preFlightCommands: [],
        ...stubShellcheck("0.11.0"),
        imageShellcheckPin: () => Promise.resolve("0.11.0"),
        runner: recordingRunner(() => false, seen),
      });
      assert(!result.ok, String(manifest));
      assertStringIncludes(result.error.message, "version mismatch");
      assertEquals(seen, []);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runningImageShellcheckPin: the pin is the worker checkout's inside the image and absent on a host (Issue #6017)", async () => {
  const manifest = JSON.parse(
    await Deno.readTextFile(
      new URL("../../../container/tools.json", import.meta.url),
    ),
  ) as { toolchains: { id: string; version: string }[] };
  const pinned = manifest.toolchains.find((t) => t.id === "shellcheck")!;
  assertEquals(
    await runningImageShellcheckPin((name) =>
      name === "VIBE_IMAGE_AGENT_PROVIDERS" ? "claude" : undefined
    ),
    pinned.version,
  );
  assertEquals(await runningImageShellcheckPin(() => undefined), null);
});

Deno.test("runPrePushGate: a doc outside the repo's deno fmt include is not deno-checked", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    await Deno.writeTextFile(
      `${clone}/deno.json`,
      '{ // scoped\n "fmt": {"include": ["src/"]}, "lint": {"include": ["src/"]} }\n',
    );
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: recordingRunner(() => false, seen),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
    });
    assert(result.ok);
    // Only markdownlint ran: README.md is outside fmt.include.
    assertEquals(result.value.checksRun.length, 1);
    assert(result.value.checksRun[0]?.includes("/fake/mdl"));
    assert(!seen.some((c) => c.startsWith("deno ")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const SCOPED =
  '{ "fmt": {"include": ["src/"]}, "lint": {"include": ["src/"]} }';

/** Run the gate over the doc-commit repo and return the deno commands run. */
async function denoCommandsRun(
  setup: (clone: string) => Promise<void>,
): Promise<string[]> {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    await setup(clone);
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: recordingRunner(() => false, seen),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
    });
    assert(result.ok);
    return seen.filter((c) => c.startsWith("deno "));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

for (
  const mode of [{}, {
    repairChecksWithCiCargo: true,
  }]
) {
  Deno.test(`runPrePushGate: an unparseable deno.json blocks validation in mode ${JSON.stringify(mode)}`, async () => {
    const { root, clone, stdin } = await makeRepoWithDocCommit();
    try {
      const runGate = () =>
        runPrePushGate({
          cwd: clone,
          stdin,
          preFlightCommands: [],
          runner: recordingRunner(() => false, []),
          findMarkdownlint: () => Promise.resolve("/fake/mdl"),
          ...mode,
        });
      assert((await runGate()).ok);
      await Deno.writeTextFile(`${clone}/deno.json`, "{ not json");
      // Scope discovery keeps its unfiltered fallback; validation cannot.
      assertEquals(await loadDenoScopes(clone, ["deno.json"]), {});
      const result = await runGate();
      assert(!result.ok);
      assertEquals(
        result.error.message,
        "cannot parse deno.json; unit tests were not checked",
      );
      assert(!(result.error instanceof PrePushGateInfrastructureError));
      await Deno.writeTextFile(`${clone}/deno.json`, "{}");
      assert((await runGate()).ok);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("runPrePushGate: a deno.jsonc alone supplies the scope", async () => {
  const ran = await denoCommandsRun(async (clone) => {
    await Deno.remove(`${clone}/deno.json`);
    await Deno.writeTextFile(`${clone}/deno.jsonc`, SCOPED);
  });
  assertEquals(ran, []);
});

Deno.test("runPrePushGate: deno.json wins over a deno.jsonc beside it", async () => {
  const ran = await denoCommandsRun(async (clone) => {
    await Deno.writeTextFile(`${clone}/deno.json`, SCOPED);
    await Deno.writeTextFile(`${clone}/deno.jsonc`, "{}");
  });
  assertEquals(ran, []);
  const unscoped = await denoCommandsRun(async (clone) => {
    await Deno.writeTextFile(`${clone}/deno.json`, "{}");
    await Deno.writeTextFile(`${clone}/deno.jsonc`, SCOPED);
  });
  assertEquals(unscoped, ["deno fmt --check --permit-no-files 'README.md'"]);
});

Deno.test("runPrePushGate: pre-flight failure blocks after changed-file checks ran", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: ["make-it-fail"],
      runner: recordingRunner((c) => c === "make-it-fail", seen),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assertEquals(result.error.reason, "non-zero-exit");
    assertEquals(result.error.command, "make-it-fail");
    assertEquals(seen.length, 3);
    assertEquals(seen[2], "make-it-fail");
    assert(seen[0]!.startsWith("deno fmt"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: git log failure is an error", async () => {
  const failing: PrePushGit = () =>
    Promise.resolve({ code: 128, stdout: "", stderr: "fatal: nope" });
  const result = await runPrePushGate({
    cwd: "/nonexistent",
    stdin: `refs/heads/main ${SHA_A} refs/heads/main ${SHA_B}\n`,
    preFlightCommands: [],
    git: failing,
  });
  assert(!result.ok);
  assert(result.error.message.includes("git log failed"));
  // The lookup failed; nothing was decided about the branch (PR #3716 review).
  assertInstanceOf(result.error, PrePushGateInfrastructureError);
});

Deno.test("runPrePushGate: malformed hook input is not infrastructure (PR #3716 review)", async () => {
  const result = await runPrePushGate({
    cwd: "/x",
    stdin: "garbage",
    preFlightCommands: [],
  });
  assert(!result.ok);
  assert(!(result.error instanceof PrePushGateInfrastructureError));
});

Deno.test("runPrePushGate: malformed hook input is an error", async () => {
  const result = await runPrePushGate({
    cwd: "/x",
    stdin: "garbage",
    preFlightCommands: [],
  });
  assert(!result.ok);
});

Deno.test("runPrePushGate: git ls-files failure is an error", async () => {
  const makeGit = (lsFilesCode: number): PrePushGit => (args) => {
    if (args[0] === "ls-files") {
      return Promise.resolve({
        code: lsFilesCode,
        stdout: "",
        stderr: lsFilesCode === 0 ? "" : "fatal: index corrupt",
      });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const input = {
    cwd: "/nonexistent",
    stdin: `refs/heads/main ${SHA_A} refs/heads/main ${SHA_B}\n`,
    preFlightCommands: [],
  };
  const failed = await runPrePushGate({ ...input, git: makeGit(128) });
  assert(!failed.ok);
  assert(failed.error.message.includes("ls-files"));
  assert(failed.error.message.includes("index corrupt"));
  assertInstanceOf(failed.error, PrePushGateInfrastructureError);

  const accepted = await runPrePushGate({ ...input, git: makeGit(0) });
  assert(accepted.ok);
});

Deno.test("defaultPrePushGit: a nonexistent working directory fails closed", async () => {
  const result = await defaultPrePushGit(
    ["status"],
    "/nonexistent/vibe-pre-push-dir",
  );
  assert(result.code !== 0);
  assert(result.stderr.trim().length > 0);

  const dir = await Deno.makeTempDir({ prefix: "pre_push_default_git_" });
  try {
    const ok = await defaultPrePushGit(["--version"], dir);
    assertEquals(ok.code, 0);
    assert(ok.stdout.startsWith("git version"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- cspell (Issue #3689) ---------------------------------------------------

Deno.test("planChangedFileChecks: cspell config and a changed .md plans cspell with the files", () => {
  const result = planChangedFileChecks(
    ["pr-summary-1.md", "x.rs"],
    ["cspell.json"],
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      cspellBinary: "/r/bin/cspell",
      cspellInCi: true,
    },
  );
  assert(result.ok);
  const check = result.value.find((c) => c.label === "cspell");
  assert(check !== undefined);
  assertEquals(
    check.command,
    "'/r/bin/cspell' --no-progress --no-summary --no-must-find-files " +
      "'pr-summary-1.md'",
  );
  assertEquals(check.cwd, "/r");
});

Deno.test("planChangedFileChecks: a docs/cspell.json config is passed with --config", () => {
  const result = planChangedFileChecks(["CHANGELOG.md"], ["docs/cspell.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cspellBinary: "/r/bin/cspell",
    cspellInCi: true,
  });
  assert(result.ok);
  assert(result.value[0]!.command.includes("--config docs/cspell.json "));
});

Deno.test("planChangedFileChecks: no cspell config means no cspell check", () => {
  const result = planChangedFileChecks(["a.md"], ["README.md"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cspellBinary: null,
    cspellInCi: true,
  });
  assert(result.ok);
  assertEquals(result.value, []);
});

Deno.test("planChangedFileChecks: cspell configured but binary missing is an error naming cspell", () => {
  const result = planChangedFileChecks(["a.md"], ["cspell.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cspellBinary: null,
    cspellInCi: true,
  });
  assert(!result.ok);
  assert(result.error.includes("cspell"));
});

Deno.test("planChangedFileChecks: only non-spellchecked extensions means no cspell check", () => {
  const result = planChangedFileChecks(["src/a.rs"], ["cspell.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cspellBinary: null,
    cspellInCi: true,
  });
  assert(result.ok);
  assertEquals(result.value, []);
});

Deno.test("planChangedFileChecks: cspell config but repo CI does not run cspell plans no check and is not blocked", () => {
  const result = planChangedFileChecks(["notes.md"], ["cspell.json"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    cspellBinary: null,
    cspellInCi: false,
  });
  assert(result.ok);
  assertEquals(result.value.find((c) => c.label === "cspell"), undefined);
});

Deno.test("repoCiRunsCspell: a workflow run step naming cspell counts", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/.github/workflows/spell.yml`,
      'jobs:\n  spell:\n    steps:\n      - run: npx cspell "**/*.md"\n',
    );
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/spell.yml"]),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("repoCiRunsCspell: a commented-out cspell step does not count", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/.github/workflows/ci.yml`,
      "jobs:\n  test:\n    steps:\n      # - run: cspell .\n      - run: deno test\n",
    );
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/ci.yml"]),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("repoCiRunsCspell: a tracked file outside .github/workflows/ or not YAML does not count", async () => {
  const dir = await Deno.makeTempDir();
  const body = "jobs:\n  spell:\n    steps:\n      - run: npx cspell .\n";
  try {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.mkdir(`${dir}/ci`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.github/workflows/real.yml`, body);
    await Deno.writeTextFile(`${dir}/ci/spell.yml`, body);
    await Deno.writeTextFile(`${dir}/.github/workflows/notes.md`, body);
    // Positive control: the same text in a tracked workflow YAML counts.
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/real.yml"]),
      true,
    );
    // Prefix filter: a YAML outside .github/workflows/ is another CI system's.
    assertEquals(await repoCiRunsCspell(dir, ["ci/spell.yml"]), false);
    // Extension filter: a non-YAML file under .github/workflows/ is not a workflow.
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/notes.md"]),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("repoCiRunsCspell: a tracked workflow that cannot be read is skipped", async () => {
  assertEquals(
    await repoCiRunsCspell("/nonexistent", [".github/workflows/x.yml"]),
    false,
  );
});

const CSPELL_STEP = "jobs:\n  spell:\n    steps:\n      - run: npx cspell .\n";

Deno.test("repoCiRunsCspell: a symlinked workflow outside the checkout does not count", async () => {
  const outside = await Deno.makeTempDir();
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${outside}/ci.yml`, CSPELL_STEP);
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.symlink(`${outside}/ci.yml`, `${dir}/.github/workflows/ci.yml`);
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/ci.yml"]),
      false,
    );
    // Positive control: the same text as a regular file counts.
    await Deno.writeTextFile(`${dir}/.github/workflows/real.yml`, CSPELL_STEP);
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/real.yml"]),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("repoCiRunsCspell: a backslash-named symlink beside a decoy directory does not count", async () => {
  const outside = await Deno.makeTempDir();
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${outside}/ci.yml`, CSPELL_STEP);
    // Decoy regular file at the path a backslash-splitting reader would lstat.
    await Deno.mkdir(`${dir}/.github/workflows/x`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.github/workflows/x/y.yml`, CSPELL_STEP);
    // The tracked name is one backslash-containing filename, symlinked out.
    await Deno.symlink(
      `${outside}/ci.yml`,
      `${dir}/.github/workflows/x\\y.yml`,
    );
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/x\\y.yml"]),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("repoCiRunsCspell: a workflow over the size cap does not count", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    // Comment padding after the cspell step, so only the size cap refuses it.
    const padding = "#\n".repeat(MAX_REPO_FILE_BYTES / 2 + 1);
    await Deno.writeTextFile(
      `${dir}/.github/workflows/big.yml`,
      CSPELL_STEP + padding,
    );
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/big.yml"]),
      false,
    );
    // Positive control: without the padding the cspell step counts.
    await Deno.writeTextFile(`${dir}/.github/workflows/small.yml`, CSPELL_STEP);
    assertEquals(
      await repoCiRunsCspell(dir, [".github/workflows/small.yml"]),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadDenoScopes: a symlinked deno.json outside the checkout is ignored", async () => {
  const outside = await Deno.makeTempDir();
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${outside}/deno.json`, '{"exclude":["src/"]}');
    await Deno.symlink(`${outside}/deno.json`, `${dir}/deno.json`);
    assertEquals(await loadDenoScopes(dir, ["deno.json"]), {});
    // Positive control: the same text as a regular file supplies the scope.
    await Deno.remove(`${dir}/deno.json`);
    await Deno.writeTextFile(`${dir}/deno.json`, '{"exclude":["src/"]}');
    assertEquals(await loadDenoScopes(dir, ["deno.json"]), {
      ".": { exclude: ["src/"], fmt: undefined, lint: undefined },
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("loadDenoScopes: an oversized deno.json is ignored", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const pad = "x".repeat(MAX_REPO_FILE_BYTES);
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      `{"exclude":["src/"],"pad":"${pad}"}`,
    );
    assertEquals(await loadDenoScopes(dir, ["deno.json"]), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflowRunsCspell: a block-scalar run step that calls cspell counts", () => {
  const yml =
    'jobs:\n  spell:\n    steps:\n      - name: Spell\n        run: |\n          npm ci\n          npx cspell --config docs/cspell.json "**/*.md"\n';
  assert(workflowRunsCspell(yml));
});

Deno.test("workflowRunsCspell: GRQ's cspell-action uses step counts", () => {
  const yml =
    "jobs:\n  spell:\n    steps:\n      - uses: streetsidesoftware/cspell-action@v6\n";
  assert(workflowRunsCspell(yml));
});

Deno.test("workflowRunsCspell: block-scalar and single-line steps without cspell do not count", () => {
  assert(
    !workflowRunsCspell(
      "jobs:\n  test:\n    steps:\n      - run: |\n          deno test\n          deno lint\n      - run: deno fmt --check\n",
    ),
  );
});

Deno.test("workflowRunsCspell: a commented-out cspell step inside a block does not count", () => {
  assert(
    !workflowRunsCspell(
      "jobs:\n  test:\n    steps:\n      - run: |\n          deno test\n          # npx cspell .\n",
    ),
  );
});

// Each test below goes red when one branch of workflowRunsCspell is broken
// (PR #3716 review): the block end, the blank-line skip, and the block header.
Deno.test("workflowRunsCspell: a single-line cspell step after a block-scalar step counts", () => {
  assert(
    workflowRunsCspell(
      'jobs:\n  test:\n    steps:\n      - run: |\n          npm ci\n      - run: npx cspell "**/*.md"\n',
    ),
  );
});

Deno.test("workflowRunsCspell: a blank line inside a block does not end it", () => {
  assert(
    workflowRunsCspell(
      'jobs:\n  test:\n    steps:\n      - run: |\n          npm ci\n\n          npx cspell "**/*.md"\n',
    ),
  );
});

Deno.test("workflowRunsCspell: block headers with chomping or indent indicators are blocks", () => {
  for (const header of ["|-", ">", ">-", "|+", "|2"]) {
    assert(
      workflowRunsCspell(
        `jobs:\n  test:\n    steps:\n      - run: ${header}\n          npx cspell "**/*.md"\n`,
      ),
      `header ${header}`,
    );
  }
});

Deno.test("runPrePushGate: a cspell config with no CI cspell step is not blocked and never looks for cspell", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${clone}/docs`, { recursive: true });
    await Deno.writeTextFile(`${clone}/docs/cspell.json`, "{}\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "nested cspell config");
    const tip = await git(clone, "rev-parse", "HEAD");
    let looked = false;
    const result = await runPrePushGate({
      cwd: clone,
      stdin: stdin.replace(
        / [0-9a-f]{40} refs\/heads\/main/,
        ` ${tip} refs/heads/main`,
      ),
      preFlightCommands: [],
      runner: recordingRunner(() => false, []),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      findCspell: () => {
        looked = true;
        return Promise.resolve(null);
      },
    });
    assert(!looked, "cspell must not be looked up when CI does not run it");
    assert(
      result.ok,
      `the push must not be blocked on cspell: ${
        result.ok ? "" : result.error.message
      }`,
    );
    assert(
      !result.value.checksRun.some((c) => c.includes("--no-must-find-files")),
      `no cspell check may be planned: ${
        JSON.stringify(result.value.checksRun)
      }`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a cspell config with a GRQ-style cspell-action step is blocked when cspell is missing", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    await Deno.mkdir(`${clone}/docs`, { recursive: true });
    await Deno.writeTextFile(`${clone}/docs/cspell.json`, "{}\n");
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/spell.yml`,
      "jobs:\n  spell:\n    steps:\n      - uses: streetsidesoftware/cspell-action@v6\n",
    );
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "cspell config and CI");
    const tip = await git(clone, "rev-parse", "HEAD");
    const result = await runPrePushGate({
      cwd: clone,
      stdin: stdin.replace(
        / [0-9a-f]{40} refs\/heads\/main/,
        ` ${tip} refs/heads/main`,
      ),
      preFlightCommands: [],
      runner: recordingRunner(() => false, []),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      findCspell: () => Promise.resolve(null),
    });
    assert(!result.ok, "CI runs cspell, so a missing binary must block");
    assert(result.error.message.includes("cspell"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a failing cspell blocks the push", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    await Deno.writeTextFile(`${clone}/cspell.json`, "{}\n");
    // The repo's own CI runs cspell, so the gate must run it too.
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/spell.yml`,
      'jobs:\n  spell:\n    steps:\n      - run: npx cspell "**/*.md"\n',
    );
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "cspell config and CI");
    const tip = await git(clone, "rev-parse", "HEAD");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: stdin.replace(
        / [0-9a-f]{40} refs\/heads\/main/,
        ` ${tip} refs/heads/main`,
      ),
      preFlightCommands: [],
      runner: recordingRunner((c) => c.includes("/fake/cspell"), seen),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      findCspell: () => Promise.resolve("/fake/cspell"),
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assert(result.error.command.includes("/fake/cspell"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---- Floci removed from the changed-file checks (Issue #6067) ---------------

Deno.test("planChangedFileChecks: a repo that tracks test-floci.sh no longer plans a Floci deploy test (Issue #6067)", () => {
  const result = planChangedFileChecks(
    [
      "infra/cloudformation/linux-verification-host.yaml",
      "infra/cloudformation/other.yaml",
      "docs/a.md",
    ],
    [
      "infra/cloudformation/test-floci.sh",
      "infra/cloudformation/linux-verification-host.yaml",
      ".markdownlint-cli2.jsonc",
    ],
    { repoRoot: "/repo", markdownlintBinary: "/repo/node_modules/.bin/mdl" },
  );
  assert(result.ok, result.ok ? "" : result.error);
  // Positive control: the same fixture plans a changed-file check, so the
  // planner ran and the absence below is not an empty result.
  assert(result.value.some((c) => c.label === "markdownlint"));
  assertEquals(
    result.value.filter((c) =>
      /floci|test-floci\.sh/i.test(`${c.label} ${c.command}`)
    ),
    [],
  );
});

// ---- AWS Emulator script is never planned (Issue #5110) ---------------------

Deno.test("planChangedFileChecks: the AWS Emulator script is never planned (Issue #5110)", () => {
  const result = planChangedFileChecks(
    ["infra/cloudformation/t.yaml"],
    [
      "infra/cloudformation/test-aws-emulator.sh",
      "infra/cloudformation/t.yaml",
    ],
    { repoRoot: "/repo", markdownlintBinary: null },
  );
  assert(result.ok);
  assertEquals(
    result.value.filter((c) => c.command.includes("test-aws-emulator")),
    [],
  );
});

// ---- CI cargo checks (Issue #4630) ------------------------------------------

const CLIPPY_ARGV = [
  "cargo",
  "clippy",
  "--all-targets",
  "--locked",
  "--",
  "-D",
  "warnings",
];
const CLIPPY_CMD = "cargo clippy --all-targets --locked -- -D warnings";
const CLIPPY_CHECK: CiCargoCheck = {
  kind: "clippy",
  workingDirectory: "rust",
  argv: CLIPPY_ARGV,
  env: { RUSTFLAGS: "-D warnings" },
  source: "ci.yml",
};

function scanOf(...checks: CiCargoCheck[]): CiCargoScan {
  return { checks, unverifiable: [] };
}

/** A workflow whose lint job runs clippy and a covered test build in `rust`. */
const RUST_WORKFLOW = [
  "on:",
  "  pull_request:",
  "env:",
  '  RUSTFLAGS: "-D warnings"',
  "jobs:",
  "  lint:",
  "    defaults:",
  "      run:",
  "        working-directory: rust",
  "    steps:",
  `      - run: ${CLIPPY_CMD}`,
  "      - run: cargo test --locked",
  "",
].join("\n");

/** Two crate directories: clippy covers `rust`, a test build covers `tools`. */
const LINT_WORKFLOW = [
  "on:",
  "  pull_request:",
  "jobs:",
  "  lint:",
  "    defaults:",
  "      run:",
  "        working-directory: rust",
  "    steps:",
  `      - run: ${CLIPPY_CMD}`,
  "      - run: cargo test --locked",
  "  tools:",
  "    defaults:",
  "      run:",
  "        working-directory: tools",
  "    steps:",
  "      - run: cargo nextest run -p core",
  "",
].join("\n");

Deno.test("planChangedFileChecks: a changed .rs plans the CI clippy with its argv, env and working directory", () => {
  const result = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml", "rust/src/lib.rs"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(CLIPPY_CHECK) },
  );
  assert(result.ok);
  assertEquals(result.value.filter((c) => c.cargo !== undefined), [{
    label: "cargo clippy (rust)",
    cwd: "/r/rust",
    command: CLIPPY_CMD,
    env: { RUSTFLAGS: "-D warnings" },
    cargo: { kind: "clippy" },
  }]);
  // The planned command is the CI argv, token for token.
  assertEquals(tokeniseCommand(CLIPPY_CMD), CLIPPY_ARGV);
});

Deno.test("planChangedFileChecks: Rust config in an ancestor of the CI working directory plans the check, a look-alike prefix does not (Issue #5169)", () => {
  const plan = (dir: string, changed: string[]) => {
    const result = planChangedFileChecks(changed, changed, {
      repoRoot: "/r",
      markdownlintBinary: null,
      ciCargo: scanOf({ ...CLIPPY_CHECK, workingDirectory: dir }),
    });
    assert(result.ok);
    return result.value.filter((c) => c.cargo !== undefined).map((c) =>
      c.label
    );
  };
  assertEquals(plan("rust", ["rust-toolchain.toml"]), ["cargo clippy (rust)"]);
  assertEquals(plan("rust/crates/a", ["rust/Cargo.lock"]), [
    "cargo clippy (rust/crates/a)",
  ]);
  assertEquals(plan("rust", ["rusty/Cargo.lock"]), []);
  assertEquals(plan("rust", ["build.rs"]), []);
});

Deno.test("planChangedFileChecks: the CI cargo checks come after cargo fmt", () => {
  const result = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml", "rust/src/lib.rs"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(CLIPPY_CHECK) },
  );
  assert(result.ok);
  assertEquals(result.value.map((c) => c.label), [
    "cargo fmt (rust)",
    "cargo clippy (rust)",
  ]);
});

Deno.test("planChangedFileChecks: a changed Cargo.lock plans the CI clippy at the root", () => {
  const scan = scanOf({ ...CLIPPY_CHECK, workingDirectory: "." });
  const result = planChangedFileChecks(["Cargo.lock"], ["Cargo.lock"], {
    repoRoot: "/r",
    markdownlintBinary: null,
    ciCargo: scan,
  });
  assert(result.ok);
  assertEquals(result.value.map((c) => [c.label, c.cwd]), [
    ["cargo clippy (.)", "/r"],
  ]);
});

Deno.test("planChangedFileChecks: a changed README.md plans no CI cargo check", () => {
  const result = planChangedFileChecks(
    ["README.md"],
    ["rust/Cargo.toml", "README.md"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(CLIPPY_CHECK) },
  );
  assert(result.ok);
  assertEquals(result.value, []);
});

Deno.test("planChangedFileChecks: a .rs outside the CI working directory plans no CI cargo check", () => {
  const result = planChangedFileChecks(
    ["docs/x.rs"],
    ["rust/Cargo.toml", "docs/x.rs"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(CLIPPY_CHECK) },
  );
  assert(result.ok);
  assertEquals(result.value, []);
});

Deno.test("planChangedFileChecks: no ciCargo option plans no CI cargo check", () => {
  const result = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml"],
    { repoRoot: "/r", markdownlintBinary: null },
  );
  assert(result.ok);
  assertEquals(result.value.map((c) => c.command), ["cargo fmt --all --check"]);
});

Deno.test("planChangedFileChecks: clippy is planned before the test-target compile, and an identical check once", () => {
  const testBuild: CiCargoCheck = {
    kind: "test-build",
    workingDirectory: "rust",
    argv: ["cargo", "test", "--no-run", "--locked"],
    env: {},
    source: "ci.yml",
  };
  const result = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml"],
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      ciCargo: scanOf(testBuild, CLIPPY_CHECK, CLIPPY_CHECK),
    },
  );
  assert(result.ok);
  assertEquals(
    result.value.filter((c) => c.cargo !== undefined).map((c) => c.label),
    ["cargo clippy (rust)", "cargo test --no-run (rust)"],
  );
});

Deno.test("planChangedFileChecks: a CI +toolchain is kept as the cargo toolchain", () => {
  const check: CiCargoCheck = {
    ...CLIPPY_CHECK,
    argv: ["cargo", "+1.80.0", "clippy", "--", "-D", "warnings"],
  };
  const result = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(check) },
  );
  assert(result.ok);
  const planned = result.value.find((c) => c.cargo !== undefined);
  assertEquals(planned?.command, "cargo +1.80.0 clippy -- -D warnings");
  assertEquals(planned?.cargo, {
    kind: "clippy",
    toolchain: "1.80.0",
    plainCommand: "cargo clippy -- -D warnings",
  });
});

Deno.test("planChangedFileChecks: a CI argument with a space is quoted and round-trips; one with both quote kinds is an error", () => {
  const spaced: CiCargoCheck = {
    ...CLIPPY_CHECK,
    argv: ["cargo", "clippy", "--features", "serde json"],
  };
  const planned = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(spaced) },
  );
  assert(planned.ok);
  const check = planned.value.find((c) => c.cargo !== undefined);
  assertEquals(check?.command, "cargo clippy --features 'serde json'");
  assertEquals(tokeniseCommand(check!.command), spaced.argv);

  const unquotable: CiCargoCheck = {
    ...CLIPPY_CHECK,
    argv: ["cargo", "clippy", "--", "-A", `it's "x"`],
  };
  const refused = planChangedFileChecks(
    ["rust/src/lib.rs"],
    ["rust/Cargo.toml"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scanOf(unquotable) },
  );
  assert(!refused.ok);
  assert(refused.error.includes("cannot safely quote"));
});

Deno.test("planChangedFileChecks: a real workflow scan plans the clippy and test-target commands its lint job names", () => {
  const scan = scanWorkflowForCargoChecks("ci.yml", LINT_WORKFLOW);
  assertEquals(scan.unverifiable, []);
  const result = planChangedFileChecks(
    ["rust/src/lib.rs", "tools/src/main.rs"],
    ["rust/Cargo.toml", "tools/Cargo.toml"],
    { repoRoot: "/r", markdownlintBinary: null, ciCargo: scan },
  );
  assert(result.ok);
  // `cargo test --locked` in `rust` is covered by the clippy --all-targets
  // run, so only the `tools` test build is planned as a compile.
  assertEquals(
    result.value.filter((c) => c.cargo !== undefined).map((c) => [
      c.cwd,
      c.command,
    ]),
    [
      ["/r/rust", CLIPPY_CMD],
      ["/r/tools", "cargo test --no-run -p core"],
    ],
  );
});

/** What a CI cargo run was asked to do. */
interface RanCall {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
}

/** A runner that answers each command from `answer` (default: exit 0) and records it. */
function scriptedRunner(
  answer: (command: string) => Partial<PreFlightCommandResult>,
  calls: RanCall[],
): PreFlightRunner {
  return (command, options) => {
    calls.push({ command, cwd: options.cwd, env: options.env });
    return Promise.resolve({
      started: true,
      code: 0,
      stdout: "",
      stderr: "",
      ...answer(command),
    });
  };
}

/** The CI clippy and test-build runs, without the toolchain probes. */
function ciRuns(calls: RanCall[]): RanCall[] {
  return calls.filter((c) =>
    /^cargo (\+\S+ )?(clippy|test --no-run)/.test(c.command) &&
    !c.command.endsWith("--version")
  );
}

const RUST_FILES = {
  "rust/Cargo.toml": '[package]\nname = "demo"\n',
  "rust/src/lib.rs": "pub fn f() {}\n",
};

/**
 * Like {@link makeRepoWithDocCommit}, but the one local commit writes `files`
 * (repo-relative path to text).
 */
async function makeRepoWithFiles(files: Record<string, string>): Promise<
  { root: string; clone: string; stdin: string }
> {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-cargo-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;
  await git(root, "init", "-q", "--bare", "-b", "main", remote);
  await git(root, "clone", "-q", remote, clone);
  await Deno.writeTextFile(`${clone}/deno.json`, "{}\n");
  await git(clone, "add", ".");
  await git(clone, "commit", "-qm", "init");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(`${clone}/${path.slice(0, path.lastIndexOf("/"))}`, {
      recursive: true,
    });
    await Deno.writeTextFile(`${clone}/${path}`, text);
  }
  await git(clone, "add", ".");
  await git(clone, "commit", "-qm", "rust");
  const sha = await git(clone, "rev-parse", "HEAD");
  return {
    root,
    clone,
    stdin: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
  };
}

/** Gate a push in `clone` with a fixed CI scan (default: the clippy check). */
function gateRust(
  clone: string,
  stdin: string,
  runner: PreFlightRunner,
  scan: CiCargoScan = scanOf(CLIPPY_CHECK),
) {
  return runPrePushGate({
    cwd: clone,
    stdin,
    preFlightCommands: [],
    runner,
    findCiCargo: () => Promise.resolve(scan),
  });
}

/**
 * A repo whose `files` are committed and pushed to origin, then one local
 * commit that only deletes `deletePath` — or, given `renameTo`, only renames
 * it there (Issue #5169).
 */
async function makeRepoDeleting(
  files: Record<string, string>,
  deletePath: string,
  renameTo?: string,
): Promise<{ root: string; clone: string; stdin: string }> {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-del-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;
  await git(root, "init", "-q", "--bare", "-b", "main", remote);
  await git(root, "clone", "-q", remote, clone);
  await Deno.writeTextFile(`${clone}/deno.json`, "{}\n");
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(`${clone}/${path.slice(0, path.lastIndexOf("/"))}`, {
      recursive: true,
    });
    await Deno.writeTextFile(`${clone}/${path}`, text);
  }
  await git(clone, "add", ".");
  await git(clone, "commit", "-qm", "init");
  await git(clone, "push", "-q", "--no-verify", "origin", "HEAD:main");
  if (renameTo === undefined) await git(clone, "rm", "-q", deletePath);
  else await git(clone, "mv", deletePath, renameTo);
  await git(clone, "commit", "-qm", "delete");
  const sha = await git(clone, "rev-parse", "HEAD");
  return {
    root,
    clone,
    stdin: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
  };
}

const DELETION_FILES_5169 = {
  ...RUST_FILES,
  "rust/src/helper.rs": "pub fn h() {}\n",
  "rust/clippy.toml": 'msrv = "1.70"\n',
  "rust/NOTES.md": "# Notes\n",
};

Deno.test("runPrePushGate: a push that only deletes a .rs file runs CI's clippy, and a failing clippy blocks it (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoDeleting(
    DELETION_FILES_5169,
    "rust/src/helper.rs",
  );
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner((command) =>
        command === CLIPPY_CMD
          ? {
            code: 101,
            stderr: "error[E0583]: file not found for module `helper`\n",
          }
          : {}, calls),
    );
    assert(!result.ok);
    assert(result.error instanceof PreFlightGateError);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
    assertEquals(result.error.command, CLIPPY_CMD);
    assertStringIncludes(result.error.message, "E0583");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a push that only deletes a .rs file runs CI's clippy when it passes (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoDeleting(
    DELETION_FILES_5169,
    "rust/src/helper.rs",
  );
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(() => ({}), calls),
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a push that only deletes clippy.toml runs CI's clippy (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoDeleting(
    DELETION_FILES_5169,
    "rust/clippy.toml",
  );
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(() => ({}), calls),
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const [from, to] of [
    ["rust/src/helper.rs", "rust/src/helper.rs.disabled"],
    ["rust/clippy.toml", "rust/clippy.toml.bak"],
  ] as const
) {
  Deno.test(`runPrePushGate: a push that only renames ${from} to a non-Rust name runs CI's clippy, and a failing clippy blocks it (Issue #5169)`, async () => {
    const { root, clone, stdin } = await makeRepoDeleting(
      DELETION_FILES_5169,
      from,
      to,
    );
    try {
      const calls: RanCall[] = [];
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner(
          (command) =>
            command === CLIPPY_CMD
              ? { code: 101, stderr: "error[E0583]: file not found\n" }
              : {},
          calls,
        ),
      );
      assert(!result.ok);
      assert(result.error instanceof PreFlightGateError);
      assert(!(result.error instanceof PrePushGateInfrastructureError));
      assertEquals(result.error.command, CLIPPY_CMD);
      assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("runPrePushGate: a push that only renames a non-Rust file runs no CI cargo and never reads the scan (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoDeleting(
    DELETION_FILES_5169,
    "rust/NOTES.md",
    "rust/README.txt",
  );
  try {
    const calls: RanCall[] = [];
    let scans = 0;
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: () => {
        scans++;
        return Promise.resolve(scanOf(CLIPPY_CHECK));
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls), []);
    assertEquals(scans, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a push that only deletes a non-Rust file runs no CI cargo and never reads the scan (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoDeleting(
    DELETION_FILES_5169,
    "rust/NOTES.md",
  );
  try {
    const calls: RanCall[] = [];
    let scans = 0;
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: () => {
        scans++;
        return Promise.resolve(scanOf(CLIPPY_CHECK));
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls), []);
    assertEquals(scans, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: CI clippy runs exactly as the workflow wrote it, in its directory with its env, after a toolchain probe", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    ".github/workflows/ci.yml": RUST_WORKFLOW,
  });
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: repoCiCargoChecks,
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
    assertEquals(ciRuns(calls)[0]?.cwd, `${clone}/rust`);
    assertEquals(ciRuns(calls)[0]?.env, { RUSTFLAGS: "-D warnings" });
    const probeAt = calls.findIndex((c) => c.command === "cargo --version");
    const clippyAt = calls.findIndex((c) => c.command === CLIPPY_CMD);
    assert(probeAt >= 0 && probeAt < clippyAt, "probe must run first");
    assert(result.value.checksRun.includes(CLIPPY_CMD));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a linker CI installs in its own step is not asked for locally, so clippy judges the code (Issue #5872)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    ".github/workflows/ci.yml": RUST_WORKFLOW.replace(
      '  RUSTFLAGS: "-D warnings"',
      '  RUSTFLAGS: "-D warnings -C link-arg=-fuse-ld=mold"',
    ),
  });
  try {
    const calls: RanCall[] = [];
    const passing = scriptedRunner(() => ({}), calls);
    // Like the container, which has no mold: stderr observed from cargo 1.99.1.
    const runner: PreFlightRunner = async (command, options) => {
      const ran = await passing(command, options);
      const linksWithMold = /^cargo (\+\S+ )?clippy/.test(command) &&
        !command.endsWith("--version") &&
        options.env?.RUSTFLAGS?.includes("-fuse-ld=mold");
      if (!linksWithMold) return ran;
      return {
        started: true,
        code: 101,
        stdout: "",
        stderr:
          "error: linking with `cc` failed: exit status: 1\n  = note: collect2: fatal error: cannot find 'ld'\n          compilation terminated.\n\nerror: could not compile `t` (build script) due to 1 previous error\n",
      };
    };
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner,
      findCiCargo: repoCiCargoChecks,
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
    assertEquals(ciRuns(calls)[0]?.env, { RUSTFLAGS: "-D warnings" });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: repository workflows distinguish execution from logging and script data", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  // Preserve host safe.directory settings when reading the real checkout.
  const out = await new Deno.Command("git", {
    args: ["ls-files", "-z"],
    cwd: repo,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
  const tracked = new TextDecoder().decode(out.stdout).split("\0").filter(
    Boolean,
  );
  const result = await repoShellcheckPolicy(repo, tracked);
  assert(result.ok, result.ok ? "" : result.error);
  assert(result.value);
  // Derive the expectation from the workflow text itself, not typed-in copies.
  const workflow = await Deno.readTextFile(
    new URL("../../../.github/workflows/validate-scripts.yml", import.meta.url),
  );
  assertEquals(
    result.value.version,
    /^\s*SHELLCHECK_VERSION:\s*["']?(\d+\.\d+\.\d+)/m.exec(workflow)?.[1],
  );
  const exec = /-exec\s+shellcheck\s+(.+?)\s+\{\}\s+\+/.exec(workflow);
  assert(exec, "the repository workflow runs ShellCheck through find -exec");
  assertEquals(result.value.flags, exec[1]!.split(/\s+/));
  const container = await repoShellcheckPolicy(
    repo,
    tracked.filter((p) =>
      !p.startsWith(".github/workflows/") || p.endsWith("/container-build.yml")
    ),
  );
  assertEquals(container, { ok: true, value: null });
});

Deno.test("repoShellcheckPolicy: invalid policies return explicit errors", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    const cases: [string, string][] = [
      [
        SYNCED_SHELLCHECK_WORKFLOW +
        "    defaults:\n      run:\n        working-directory: scripts\n",
        "unsupported working-directory",
      ],
      [
        SHELLCHECK_WORKFLOW("--rcfile /tmp/config"),
        "unsafe ShellCheck rcfile path",
      ],
      [
        SHELLCHECK_WORKFLOW("--rcfile config/../rc"),
        "unsafe ShellCheck rcfile path",
      ],
      [SHELLCHECK_WORKFLOW("--rcfile ./rc"), "unsafe ShellCheck rcfile path"],
      [SHELLCHECK_WORKFLOW("--rcfile="), "missing ShellCheck rcfile"],
      [SHELLCHECK_WORKFLOW("--rcfile"), "missing ShellCheck rcfile"],
      [SHELLCHECK_WORKFLOW("--rcfile --norc"), "missing ShellCheck rcfile"],
      [
        SHELLCHECK_WORKFLOW("--rcfile=/tmp/config"),
        "unsafe ShellCheck rcfile path",
      ],
      [
        SHELLCHECK_WORKFLOW("--rcfile=config/../rc"),
        "unsafe ShellCheck rcfile path",
      ],
      [SHELLCHECK_WORKFLOW("-e"), "missing value for ShellCheck option -e"],
      [SHELLCHECK_WORKFLOW("-abc"), "unsupported ShellCheck option -abc"],
      [
        SHELLCHECK_WORKFLOW("-s --norc"),
        "missing value for ShellCheck option -s",
      ],
      [
        SHELLCHECK_WORKFLOW("scripts.sh"),
        "unsupported positional ShellCheck argument",
      ],
      [
        SHELLCHECK_WORKFLOW("-e SC2086").replace(
          'find . -name "*.sh" -type f -exec ',
          "",
        ).replace(" {} +", " *.sh"),
        "unsupported ShellCheck command",
      ],
      [
        SHELLCHECK_WORKFLOW("-e SC2086").replace(
          `"${STUB_SHELLCHECK_VERSION}"`,
          '"latest"',
        ),
        "does not declare one supported pinned version",
      ],
      [
        SHELLCHECK_WORKFLOW("-e SC2086") +
        "    defaults:\n      run:\n        working-directory: scripts\n",
        "unsupported working-directory",
      ],
      [
        "jobs:\n  lint:\n    steps:\n      - uses: example/shellcheck-action@v1\n",
        "unsupported ShellCheck action in workflow",
      ],
      [
        LEGACY_SHELLCHECK_ACTION_WORKFLOW.replace(
          "severity: warning",
          "severity: warning\n          ignore_paths: vendor",
        ),
        "unsupported ShellCheck action option ignore_paths",
      ],
      [
        LEGACY_SHELLCHECK_ACTION_WORKFLOW.replace(
          "scandir: .",
          "scandir: scripts",
        ),
        "unsupported ShellCheck action option scandir",
      ],
      [
        LEGACY_SHELLCHECK_ACTION_WORKFLOW.replace("warning", "loud"),
        "unsupported ShellCheck action option severity",
      ],
      [
        LEGACY_SHELLCHECK_ACTION_WORKFLOW.replace(
          "        with:\n          scandir: .",
          "        env:\n          SHELLCHECK_OPTS: -e SC2086\n        with:\n          scandir: .",
        ),
        "unsupported ShellCheck action option SHELLCHECK_OPTS",
      ],
    ];
    for (const [body, error] of cases) {
      await Deno.writeTextFile(`${root}/${path}`, body);
      const result = await repoShellcheckPolicy(root, [path]);
      assertEquals(result.ok, false, body);
      if (!result.ok) {
        assert(result.error.includes(error), `${body}: ${result.error}`);
      }
    }
    await Deno.remove(`${root}/${path}`);
    let readError: Error | undefined;
    try {
      await Deno.lstat(`${root}/${path}`);
    } catch (error) {
      readError = error as Error;
    }
    assert(readError);
    assertEquals(await repoShellcheckPolicy(root, [path]), {
      ok: false,
      error: `cannot read tracked workflow ${path}: ${readError.message}`,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: non-workflow paths, comments, probes and short rcfile option", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yaml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    const ignored = ["check.yml", ".github/workflows/check.txt"];
    assertEquals(await repoShellcheckPolicy(root, ignored), {
      ok: true,
      value: null,
    });
    await Deno.writeTextFile(
      `${root}/${path}`,
      SHELLCHECK_WORKFLOW("-rc config/rc").replace(
        "          find .",
        '          # shellcheck ignored.sh\n\n          shellcheck --version\n          echo "installing shellcheck"\n          sudo apt-get install shellcheck\n          find .',
      ),
    );
    const result = await repoShellcheckPolicy(root, [path, "config/rc"]);
    assertEquals(result, {
      ok: true,
      value: {
        version: STUB_SHELLCHECK_VERSION,
        fileSelection: "sh",
        flags: ["-rc", "config/rc"],
        configFiles: ["config/rc"],
        workflowFiles: [path],
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a commented YAML block header still plans the ShellCheck check", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    const tip = await commitShellcheckFiles(clone, {
      "bad.sh": "#!/bin/sh\necho $1\n",
    });
    const path = `${clone}/.github/workflows/validate-scripts.yml`;
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replace(
        "run: |",
        "run: | # Check scripts",
      ),
    );
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(tip),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner((command) => command.includes("bad.sh"), seen),
    });
    assertEquals(result.ok, false);
    assert(seen.some((command) => command.includes("bad.sh")), seen.join("\n"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: without findCiCargo a Rust push runs no CI cargo command (a hook spec with no ciCargo), and with it the same push runs clippy", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    ".github/workflows/ci.yml": RUST_WORKFLOW,
  });
  try {
    const hookCalls: RanCall[] = [];
    const hook = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), hookCalls),
    });
    assert(hook.ok, hook.ok ? "" : hook.error.message);
    assertEquals(ciRuns(hookCalls), []);
    assertEquals(hook.value.checksRun.filter((c) => c.includes("clippy")), []);

    const workerCalls: RanCall[] = [];
    const worker = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), workerCalls),
      findCiCargo: repoCiCargoChecks,
    });
    assert(worker.ok, worker.ok ? "" : worker.error.message);
    assertEquals(ciRuns(workerCalls).map((c) => c.command), [CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI +toolchain runs its probes and clippy with that toolchain", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const scan = scanOf({
      ...CLIPPY_CHECK,
      argv: ["cargo", "+1.80.0", "clippy", "--", "-D", "warnings"],
    });
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(() => ({}), calls),
      scan,
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    const commands = calls.map((c) => c.command);
    assert(commands.includes("cargo +1.80.0 --version"));
    assert(commands.includes("cargo +1.80.0 clippy --version"));
    assert(commands.includes("cargo +1.80.0 clippy -- -D warnings"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** The lint classes CI denies with `-D warnings`, as clippy reports them. */
const DENIED_LINTS = [
  "clippy::must_use_candidate",
  "clippy::assert_is_empty",
];

Deno.test("runPrePushGate: a clippy lint denied by -D warnings blocks the push, and is not infrastructure", async () => {
  for (const lint of DENIED_LINTS) {
    const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
    try {
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner(
          (c) =>
            c === CLIPPY_CMD
              ? {
                code: 101,
                stderr:
                  `error: this lint is denied\n  = note: \`-D ${lint}\` implied by \`-D warnings\`\n`,
              }
              : {},
          [],
        ),
      );
      assert(!result.ok, lint);
      assertInstanceOf(result.error, PreFlightGateError);
      assert(!(result.error instanceof PrePushGateInfrastructureError), lint);
      assertEquals(result.error.reason, "non-zero-exit");
      assertEquals(result.error.command, CLIPPY_CMD);
      assert(result.error.message.includes(lint), lint);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: a compile failure in a test target from CI's test build blocks the push with its output", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const testBuild: CiCargoCheck = {
      kind: "test-build",
      workingDirectory: "rust",
      argv: ["cargo", "test", "--no-run", "--locked"],
      env: {},
      source: "ci.yml",
    };
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c === "cargo test --no-run --locked"
            ? {
              code: 101,
              stderr:
                "error[E0432]: unresolved import `demo::missing`\n --> rust/tests/foo.rs:1:5\n",
            }
            : {},
        [],
      ),
      scanOf(testBuild),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
    assertEquals(result.error.command, "cargo test --no-run --locked");
    assert(result.error.message.includes("error[E0432]"));
    assert(result.error.message.includes("tests/foo.rs"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const config of [".shellcheckrc", "scripts/.shellcheckrc"]) {
  Deno.test(`runPrePushGate: deleting ${config} revalidates unchanged scripts without it`, async () => {
    const { root, clone } = await makeRepoWithDocCommit();
    try {
      await Deno.mkdir(`${clone}/scripts`, { recursive: true });
      await commitShellcheckFiles(clone, {
        "scripts/bad.sh": "#!/bin/sh\necho $1\n",
        [config]: "disable=SC2086\n",
      });
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.remove(`${clone}/${config}`);
      await git(clone, "add", "-A");
      await git(clone, "commit", "-qm", "remove config");
      const seen: string[] = [];
      const result = await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
        preFlightCommands: [],
        ...stubShellcheck(),
        runner: recordingRunner(() => false, seen),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      const command = seen.find((value) => value.includes("scripts/bad.sh"));
      assert(command, seen.join("\n"));
      assert(command.includes("--norc"), command);
      assert(!command.includes("--rcfile"), command);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("repoShellcheckPolicy: delegated execution has an explicit false verdict", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    await Deno.writeTextFile(
      `${root}/${path}`,
      "jobs:\n  lint:\n    steps:\n      - run: bash check.sh\n",
    );
    await Deno.writeTextFile(
      `${root}/check.sh`,
      "#!/bin/sh\n# shellcheck disable=SC2086\necho 'shellcheck logs'\nIMAGE_PATHS=(\n  'data.sh'\n)\n",
    );
    await Deno.writeTextFile(
      `${root}/data.sh`,
      "#!/bin/sh\nshellcheck script.sh\n",
    );
    assertEquals(
      await repoShellcheckPolicy(root, [path, "check.sh", "data.sh"]),
      {
        ok: true,
        value: null,
      },
    );
    await Deno.writeTextFile(
      `${root}/check.sh`,
      "#!/bin/sh\nshellcheck script.sh\n",
    );
    assertEquals(await repoShellcheckPolicy(root, [path, "check.sh"]), {
      ok: false,
      error:
        `repository CI delegates ShellCheck through a script in workflow ${path}`,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: comments and version probes do not become checks", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    for (
      const line of ["", "# shellcheck ignored.sh", "shellcheck --version"]
    ) {
      await Deno.writeTextFile(
        `${root}/${path}`,
        SHELLCHECK_WORKFLOW("-e SC2086").replace(
          "          find .",
          `${line ? `          ${line}\n` : "\n"}          find .`,
        ),
      );
      const result = await repoShellcheckPolicy(root, [path]);
      assertEquals(result.ok, true, line);
      if (result.ok) assertEquals(result.value?.flags, ["-e", "SC2086"]);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a cargo probe that cannot start is infrastructure, and clippy never runs", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) => c === "cargo --version" ? { started: false, code: -1 } : {},
        calls,
      ),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.startsWith("Rust toolchain unavailable here"));
    assert(result.error.message.includes("cargo --version"));
    assert(!calls.some((c) => c.command.includes("clippy")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("generated ShellCheck refuses a mismatched worker and still lints extensionless scripts", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/shellcheck.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    // Use the real generated executable inputs, with a distinct fixture pin.
    const workflow = SYNCED_SHELLCHECK_WORKFLOW.replace(
      /SHELLCHECK_VERSION: "[0-9.]+"/,
      `SHELLCHECK_VERSION: "${STUB_SHELLCHECK_VERSION}"`,
    );
    await Deno.writeTextFile(`${root}/${path}`, workflow);
    await Deno.writeTextFile(`${root}/script`, "#!/bin/sh\necho $1\n", {
      mode: 0o755,
    });
    const seen: string[] = [];
    const check = (version: string) =>
      runAffectedShellcheckChecks({
        cwd: root,
        tracked: [path, "script"],
        changed: ["script"],
        ...stubShellcheck(version),
        runner: recordingRunner((command) => command.includes("script"), seen),
      });
    const mismatch = await check("9.9.9");
    assert(!mismatch.ok);
    assertInstanceOf(mismatch.error, PrePushGateInfrastructureError);
    assertEquals(
      mismatch.error.message,
      `ShellCheck version mismatch: CI requires ${STUB_SHELLCHECK_VERSION}, worker has 9.9.9`,
    );
    assertEquals(seen, []);
    const matched = await check(STUB_SHELLCHECK_VERSION);
    assert(!matched.ok);
    assertInstanceOf(matched.error, PreFlightGateError);
    assertStringIncludes(matched.error.message, "boom");
    assertEquals(seen.length, 1);
    assertStringIncludes(seen[0]!, "--severity=warning");
    assertStringIncludes(seen[0]!, "script");
    const clean: string[] = [];
    assertEquals(
      await runAffectedShellcheckChecks({
        cwd: root,
        tracked: [path, "script"],
        changed: ["script"],
        ...stubShellcheck(),
        runner: recordingRunner(() => false, clean),
      }),
      {
        ok: true,
        value: {
          checksRun: [
            "'/stub/shellcheck' '--severity=warning' '--norc' 'script'",
          ],
        },
      },
    );
    assertEquals(clean.length, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("generated ShellCheck refuses missing, malformed and conflicting version pins", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/shellcheck.yml";
  try {
    await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
    const pin = /SHELLCHECK_VERSION: "[0-9.]+"/;
    for (
      const replacement of [
        "REMOVED_VERSION: 1.2.3",
        'SHELLCHECK_VERSION: "stable"',
        'SHELLCHECK_VERSION: ""',
        'SHELLCHECK_VERSION: "1.2.3"\n          SHELLCHECK_VERSION: "4.5.6"',
      ]
    ) {
      await Deno.writeTextFile(
        `${root}/${path}`,
        SYNCED_SHELLCHECK_WORKFLOW.replace(pin, replacement),
      );
      assertEquals(await repoShellcheckPolicy(root, [path]), {
        ok: false,
        error:
          `ShellCheck workflow ${path} does not declare one supported pinned version`,
      });
    }
    await Deno.writeTextFile(`${root}/${path}`, SYNCED_SHELLCHECK_WORKFLOW);
    const valid = await repoShellcheckPolicy(root, [path]);
    assert(valid.ok && valid.value !== null);
    assertEquals(valid.value.flags, ["--severity=warning"]);
    await Deno.writeTextFile(
      `${root}/${path}`,
      SYNCED_SHELLCHECK_WORKFLOW +
        '\n      - run: find . -name "*.sh" -type f -exec shellcheck --severity=warning {} +\n',
    );
    assertEquals(await repoShellcheckPolicy(root, [path]), {
      ok: false,
      error: "repository CI declares conflicting ShellCheck policies",
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: the worker's synced ShellCheck template is a supported policy", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/shellcheck.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    await Deno.writeTextFile(`${root}/${path}`, SYNCED_SHELLCHECK_WORKFLOW);
    assertEquals(await repoShellcheckPolicy(root, [path, ".shellcheckrc"]), {
      ok: true,
      value: {
        version: SYNCED_SHELLCHECK_VERSION,
        fileSelection: "action",
        flags: ["--severity=warning"],
        configFiles: [".shellcheckrc"],
        workflowFiles: [path],
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: cargo clippy --version failing is infrastructure, and clippy never runs", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c === "cargo clippy --version"
            ? { code: 101, stderr: "error: no such command: `clippy`" }
            : {},
        calls,
      ),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("cargo clippy --version"));
    assert(result.error.message.includes("no such command"));
    assert(!calls.some((c) => c.command === CLIPPY_CMD));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: value-taking options consume their value", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    const accepted: [string, string[]][] = [
      ["-S warning", ["-S", "warning"]],
      ["--severity warning", ["--severity", "warning"]],
      ["--severity=warning", ["--severity=warning"]],
      ["-Swarning", ["-Swarning"]],
      ["--enable all", ["--enable", "all"]],
      ["-o all", ["-o", "all"]],
      ["-i SC2086", ["-i", "SC2086"]],
      ["--include=SC2086", ["--include=SC2086"]],
      ["-P SCRIPTDIR", ["-P", "SCRIPTDIR"]],
      ["--source-path=SCRIPTDIR", ["--source-path=SCRIPTDIR"]],
      ["-f gcc", ["-f", "gcc"]],
      ["--format gcc", ["--format", "gcc"]],
      ["-W 0", ["-W", "0"]],
      ["--wiki-link-count 0", ["--wiki-link-count", "0"]],
      ["-x -a", ["-x", "-a"]],
    ];
    for (const [flags, expected] of accepted) {
      await Deno.writeTextFile(`${root}/${path}`, SHELLCHECK_WORKFLOW(flags));
      const result = await repoShellcheckPolicy(root, [path]);
      assert(result.ok, `${flags}: ${result.ok ? "" : result.error}`);
      assertEquals(result.value?.flags, expected, flags);
    }
    const rejected: [string, string][] = [
      ["-S", "missing value for ShellCheck option -S"],
      ["--severity", "missing value for ShellCheck option --severity"],
      ["--severity=", "missing value for ShellCheck option --severity"],
      ["--enable --norc", "missing value for ShellCheck option --enable"],
      ["-S warning stray", "unsupported positional ShellCheck argument"],
    ];
    for (const [flags, error] of rejected) {
      await Deno.writeTextFile(`${root}/${path}`, SHELLCHECK_WORKFLOW(flags));
      const result = await repoShellcheckPolicy(root, [path]);
      assertEquals(result.ok, false, flags);
      if (!result.ok) assert(result.error.includes(error), result.error);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: host disk-full output from a failing CI clippy is infrastructure, not a block", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c === CLIPPY_CMD
            ? {
              code: 101,
              stderr:
                "error: failed to write target: No space left on device (os error 28)\n",
            }
            : {},
        [],
      ),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("No space left on device"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a denied lint whose output quotes disk-full text in a source excerpt still blocks", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    // The disk-full words appear only in the gutter source line; the tool's
    // own error is the denied lint.
    const stderr = [
      "error: this could be a `const fn` (clippy::must_use_candidate)",
      "  --> rust/src/lib.rs:1:1",
      "   |",
      '12 |     let x = "No space left on device";',
      "   |             ^^^^^^^^^^^^^^^^^^^^^^^^^^",
      "   = note: `-D clippy::must_use_candidate` implied by `-D warnings`",
      "",
    ].join("\n");
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner((c) => c === CLIPPY_CMD ? { code: 101, stderr } : {}, []),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
    assertEquals(result.error.reason, "non-zero-exit");
    assert(result.error.message.includes("clippy::must_use_candidate"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI clippy that times out or cannot start is infrastructure", async () => {
  const faults: Partial<PreFlightCommandResult>[] = [
    { code: TIMEOUT_EXIT_CODE, timedOut: true },
    { started: false, code: -1 },
  ];
  for (const fault of faults) {
    const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
    try {
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner((c) => c === CLIPPY_CMD ? fault : {}, []),
      );
      assert(!result.ok, JSON.stringify(fault));
      assertInstanceOf(result.error, PrePushGateInfrastructureError);
      assert(result.error.message.includes(CLIPPY_CMD));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: an unverifiable CI cargo scan with a changed .rs is infrastructure, and no cargo check runs", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(() => ({}), calls),
      {
        checks: [],
        unverifiable: [
          'ci.yml: "cargo clippy | tee out" cannot be reproduced faithfully: it contains a pipe',
        ],
      },
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(
      result.error.message.startsWith(
        "CI's cargo checks cannot be reproduced locally: ",
      ),
    );
    assert(result.error.message.includes("contains a pipe"));
    assertEquals(calls, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: an unverifiable CI cargo scan does not block a docs-only push, and is not read", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    let read = false;
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), []),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      findCiCargo: () => {
        read = true;
        return Promise.resolve({ checks: [], unverifiable: ["ci.yml: x"] });
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(!read, "the CI cargo scan is read only for a Rust-relevant change");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI cargo working directory that is a symlink outside the repository is infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  const outside = await Deno.makeTempDir({ prefix: "vibe-pp-outside-" });
  try {
    // The committed crate is replaced by a symlink to a directory outside the
    // repository that also holds the changed file.
    await Deno.mkdir(`${outside}/src`, { recursive: true });
    await Deno.writeTextFile(`${outside}/src/lib.rs`, "pub fn f() {}\n");
    await Deno.remove(`${clone}/rust`, { recursive: true });
    await Deno.symlink(outside, `${clone}/rust`);
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(() => ({}), calls),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("resolves outside the repository"));
    assertEquals(ciRuns(calls), []);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("runPrePushGate: a CI cargo working directory that is missing is infrastructure, naming the directory", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), calls),
      // Removes the crate after the changed files are listed and before any
      // CI cargo command would run in it.
      findCiCargo: async () => {
        await Deno.remove(`${clone}/rust`, { recursive: true });
        return scanOf(CLIPPY_CHECK);
      },
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes(`${clone}/rust`));
    assert(result.error.message.includes("missing"));
    assert(!calls.some((c) => c.command.includes("clippy")));
    assert(!calls.some((c) => c.command.endsWith("--version")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: the real workflow scan drives the CI clippy run end to end", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    ".github/workflows/ci.yml": LINT_WORKFLOW,
  });
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: repoCiCargoChecks,
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    // The tools test build is not in this push, so only the rust clippy and no
    // tools compile run.
    assertEquals(ciRuns(calls).map((c) => c.command), [CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---- repairChecksWithCiCargo (repair pushes with no pre-flight configuration) -----------

const BAD_TS = "const x   =1\n";

const BAD_TS_FMT = "deno fmt --check --permit-no-files 'src/bad.ts'";

Deno.test("runPrePushGate: repairChecksWithCiCargo runs deno fmt --check and the CI cargo commands for a .rs and .ts push, and nothing else (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    "src/bad.ts": BAD_TS,
  });
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: ["pre-flight-cmd"],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
      repairChecksWithCiCargo: true,
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun, [BAD_TS_FMT, CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: repairChecksWithCiCargo blocks a repair whose changed .ts file fails deno fmt --check, as CI's deno fmt step would (Issue #5169)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    "src/bad.ts": BAD_TS,
  });
  try {
    const run = (fmtCode: number) => {
      const calls: RanCall[] = [];
      return runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        runner: scriptedRunner(
          (c) =>
            c.startsWith("deno fmt")
              ? { code: fmtCode, stderr: "Found 1 not formatted file" }
              : {},
          calls,
        ),
        repairChecksWithCiCargo: true,
      });
    };
    const blocked = await run(1);
    assert(!blocked.ok, "a misformatted repair must not pass the gate");
    assertStringIncludes(blocked.error.message, "not formatted");
    // Valid-path control: a formatted file passes, with deno fmt counted as run.
    const passed = await run(0);
    assert(passed.ok, passed.ok ? "" : passed.error.message);
    assertEquals(passed.value.checksRun, [BAD_TS_FMT]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: without repairChecksWithCiCargo the same push still runs deno fmt, cargo fmt and the pre-flight commands", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles({
    ...RUST_FILES,
    "src/bad.ts": BAD_TS,
  });
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: ["pre-flight-cmd"],
      runner: scriptedRunner(() => ({}), calls),
      findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    const commands = calls.map((c) => c.command);
    assert(
      commands.some((c) => c.startsWith("deno fmt")),
      JSON.stringify(commands),
    );
    assert(commands.includes("cargo fmt --all --check"));
    assert(commands.includes(CLIPPY_CMD));
    assert(commands.includes("pre-flight-cmd"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: repairChecksWithCiCargo on a docs-only push runs only deno fmt --check and markdownlint for the pushed Markdown and does not read the CI cargo scan (Issues #4930 and #5169)", async () => {
  const { root, clone, stdin } = await makeRepoWithDocCommit();
  try {
    const run = async (markdownlintCode: number) => {
      const calls: RanCall[] = [];
      let read = false;
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: ["pre-flight-cmd"],
        runner: scriptedRunner(
          (c) =>
            c.includes("markdownlint-cli2")
              ? { code: markdownlintCode, stdout: "README.md:1 MD018" }
              : {},
          calls,
        ),
        findMarkdownlint: () => Promise.resolve("markdownlint-cli2"),
        findCiCargo: () => {
          read = true;
          return Promise.resolve(scanOf(CLIPPY_CHECK));
        },
        repairChecksWithCiCargo: true,
      });
      assert(
        !read,
        "the CI cargo scan is read only for a Rust-relevant change",
      );
      return { result, calls };
    };
    // A repair push that breaks the pushed Markdown is blocked, as CI would.
    const blocked = await run(1);
    assert(
      !blocked.result.ok,
      "markdownlint must gate a repairChecksWithCiCargo push",
    );
    assertStringIncludes(blocked.result.error.message, "MD018");
    // Control: clean Markdown passes, and nothing but markdownlint and the
    // changed-file `deno fmt --check` ran (Issue #5169), no pre-flight command.
    const passed = await run(0);
    assert(
      passed.result.ok,
      passed.result.ok ? "" : passed.result.error.message,
    );
    assertEquals(passed.result.value.checksRun.length, 2);
    assertEquals(
      passed.result.value.checksRun[0],
      "deno fmt --check --permit-no-files 'README.md'",
    );
    assertStringIncludes(
      passed.result.value.checksRun[1]!,
      "markdownlint-cli2",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: repairChecksWithCiCargo skips the repo's pre-flight commands, so a failing one does not block", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: ["make-it-fail"],
      runner: scriptedRunner(
        (c) => c === "make-it-fail" ? { code: 1, stderr: "boom" } : {},
        calls,
      ),
      findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
      repairChecksWithCiCargo: true,
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(!calls.some((c) => c.command === "make-it-fail"));
    assertEquals(result.value.checksRun, [CLIPPY_CMD]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("repoShellcheckPolicy: flagless find and wrapped invocations", async () => {
  const root = await Deno.makeTempDir();
  const path = ".github/workflows/check.yml";
  await Deno.mkdir(`${root}/.github/workflows`, { recursive: true });
  try {
    await Deno.writeTextFile(`${root}/${path}`, SHELLCHECK_WORKFLOW(""));
    const plain = await repoShellcheckPolicy(root, [path]);
    assert(plain.ok);
    assertEquals(plain.value?.flags, []);
    for (
      const command of [
        "git ls-files '*.sh' | xargs shellcheck",
        "find . -print0 | xargs -0 shellcheck",
        'for f in *.sh; do shellcheck "$f"; done',
        "time shellcheck x.sh",
        "exec shellcheck x.sh",
        "nice shellcheck x.sh",
        "timeout 10 shellcheck x.sh",
        "parallel shellcheck ::: x.sh",
      ]
    ) {
      await Deno.writeTextFile(
        `${root}/${path}`,
        SHELLCHECK_WORKFLOW("").replace(
          'find . -name "*.sh" -type f -exec shellcheck  {} +',
          command,
        ),
      );
      const result = await repoShellcheckPolicy(root, [path]);
      assert(!result.ok, command);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: flagless find checks a changed script", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await commitShellcheckFiles(clone, { "run.sh": "#!/bin/sh\ntrue\n" }, "");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: recordingRunner(() => false, seen),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(
      seen.some((command) =>
        command.includes("shellcheck") && command.includes("run.sh")
      ),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: unrelated workflow changes do not trigger an unsupported policy", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/shellcheck.yml`,
      "jobs:\n  lint:\n    steps:\n      - uses: example/shellcheck-action@v1\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "unsupported policy");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(
      `${clone}/.github/workflows/rust.yml`,
      "name: Rust\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "unrelated workflow");
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      findShellcheck: () => Promise.resolve(null),
      runner: recordingRunner(() => false, []),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a synced ShellCheck workflow plans --severity for a changed script", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/shellcheck.yml`,
      SYNCED_SHELLCHECK_WORKFLOW,
    );
    await Deno.writeTextFile(`${clone}/run.sh`, "#!/bin/sh\ntrue\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "synced workflow and a script");
    const seen: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(SYNCED_SHELLCHECK_VERSION),
      runner: recordingRunner(() => false, seen),
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(
      seen.some((command) =>
        command.includes("--severity=warning") && command.includes("run.sh")
      ),
      seen.join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const [label, workflow] of [
    ["the worker's synced ShellCheck template", SYNCED_SHELLCHECK_WORKFLOW],
    [
      "an unsupported ShellCheck action",
      "jobs:\n  lint:\n    steps:\n      - uses: example/shellcheck-action@v1\n",
    ],
    [
      "a delegating script",
      "jobs:\n  lint:\n    steps:\n      - run: ./quality.sh\n",
    ],
  ] as const
) {
  Deno.test(`runPrePushGate: a non-shell push is not refused in a repo with ${label}`, async () => {
    const { root, clone } = await makeRepoWithDocCommit();
    try {
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(
        `${clone}/.github/workflows/shellcheck.yml`,
        workflow,
      );
      await Deno.writeTextFile(
        `${clone}/quality.sh`,
        "#!/bin/bash\nshellcheck *.sh\n",
      );
      await git(clone, "add", "-A");
      await git(clone, "commit", "-qm", "add the workflow");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.writeTextFile(`${clone}/notes.txt`, "not a script\n");
      await Deno.writeTextFile(`${clone}/lib.rs`, "fn main() {}\n");
      await Deno.writeTextFile(`${clone}/Dockerfile`, "FROM alpine\n");
      await git(clone, "add", "-A");
      await git(clone, "commit", "-qm", "non-shell change");
      const seen: string[] = [];
      const result = await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
        preFlightCommands: [],
        // No ShellCheck on the host: a non-shell push must not look for it.
        findShellcheck: () => Promise.resolve(null),
        runner: recordingRunner(() => false, seen),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(!seen.some((command) => command.includes("shellcheck")));
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.writeTextFile(`${clone}/script`, "#!/bin/bash\necho $1\n", {
        mode: 0o755,
      });
      await git(clone, "add", "script");
      await git(clone, "commit", "-qm", "shell script");
      const shellResult = await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
        preFlightCommands: [],
        findShellcheck: () => Promise.resolve(null),
        runner: recordingRunner(() => false, []),
      });
      assert(!shellResult.ok);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("runPrePushGate: an unsupported ShellCheck workflow still refuses a script push", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.mkdir(`${clone}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/.github/workflows/shellcheck.yml`,
      "jobs:\n  lint:\n    steps:\n      - uses: example/shellcheck-action@v1\n",
    );
    await Deno.writeTextFile(`${clone}/run.sh`, "#!/bin/sh\ntrue\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "script");
    const result = await runPrePushGate({
      cwd: clone,
      stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
      preFlightCommands: [],
      ...stubShellcheck(),
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("unsupported ShellCheck action"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---- CI cargo: every toolchain probed, missing capability, base failures ----
// (PR #4896 review)

const STABLE_CLIPPY: CiCargoCheck = {
  ...CLIPPY_CHECK,
  env: {},
  argv: ["cargo", "+stable", "clippy", "--all-targets"],
};
const MSRV_TEST_BUILD: CiCargoCheck = {
  kind: "test-build",
  workingDirectory: "rust",
  argv: ["cargo", "+1.74.0", "test", "--no-run"],
  env: {},
  source: "ci.yml",
};
const MISSING_TOOLCHAIN =
  "error: toolchain '1.74.0-x86_64-unknown-linux-gnu' is not installed";

Deno.test("runPrePushGate: a second toolchain that is missing is infrastructure, and no CI cargo command runs", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c === "cargo +1.74.0 --version"
            ? { code: 1, stderr: MISSING_TOOLCHAIN }
            : {},
        calls,
      ),
      scanOf(STABLE_CLIPPY, MSRV_TEST_BUILD),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("cargo +1.74.0 --version"));
    assert(result.error.message.includes("is not installed"));
    // The stable toolchain was probed too, so the probe covered both.
    assert(calls.some((c) => c.command === "cargo +stable --version"));
    assertEquals(ciRuns(calls), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// Issue #5136: the worker image installs cargo without rustup, so cargo itself
// refuses a `+toolchain` word (observed output).
const CARGO_NOT_RUSTUP = {
  code: 101,
  stderr:
    "error: no such command: `+stable`\n\nhelp: invoke `cargo` through `rustup` to handle `+toolchain` directives",
};

Deno.test("runPrePushGate: cargo that is not a rustup proxy runs the CI command without its +toolchain word (Issue #5136)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) => c.startsWith("cargo +") ? CARGO_NOT_RUSTUP : {},
        calls,
      ),
      scanOf(STABLE_CLIPPY),
    );
    assert(result.ok, String(!result.ok && result.error.message));
    assert(result.value.checksRun.includes("cargo clippy --all-targets"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: after the no-toolchain fallback a failing plain probe is still infrastructure (Issue #5136)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c.startsWith("cargo +")
            ? CARGO_NOT_RUSTUP
            : c === "cargo clippy --version"
            ? { code: 1, stderr: "error: 'cargo-clippy' is not installed" }
            : {},
        calls,
      ),
      scanOf(STABLE_CLIPPY),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("cargo clippy --version"));
    assert(result.error.message.includes("'cargo-clippy' is not installed"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: after the no-toolchain fallback a real clippy lint still blocks, run without the +toolchain word (Issue #5136)", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c.startsWith("cargo +")
            ? CARGO_NOT_RUSTUP
            : c === "cargo clippy --all-targets"
            ? {
              code: 101,
              stderr:
                "error: this lint is denied\n  = note: `-D clippy::must_use_candidate` implied by `-D warnings`\n",
            }
            : {},
        calls,
      ),
      scanOf(STABLE_CLIPPY),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
    assertEquals(result.error.command, "cargo clippy --all-targets");
    assert(result.error.output.includes("this lint is denied"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a clippy component missing from a second toolchain is probed and is infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const beta: CiCargoCheck = {
      ...STABLE_CLIPPY,
      argv: ["cargo", "+beta", "clippy", "--all-targets"],
    };
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner(
        (c) =>
          c === "cargo +beta clippy --version"
            ? {
              code: 1,
              stderr:
                "error: 'cargo-clippy' is not installed for the toolchain 'beta'",
            }
            : {},
        calls,
      ),
      scanOf(STABLE_CLIPPY, beta),
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assert(result.error.message.includes("cargo +beta clippy --version"));
    assertEquals(ciRuns(calls), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: rustup and rustc output for a missing toolchain, component or target leaves that command to CI and runs the rest", async () => {
  const outputs = [
    MISSING_TOOLCHAIN,
    "error: 'cargo-clippy' is not installed for the toolchain 'stable'",
    "error[E0463]: can't find crate for `core`\n  |\n  = note: the `wasm32-unknown-unknown` target may not be installed\n",
  ];
  for (const stderr of outputs) {
    const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
    try {
      const calls: RanCall[] = [];
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner(
          (c) => c === CLIPPY_CMD ? { code: 101, stderr } : {},
          calls,
        ),
        scanOf(CLIPPY_CHECK, {
          ...CLIPPY_CHECK,
          kind: "test-build",
          argv: ["cargo", "test", "--no-run"],
        }),
      );
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(result.value.checksRun.includes(CLIPPY_CMD), false, stderr);
      // The command left to CI does not stop the cargo check after it.
      assertEquals(ciRuns(calls).length, 2, stderr);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: a lint whose source excerpt quotes 'is not installed' still blocks", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const stderr = [
      "error: this could be a `const fn` (clippy::must_use_candidate)",
      "  --> rust/src/lib.rs:1:1",
      '12 |     let x = "error: toolchain is not installed";',
      "   = note: the lint is denied by `-D warnings`",
      "",
    ].join("\n");
    const result = await gateRust(
      clone,
      stdin,
      scriptedRunner((c) => c === CLIPPY_CMD ? { code: 101, stderr } : {}, []),
    );
    assert(!result.ok);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const LINT_A =
  "error: this could be a `const fn`\n  --> src/a.rs:4:1\n   = note: `-D clippy::must_use_candidate` implied by `-D warnings`\n";
const LINT_B = "error: unused variable: `x`\n  --> src/b.rs:9:5\n";

Deno.test("runPrePushGate: an unreachable registry is infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const result = await gateAgainstBase(clone, stdin, () => ({
      code: 101,
      stderr:
        "error: failed to get `serde` as a dependency\nCaused by:\n  Could not resolve host: index.crates.io\n",
    }), []);
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertStringIncludes(result.error.message, "Could not resolve host");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** A real existing crate on the base, followed by a Rust repair commit. */
async function makeRepoWithCargoBase() {
  const repo = await makeRepoWithFiles(RUST_FILES);
  await git(repo.clone, "push", "-q", "origin", "HEAD:main");
  await Deno.writeTextFile(
    `${repo.clone}/rust/src/lib.rs`,
    "// unrelated repair\n",
  );
  await git(repo.clone, "commit", "-qam", "repair");
  const sha = await git(repo.clone, "rev-parse", "HEAD");
  return {
    ...repo,
    stdin: `refs/heads/repair ${sha} refs/heads/repair ${"0".repeat(40)}\n`,
  };
}

/** Gate `clone` with the base-comparison ref set to its parent commit. */
async function gateAgainstBase(
  clone: string,
  stdin: string,
  answer: (onBase: boolean) => Partial<PreFlightCommandResult>,
  calls: RanCall[],
  compareRef?: string,
) {
  const ref = compareRef ?? await git(clone, "rev-parse", "HEAD~1");
  const runner: PreFlightRunner = (command, options) => {
    calls.push({ command, cwd: options.cwd, env: options.env });
    const onBase = (options.cwd ?? "").includes("vibe-base-check-");
    return Promise.resolve({
      started: true,
      code: 0,
      stdout: "",
      stderr: "",
      ...(command === CLIPPY_CMD ? answer(onBase) : {}),
    });
  };
  return await runPrePushGate({
    cwd: clone,
    stdin,
    preFlightCommands: [],
    runner,
    findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
    compareRef: ref,
  });
}

Deno.test("runPrePushGate: a clippy failure the PR base already has is no verdict on the push", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    const calls: RanCall[] = [];
    const result = await gateAgainstBase(
      clone,
      stdin,
      () => ({ code: 101, stderr: LINT_A }),
      calls,
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(!result.value.checksRun.includes(CLIPPY_CMD));
    // The base run was CI's own command, in the same directory of the base tree.
    const baseRun = calls.find((c) =>
      c.command === CLIPPY_CMD && c.cwd?.includes("vibe-base-check-")
    );
    assert(baseRun, "clippy must run on the base tree");
    assert(baseRun.cwd?.endsWith("/tree/rust"), baseRun.cwd);
    assertEquals(baseRun.env, { RUSTFLAGS: "-D warnings" });
    // The scratch worktree is gone afterwards.
    const worktrees = await git(clone, "worktree", "list");
    assertEquals(worktrees.split("\n").length, 1, worktrees);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a warning the push adds does not turn a base-only failure into a verdict (Issue #4630 review)", async () => {
  // A warning never fails a CI cargo command, so it is no evidence that the
  // push caused the failure: only error-level diagnostics are compared.
  const cases: [string, string][] = [
    [
      "a plain rustc warning",
      "warning: unused import: `std::fmt`\n  --> src/lib.rs:1:5\n",
    ],
    [
      "cargo's build-failed notice",
      "warning: build failed, waiting for other jobs to finish...\n",
    ],
  ];
  for (const [name, warning] of cases) {
    const { root, clone, stdin } = await makeRepoWithCargoBase();
    try {
      const result = await gateAgainstBase(
        clone,
        stdin,
        (onBase) => ({
          code: 101,
          stderr: onBase ? LINT_A : LINT_A + warning,
        }),
        [],
      );
      assert(result.ok, `${name}: ${result.ok ? "" : result.error.message}`);
      assert(!result.value.checksRun.includes(CLIPPY_CMD), name);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: a clippy failure that is new on the push blocks, whatever the base shows", async () => {
  const cases: [
    string,
    (onBase: boolean) => Partial<PreFlightCommandResult>,
  ][] = [
    [
      "the base passes",
      (onBase) => onBase ? {} : { code: 101, stderr: LINT_A },
    ],
    [
      "the push adds a diagnostic the base lacks",
      (onBase) => ({ code: 101, stderr: onBase ? LINT_A : LINT_A + LINT_B }),
    ],
    [
      "the push repeats a diagnostic the base shows once, in the same file",
      (onBase) => ({ code: 101, stderr: onBase ? LINT_A : LINT_A + LINT_A }),
    ],
  ];
  for (const [name, answer] of cases) {
    const { root, clone, stdin } = await makeRepoWithCargoBase();
    try {
      const result = await gateAgainstBase(clone, stdin, answer, []);
      assert(!result.ok, name);
      assertInstanceOf(result.error, PreFlightGateError, name);
      assert(!(result.error instanceof PrePushGateInfrastructureError), name);
      assertEquals(result.error.command, CLIPPY_CMD, name);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: an unavailable base comparison is infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    for (const ref of ["origin/no-such-branch", "--upload-pack=x", "a..b"]) {
      const calls: RanCall[] = [];
      const result = await gateAgainstBase(
        clone,
        stdin,
        () => ({ code: 101, stderr: LINT_A }),
        calls,
        ref,
      );
      assert(!result.ok, ref);
      assertInstanceOf(result.error, PrePushGateInfrastructureError, ref);
      assert(
        !calls.some((c) => c.cwd?.includes("vibe-base-check-")),
        `${ref}: nothing may run on a base tree that was not made`,
      );
    }
    const noDiagnostic = await gateAgainstBase(
      clone,
      stdin,
      () => ({ code: 101, stderr: `error[${"A".repeat(200_000)}` }),
      [],
    );
    assert(!noDiagnostic.ok);
    assertInstanceOf(noDiagnostic.error, PrePushGateInfrastructureError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a base host fault is infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    for (
      const failure of [
        { code: 101, stderr: "error: No space left on device (os error 28)" },
        { code: TIMEOUT_EXIT_CODE, timedOut: true },
        {
          code: 101,
          stderr: "warning: spurious network error: Could not resolve host",
        },
      ]
    ) {
      const result = await gateAgainstBase(
        clone,
        stdin,
        (onBase) => onBase ? failure : { code: 101, stderr: LINT_A },
        [],
      );
      assert(!result.ok);
      assertInstanceOf(result.error, PrePushGateInfrastructureError);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a new crate's failure is a verdict with its diagnostic", async () => {
  const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
  try {
    const calls: RanCall[] = [];
    const result = await gateAgainstBase(
      clone,
      stdin,
      () => ({ code: 101, stderr: LINT_A }),
      calls,
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
    assert(!(result.error instanceof PrePushGateInfrastructureError));
    assertStringIncludes(result.error.output, LINT_A.trim());
    assert(
      !calls.some((c) => c.cwd?.includes("vibe-base-check-")),
      "the absent crate cannot be run on the base",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: compare against fresh remote main when its local ref is stale or absent", async () => {
  for (const absent of [false, true]) {
    const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
    try {
      const green = await git(clone, "rev-parse", "HEAD");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.writeTextFile(`${clone}/rust/src/lib.rs`, "// base failure\n");
      await git(clone, "commit", "-qam", "base failure");
      const red = await git(clone, "rev-parse", "HEAD");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      if (absent) {
        await git(clone, "update-ref", "-d", "refs/remotes/origin/main");
      } else await git(clone, "update-ref", "refs/remotes/origin/main", green);
      await Deno.writeTextFile(
        `${clone}/rust/src/lib.rs`,
        "// base failure\n// unrelated repair\n",
      );
      await git(clone, "commit", "-qam", "unrelated repair");
      const head = await git(clone, "rev-parse", "HEAD");
      const runner: PreFlightRunner = async (command, options) => {
        const source = command === CLIPPY_CMD
          ? await Deno.readTextFile(`${options.cwd}/src/lib.rs`)
          : "";
        return {
          started: true,
          code: source.includes("base failure") ? 101 : 0,
          stdout: "",
          stderr: source.includes("base failure") ? LINT_A : "",
        };
      };
      const result = await runPrePushGate({
        cwd: clone,
        stdin: stdin.replaceAll(green, head),
        preFlightCommands: [],
        runner,
        findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
        compareRef: absent ? "refs/remotes/origin/main" : "origin/main",
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(!result.value.checksRun.includes(CLIPPY_CMD));
      assertEquals(await git(clone, "rev-parse", "origin/main"), red);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("review 4896: a lint the head inherited from an older base that the tip has since fixed is no verdict", async () => {
  // M0 has the lint in lib.rs; M1 (the refreshed tip) fixes it; the head is M0
  // plus an edit to b.rs. Only the fork point (M0) shows the head's diagnostic.
  for (const newLint of [false, true]) {
    const { root, clone, stdin } = await makeRepoWithFiles(RUST_FILES);
    try {
      const green = await git(clone, "rev-parse", "HEAD");
      await Deno.writeTextFile(`${clone}/rust/src/lib.rs`, "// base failure\n");
      await git(clone, "commit", "-qam", "M0: the lint");
      const m0 = await git(clone, "rev-parse", "HEAD");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      await Deno.writeTextFile(`${clone}/rust/src/lib.rs`, "// fixed\n");
      await git(clone, "commit", "-qam", "M1: the fix");
      await git(clone, "push", "-q", "origin", "HEAD:main");
      const m1 = await git(clone, "rev-parse", "HEAD");
      await git(clone, "reset", "-q", "--hard", m0);
      await git(clone, "update-ref", "refs/remotes/origin/main", green);
      await Deno.writeTextFile(
        `${clone}/rust/src/b.rs`,
        newLint ? "// new lint\n" : "// unrelated repair\n",
      );
      await git(clone, "add", ".");
      await git(clone, "commit", "-qm", "repair b.rs");
      const head = await git(clone, "rev-parse", "HEAD");
      const runner: PreFlightRunner = async (command, options) => {
        const read = async (file: string) =>
          await Deno.readTextFile(`${options.cwd}/src/${file}`).catch(() => "");
        const lib = command === CLIPPY_CMD ? await read("lib.rs") : "";
        const b = command === CLIPPY_CMD ? await read("b.rs") : "";
        const stderr = (lib.includes("base failure") ? LINT_A : "") +
          (b.includes("new lint") ? LINT_B : "");
        return {
          started: true,
          code: stderr === "" ? 0 : 101,
          stdout: "",
          stderr,
        };
      };
      const result = await runPrePushGate({
        cwd: clone,
        stdin: stdin.replaceAll(green, head),
        preFlightCommands: [],
        runner,
        findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
        compareRef: "origin/main",
      });
      assertEquals(await git(clone, "rev-parse", "origin/main"), m1);
      if (newLint) {
        assert(!result.ok, "a diagnostic neither base shows still blocks");
        assertInstanceOf(result.error, PreFlightGateError);
        assert(!(result.error instanceof PrePushGateInfrastructureError));
      } else {
        assert(result.ok, result.ok ? "" : result.error.message);
        assert(!result.value.checksRun.includes(CLIPPY_CMD));
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("review 4896: a head with no fork point on the base cannot be told from its base, so it is infrastructure", async () => {
  const { root, clone } = await makeRepoWithCargoBase();
  try {
    await git(clone, "checkout", "-q", "--orphan", "alt");
    await Deno.writeTextFile(`${clone}/rust/src/lib.rs`, "// orphan\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "orphan");
    const head = await git(clone, "rev-parse", "HEAD");
    const result = await gateAgainstBase(
      clone,
      `refs/heads/alt ${head} refs/heads/alt ${"0".repeat(40)}\n`,
      (onBase) => onBase ? {} : { code: 101, stderr: LINT_A },
      [],
      "origin/main",
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a failed base fetch retains capped redacted head diagnostics as infrastructure", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    await git(clone, "remote", "set-url", "origin", `${root}/missing.git`);
    const secret = "ghp_" + "x".repeat(36);
    const result = await gateAgainstBase(
      clone,
      stdin,
      () => ({ code: 101, stderr: LINT_A + secret + "\n" + "x".repeat(10000) }),
      [],
      "origin/main",
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertStringIncludes(result.error.message, LINT_A.trim());
    assert(!result.error.message.includes(secret));
    assert(result.error.message.length < 2200);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** A runner failing clippy with LINT_A on the head, and `onBase` answering the base worktrees. */
function lintRunner(
  base: { code: number; stderr: string },
  seen: { baseCwds: string[] },
): PreFlightRunner {
  return (command, options) => {
    const onBase = (options.cwd ?? "").includes("vibe-base-check-");
    if (onBase && command === CLIPPY_CMD) {
      seen.baseCwds.push(options.cwd ?? "");
    }
    const answer = command !== CLIPPY_CMD
      ? { code: 0, stderr: "" }
      : onBase
      ? base
      : { code: 101, stderr: LINT_A };
    return Promise.resolve({ started: true, stdout: "", ...answer });
  };
}

/** The scratch directory a base worktree path (`<scratch>/tree[/...]`) lives in. */
function scratchOf(baseCwd: string): string {
  return baseCwd.slice(0, baseCwd.indexOf("/tree"));
}

/** Run the gate with the real git, except for the commands `override` answers. */
async function gateWithGit(
  clone: string,
  stdin: string,
  runner: PreFlightRunner,
  override: (args: string[]) => Awaited<ReturnType<PrePushGit>> | undefined,
  timeoutSeconds?: number,
) {
  const warnings: string[] = [];
  const realWarn = console.warn;
  // Only the cleanup warning: the "fails the same way on the base" one is expected.
  console.warn = (...parts: unknown[]) => {
    const line = parts.join(" ");
    if (line.includes("could not remove the base worktree")) {
      warnings.push(line);
    }
  };
  try {
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      runner,
      findCiCargo: () => Promise.resolve(scanOf(CLIPPY_CHECK)),
      compareRef: "origin/main",
      timeoutSeconds,
      git: (args, cwd) => {
        const answer = override(args);
        return answer === undefined
          ? defaultPrePushGit(args, cwd)
          : Promise.resolve(answer);
      },
    });
    return { result, warnings };
  } finally {
    console.warn = realWarn;
  }
}

/** `override` that answers nothing, so the real git runs. */
const realGit = () => undefined;

Deno.test("review 4896: a base run that outlasts the PR timeout is infrastructure, not a verdict", async () => {
  const BASE_RUN_SECONDS = 100;
  const MESSAGE =
    "Could not compare the failed CI cargo check against the PR base";
  // Models the timeout rule: the base clippy run takes BASE_RUN_SECONDS and is
  // cut off when the deadline it is given is shorter; otherwise it fails like the head.
  const runner: PreFlightRunner = (command, options) => {
    const onBase = (options.cwd ?? "").includes("vibe-base-check-");
    if (command !== CLIPPY_CMD) {
      return Promise.resolve({
        started: true,
        code: 0,
        stdout: "",
        stderr: "",
      });
    }
    if (onBase && options.timeoutSeconds < BASE_RUN_SECONDS) {
      return Promise.resolve({
        started: true,
        code: TIMEOUT_EXIT_CODE,
        timedOut: true,
        stdout: "",
        stderr: "",
      });
    }
    return Promise.resolve({
      started: true,
      code: 101,
      stdout: "",
      stderr: LINT_A,
    });
  };
  for (const [timeoutSeconds, cutOff] of [[77, true], [200, false]] as const) {
    const { root, clone, stdin } = await makeRepoWithCargoBase();
    try {
      const { result } = await gateWithGit(
        clone,
        stdin,
        runner,
        realGit,
        timeoutSeconds,
      );
      if (cutOff) {
        assert(!result.ok, "a base run cut off at 77s must not pass the gate");
        assertInstanceOf(result.error, PrePushGateInfrastructureError);
        assertStringIncludes(result.error.message, MESSAGE);
      } else {
        // Positive control: given enough time the base fails the same way, so the push proceeds.
        assert(result.ok, result.ok ? "" : result.error.message);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("review 4896: a base worktree and its scratch directory are removed without a warning", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    const seen = { baseCwds: [] as string[] };
    const { result, warnings } = await gateWithGit(
      clone,
      stdin,
      lintRunner({ code: 101, stderr: LINT_A }, seen),
      realGit,
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(seen.baseCwds.length, 1);
    const scratch = scratchOf(seen.baseCwds[0]!);
    await assertRejects(() => Deno.stat(scratch), Deno.errors.NotFound);
    assertEquals(warnings, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a worktree remove that fails warns and still deletes the non-empty scratch directory", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    const seen = { baseCwds: [] as string[] };
    const { result, warnings } = await gateWithGit(
      clone,
      stdin,
      lintRunner({ code: 101, stderr: LINT_A }, seen),
      (args) =>
        args[0] === "worktree" && args[1] === "remove"
          ? { code: 1, stdout: "", stderr: "remove refused" }
          : undefined,
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "[PRE_PUSH_WARNING]");
    assertStringIncludes(warnings[0]!, "remove refused");
    await assertRejects(
      () => Deno.stat(scratchOf(seen.baseCwds[0]!)),
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a worktree that cannot be added is infrastructure and is not removed", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    const seen = { baseCwds: [] as string[] };
    const { result, warnings } = await gateWithGit(
      clone,
      stdin,
      lintRunner({ code: 101, stderr: LINT_A }, seen),
      (args) =>
        args[0] === "worktree" && args[1] === "add"
          ? { code: 1, stdout: "", stderr: "add refused" }
          : undefined,
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertEquals(warnings, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a merge-base that fails is no fork point, whatever it printed", async () => {
  const { root, clone, stdin } = await makeRepoWithCargoBase();
  try {
    const head = await git(clone, "rev-parse", "HEAD");
    const seen = { baseCwds: [] as string[] };
    // The base passes, so only the fork point could excuse the failure.
    const { result } = await gateWithGit(
      clone,
      stdin,
      lintRunner({ code: 0, stderr: "" }, seen),
      (args) =>
        args[0] === "merge-base"
          ? { code: 1, stdout: `${head}\n`, stderr: "no merge base" }
          : undefined,
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review 4896: a base directory that cannot be read as a directory is infrastructure, not a verdict", async () => {
  // The check runs in rust/crate. The tip replaces rust/ with a file, so
  // stat(<tree>/rust/crate) fails with ENOTDIR, not NotFound; the head's fork
  // point (M0) has the directory and passes.
  const nested: CiCargoCheck = {
    ...CLIPPY_CHECK,
    workingDirectory: "rust/crate",
  };
  const { root, clone, stdin } = await makeRepoWithFiles({
    "rust/crate/Cargo.toml": '[package]\nname = "demo"\n',
    "rust/crate/src/lib.rs": "pub fn f() {}\n",
  });
  try {
    const green = await git(clone, "rev-parse", "HEAD");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "rm", "-rq", "rust");
    await Deno.writeTextFile(`${clone}/rust`, "now a file\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "M1: rust is a file");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "reset", "-q", "--hard", green);
    await Deno.writeTextFile(`${clone}/rust/crate/src/b.rs`, "// repair\n");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "repair");
    const head = await git(clone, "rev-parse", "HEAD");
    await git(clone, "update-ref", "refs/remotes/origin/main", green);
    const seen = { baseCwds: [] as string[] };
    const result = await runPrePushGate({
      cwd: clone,
      stdin: stdin.replaceAll(green, head),
      preFlightCommands: [],
      runner: lintRunner({ code: 0, stderr: "" }, seen),
      findCiCargo: () => Promise.resolve(scanOf(nested)),
      compareRef: "origin/main",
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---- deno test: targeted unit tests of changed files (Issue #4930) ---------

const UNIT_TRACKED = [
  "worker/deno/deno.json",
  "worker/deno/lib/foo.ts",
  "worker/deno/tests/foo_test.ts",
];

/** The `deno test` commands planned for a change, with no other checks. */
function denoTestCommands(
  changed: string[],
  tracked: string[],
  denoUnitTestRoots?: string[],
): string[] {
  const result = planChangedFileChecks(changed, tracked, {
    repoRoot: "/r",
    markdownlintBinary: null,
    denoUnitTestRoots,
  });
  assert(result.ok);
  return result.value
    .filter((c) => c.label.startsWith("deno test"))
    .map((c) => c.command);
}

Deno.test("planChangedFileChecks: a changed source runs its same-named tracked test via test:unit (#4930)", () => {
  const result = planChangedFileChecks(
    ["worker/deno/lib/foo.ts"],
    UNIT_TRACKED,
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      denoUnitTestRoots: ["worker/deno"],
    },
  );
  assert(result.ok);
  assertEquals(result.value.map((c) => c.label), [
    "deno fmt (worker/deno)",
    "deno lint (worker/deno)",
    "deno test (worker/deno)",
  ]);
  assertEquals(result.value[2], {
    label: "deno test (worker/deno)",
    cwd: "/r/worker/deno",
    command: "deno task test:unit 'tests/foo_test.ts'",
    denoTestRoot: "worker/deno",
  });
});

Deno.test("planChangedFileChecks: a full-suite root runs test:unit with no file list (PR #5034 review)", () => {
  const result = planChangedFileChecks(
    ["worker/deno/lib/foo.ts"],
    UNIT_TRACKED,
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      denoUnitTestRoots: ["worker/deno"],
      denoFullUnitRoots: ["worker/deno"],
    },
  );
  assert(result.ok);
  assertEquals(result.value.filter((c) => c.label.startsWith("deno test")), [{
    label: "deno test (worker/deno)",
    cwd: "/r/worker/deno",
    command: "deno task test:unit",
    denoTestRoot: "worker/deno",
  }]);
  // A root not marked full keeps its selected list.
  const selected = planChangedFileChecks(
    ["worker/deno/lib/foo.ts"],
    UNIT_TRACKED,
    {
      repoRoot: "/r",
      markdownlintBinary: null,
      denoUnitTestRoots: ["worker/deno"],
      denoFullUnitRoots: ["other"],
    },
  );
  assert(selected.ok);
  assertEquals(
    selected.value.filter((c) => c.label.startsWith("deno test")).map((c) =>
      c.command
    ),
    ["deno task test:unit 'tests/foo_test.ts'"],
  );
});

Deno.test("planChangedFileChecks: a changed test anywhere under the root runs, and a source plans its co-located test (#4930)", () => {
  const tracked = [
    "worker/deno/deno.json",
    "worker/deno/lib/alert_feeds/dependabot_alerts.ts",
    "worker/deno/lib/alert_feeds/dependabot_alerts_test.ts",
    "worker/deno/tests/support/helper.ts",
    "worker/deno/tests/support/helper_test.ts",
  ];
  // A changed _test.ts outside tests/ runs itself.
  assertEquals(
    denoTestCommands(
      ["worker/deno/lib/alert_feeds/dependabot_alerts_test.ts"],
      tracked,
      ["worker/deno"],
    ),
    ["deno task test:unit 'lib/alert_feeds/dependabot_alerts_test.ts'"],
  );
  // A changed source plans its tracked co-located sibling.
  assertEquals(
    denoTestCommands(
      ["worker/deno/lib/alert_feeds/dependabot_alerts.ts"],
      tracked,
      ["worker/deno"],
    ),
    ["deno task test:unit 'lib/alert_feeds/dependabot_alerts_test.ts'"],
  );
  // Control: a source whose sibling is not tracked plans no test.
  assertEquals(
    denoTestCommands(
      ["worker/deno/lib/alert_feeds/untracked.ts"],
      tracked,
      ["worker/deno"],
    ),
    [],
  );
  // A support helper under tests/ keeps today's behaviour: no sibling.
  assertEquals(
    denoTestCommands(
      ["worker/deno/tests/support/helper.ts"],
      tracked,
      ["worker/deno"],
    ),
    [],
  );
});

Deno.test("planChangedFileChecks: changed tests and sources map to one sorted, deduplicated test:unit list (#4930)", () => {
  const tracked = [...UNIT_TRACKED, "worker/deno/tests/bar_test.ts"];
  assertEquals(
    denoTestCommands(
      [
        "worker/deno/lib/foo.ts",
        "worker/deno/tests/foo_test.ts",
        "worker/deno/tests/bar_test.ts",
      ],
      tracked,
      ["worker/deno"],
    ),
    ["deno task test:unit 'tests/bar_test.ts' 'tests/foo_test.ts'"],
  );
  assertEquals(
    denoTestCommands(["worker/deno/tests/foo_test.ts"], UNIT_TRACKED, [
      "worker/deno",
    ]),
    ["deno task test:unit 'tests/foo_test.ts'"],
  );
});

Deno.test("planChangedFileChecks: no deno test check for an unlisted root, an untested source, a deleted test or docs (#4930)", () => {
  // Root not in denoUnitTestRoots (and none passed at all).
  assertEquals(denoTestCommands(["worker/deno/lib/foo.ts"], UNIT_TRACKED), []);
  assertEquals(
    denoTestCommands(["worker/deno/lib/foo.ts"], UNIT_TRACKED, ["other"]),
    [],
  );
  // Changed source with no tracked same-named test.
  assertEquals(
    denoTestCommands(["worker/deno/lib/bar.ts"], UNIT_TRACKED, ["worker/deno"]),
    [],
  );
  // Changed test that is no longer tracked (deleted).
  assertEquals(
    denoTestCommands(
      ["worker/deno/tests/foo_test.ts"],
      ["worker/deno/deno.json", "worker/deno/lib/foo.ts"],
      ["worker/deno"],
    ),
    [],
  );
  // Markdown-only change.
  assertEquals(
    denoTestCommands(["worker/deno/README.md"], UNIT_TRACKED, ["worker/deno"]),
    [],
  );
});

Deno.test("loadDenoUnitTestRoots: a root counts only when its config defines test:unit (#4930)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-unit-roots-" });
  try {
    const write = async (dir: string, name: string, text: string) => {
      await Deno.mkdir(`${root}/${dir}`, { recursive: true });
      await Deno.writeTextFile(`${root}/${dir}/${name}`, text);
    };
    await write(
      "runs",
      "deno.json",
      `${JSON.stringify({ tasks: { "test:unit": "x" } }, null, 2)}\n`,
    );
    await write(
      "no-task",
      "deno.json",
      JSON.stringify({ tasks: { test: "x" } }),
    );
    await write("broken", "deno.json", "{ not json");
    // Valid JSON that is not a config object with a `tasks` object holding it.
    await write("null-doc", "deno.json", "null");
    await write("array-doc", "deno.json", "[]");
    await write("string-doc", "deno.json", '"test:unit"');
    await write("no-tasks", "deno.json", "{}");
    await write("null-tasks", "deno.json", '{ "tasks": null }');
    await write("array-tasks", "deno.json", '{ "tasks": [] }');
    await write("string-tasks", "deno.json", '{ "tasks": "test:unit" }');
    await write(
      "jsonc",
      "deno.jsonc",
      '{\n  // JSONC comment\n  "tasks": {\n    "test:unit": "x",\n  },\n}\n',
    );
    // deno.json is preferred, so a test:unit only in deno.jsonc does not count.
    await write("prefers-json", "deno.json", JSON.stringify({ tasks: {} }));
    await write(
      "prefers-json",
      "deno.jsonc",
      '{ "tasks": { "test:unit": "x" } }\n',
    );
    const tracked = [
      "runs/deno.json",
      "no-task/deno.json",
      "null-doc/deno.json",
      "no-tasks/deno.json",
      "null-tasks/deno.json",
      "jsonc/deno.jsonc",
      "prefers-json/deno.json",
      "prefers-json/deno.jsonc",
      "unreadable/deno.json",
    ];
    assertEquals(await loadDenoUnitTestRoots(root, tracked), ["jsonc", "runs"]);
    for (
      const dir of [
        "broken",
        "array-doc",
        "string-doc",
        "array-tasks",
        "string-tasks",
      ]
    ) {
      const path = `${root}/${dir}/deno.json`;
      const invalid = await Deno.readTextFile(path);
      await Deno.writeTextFile(
        path,
        `${JSON.stringify({ tasks: { "test:unit": "x" } }, null, 2)}\n`,
      );
      assertEquals(await loadDenoUnitTestRoots(root, [`${dir}/deno.json`]), [
        dir,
      ]);
      await Deno.writeTextFile(path, invalid);
      await assertRejects(
        () => loadDenoUnitTestRoots(root, [`${dir}/deno.json`]),
        Error,
        dir.endsWith("tasks")
          ? `cannot read task definitions in ${dir}/deno.json; unit tests were not checked`
          : `cannot parse ${dir}/deno.json; unit tests were not checked`,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a changed test runs the repo's test:unit task, and its failure blocks the push (#4930)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    // Drop the root deno.json so the nested worker/deno root is the outermost.
    await git(clone, "rm", "-q", "deno.json");
    await Deno.mkdir(`${clone}/worker/deno/lib`, { recursive: true });
    await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      JSON.stringify({
        tasks: { "test:unit": "deno run unit_test_runner.ts" },
      }) +
        "\n",
    );
    // The config is already on the remote, so only the tests below are pushed.
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "test:unit task");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(
      `${clone}/worker/deno/lib/foo.ts`,
      "export const x = 1;\n",
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/foo_test.ts`,
      "export {};\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "source, test and test:unit task");
    const stdin = prePushInput(await git(clone, "rev-parse", "HEAD"));
    const command = "deno task test:unit 'tests/foo_test.ts'";
    const ran: Array<{ command: string; cwd: string | undefined }> = [];
    const runnerFor =
      (failUnit: boolean): PreFlightRunner => (cmd, options) => {
        ran.push({ command: cmd, cwd: options.cwd });
        const failed = failUnit && cmd === command;
        return Promise.resolve({
          started: true,
          code: failed ? 1 : 0,
          stdout: "",
          stderr: failed ? "boom" : "",
        });
      };

    const passed = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: runnerFor(false),
    });
    assert(passed.ok, passed.ok ? "" : passed.error.message);
    assert(passed.value.checksRun.includes(command));
    assertEquals(
      ran.find((r) => r.command === command)?.cwd,
      `${clone}/worker/deno`,
    );

    const blocked = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: runnerFor(true),
    });
    assert(!blocked.ok);
    assertInstanceOf(blocked.error, PreFlightGateError);
    assertEquals(blocked.error.command, command);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a budget failure blocks only when the push changes the slow test file (Issue #6234)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  const warnings: string[] = [];
  const realWarn = console.warn;
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "rm", "-q", "deno.json");
    await Deno.mkdir(`${clone}/worker/deno/lib`, { recursive: true });
    await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      JSON.stringify({
        tasks: { "test:unit": "deno run unit_test_runner.ts" },
      }) + "\n",
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/foo_test.ts`,
      "export {};\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "test:unit task and test");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(
      `${clone}/worker/deno/lib/foo.ts`,
      "export const x = 1;\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "source only");
    const command = "deno task test:unit 'tests/foo_test.ts'";
    const slowLine =
      "FAIL: every test in tests/foo_test.ts (1, 1.50s) is over the 1.00s unit-test budget";
    const runner: PreFlightRunner = (cmd) => {
      const failed = cmd === command;
      return Promise.resolve({
        started: true,
        code: failed ? 1 : 0,
        stdout: failed
          ? "ok | 1 passed | 0 failed (1s)\n" +
            "=== parallel pass: PASSED in 1s\n" +
            `=== serial pass: PASSED in 1s\n${slowLine}\n`
          : "",
        stderr: "",
      });
    };
    const gate = async () =>
      await runPrePushGate({
        cwd: clone,
        stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
        preFlightCommands: [],
        ...stubShellcheck(),
        runner,
      });
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));

    const passed = await gate();
    assert(passed.ok, passed.ok ? "" : passed.error.message);
    assert(!passed.value.checksRun.includes(command));
    const testWarnings = warnings.filter((w) =>
      w.startsWith("[PRE_PUSH_WARNING] deno test (worker/deno):")
    );
    assertEquals(testWarnings.length, 1);
    assertStringIncludes(testWarnings[0]!, slowLine);

    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/foo_test.ts`,
      "export const changed = true;\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "change the slow test");
    const blocked = await gate();
    assert(!blocked.ok);
    assertInstanceOf(blocked.error, PreFlightGateError);
    assertEquals(blocked.error.command, command);
  } finally {
    console.warn = realWarn;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("planChangedFileChecks: a file ending _test.ts is a test wherever it lives, and only a non-test .ts source maps to a sibling (#4930)", () => {
  const tracked = [
    ...UNIT_TRACKED,
    "worker/deno/lib/x_test.ts",
    "worker/deno/tests/x_test_test.ts",
    "worker/deno/tests/helper.ts",
    "worker/deno/tests/helper_test.ts",
  ];
  const roots = ["worker/deno"];
  // `_test.ts` outside tests/ is a test to run, though it maps to no sibling.
  assertEquals(
    denoTestCommands(["worker/deno/lib/x_test.ts"], tracked, roots),
    ["deno task test:unit 'lib/x_test.ts'"],
  );
  // A tests/ helper is not a test, and tests/ files map to no sibling.
  assertEquals(
    denoTestCommands(["worker/deno/tests/helper.ts"], tracked, roots),
    [],
  );
  // A non-.ts file maps to no sibling.
  assertEquals(
    denoTestCommands(["worker/deno/lib/foo.md"], tracked, roots),
    [],
  );
  assertEquals(
    denoTestCommands(["worker/deno/lib/foo.js"], tracked, roots),
    [],
  );
});

Deno.test("planChangedFileChecks: referenced tests run beside the changed ones, only while tracked (#4930)", () => {
  const tracked = [...UNIT_TRACKED, "worker/deno/tests/docs_test.ts"];
  const plan = (referenced: Record<string, string[]>, changed: string[]) => {
    const result = planChangedFileChecks(changed, tracked, {
      repoRoot: "/r",
      markdownlintBinary: null,
      denoUnitTestRoots: ["worker/deno"],
      denoReferencedTests: referenced,
    });
    assert(result.ok);
    return result.value.filter((c) => c.label.startsWith("deno test"))
      .map((c) => c.command);
  };
  // A docs-only change still runs the test that reads it.
  assertEquals(
    plan({ "worker/deno": ["tests/docs_test.ts"] }, ["docs/A.md"]),
    ["deno task test:unit 'tests/docs_test.ts'"],
  );
  // Merged, sorted and deduplicated with the same-named sibling.
  assertEquals(
    plan({ "worker/deno": ["tests/foo_test.ts", "tests/docs_test.ts"] }, [
      "worker/deno/lib/foo.ts",
    ]),
    ["deno task test:unit 'tests/docs_test.ts' 'tests/foo_test.ts'"],
  );
  // An untracked referenced test is not run; other roots' lists are ignored.
  assertEquals(
    plan({ "worker/deno": ["tests/gone_test.ts"] }, ["docs/A.md"]),
    [],
  );
  assertEquals(plan({ other: ["tests/docs_test.ts"] }, ["docs/A.md"]), []);
});

Deno.test("loadReferencedUnitTests: a test naming a changed source, doc or prompt is selected whatever its file name (#4930)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-unit-refs-" });
  try {
    const write = async (path: string, text: string) => {
      await Deno.mkdir(`${root}/${path.slice(0, path.lastIndexOf("/"))}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${root}/${path}`, text);
    };
    const tests = {
      importsSource: 'import "../lib/pre_gate.ts";',
      readsDoc: 'await readRepoDoc("docs/CONFIG.md");',
      readsPromptByTemplate: "await read(`prompts/${family}/prompt.md`);",
      readsAmbiguousByPath: 'read("prompts/a/prompt.md")',
      unrelated: 'import "../lib/other.ts"; // a/prompt.md is not this one',
      alsoChanged: 'import "../lib/pre_gate.ts";',
      // Only the bare base name, which is unique among the tracked files.
      namesBareBase: 'const file = "pre_gate.ts";',
      // Reaches pre_gate.ts only through lib/wrapper.ts, and a doc only through
      // a tests/support helper that names it.
      viaWrapper: 'import "../lib/wrapper.ts";',
      readsDeleted: 'import "../lib/deleted_gate.ts";',
      listsDocs: 'for await (const e of Deno.readDir("docs/")) e;',
      viaHelper: 'import "./support/docs.ts";',
      // The source only quotes the doc in a message; it does not read it.
      viaQuotingSource: 'import "../lib/quotes.ts";',
      // A directory template names no one source: only non-.ts files get it.
      readsLibByTemplate: "read(`worker/deno/lib/${name}`)",
    };
    const tracked = [
      "worker/deno/deno.json",
      "worker/deno/lib/pre_gate.ts",
      "worker/deno/lib/other.ts",
      "docs/CONFIG.md",
      "prompts/a/prompt.md",
      "prompts/b/prompt.md",
      "worker/deno/tests/gone_test.ts",
      "worker/deno/tests/notes.md",
      "elsewhere/tests/outside_test.ts",
    ];
    for (const [name, text] of Object.entries(tests)) {
      tracked.push(`worker/deno/tests/${name}_test.ts`);
      await write(`worker/deno/tests/${name}_test.ts`, text);
    }
    await write("worker/deno/lib/wrapper.ts", 'export * from "./pre_gate.ts";');
    await write(
      "worker/deno/lib/pre_gate.ts",
      'import "./wrapper.ts"; // cycle',
    );
    await write("worker/deno/tests/support/docs.ts", 'read("docs/CONFIG.md");');
    await write("worker/deno/lib/quotes.ts", 'msg("see docs/CONFIG.md");');
    tracked.push(
      "worker/deno/lib/quotes.ts",
      "worker/deno/lib/wrapper.ts",
      "worker/deno/tests/support/docs.ts",
    );
    await write(
      "elsewhere/tests/outside_test.ts",
      'import "../lib/pre_gate.ts";',
    );
    const load = async (changed: string[]) => {
      const found = await loadReferencedUnitTests(
        root,
        tracked,
        changed,
        ["worker/deno"],
      );
      return Object.fromEntries(
        Object.entries(found).map(([dir, files]) => [dir, files.sort()]),
      );
    };

    assertEquals(await load(["worker/deno/lib/pre_gate.ts"]), {
      "worker/deno": [
        "tests/alsoChanged_test.ts",
        "tests/importsSource_test.ts",
        "tests/namesBareBase_test.ts",
        "tests/viaWrapper_test.ts",
      ],
    });
    assertEquals(await load(["docs/CONFIG.md"]), {
      "worker/deno": [
        "tests/listsDocs_test.ts",
        "tests/readsDoc_test.ts",
        "tests/viaHelper_test.ts",
      ],
    });
    // `prompt.md` is not unique: a path or a templated prompts/ dir names it.
    assertEquals(await load(["prompts/b/prompt.md"]), {
      "worker/deno": ["tests/readsPromptByTemplate_test.ts"],
    });
    assertEquals(await load(["prompts/a/prompt.md"]), {
      "worker/deno": [
        "tests/readsAmbiguousByPath_test.ts",
        "tests/readsPromptByTemplate_test.ts",
        "tests/unrelated_test.ts",
      ],
    });
    // A changed test is not listed again; a changed test alone selects none.
    assertEquals(
      await load([
        "worker/deno/lib/pre_gate.ts",
        "worker/deno/tests/alsoChanged_test.ts",
      ]),
      {
        "worker/deno": [
          "tests/importsSource_test.ts",
          "tests/namesBareBase_test.ts",
          "tests/viaWrapper_test.ts",
        ],
      },
    );
    assertEquals(await load(["worker/deno/tests/readsDoc_test.ts"]), {});
    assertEquals(await load([]), {});
    // A deleted source still selects the tests that name it.
    assertEquals(await load(["worker/deno/lib/deleted_gate.ts"]), {
      "worker/deno": ["tests/readsDeleted_test.ts"],
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a changed doc runs the differently named test that reads it (#4930)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "rm", "-q", "deno.json");
    await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      JSON.stringify({ tasks: { "test:unit": "x" } }) + "\n",
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/doc_drift_test.ts`,
      'await Deno.readTextFile("../../docs/GUIDE.md");\n',
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/other_test.ts`,
      "export {};\n",
    );
    await Deno.mkdir(`${clone}/docs`, { recursive: true });
    await Deno.writeTextFile(`${clone}/docs/GUIDE.md`, "# Guide\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "base docs and tests");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(`${clone}/docs/GUIDE.md`, "# Guide\n\nMore.\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "edit the guide");
    const stdin = prePushInput(await git(clone, "rev-parse", "HEAD"));
    const ran: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      findMarkdownlint: () => Promise.resolve("/fake/mdl"),
      runner: (cmd) => {
        ran.push(cmd);
        return Promise.resolve({
          started: true,
          code: 0,
          stdout: "",
          stderr: "",
        });
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(
      ran.includes("deno task test:unit 'tests/doc_drift_test.ts'"),
      ran.join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("planChangedFileChecks: a changed integration suite is not passed to the unit runner (#4930)", () => {
  const integration = "tests/shellcheck_gate_integration_test.ts";
  const tracked = [
    ...UNIT_TRACKED,
    `worker/deno/${integration}`,
  ];
  assertEquals(
    denoTestCommands([`worker/deno/${integration}`], tracked, ["worker/deno"]),
    [],
  );
  assertEquals(
    denoTestCommands(
      [`worker/deno/${integration}`, "worker/deno/tests/foo_test.ts"],
      tracked,
      ["worker/deno"],
    ),
    ["deno task test:unit 'tests/foo_test.ts'"],
  );
});

Deno.test("runPrePushGate: a deleted source runs the differently named test that imports it (#4930)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "rm", "-q", "deno.json");
    await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
    await Deno.mkdir(`${clone}/worker/deno/lib`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      JSON.stringify({ tasks: { "test:unit": "x" } }) + "\n",
    );
    await Deno.writeTextFile(`${clone}/worker/deno/lib/old.ts`, "export {};\n");
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/uses_old_test.ts`,
      'import "../lib/old.ts";\n',
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "base source and test");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(clone, "rm", "-q", "worker/deno/lib/old.ts");
    await git(clone, "commit", "-qm", "delete the source");
    const stdin = prePushInput(await git(clone, "rev-parse", "HEAD"));
    const ran: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: (cmd) => {
        ran.push(cmd);
        return Promise.resolve({
          started: true,
          code: 0,
          stdout: "",
          stderr: "",
        });
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(
      ran.includes("deno task test:unit 'tests/uses_old_test.ts'"),
      ran.join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadReferencedUnitTests: literal prompt loaders select their tests (PR #5034 review)", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/worker/deno/tests`, { recursive: true });
    const tracked = [
      "worker/deno/deno.json",
      "prompts/issue/prompt.md",
      "prompts/quorum_judge/prompt.md",
    ];
    for (
      const [name, source] of Object.entries({
        issue:
          'await loadPrompt("issue", new URL("../../../prompts", import.meta.url).pathname);',
        judge: "await loadPrompt(\n  'quorum_judge', PROMPTS_DIR);",
        other: 'await loadPrompt("coding_guidelines", PROMPTS_DIR);',
      })
    ) {
      const path = `worker/deno/tests/${name}_test.ts`;
      tracked.push(path);
      await Deno.writeTextFile(`${root}/${path}`, source);
    }
    for (
      const [type, name] of [["issue", "issue"], ["quorum_judge", "judge"]]
    ) {
      assertEquals(
        await loadReferencedUnitTests(root, tracked, [
          `prompts/${type}/prompt.md`,
        ], ["worker/deno"]),
        { "worker/deno": [`tests/${name}_test.ts`] },
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loadReferencedUnitTests: a co-located test is selected through its imports or the names it reads (#4930)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-colocated-refs-" });
  try {
    const files: Record<string, string> = {
      "worker/deno/lib/z.ts": "export const z = 1;\n",
      "worker/deno/lib/feeds/y_helper.ts": 'import "../z.ts";\n',
      "worker/deno/lib/feeds/y_test.ts": 'import "./y_helper.ts";\n',
      "worker/deno/lib/feeds/y_doc_test.ts":
        'await readRepoDoc("docs/CONFIG.md");\n',
      "worker/deno/lib/feeds/unrelated_test.ts": 'import "./other.ts";\n',
      "worker/deno/lib/feeds/other.ts": "export {};\n",
      "docs/CONFIG.md": "# Config\n",
    };
    for (const [path, text] of Object.entries(files)) {
      await Deno.mkdir(`${root}/${path.slice(0, path.lastIndexOf("/"))}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${root}/${path}`, text);
    }
    const tracked = ["worker/deno/deno.json", ...Object.keys(files)];
    const load = (changed: string[]) =>
      loadReferencedUnitTests(root, tracked, changed, ["worker/deno"]);
    // Imports a changed source through a helper: y_test.ts is selected.
    assertEquals(await load(["worker/deno/lib/z.ts"]), {
      "worker/deno": ["lib/feeds/y_test.ts"],
    });
    // Names a changed doc: y_doc_test.ts is selected, unrelated_test.ts is not.
    assertEquals(await load(["docs/CONFIG.md"]), {
      "worker/deno": ["lib/feeds/y_doc_test.ts"],
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/**
 * Write `files` (repo-relative path to text) under a fresh temp root and run
 * `fn` on it. Every written file is tracked.
 */
async function withTrackedFiles<T>(
  files: Record<string, string>,
  fn: (root: string, tracked: string[]) => Promise<T>,
): Promise<T> {
  const root = await Deno.makeTempDir({ prefix: "vibe-unfollowable-" });
  try {
    for (const [path, text] of Object.entries(files)) {
      await Deno.mkdir(`${root}/${path.slice(0, path.lastIndexOf("/"))}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${root}/${path}`, text);
    }
    return await fn(root, Object.keys(files));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// The keyword is spelled apart so this file holds no computed call of its own:
// the repo's own roots must not read as unfollowable because of their tests.
const DYNAMIC_KEYWORD = "import";

Deno.test("unfollowableImportRoots: a local import-map target in imports or scopes is reported; a jsr-only map is not (#4930)", async () => {
  await withTrackedFiles({
    "alias/deno.json": JSON.stringify({ imports: { "@/": "./lib/" } }),
    "scoped/deno.jsonc":
      '// a scoped alias\n{ "scopes": { "./x/": { "@/": "../lib/" } } }\n',
    "jsr/deno.json": JSON.stringify({
      imports: { "@std/assert": "jsr:@std/assert@1" },
      scopes: { "./x/": { "@std/x": "npm:x@1" } },
    }),
    "absolute/deno.json": JSON.stringify({ imports: { "@/": "/srv/lib/" } }),
  }, async (root) => {
    assertEquals(
      await unfollowableImportRoots(root, [
        "alias",
        "scoped",
        "jsr",
        "absolute",
      ]),
      ["alias", "scoped", "absolute"],
    );
  });
});

Deno.test("loadReferencedUnitTests: a computed dynamic import seeds on a .ts change under the root; a literal or prose form does not (#4930)", async () => {
  await withTrackedFiles({
    "worker/deno/lib/a.ts": "export const a = 1;\n",
    "worker/deno/tests/x.ts": "export {};\n",
    "worker/deno/tests/dyn_test.ts": "await " + DYNAMIC_KEYWORD +
      "(`../lib/${name}.ts`);\n",
    "worker/deno/tests/literal_test.ts": "await " + DYNAMIC_KEYWORD +
      '("./x.ts");\nawait ' + DYNAMIC_KEYWORD + "(`./plain.ts`);\n",
    "worker/deno/tests/prose_test.ts": "// import (Issue #1) is prose.\n",
    "docs/CONFIG.md": "# Config\n",
  }, async (root, tracked) => {
    const load = (changed: string[]) =>
      loadReferencedUnitTests(root, tracked, changed, ["worker/deno"]);
    assertEquals(await load(["worker/deno/lib/a.ts"]), {
      "worker/deno": ["tests/dyn_test.ts"],
    });
    // A doc change is no .ts change under the root, so no computed seed.
    assertEquals(await load(["docs/CONFIG.md"]), { "worker/deno": [] });
  });
});

Deno.test("loadReferencedUnitTests: a long run of spaces after the call returns promptly, and spaces before the parenthesis do not match (#4930)", async () => {
  const spaces = " ".repeat(200_000);
  await withTrackedFiles({
    "worker/deno/lib/a.ts": "export const a = 1;\n",
    "worker/deno/tests/rejected_test.ts": DYNAMIC_KEYWORD + "(" + spaces +
      "+name);\n",
    "worker/deno/tests/spaced_test.ts": DYNAMIC_KEYWORD + spaces + "(name);\n",
  }, async (root, tracked) => {
    assertEquals(
      await loadReferencedUnitTests(root, tracked, [
        "worker/deno/lib/a.ts",
      ], ["worker/deno"]),
      { "worker/deno": ["tests/rejected_test.ts"] },
    );
  });
});

Deno.test("runPrePushGate: repair pushes enforce unit tests and markdownlint (PR #5034 review)", async () => {
  const { root, clone } = await makeRepoWithDocCommit();
  try {
    await git(clone, "rm", "-q", "deno.json");
    await Deno.mkdir(`${clone}/worker/deno/lib`, { recursive: true });
    await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      `${JSON.stringify({ tasks: { "test:unit": "x" } }, null, 2)}\n`,
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/lib/foo.ts`,
      "export const foo = 1;\n",
    );
    await Deno.writeTextFile(
      `${clone}/worker/deno/tests/foo_test.ts`,
      "export {};\n",
    );
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "test baseline");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await Deno.writeTextFile(
      `${clone}/worker/deno/lib/foo.ts`,
      "export const foo = 2;\n",
    );
    await Deno.writeTextFile(`${clone}/README.md`, "# Changed\n");
    await git(clone, "add", "-A");
    await git(clone, "commit", "-qm", "repair source and docs");
    const stdin = prePushInput(await git(clone, "rev-parse", "HEAD"));
    const unit = "deno task test:unit 'tests/foo_test.ts'";
    const fmt = "deno fmt --check --permit-no-files 'lib/foo.ts'";
    for (const failure of ["format", "unit", "markdown", "none"]) {
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        repairChecksWithCiCargo: true,
        ...stubShellcheck(),
        findMarkdownlint: () => Promise.resolve("/fake/mdl"),
        runner: (command) => {
          const fails = (failure === "format" && command === fmt) ||
            (failure === "unit" && command === unit) ||
            (failure === "markdown" && command.includes("/fake/mdl"));
          return Promise.resolve({
            started: true,
            code: fails ? 1 : 0,
            stdout: "",
            stderr: fails ? `${failure} regression` : "",
          });
        },
      });
      if (failure === "none") {
        assert(result.ok, result.ok ? "" : result.error.message);
      } else {
        assert(!result.ok);
        assertStringIncludes(result.error.message, `${failure} regression`);
      }
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const UNIT_CMD = "deno task test:unit 'tests/foo_test.ts'";
const FOO_FAILURE =
  "FAILURES\n\nfoo works => ./tests/foo_test.ts:3:6\n\nFAILED | 0 passed | 1 failed\n";

/**
 * A repo whose pushed base holds a deno root at worker/deno with a `foo`
 * source and test, then one local commit made by `edit`.
 */
async function makeUnitTestRepo(
  edit: (clone: string) => Promise<void>,
  denoJson: Record<string, unknown> = { tasks: { "test:unit": "x" } },
  baseFiles: Record<string, string> = {},
): Promise<{ root: string; clone: string; stdin: string }> {
  const { root, clone } = await makeRepoWithDocCommit();
  await git(clone, "rm", "-q", "deno.json");
  await Deno.mkdir(`${clone}/worker/deno/lib`, { recursive: true });
  await Deno.mkdir(`${clone}/worker/deno/tests`, { recursive: true });
  await Deno.writeTextFile(
    `${clone}/worker/deno/deno.json`,
    // Formatted, so a host pre-push hook's deno fmt passes the fixture push.
    `${JSON.stringify(denoJson, null, 2)}\n`,
  );
  await Deno.writeTextFile(
    `${clone}/worker/deno/lib/foo.ts`,
    "export const foo = 1;\n",
  );
  await Deno.writeTextFile(
    `${clone}/worker/deno/tests/foo_test.ts`,
    "export {};\n",
  );
  // Extra files the base commit holds (for example a CI workflow), by path.
  for (const [path, text] of Object.entries(baseFiles)) {
    const full = `${clone}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, text);
  }
  await git(clone, "add", "-A");
  await git(clone, "commit", "-qm", "unit-test base");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  await edit(clone);
  await git(clone, "add", "-A");
  await git(clone, "commit", "-qm", "push under test");
  return {
    root,
    clone,
    stdin: prePushInput(await git(clone, "rev-parse", "HEAD")),
  };
}

const editFoo = (clone: string) =>
  Deno.writeTextFile(
    `${clone}/worker/deno/lib/foo.ts`,
    "export const foo = 2;\n",
  );

/**
 * Whether a checkout is the pushed head (`editFoo` writes `foo = 2`, a repair `foo = 3`) rather
 * than the commit the push forked from (`foo = 1`): a runner answers by what
 * the checkout holds, not by where it sits.
 */
const atHead = (cwd: string | undefined) =>
  !Deno.readTextFileSync(`${cwd}/lib/foo.ts`).includes("= 1");

/** One command the gate ran through the injected runner, with its checkout and env. */
interface RunnerCall {
  command: string;
  cwd: string | undefined;
  env: Record<string, string> | undefined;
}

/**
 * Run the gate; `unit` answers the deno test command in the checkout it is given.
 * `warm` answers CI's `deno task warm` warm-up step (Issue #5897), and `calls`
 * records every command the runner is asked to run, in order.
 */
async function gateWithUnitRunner(
  clone: string,
  stdin: string,
  unit: (cwd: string | undefined, command: string) => {
    code: number;
    stdout?: string;
    stderr?: string;
  },
  extra: {
    baselineBranch?: string;
    warm?: (cwd: string | undefined) => { code: number; stderr?: string };
    calls?: RunnerCall[];
  } = {},
) {
  const { warm, calls, ...options } = extra;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...options,
      ...stubShellcheck(),
      runner: (command, runOptions) => {
        calls?.push({
          command,
          cwd: runOptions.cwd,
          env: runOptions.env,
        });
        if (command === "deno task warm") {
          return Promise.resolve({
            started: true,
            stdout: "",
            stderr: "",
            code: 0,
            ...(warm?.(runOptions.cwd) ?? {}),
          });
        }
        if (!command.startsWith("deno task test:unit")) {
          return Promise.resolve({
            started: true,
            code: 0,
            stdout: "",
            stderr: "",
          });
        }
        const answer = unit(runOptions.cwd, command);
        return Promise.resolve({
          started: true,
          stdout: "",
          stderr: "",
          ...answer,
        });
      },
    });
    return { result, warnings };
  } finally {
    console.warn = realWarn;
  }
}

Deno.test("runPrePushGate: a test red the same way at the fork is a warning, not a block (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo);
  try {
    // Red at the head and red at the fork (foo = 1) alike.
    const { result, warnings } = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: FOO_FAILURE }),
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun.includes(UNIT_CMD), false);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "[PRE_PUSH_WARNING] deno test");
    assertStringIncludes(warnings[0]!, "foo works => ./tests/foo_test.ts");
    // The throwaway worktree is gone.
    assertEquals(
      (await git(clone, "worktree", "list")).split("\n").length,
      1,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a failure the fork does not share still blocks (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo);
  try {
    // Control: the test is red at the base too and the push is waved through.
    const control = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: FOO_FAILURE }),
    );
    assert(control.result.ok);
    // The base passes, so the push broke the test.
    const fixedAtBase = await gateWithUnitRunner(
      clone,
      stdin,
      (cwd) => atHead(cwd) ? { code: 1, stderr: FOO_FAILURE } : { code: 0 },
    );
    assert(!fixedAtBase.result.ok);
    assertInstanceOf(fixedAtBase.result.error, PreFlightGateError);
    assertEquals(fixedAtBase.warnings, []);
    // The base fails a different test of the same file: the push's own
    // failure is not covered by it.
    const otherTest = await gateWithUnitRunner(
      clone,
      stdin,
      (cwd) =>
        atHead(cwd)
          ? {
            code: 1,
            stderr: FOO_FAILURE + "foo also works => ./tests/foo_test.ts:9:6\n",
          }
          : { code: 1, stderr: FOO_FAILURE },
    );
    assert(!otherTest.result.ok);
    assertInstanceOf(otherTest.result.error, PreFlightGateError);
    // A failure that names no test cannot be compared with the base.
    const unnamed = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: "boom" }),
    );
    assert(!unnamed.result.ok);
    assertInstanceOf(unnamed.result.error, PreFlightGateError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a module that fails outside a test blocks even when every named failure is red at the fork (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo);
  try {
    // Control: the named failure alone is red at the fork and waved through.
    const control = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: FOO_FAILURE }),
    );
    assert(control.result.ok);
    assertEquals(control.warnings.length, 1);
    // The push also broke a module's link, which deno reports unnamed.
    const mixed = await gateWithUnitRunner(clone, stdin, (cwd) => ({
      code: 1,
      stderr: atHead(cwd)
        ? FOO_FAILURE + "./tests/b_test.ts (uncaught error)\n"
        : FOO_FAILURE,
    }));
    assert(!mixed.result.ok);
    assertInstanceOf(mixed.result.error, PreFlightGateError);
    assertEquals(mixed.warnings, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a serial pass the runner skipped after a base-red parallel failure is still run and judged (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo);
  try {
    const parallelFailed = FOO_FAILURE + "=== parallel pass: FAILED in 1s\n";
    const serialRun =
      (serial: { code: number; stderr?: string }) =>
      (cwd: string | undefined, command: string) => {
        if (!atHead(cwd)) return { code: 1, stderr: FOO_FAILURE };
        return command.endsWith(" --serial-only")
          ? serial
          : { code: 1, stderr: parallelFailed };
      };
    // The serial pass passes: the base-red failure is only a warning.
    const clean = await gateWithUnitRunner(
      clone,
      stdin,
      serialRun({ code: 0 }),
    );
    assert(clean.result.ok, clean.result.ok ? "" : clean.result.error.message);
    assertEquals(clean.warnings.length, 1);
    // The serial pass fails a test the fork does not: the push is blocked.
    const broken = await gateWithUnitRunner(
      clone,
      stdin,
      serialRun({
        code: 1,
        stderr:
          "serial one => ./tests/foo_test.ts:9:6\n=== serial pass: FAILED in 1s\n",
      }),
    );
    assert(!broken.result.ok);
    assertInstanceOf(broken.result.error, PreFlightGateError);
    assertStringIncludes(broken.result.error.message, "serial one");
    assertEquals(broken.warnings, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a repair push compares a failing test at the PR's base, not at the PR's own previous head (PR #5034 review)", async () => {
  // The PR's previous head (foo = 2) is on origin and breaks foo's test; the
  // repair (foo = 3) leaves it red. The PR's base (foo = 1) is green.
  const { root, clone, stdin } = await makeUnitTestRepo(async (c) => {
    await Deno.writeTextFile(
      `${c}/worker/deno/lib/foo.ts`,
      "export const foo = 2;\n",
    );
    await git(c, "add", "-A");
    await git(c, "commit", "-qm", "the PR's previous head");
    await git(c, "push", "-q", "origin", "HEAD:refs/heads/pr");
    await Deno.writeTextFile(
      `${c}/worker/deno/lib/foo.ts`,
      "export const foo = 3;\n",
    );
  });
  try {
    const red = (cwd: string | undefined) =>
      Deno.readTextFileSync(`${cwd}/lib/foo.ts`).includes("= 1")
        ? { code: 0 }
        : { code: 1, stderr: FOO_FAILURE };
    // Without the PR's base the comparison is the previous head, where the
    // test is red too: the old behaviour waves the repair through.
    const wavedThrough = await gateWithUnitRunner(clone, stdin, red);
    assert(wavedThrough.result.ok);
    assertEquals(wavedThrough.warnings.length, 1);
    // With it the base is green, so the repair is blocked.
    const blocked = await gateWithUnitRunner(clone, stdin, red, {
      baselineBranch: "main",
    });
    assert(!blocked.result.ok);
    assertInstanceOf(blocked.result.error, PreFlightGateError);
    assertEquals(blocked.warnings, []);
    // A base ref that is not a ref makes the comparison unavailable: blocked.
    const unknown = await gateWithUnitRunner(clone, stdin, red, {
      baselineBranch: "no-such-branch",
    });
    assert(!unknown.result.ok);
    assertInstanceOf(unknown.result.error, PreFlightGateError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a repair push on a --depth=1 clone is deepened to find the PR's base, so a base-red test is a warning (PR #5034 review)", async () => {
  const { root, clone } = await makeUnitTestRepo(editFoo);
  try {
    // The PR branch is on origin; then the base moves on, so the shallow
    // clone's two tips share no commit it holds.
    await git(clone, "push", "-q", "origin", "HEAD:refs/heads/pr");
    const other = `${root}/other`;
    await git(root, "clone", "-q", `${root}/remote.git`, other);
    await Deno.writeTextFile(`${other}/NEWS.md`, "base moved on\n");
    await git(other, "add", "-A");
    await git(other, "commit", "-qm", "base moves on");
    await git(other, "push", "-q", "origin", "HEAD:main");
    const shallow = `${root}/shallow`;
    await git(
      root,
      "clone",
      "-q",
      "--depth=1",
      "--no-single-branch",
      "--branch",
      "pr",
      `file://${root}/remote.git`,
      shallow,
    );
    // Positive control: the clone is shallow and cannot find the merge-base yet.
    assertEquals(
      await git(shallow, "rev-parse", "--is-shallow-repository"),
      "true",
    );
    await assertRejects(() =>
      git(shallow, "merge-base", "origin/main", "HEAD")
    );
    // The repair itself: one new local commit on top of the PR's pushed head.
    await Deno.writeTextFile(
      `${shallow}/worker/deno/lib/foo.ts`,
      "export const foo = 3;\n",
    );
    await git(shallow, "add", "-A");
    await git(shallow, "commit", "-qm", "repair");
    const stdin = prePushInput(await git(shallow, "rev-parse", "HEAD"));
    const { result, warnings } = await gateWithUnitRunner(
      shallow,
      stdin,
      () => ({ code: 1, stderr: FOO_FAILURE }),
      { baselineBranch: "main" },
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "[PRE_PUSH_WARNING] deno test");
    assertEquals(
      (await git(shallow, "worktree", "list")).split("\n").length,
      1,
    );
    // The same clone with a base that passes still blocks: the deepened
    // fork is compared, not skipped.
    const fixedAtBase = await gateWithUnitRunner(
      shallow,
      stdin,
      (cwd) => atHead(cwd) ? { code: 1, stderr: FOO_FAILURE } : { code: 0 },
      { baselineBranch: "main" },
    );
    assert(!fixedAtBase.result.ok);
    assertInstanceOf(fixedAtBase.result.error, PreFlightGateError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a test file the push adds that fails is a block even when named like a base failure (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(async (c) => {
    await Deno.writeTextFile(
      `${c}/worker/deno/tests/new_test.ts`,
      "export {};\n",
    );
  });
  try {
    const { result } = await gateWithUnitRunner(clone, stdin, (cwd) => ({
      code: 1,
      stderr: "new works => ./tests/new_test.ts:3:6\n",
      stdout: cwd ?? "",
    }));
    assert(!result.ok);
    assertInstanceOf(result.error, PreFlightGateError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a module-fetch outage is infrastructure, a 404 and a test failure are verdicts (PR #5034 review)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo);
  try {
    const outage =
      "error: JSR package manifest for '@std/assert' failed to load. Import 'https://jsr.io/@std/assert/meta.json' failed.\n    at file:///x/tests/foo_test.ts:1:8\n";
    const down = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: outage }),
    );
    assert(!down.result.ok);
    assertInstanceOf(down.result.error, PrePushGateInfrastructureError);
    assertStringIncludes(down.result.error.message, "JSR package manifest");

    const transport = await gateWithUnitRunner(clone, stdin, () => ({
      code: 1,
      stderr:
        "error: Import 'https://example.com/x.ts' failed.\n    0: error sending request for url (https://example.com/x.ts)\n",
    }));
    assert(!transport.result.ok);
    assertInstanceOf(transport.result.error, PrePushGateInfrastructureError);

    // A missing package (404) is a real regression, not an outage.
    const missing = await gateWithUnitRunner(clone, stdin, () => ({
      code: 1,
      stderr: "error: JSR package not found: @std/nonexistent\n",
    }));
    assert(!missing.result.ok);
    assertInstanceOf(missing.result.error, PreFlightGateError);

    // A named test failure wins over a fetch line in the same output.
    const mixed = await gateWithUnitRunner(clone, stdin, (cwd) => ({
      code: 1,
      stderr: atHead(cwd) ? outage + FOO_FAILURE : "error: Test failed\n",
    }));
    assert(!mixed.result.ok);
    assertInstanceOf(mixed.result.error, PreFlightGateError);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";

/**
 * A workflow whose unit job runs `deno task warm`, with a `DENO_DIR` env, before
 * `deno task test:unit`, both in worker/deno (Issue #5897), triggered by `on`.
 */
const ciWarmWorkflow = (on: string) =>
  `on: ${on}
jobs:
  unit:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: worker/deno
    steps:
      - env:
          DENO_DIR: ./cache
        run: deno task warm
      - run: deno task test:unit
`;

/**
 * The fetch failure a unit run gives in a checkout whose module cache is cold
 * and whose test task has no network: the failure CI's warm-up prevents.
 */
const COLD_CACHE =
  "error: JSR package manifest for '@std/assert' failed to load. Import 'https://jsr.io/@std/assert/meta.json' failed.\n    at file:///x/tests/foo_test.ts:1:8\n";

/**
 * A stateful stand-in for CI's warm-up (Issue #5897). `deno task warm` fills
 * the cache of the checkout it runs in (`fills` decides whether it does, so a
 * warm-up that leaves a checkout cold can be modelled); the unit task in a
 * checkout whose cache is cold fails with {@link COLD_CACHE}, and in a warm
 * one gives `warmAnswer`.
 */
function coldCache(
  warmAnswer: (cwd: string | undefined) => { code: number; stderr?: string } =
    () => ({ code: 0 }),
  fills: (cwd: string | undefined) => boolean = () => true,
) {
  const warmed = new Set<string | undefined>();
  return {
    warm: (cwd: string | undefined) => {
      if (fills(cwd)) warmed.add(cwd);
      return { code: 0 };
    },
    unit: (cwd: string | undefined) =>
      warmed.has(cwd) ? warmAnswer(cwd) : { code: 1, stderr: COLD_CACHE },
  };
}

Deno.test("runPrePushGate: with CI's warm-up repeated, a unit run that needs a warm cache passes at the head, without CI's env (Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, undefined, {
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    const cache = coldCache();
    const calls: RunnerCall[] = [];
    const { result, warnings } = await gateWithUnitRunner(
      clone,
      stdin,
      cache.unit,
      { warm: cache.warm, calls },
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assert(result.value.checksRun.includes(UNIT_CMD));
    assertEquals(warnings, []);
    // CI's DENO_DIR is not copied into the gate's run.
    assertEquals(
      calls.filter((c) => c.command === "deno task warm").map((c) => c.env),
      [undefined],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: without a pull_request workflow naming the warm-up, the same cold unit run is refused (control, Issue #5897)", async () => {
  for (
    const baseFiles of [
      {},
      { [CI_WORKFLOW_PATH]: ciWarmWorkflow("push") },
    ] as Record<string, string>[]
  ) {
    const { root, clone, stdin } = await makeUnitTestRepo(
      editFoo,
      undefined,
      baseFiles,
    );
    try {
      const cache = coldCache();
      const { result } = await gateWithUnitRunner(clone, stdin, cache.unit, {
        warm: cache.warm,
      });
      assert(!result.ok, "a cold cache is not a pass");
      assertInstanceOf(result.error, PrePushGateInfrastructureError);
      assertStringIncludes(result.error.message, "JSR package manifest");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runPrePushGate: the fork checkout is warmed too, so a failure the base shares is classed as the base's (Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, undefined, {
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    // Red at the head and red at the fork (foo = 1) alike, once warm.
    const cache = coldCache(() => ({ code: 1, stderr: FOO_FAILURE }));
    const { result, warnings } = await gateWithUnitRunner(
      clone,
      stdin,
      cache.unit,
      { warm: cache.warm },
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun.includes(UNIT_CMD), false);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "[PRE_PUSH_WARNING] deno test");
    assertStringIncludes(warnings[0]!, "foo works => ./tests/foo_test.ts");
    // The throwaway worktree is gone.
    assertEquals(
      (await git(clone, "worktree", "list")).split("\n").length,
      1,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a fork checkout left cold cannot class the failure as the base's (control, Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, undefined, {
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    // The warm-up fills the head's cache only; the fork stays cold.
    const cache = coldCache(
      () => ({ code: 1, stderr: FOO_FAILURE }),
      (cwd) => atHead(cwd),
    );
    const { result, warnings } = await gateWithUnitRunner(
      clone,
      stdin,
      cache.unit,
      { warm: cache.warm },
    );
    assert(!result.ok, "a cold fork is not a base failure");
    assertEquals(
      warnings.filter((w) => w.includes("foo works")),
      [],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a failing warm-up at the head leaves the unit tests to CI, with the cause named, and is not counted as run (Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, undefined, {
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    const calls: RunnerCall[] = [];
    const { result, warnings } = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 0 }),
      {
        calls,
        warm: () => ({
          code: 1,
          stderr: "[lib] running version 9.1.217\n" +
            "error: Uncaught (in promise) Error: bundle is not usable\n" +
            "    at file:///x/warm.ts:1:1\n" +
            "Caused by: DiscoveryError: needs its Rust library, libx.so\n",
        }),
      },
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value.checksRun.includes(UNIT_CMD), false);
    assertEquals(calls.some((c) => c.command === UNIT_CMD), false);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "[PRE_PUSH_WARNING] deno test");
    assertStringIncludes(warnings[0]!, "left to CI");
    assertStringIncludes(warnings[0]!, "this is not a pass");
    // The error, not the banner printed before it.
    assertStringIncludes(warnings[0]!, "bundle is not usable");
    assertStringIncludes(warnings[0]!, "needs its Rust library, libx.so");
    assertEquals(warnings[0]!.includes("running version"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a failing warm-up in the fork checkout is an infrastructure failure at the fork (Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, undefined, {
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    // The head's warm-up passes; the fork's fails.
    const { result } = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 1, stderr: FOO_FAILURE }),
      {
        warm: (cwd) =>
          atHead(cwd) ? { code: 0 } : { code: 1, stderr: "boom cause" },
      },
    );
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertStringIncludes(result.error.message, "at the fork");
    assertStringIncludes(result.error.message, "deno task warm");
    assertStringIncludes(result.error.message, "boom cause");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("planChangedFileChecks: a root's test:unit scope leaves out the changed tests it does not name (Issue #5897)", () => {
  const changed = ["tests/unit/a_test.ts", "tests/integration/b_test.ts"];
  const tracked = ["deno.json", ...changed];
  const base = {
    repoRoot: "/r",
    markdownlintBinary: null,
    denoUnitTestRoots: ["."],
  };
  const unitChecks = (
    files: string[],
    opts: Parameters<typeof planChangedFileChecks>[2],
  ) => {
    const result = planChangedFileChecks(files, tracked, opts);
    assert(result.ok);
    return result.value.filter((c) => c.denoTestRoot !== undefined).map((
      c,
    ) => c.command);
  };
  assertEquals(
    unitChecks(changed, {
      ...base,
      denoUnitTestScopes: { ".": ["tests/unit"] },
    }),
    ["deno task test:unit 'tests/unit/a_test.ts'"],
  );
  // Without a scope, the whole selection is kept.
  assertEquals(unitChecks(changed, base), [
    "deno task test:unit 'tests/integration/b_test.ts' 'tests/unit/a_test.ts'",
  ]);
  // A push that changes only the out-of-scope test plans no deno test check.
  assertEquals(
    unitChecks(["tests/integration/b_test.ts"], {
      ...base,
      denoUnitTestScopes: { ".": ["tests/unit"] },
    }),
    [],
  );
});

Deno.test("loadUnitTestTaskScopes: a plain deno test naming tracked paths is the root's scope; any other task has none (Issue #5897)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-unit-scope-" });
  try {
    await Deno.mkdir(`${root}/tests/unit`, { recursive: true });
    const tracked = ["deno.json", "tests/unit/a_test.ts"];
    const write = (task: string) =>
      Deno.writeTextFile(
        `${root}/deno.json`,
        JSON.stringify({ tasks: { "test:unit": task } }),
      );
    await write("deno test --allow-read tests/unit/");
    assertEquals(await loadUnitTestTaskScopes(root, tracked, ["."]), {
      ".": ["tests/unit"],
    });
    await write("deno run unit_test_runner.ts");
    assertEquals(await loadUnitTestTaskScopes(root, tracked, ["."]), {});
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runPrePushGate: a test:unit task that is a plain deno test over tests/unit/ runs only the changed tests it names (Issue #5897)", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(
    async (clone) => {
      await Deno.writeTextFile(
        `${clone}/worker/deno/tests/unit/a_test.ts`,
        "export const a = 2;\n",
      );
      await Deno.writeTextFile(
        `${clone}/worker/deno/tests/integration/b_test.ts`,
        "export const b = 2;\n",
      );
    },
    { tasks: { "test:unit": "deno test --allow-read tests/unit/" } },
    {
      "worker/deno/tests/unit/a_test.ts": "export const a = 1;\n",
      "worker/deno/tests/integration/b_test.ts": "export const b = 1;\n",
    },
  );
  try {
    const calls: RunnerCall[] = [];
    const { result } = await gateWithUnitRunner(
      clone,
      stdin,
      () => ({ code: 0 }),
      { calls },
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    const scoped = "deno task test:unit 'tests/unit/a_test.ts'";
    assertEquals(
      result.value.checksRun.filter((c) => c.startsWith("deno task test:unit")),
      [scoped],
    );
    assertEquals(
      calls.filter((c) => c.command.startsWith("deno task test:unit")).map((
        c,
      ) => c.command),
      [scoped],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("needsFullUnitSuite: prompts, deno.json, deno.jsonc and deno.lock of the root only (PR #5034 review)", () => {
  assert(needsFullUnitSuite(["prompts/issue/prompt.md"], "worker/deno"));
  assert(needsFullUnitSuite(["worker/deno/prompts/x/prompt.md"], "."));
  assert(needsFullUnitSuite(["worker/deno/deno.lock"], "worker/deno"));
  assert(needsFullUnitSuite(["worker/deno/deno.json"], "worker/deno"));
  assert(needsFullUnitSuite(["worker/deno/deno.jsonc"], "worker/deno"));
  assert(needsFullUnitSuite(["deno.lock"], "."));
  assertEquals(needsFullUnitSuite(["web/deno.lock"], "worker/deno"), false);
  assertEquals(
    needsFullUnitSuite(["worker/deno/lib/deno.lock.ts"], "worker/deno"),
    false,
  );
  assertEquals(needsFullUnitSuite(["docs/prompts.md"], "worker/deno"), false);
  assertEquals(needsFullUnitSuite([], "worker/deno"), false);
});

/** The `test:unit` commands a push editing `lib/foo.ts` runs under `denoJson`. */
async function unitCommandsForFooEdit(
  denoJson: Record<string, unknown>,
): Promise<string[]> {
  const { root, clone, stdin } = await makeUnitTestRepo(
    (c) =>
      Deno.writeTextFile(
        `${c}/worker/deno/lib/foo.ts`,
        "export const foo = 2;\n",
      ),
    denoJson,
  );
  try {
    const ran: string[] = [];
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: (command) => {
        ran.push(command);
        return Promise.resolve({
          started: true,
          code: 0,
          stdout: "",
          stderr: "",
        });
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    return ran.filter((c) => c.startsWith("deno task test:unit"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("runPrePushGate: a local import-map alias in the root runs the whole unit suite (#4930)", async () => {
  assertEquals(
    await unitCommandsForFooEdit({
      tasks: { "test:unit": "x" },
      imports: { "@/": "./lib/" },
    }),
    ["deno task test:unit"],
  );
  // Control: the same edit with no local alias keeps the selected list.
  assertEquals(
    await unitCommandsForFooEdit({ tasks: { "test:unit": "x" } }),
    ["deno task test:unit 'tests/foo_test.ts'"],
  );
});

Deno.test("runPrePushGate: a prompt or lock change runs the whole unit suite, reaching a builder-based reader (PR #5034 review)", async () => {
  for (
    const changed of [
      "prompts/issue/prompt.md",
      "worker/deno/deno.lock",
    ]
  ) {
    const { root, clone, stdin } = await makeUnitTestRepo(async (c) => {
      // The reader reaches the prompt through a builder: no token names it.
      await Deno.writeTextFile(
        `${c}/worker/deno/tests/builder_test.ts`,
        'import { buildIssuePrompt } from "../lib/foo.ts";\nbuildIssuePrompt();\n',
      );
      await git(c, "add", "-A");
      await git(c, "commit", "-qm", "builder reader");
      await git(c, "push", "-q", "origin", "HEAD:main");
      await Deno.mkdir(`${c}/${changed.replace(/\/[^/]+$/, "")}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${c}/${changed}`, "changed\n");
    });
    try {
      const ran: string[] = [];
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        ...stubShellcheck(),
        // The prompt change is Markdown: do not depend on the host's install.
        findMarkdownlint: () => Promise.resolve("/fake/mdl"),
        runner: (command) => {
          ran.push(command);
          return Promise.resolve({
            started: true,
            code: 0,
            stdout: "",
            stderr: "",
          });
        },
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assert(
        result.value.checksRun.includes("deno task test:unit"),
        `${changed}: ${ran.join(" | ")}`,
      );
      assertEquals(
        ran.filter((c) => c.startsWith("deno task test:unit")),
        ["deno task test:unit"],
        "the whole suite replaces the selected list",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("loadDirectoryListingTests: a test that lists a directory, or imports a file that does, is selected; a plain test and prose are not (Issue #5169)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const files: Record<string, string> = {
      "worker/deno/tests/manifest_test.ts":
        'for await (const e of Deno.readDir(".")) console.log(e);\n',
      "worker/deno/lib/coverage.ts":
        "export const list = (r: string) => Deno.readDir(r);\n",
      "worker/deno/tests/coverage_test.ts":
        'import { list } from "../lib/coverage.ts";\nlist(".");\n',
      "worker/deno/tests/support/listing.ts":
        'export const args = ["ls-files", "-z"];\n',
      "worker/deno/tests/uses_support_test.ts":
        'import { args } from "./support/listing.ts";\nargs;\n',
      "worker/deno/lib/foo.ts": "export const foo = 1;\n",
      "worker/deno/tests/plain_test.ts":
        'import { foo } from "../lib/foo.ts";\nfoo;\n',
      "worker/deno/tests/prose_test.ts":
        "// Deno.readDir is mentioned, not called\nexport {};\n",
    };
    for (const [path, text] of Object.entries(files)) {
      await Deno.mkdir(`${dir}/${path.replace(/\/[^/]+$/, "")}`, {
        recursive: true,
      });
      await Deno.writeTextFile(`${dir}/${path}`, text);
    }
    assertEquals(
      await loadDirectoryListingTests(dir, Object.keys(files), [
        "worker/deno",
      ]),
      {
        "worker/deno": [
          "tests/coverage_test.ts",
          "tests/manifest_test.ts",
          "tests/uses_support_test.ts",
        ],
      },
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadDirectoryListingTests: an unreadable tracked module counts as listing a directory, so its importer runs (Issue #5169)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/worker/deno/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/worker/deno/tests/missing_user_test.ts`,
      'import { m } from "../lib/missing.ts";\nm;\n',
    );
    await Deno.writeTextFile(
      `${dir}/worker/deno/tests/plain_test.ts`,
      "export {};\n",
    );
    // lib/missing.ts is tracked but absent from disk, so it cannot be read.
    assertEquals(
      await loadDirectoryListingTests(dir, [
        "worker/deno/tests/missing_user_test.ts",
        "worker/deno/tests/plain_test.ts",
        "worker/deno/lib/missing.ts",
      ], ["worker/deno"]),
      { "worker/deno": ["tests/missing_user_test.ts"] },
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Gate outcome with a process-boundary directory-invariant test fixture. */
async function unitCommandsAfterBase(
  base: (clone: string) => Promise<void>,
  edit: (clone: string) => Promise<void>,
): Promise<Awaited<ReturnType<typeof runPrePushGate>>> {
  const { root, clone, stdin } = await makeUnitTestRepo(async (c) => {
    await base(c);
    await git(c, "add", "-A");
    await git(c, "commit", "-qm", "listing base");
    await git(c, "push", "-q", "--no-verify", "origin", "HEAD:main");
    await edit(c);
  });
  try {
    return await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      ...stubShellcheck(),
      runner: async (command) => {
        let invalid = false;
        if (
          command.startsWith("deno task test:unit") &&
          command.includes("tests/manifest_test.ts")
        ) {
          invalid = await Deno.stat(`${clone}/worker/deno/tests/new_test.ts`)
            .then(() => true, () => false);
        }
        if (
          command.startsWith("deno task test:unit") &&
          command.includes("tests/coverage_test.ts")
        ) {
          const files = [];
          for await (const e of Deno.readDir(`${clone}/worker/deno/lib`)) {
            files.push(e.name);
          }
          invalid = files.sort().join(",") !== "coverage.ts,foo.ts";
        }
        return {
          started: true,
          code: invalid ? 1 : 0,
          stdout: "",
          stderr: invalid ? "directory invariant violated" : "",
        };
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("runPrePushGate: a push that only adds a test file also runs the tests that list the tests directory (Issue #5169)", async () => {
  const base = (c: string) =>
    Deno.writeTextFile(
      `${c}/worker/deno/tests/manifest_test.ts`,
      'for await (const e of Deno.readDir(".")) console.log(e);\n',
    );
  const blocked = await unitCommandsAfterBase(base, (c) =>
    Deno.writeTextFile(
      `${c}/worker/deno/tests/new_test.ts`,
      "export {};\n",
    ));
  assert(!blocked.ok);
  assertStringIncludes(blocked.error.message, "directory invariant violated");
  // Control: editing an existing test adds or removes no file.
  const valid = await unitCommandsAfterBase(base, (c) =>
    Deno.writeTextFile(
      `${c}/worker/deno/tests/foo_test.ts`,
      "export {};\n// edited\n",
    ));
  assert(valid.ok);
});

Deno.test("runPrePushGate: a push that adds, deletes or renames a source runs the tests whose imported module walks a directory (Issue #5169)", async () => {
  const base = async (c: string) => {
    await Deno.writeTextFile(
      `${c}/worker/deno/lib/coverage.ts`,
      "export const list = (r: string) => Deno.readDir(r);\n",
    );
    await Deno.writeTextFile(
      `${c}/worker/deno/tests/coverage_test.ts`,
      'import { list } from "../lib/coverage.ts";\nlist(".");\n',
    );
  };
  const adds = (c: string) =>
    Deno.writeTextFile(
      `${c}/worker/deno/lib/new_mod.ts`,
      "export const n = 1;\n",
    );
  const deletes = (c: string) => Deno.remove(`${c}/worker/deno/lib/foo.ts`);
  const renames = (c: string) =>
    Deno.rename(`${c}/worker/deno/lib/foo.ts`, `${c}/worker/deno/lib/bar.ts`);
  // A source added, deleted or renamed beside the walker selects its test; neither names it.
  for (const edit of [adds, deletes, renames]) {
    const result = await unitCommandsAfterBase(base, edit);
    assert(!result.ok);
    assertStringIncludes(result.error.message, "directory invariant violated");
    const valid = await unitCommandsAfterBase(base, async (c) => {
      await edit(c);
      await git(
        c,
        "restore",
        "--source=HEAD",
        "--worktree",
        "worker/deno/lib/foo.ts",
      );
      for (const name of ["new_mod.ts", "bar.ts"]) {
        await Deno.remove(`${c}/worker/deno/lib/${name}`).catch(() => {});
      }
      await Deno.writeTextFile(
        `${c}/worker/deno/lib/foo.ts`,
        "export const foo = 2;\n",
      );
    });
    assert(valid.ok);
  }
});

// The ANSI lines were copied from real deno 2.9.9 output under FORCE_COLOR=1
// (Issue #5729).
for (
  const [name, failures] of [
    [
      "still names the failing tests",
      ["adds => ./tests/f1_test.ts:3:6", "subtracts => ./tests/f2_test.ts:9:6"],
    ],
    ["that names no test still shows the closing FAIL line", []],
  ] as const
) {
  Deno.test(`runPrePushGate: a 400-file test:unit block ${name} after the head/tail cut (Issue #5113)`, async () => {
    const { root, clone, stdin } = await makeUnitTestRepo(async (c) => {
      await editFoo(c);
      for (let i = 0; i < 399; i++) {
        await Deno.writeTextFile(
          `${c}/worker/deno/tests/f${i}_test.ts`,
          "export {};\n",
        );
      }
    });
    try {
      const dot = "\x1b[0m\x1b[38;5;245m.\x1b[0m";
      const stack = "    at fn (file:///x/lib/foo.ts:1:1)\n".repeat(5);
      const budget =
        "FAIL: every test in tests/f7_test.ts (2, 2.69s) is over the 1.00s unit-test budget — find what the mocks miss and make it fast, or list the file in INTEGRATION_TEST_FILES or SLOW_UNIT_TEST_KEEP_FILES with a reason (Issue #2642)";
      const named = failures.length > 0;
      const stdout = [
        "\n=== deno test: parallel pass — 400 requested parallel-safe unit test file(s)",
        ...Array.from({ length: 3000 }, () => dot),
        ...(named
          ? [
            " ERRORS ",
            "",
            ...failures.flatMap((
              f,
            ) => [f, "error: AssertionError: nope", stack]),
            " FAILURES ",
            "",
            ...failures,
            "",
            "FAILED | 2998 passed | 2 failed (9s)",
            "=== parallel pass: FAILED in 9.1s",
          ]
          : [
            "ok | 3000 passed | 0 failed (9s)",
            "=== parallel pass: PASSED in 9.1s",
          ]),
        ...Array.from(
          { length: 150 },
          (_, i) =>
            `slow unit test (1.03s > 1.00s): tests/f${i}_test.ts — case ${i}`,
        ),
        budget,
      ].join("\n");
      const stderr = (command: string) =>
        [
          `\x1b[0m\x1b[32mTask\x1b[0m \x1b[0m\x1b[36mtest:unit\x1b[0m deno run --frozen --lock=deno.lock --allow-env --allow-read --allow-write --allow-run unit_test_runner.ts ${
            tokeniseCommand(command).slice(3).map((f) => `'${f}'`).join(" ")
          }`,
          ...(named ? ["\x1b[0m\x1b[1m\x1b[31merror\x1b[0m: Test failed"] : []),
        ].join("\n");
      // foo_test.ts plus 399 new files make 400. The head fails; the fork
      // passes, so the baseline yields a block verdict.
      const { result } = await gateWithUnitRunner(
        clone,
        stdin,
        (cwd, command) =>
          atHead(cwd)
            ? { code: 1, stdout, stderr: stderr(command) }
            : { code: 0 },
      );
      assert(!result.ok);
      assertInstanceOf(result.error, PreFlightGateError);
      assertEquals(result.error.command.includes("tests/f398_test.ts"), true);
      const cut = redactedHeadTail(
        result.error.message,
        PRE_PUSH_GATE_REASON_HEAD_CHARS,
        PRE_PUSH_GATE_REASON_TAIL_CHARS,
      );
      assertStringIncludes(cut, "deno task test:unit (400 files)");
      for (const f of failures) assertStringIncludes(cut, f);
      assertStringIncludes(cut, budget);
      if (!named) assert(!cut.includes("Failed tests ("));
      assertStringIncludes(result.error.output, "tests/f398_test.ts");
      assertStringIncludes(result.error.output, dot);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (
  const [name, file, text] of [
    [
      "rust-toolchain.toml",
      "rust-toolchain.toml",
      '[toolchain]\nchannel = "1.80"\n',
    ],
    ["Cargo.lock", "Cargo.lock", "version = 4\n"],
  ] as const
) {
  Deno.test(`runPrePushGate: a push that only changes a root ${name} runs the sub-directory CI clippy, and a failing clippy blocks it (Issue #5169)`, async () => {
    const { root, clone, stdin } = await makeRepoWithFiles({ [file]: text });
    try {
      // The crate directory exists on disk, but is not part of the pushed range.
      await Deno.mkdir(`${clone}/rust`);
      const passed: RanCall[] = [];
      const ok = await gateRust(
        clone,
        stdin,
        scriptedRunner(() => ({}), passed),
      );
      assert(ok.ok, ok.ok ? "" : ok.error.message);
      assertEquals(ciRuns(passed).map((c) => c.command), [CLIPPY_CMD]);

      const calls: RanCall[] = [];
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner(
          (command) =>
            command === CLIPPY_CMD
              ? { code: 101, stderr: "error: clippy failed\n" }
              : {},
          calls,
        ),
      );
      assert(!result.ok);
      assert(result.error instanceof PreFlightGateError);
      assert(!(result.error instanceof PrePushGateInfrastructureError));
      assertEquals(result.error.command, CLIPPY_CMD);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (
  const [name, file] of [
    ["a sibling directory's tools/Cargo.lock", "tools/Cargo.lock"],
    ["a root .rs file build.rs", "build.rs"],
  ] as const
) {
  Deno.test(`runPrePushGate: a push that only changes ${name} runs no CI clippy for rust (Issue #5169)`, async () => {
    const { root, clone, stdin } = await makeRepoWithFiles({ [file]: "x\n" });
    try {
      const calls: RanCall[] = [];
      const result = await gateRust(
        clone,
        stdin,
        scriptedRunner(() => ({}), calls),
      );
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(ciRuns(calls), []);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("loaded assignment/glob task scopes the gate plan; unsupported syntax keeps the selection", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe-unit-glob-scope-" });
  const changed = ["tests/unit/a_test.ts", "tests/integration/b_test.ts"];
  const tracked = ["deno.json", ...changed];
  try {
    for (
      const [task, expected] of [
        [
          'CACHE="$HOME/cache dir" MODE=unit deno test --allow-read tests/unit/**/*.ts',
          "deno task test:unit 'tests/unit/a_test.ts'",
        ],
        [
          'CACHE="$(echo x)" deno test tests/unit/**/*.ts',
          "deno task test:unit 'tests/integration/b_test.ts' 'tests/unit/a_test.ts'",
        ],
        [
          "CACHE=x deno test tests/unit/**/*.ts && echo done",
          "deno task test:unit 'tests/integration/b_test.ts' 'tests/unit/a_test.ts'",
        ],
      ]
    ) {
      await Deno.writeTextFile(
        `${root}/deno.json`,
        JSON.stringify({ tasks: { "test:unit": task } }),
      );
      const scopes = await loadUnitTestTaskScopes(root, tracked, ["."]);
      const result = planChangedFileChecks(changed, tracked, {
        repoRoot: root,
        markdownlintBinary: null,
        denoUnitTestRoots: ["."],
        denoUnitTestScopes: scopes,
      });
      assert(result.ok);
      assertEquals(
        result.value.filter((c) => c.denoTestRoot !== undefined).map((c) =>
          c.command
        ),
        [expected],
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// CI can cover PascalCase tests outside test:unit's scope.
const IMPACTED_FILES = {
  "quality/impacted.sh": `#!/bin/bash
set -euo pipefail
base="\${1#--base=}"
changed="$(git diff --name-only "$base" HEAD -- test/worker/)"
if [[ -n "$changed" ]]; then
  deno test --no-prompt --allow-read --config deno.json test/worker/Contract.ts
fi
`,
  "test/unit/ok_test.ts": 'Deno.test("unit", () => {});\n',
  "test/worker/Contract.ts":
    'Deno.test("contract", () => { if (Deno.readTextFileSync("value") !== "ok") throw new Error("impacted contract failed"); });\n',
  "value": "ok",
};

for (const repair of [false, true]) {
  Deno.test(`runPrePushGate runs the repo impacted suite outside unit scope (repair=${repair})`, async () => {
    const { root, clone, stdin } = await makeUnitTestRepo(
      async (clone) => {
        await Deno.writeTextFile(`${clone}/worker/deno/value`, "broken");
        await Deno.writeTextFile(
          `${clone}/worker/deno/test/worker/Contract.ts`,
          IMPACTED_FILES["test/worker/Contract.ts"] + "// changed\n",
        );
      },
      {
        tasks: {
          "test:unit": "deno test --no-prompt test/unit/",
          "test:impacted": "bash quality/impacted.sh",
          "test": "deno test --no-prompt --allow-read",
        },
        fmt: { exclude: ["test/"] },
        lint: { exclude: ["test/"] },
      },
      Object.fromEntries(
        Object.entries(IMPACTED_FILES).map((
          [p, text],
        ) => [`worker/deno/${p}`, text]),
      ),
    );
    try {
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        baseRef: "origin/main",
        repairChecksWithCiCargo: repair,
        timeoutSeconds: 30,
      });
      assert(!result.ok, "an actual failing impacted Deno test must block");
      assertStringIncludes(result.error.message, "impacted contract failed");
      await Deno.writeTextFile(`${clone}/worker/deno/value`, "ok");
      const passing = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        baseRef: "origin/main",
        repairChecksWithCiCargo: repair,
        timeoutSeconds: 30,
      });
      assert(passing.ok, passing.ok ? "" : passing.error.message);
      assert(
        passing.value.checksRun.some((c) =>
          c.startsWith("deno task test:impacted --base=")
        ),
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

async function impactedRepo() {
  return await makeUnitTestRepo(
    editFoo,
    {
      tasks: {
        "test:impacted": "bash quality/impacted.sh",
        "test": "deno test --no-prompt --allow-read",
      },
      fmt: { exclude: ["test/"] },
      lint: { exclude: ["test/"] },
    },
    Object.fromEntries(
      Object.entries(IMPACTED_FILES).map((
        [p, text],
      ) => [`worker/deno/${p}`, text]),
    ),
  );
}

Deno.test("babysitter impacted selection sees uncommitted edits without changing the original index or HEAD", async () => {
  const { root, clone } = await impactedRepo();
  try {
    const head = await git(clone, "rev-parse", "HEAD");
    const index = await Deno.readFile(`${clone}/.git/index`);
    await Deno.writeTextFile(`${clone}/worker/deno/value`, "broken");
    await Deno.writeTextFile(
      `${clone}/worker/deno/test/worker/Contract.ts`,
      IMPACTED_FILES["test/worker/Contract.ts"] + "// dirty\n",
    );
    const run = () =>
      runBabysitterTreeGate(clone, "main", {
        gitleaks: async () => ({
          kind: "passed",
          summary: "secret scanner covered separately",
        }),
      });
    const blocked = await run();
    assertEquals(blocked.kind, "blocked");
    assertStringIncludes(
      "message" in blocked ? blocked.message : "",
      "impacted contract failed",
    );
    await Deno.writeTextFile(`${clone}/worker/deno/value`, "ok");
    const allowed = await run();
    assertEquals(allowed.kind, "passed", JSON.stringify(allowed));
    assertEquals(await git(clone, "rev-parse", "HEAD"), head);
    assertEquals(await Deno.readFile(`${clone}/.git/index`), index);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const failure of ["not-started", "timeout", "disk"] as const) {
  Deno.test(`impacted task unavailable (${failure}) is unchecked infrastructure`, async () => {
    const { root, clone, stdin } = await impactedRepo();
    try {
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        preFlightCommands: [],
        baseRef: "origin/main",
        runner: async (command) =>
          command.startsWith("deno task test:impacted")
            ? {
              started: failure !== "not-started",
              timedOut: failure === "timeout",
              code: 1,
              stdout: "",
              stderr: failure === "disk"
                ? "No space left on device"
                : "Deno unavailable",
            }
            : { started: true, code: 0, stdout: "", stderr: "" },
      });
      assert(!result.ok);
      assertInstanceOf(result.error, PrePushGateInfrastructureError);
      assertStringIncludes(
        result.error.message,
        "impacted tests were not checked",
      );
      assertStringIncludes(
        result.error.message,
        failure === "disk" ? "No space left on device" : "Deno unavailable",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("impacted task with no resolvable base fails as unchecked infrastructure", async () => {
  const { root, clone, stdin } = await impactedRepo();
  try {
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      baseRef: "origin/main",
      compareRef: "unknown",
      git: (args, cwd) =>
        args[0] === "merge-base"
          ? Promise.resolve({ code: 1, stdout: "", stderr: "base unavailable" })
          : defaultPrePushGit(args, cwd),
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertStringIncludes(result.error.message, "base could not be resolved");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("impacted failures reach completion, repair and agent-hook publishing entry points", async () => {
  const { root, clone, stdin } = await impactedRepo();
  try {
    await Deno.writeTextFile(`${clone}/worker/deno/value`, "broken");
    await Deno.writeTextFile(
      `${clone}/worker/deno/test/worker/Contract.ts`,
      IMPACTED_FILES["test/worker/Contract.ts"] + "// pushed\n",
    );
    await git(
      clone,
      "add",
      "worker/deno/value",
      "worker/deno/test/worker/Contract.ts",
    );
    await git(clone, "commit", "-qm", "impacted regression");
    const currentInput = stdin.replace(
      /[0-9a-f]{40}/,
      await git(clone, "rev-parse", "HEAD"),
    );
    const runEntries = async (expected: boolean) => {
      for (const repair of [false, true]) {
        const result = await gateUnpushedCommits(
          "main",
          { cwd: clone, env: NO_HOST_GIT_CONFIG },
          { commands: [], repairChecksWithCiCargo: repair },
          false,
          "origin/main",
        );
        assertEquals(result.ok, expected);
        if (!result.ok) {
          assertStringIncludes(
            result.error.message,
            "impacted contract failed",
          );
        }
      }
      const spec = `${root}/spec.json`;
      await Deno.writeTextFile(
        spec,
        JSON.stringify({
          cwd: await Deno.realPath(clone),
          preFlightCommands: [],
          preFlightByRepo: {},
          compareRef: "origin/main",
        }),
      );
      const errors: string[] = [];
      const exit = await runPrePushGateCli(["--spec", spec], {
        cwd: () => clone,
        checkoutRoot: async () => await Deno.realPath(clone),
        readStdin: async () => currentInput,
        writeErr: (text) => {
          errors.push(text);
        },
      });
      assertEquals(exit, expected ? 0 : 1);
      if (!expected) {
        assertStringIncludes(errors.join("\n"), "impacted contract failed");
      }
    };
    await runEntries(false);
    await Deno.writeTextFile(`${clone}/worker/deno/value`, "ok");
    await runEntries(true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("impacted baseline reruns PascalCase tests through the repository's full test task", async () => {
  const files = { ...IMPACTED_FILES, value: "broken" };
  const { root, clone, stdin } = await makeUnitTestRepo(
    async (clone) => {
      await Deno.writeTextFile(
        `${clone}/worker/deno/test/worker/Contract.ts`,
        files["test/worker/Contract.ts"] + "// changed\n",
      );
    },
    {
      tasks: {
        "test:impacted": "bash quality/impacted.sh",
        test: "deno test --no-prompt --allow-read",
      },
      fmt: { exclude: ["test/"] },
      lint: { exclude: ["test/"] },
    },
    Object.fromEntries(
      Object.entries(files).map(([p, text]) => [`worker/deno/${p}`, text]),
    ),
  );
  try {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(" "));
    };
    try {
      const result = await runPrePushGate({
        cwd: clone,
        stdin,
        baseRef: "origin/main",
        preFlightCommands: [],
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assertStringIncludes(
        warnings.join("\n"),
        "contract => ./test/worker/Contract.ts",
      );
      assertStringIncludes(warnings.join("\n"), "fail the same way");
      assertStringIncludes(warnings.join("\n"), "impacted test(s)");
    } finally {
      console.warn = warn;
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const path of [
    "missing/../link/value",
    "link/value",
    ".hidden/value",
    "credentials.json",
  ]
) {
  Deno.test(`impacted snapshot refuses unsafe path ${path}`, async () => {
    const { root, clone } = await impactedRepo();
    try {
      await Deno.mkdir(`${root}/outside`);
      await Deno.writeTextFile(`${root}/outside/value`, "preserved");
      await Deno.symlink(`${root}/outside`, `${clone}/link`);
      const result = await runImpactedSnapshot({
        cwd: clone,
        root: ".",
        paths: [path],
        parents: [],
        git: defaultPrePushGit,
        run: async () => {
          throw new Error("unsafe snapshot must never execute");
        },
      });
      assert(!result.ok);
      assertStringIncludes(
        result.error.message,
        path === "link/value"
          ? "Refusing symlink"
          : path.includes("..")
          ? "Refusing unsafe repo path"
          : "unsafe snapshot path",
      );
      assertEquals(
        await Deno.readTextFile(`${root}/outside/value`),
        "preserved",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("an impacted task whose executable is missing is unchecked infrastructure", async () => {
  const { root, clone, stdin } = await impactedRepo();
  try {
    await Deno.writeTextFile(
      `${clone}/worker/deno/deno.json`,
      JSON.stringify(
        { tasks: { "test:impacted": "vibe-missing-impacted-executable" } },
        null,
        2,
      ) + "\n",
    );
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      baseRef: "origin/main",
    });
    assert(!result.ok);
    assertInstanceOf(result.error, PrePushGateInfrastructureError);
    assertStringIncludes(
      result.error.message,
      "impacted tests were not checked",
    );
    assertStringIncludes(
      result.error.message,
      "vibe-missing-impacted-executable",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("impacted snapshots retain the repository's existing hidden-path exception", async () => {
  const { root, clone } = await impactedRepo();
  try {
    await Deno.writeTextFile(
      `${clone}/.gitignore`,
      ".*\n!.gitignore\n!.fixtures/\n",
    );
    await git(clone, "add", ".gitignore");
    await git(clone, "commit", "-qm", "repository hidden-path policy");
    await git(clone, "push", "-q", "origin", "HEAD:main");
    await git(
      clone,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    await Deno.mkdir(`${clone}/.fixtures`);
    await Deno.writeTextFile(`${clone}/.fixtures/value`, "ready");
    const index = await Deno.readFile(`${clone}/.git/index`);
    const result = await runImpactedSnapshot({
      cwd: clone,
      root: ".",
      paths: [".fixtures/value"],
      parents: [],
      git: defaultPrePushGit,
      run: async (cwd) => {
        assertEquals(
          await Deno.readTextFile(`${cwd}/.fixtures/value`),
          "ready",
        );
        return { ok: true, value: undefined };
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(await Deno.readFile(`${clone}/.git/index`), index);
    assertEquals(await Deno.readTextFile(`${clone}/.fixtures/value`), "ready");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("impacted validation keeps setup owned by that task instead of another CI job", async () => {
  const { root, clone, stdin } = await makeUnitTestRepo(editFoo, {
    tasks: {
      "test:unit": "deno test --no-prompt test/unit/",
      "test:impacted": "bash quality/impacted.sh",
    },
    fmt: { exclude: ["test/"] },
    lint: { exclude: ["test/"] },
  }, {
    ...Object.fromEntries(
      Object.entries(IMPACTED_FILES).map((
        [p, text],
      ) => [`worker/deno/${p}`, text]),
    ),
    [CI_WORKFLOW_PATH]: ciWarmWorkflow("pull_request"),
  });
  try {
    const result = await runPrePushGate({
      cwd: clone,
      stdin,
      preFlightCommands: [],
      baseRef: "origin/main",
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(
      result.value.checksRun.filter((command) =>
        command.startsWith("deno task")
      ),
      [`deno task test:impacted --base=${await git(
        clone,
        "rev-parse",
        "origin/main",
      )}`],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("impacted snapshots preserve binary bytes beyond the text-reader limit", async () => {
  const { root, clone } = await impactedRepo();
  try {
    const expected = new Uint8Array(MAX_REPO_FILE_BYTES + 1).fill(255);
    await Deno.writeFile(`${clone}/payload.bin`, expected);
    const result = await runImpactedSnapshot({
      cwd: clone,
      root: ".",
      paths: ["payload.bin"],
      parents: [],
      git: defaultPrePushGit,
      run: async (cwd) => {
        assertEquals(await Deno.readFile(`${cwd}/payload.bin`), expected);
        return { ok: true, value: undefined };
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(await Deno.readFile(`${clone}/payload.bin`), expected);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const serial of ["regression", "passing", "unavailable"] as const) {
  Deno.test(`babysitter impacted serial continuation retains dirty snapshot (${serial})`, async () => {
    const serialTest = 'Deno.test("serial contract", () => {});\n';
    const { root, clone } = await makeUnitTestRepo(editFoo, {
      tasks: {
        "test:impacted": "bash quality/impacted.sh",
        "test": "deno test --no-prompt",
      },
      fmt: { exclude: ["test/"] },
      lint: { exclude: ["test/"] },
    }, {
      "worker/deno/test/worker/Parallel.ts":
        'Deno.test("base parallel", () => { throw new Error("existing parallel failure"); });\n',
      "worker/deno/test/worker/Serial.ts": serialTest,
      "worker/deno/quality/impacted.sh": `#!/bin/bash
set -euo pipefail
base="\${1#--base=}"
if [[ "\${2:-}" == "--serial-only" ]]; then
  changed="$(git diff --name-only "$base" HEAD -- test/worker/Serial.ts)"
  if [[ -z "$changed" ]]; then exit 0; fi
  deno test --no-prompt test/worker/Serial.ts
else
  deno test --no-prompt test/worker/Parallel.ts || {
    echo '=== parallel pass: FAILED in 1s'
    exit 1
  }
fi
`,
    });
    try {
      const head = await git(clone, "rev-parse", "HEAD");
      const index = await Deno.readFile(`${clone}/.git/index`);
      await Deno.writeTextFile(
        `${clone}/worker/deno/test/worker/Serial.ts`,
        serial === "regression"
          ? 'Deno.test("serial contract", () => { throw new Error("new serial regression"); });\n'
          : serialTest + "// dirty serial control\n",
      );
      if (serial === "unavailable") {
        const script = `${clone}/worker/deno/quality/impacted.sh`;
        await Deno.writeTextFile(
          script,
          (await Deno.readTextFile(script)).replace(
            "  deno test --no-prompt test/worker/Serial.ts",
            '  echo "serial continuation unavailable" >&2\n  exit 127',
          ),
        );
      }
      const result = serial === "passing"
        ? await runBabysitterTreeGate(clone, "main", {
          gitleaks: async () => ({
            kind: "passed",
            summary: "scanner covered separately",
          }),
        })
        : await productionBabysitterRepairDeps.treeGate(clone, "main");
      assertEquals(
        result.kind,
        serial === "passing"
          ? "passed"
          : serial === "unavailable"
          ? "infrastructure"
          : "blocked",
        JSON.stringify(result),
      );
      if (serial !== "passing") {
        assertStringIncludes(
          "message" in result ? result.message : "",
          serial === "regression"
            ? "new serial regression"
            : "serial continuation unavailable",
        );
      }
      if (result.kind === "passed") {
        assert(
          !result.checksRun.some((c) =>
            c.startsWith("deno task test:impacted")
          ),
          "a base-owned failure must not be counted as a passed command",
        );
      }
      assertEquals(await git(clone, "rev-parse", "HEAD"), head);
      assertEquals(await Deno.readFile(`${clone}/.git/index`), index);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

/** Keep real snapshot-gate Git calls isolated from host config and hooks. */
const snapshotGit: PrePushGit = async (args, cwd) => {
  const result = await runShieldedGit(args, { cwd });
  if (!result.ok) throw result.error;
  return result.value;
};

for (
  const scenario of [
    "hidden merge",
    "nested hidden",
    "modify/delete",
    "added/deleted",
    "merged links",
    "directory to file",
    "file to directory",
    "deleted symlink",
    "symlink to file",
  ] as const
) {
  Deno.test(`babysitter impacted snapshot accepts ${scenario} and returns the task verdict`, async () => {
    const { root, clone } = await impactedRepo();
    const deleted = "worker/deno/test/worker/deleted.txt";
    try {
      if (scenario === "file to directory") {
        // The repair replaces a tracked file with a directory (PR #6337 review).
        await Deno.writeTextFile(`${clone}/config`, "file\n");
        await git(clone, "add", "config");
        await git(clone, "commit", "-qm", "tracked file");
        await Deno.remove(`${clone}/config`);
        await Deno.mkdir(`${clone}/config`);
        await Deno.writeTextFile(`${clone}/config/x`, "x\n");
      } else if (
        scenario === "deleted symlink" || scenario === "symlink to file"
      ) {
        // The repair deletes, or replaces with a file, a tracked symlink.
        await Deno.symlink("worker/deno/value", `${clone}/link`);
        await git(clone, "add", "link");
        await git(clone, "commit", "-qm", "tracked symlink");
        await Deno.remove(`${clone}/link`);
        if (scenario === "symlink to file") {
          await Deno.writeTextFile(`${clone}/link`, "file\n");
        }
      } else if (scenario === "directory to file") {
        // The repair replaces a tracked directory with a file (PR #6337 review).
        await Deno.mkdir(`${clone}/config`);
        await Deno.writeTextFile(`${clone}/config/x`, "old\n");
        await git(clone, "add", "config/x");
        await git(clone, "commit", "-qm", "tracked directory");
        await Deno.remove(`${clone}/config`, { recursive: true });
        await Deno.writeTextFile(`${clone}/config`, "file\n");
      } else if (scenario === "nested hidden") {
        await Deno.mkdir(`${clone}/packages/app`, { recursive: true });
        await Deno.writeTextFile(
          `${clone}/packages/app/.dockerignore`,
          "old\n",
        );
        await git(clone, "add", "packages/app/.dockerignore");
        await git(clone, "commit", "-qm", "tracked nested hidden file");
        await Deno.writeTextFile(
          `${clone}/packages/app/.dockerignore`,
          "new\n",
        );
      } else {
        if (scenario === "hidden merge") {
          await Deno.writeTextFile(`${clone}/.editorconfig`, "root = false\n");
          await git(clone, "add", ".editorconfig");
          await git(clone, "commit", "-qm", "common hidden file");
          await git(clone, "branch", "newer-base");
          await Deno.writeTextFile(`${clone}/PR.txt`, "PR change\n");
          await git(clone, "add", "PR.txt");
          await git(clone, "commit", "-qm", "PR diverges");
        } else if (scenario === "merged links") {
          await Deno.writeTextFile(`${clone}/a.txt`, "a\n");
          await Deno.writeTextFile(`${clone}/b.txt`, "b\n");
          await Deno.symlink("a.txt", `${clone}/old-link`);
          await Deno.symlink("a.txt", `${clone}/gone-link`);
          await git(clone, "add", "a.txt", "b.txt", "old-link", "gone-link");
          await git(clone, "commit", "-qm", "common links");
          await git(clone, "branch", "newer-base");
          await Deno.writeTextFile(`${clone}/PR.txt`, "PR change\n");
          await git(clone, "add", "PR.txt");
          await git(clone, "commit", "-qm", "PR diverges");
        } else if (scenario === "modify/delete") {
          await Deno.writeTextFile(`${clone}/${deleted}`, "original\n");
          await git(clone, "add", deleted);
          await git(clone, "commit", "-qm", "common file");
          await git(clone, "branch", "newer-base");
          await git(clone, "rm", deleted);
          await git(clone, "commit", "-qm", "PR deletes file");
        } else {
          await git(clone, "branch", "newer-base", "origin/main");
        }
        const pr = await git(clone, "rev-parse", "HEAD");
        await git(clone, "checkout", "-q", "newer-base");
        if (scenario === "hidden merge") {
          await Deno.writeTextFile(`${clone}/.editorconfig`, "root = true\n");
          await Deno.writeTextFile(`${clone}/.deno-version`, "2.9.9\n");
          await git(clone, "add", ".editorconfig", ".deno-version");
          // These already-staged base files are ignored in the PR checkout.
          await Deno.writeTextFile(`${clone}/.gitignore`, ".*\n!.gitignore\n");
          await git(clone, "add", ".gitignore");
        } else if (scenario === "merged links") {
          // The base changes, adds and deletes symlinks and adds a submodule.
          await Deno.remove(`${clone}/old-link`);
          await Deno.symlink("b.txt", `${clone}/old-link`);
          await Deno.symlink("a.txt", `${clone}/new-link`);
          await git(clone, "rm", "-q", "gone-link");
          const sub = await git(clone, "rev-parse", "HEAD");
          await git(
            clone,
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${sub},vendor/sub`,
          );
          await git(clone, "add", "old-link", "new-link");
        } else {
          await Deno.writeTextFile(`${clone}/${deleted}`, "base version\n");
          await git(clone, "add", deleted);
        }
        await git(clone, "commit", "-qm", "base changes");
        await git(clone, "update-ref", "refs/remotes/origin/main", "HEAD");
        await git(clone, "checkout", "-q", "--detach", pr);
        await git(clone, "config", "user.name", "Snapshot Test");
        await git(clone, "config", "user.email", "snapshot@example.invalid");
        const merge = await snapshotGit([
          "merge",
          "--no-commit",
          "--no-ff",
          "origin/main",
        ], clone);
        assertEquals(
          merge.code,
          scenario === "modify/delete" ? 1 : 0,
          merge.stderr,
        );
        if (scenario === "modify/delete") {
          assertStringIncludes(merge.stdout, "CONFLICT (modify/delete)");
          assertStringIncludes(
            await git(clone, "status", "--porcelain"),
            `DU ${deleted}`,
          );
        }
        if (scenario === "modify/delete" || scenario === "added/deleted") {
          await Deno.remove(`${clone}/${deleted}`);
          assertStringIncludes(
            await git(clone, "status", "--porcelain"),
            scenario === "modify/delete" ? `DU ${deleted}` : `AD ${deleted}`,
          );
        }
      }
      const script = `${clone}/worker/deno/quality/impacted.sh`;
      const snapshotCheck = scenario === "hidden merge"
        ? '[[ "$(git show HEAD:.deno-version)" == "2.9.9" ]]\n[[ "$(git show HEAD:.editorconfig)" == "root = true" ]]'
        : scenario === "nested hidden"
        ? '[[ "$(git show HEAD:packages/app/.dockerignore)" == "new" ]]'
        : scenario === "merged links"
        ? [
          'top="$(git rev-parse --show-toplevel)"',
          '[[ "$(git cat-file -p HEAD:old-link)" == "b.txt" ]]',
          '[[ "$(readlink "$top/old-link")" == "b.txt" ]]',
          '[[ "$(git ls-tree --full-tree HEAD -- new-link | cut -c1-6)" == "120000" ]]',
          '[[ "$(readlink "$top/new-link")" == "a.txt" ]]',
          '[[ -z "$(git ls-tree --full-tree HEAD -- gone-link)" && ! -L "$top/gone-link" ]]',
          '[[ "$(git ls-tree --full-tree HEAD -- vendor/sub | cut -c1-6)" == "160000" ]]',
        ].join("\n")
        : scenario === "file to directory"
        ? '[[ "$(git show HEAD:config/x)" == "x" ]]\n[[ "$(git ls-tree --full-tree HEAD -- config | cut -c1-6)" == "040000" ]]'
        : scenario === "deleted symlink"
        ? '[[ -z "$(git ls-tree --full-tree HEAD -- link)" && ! -L "$(git rev-parse --show-toplevel)/link" ]]'
        : scenario === "symlink to file"
        ? '[[ "$(git ls-tree --full-tree HEAD -- link | cut -c1-6)" == "100644" ]]\n[[ "$(git show HEAD:link)" == "file" ]]\n[[ ! -L "$(git rev-parse --show-toplevel)/link" ]]'
        : scenario === "directory to file"
        ? '[[ "$(git show HEAD:config)" == "file" ]]\n[[ -z "$(git ls-tree --full-tree --name-only HEAD -- config/x)" ]]'
        : `[[ -z "$(git ls-tree --name-only HEAD -- ${deleted})" ]]`;
      await Deno.writeTextFile(
        script,
        (await Deno.readTextFile(script)).replace(
          "set -euo pipefail",
          `set -euo pipefail\n${snapshotCheck}`,
        ),
      );
      await Deno.writeTextFile(
        `${clone}/worker/deno/test/worker/Contract.ts`,
        IMPACTED_FILES["test/worker/Contract.ts"] + "// dirty\n",
      );
      const head = await git(clone, "rev-parse", "HEAD");
      const index = await Deno.readFile(`${clone}/.git/index`);
      const run = () =>
        runBabysitterTreeGate(clone, "main", {
          git: snapshotGit,
          gitleaks: async () => ({
            kind: "passed",
            summary: "scanner covered separately",
          }),
        });
      if (scenario === "hidden merge") {
        await Deno.writeTextFile(
          `${clone}/.deno-version`,
          "repair changed it\n",
        );
        const unsafe = await run();
        assertEquals(unsafe.kind, "blocked", JSON.stringify(unsafe));
        assertStringIncludes(
          "message" in unsafe ? unsafe.message : "",
          "unsafe snapshot path: .deno-version",
        );
        await Deno.writeTextFile(`${clone}/.deno-version`, "2.9.9\n");
      }
      await Deno.writeTextFile(`${clone}/worker/deno/value`, "broken");
      const blocked = await run();
      assertEquals(blocked.kind, "blocked", JSON.stringify(blocked));
      assertStringIncludes(
        "message" in blocked ? blocked.message : "",
        "impacted contract failed",
      );
      await Deno.writeTextFile(`${clone}/worker/deno/value`, "ok");
      const passed = await run();
      assertEquals(passed.kind, "passed", JSON.stringify(passed));
      assert(passed.kind === "passed");
      assert(
        passed.checksRun.some((c) =>
          c.startsWith("deno task test:impacted --base=")
        ),
      );
      assertEquals(await git(clone, "rev-parse", "HEAD"), head);
      assertEquals(await Deno.readFile(`${clone}/.git/index`), index);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (
  const fault of ["unsafe", "symlink", "changed symlink", "checkout"] as const
) {
  Deno.test(`babysitter impacted snapshot classifies ${fault} failure`, async () => {
    const { root, clone } = await impactedRepo();
    try {
      const path = fault === "unsafe" ? "credentials.json" : "payload";
      if (fault === "symlink") {
        await Deno.symlink("worker/deno/value", `${clone}/${path}`);
      } else if (fault === "changed symlink") {
        // Removing a tracked link is a repair; retargeting one is refused.
        await Deno.symlink("worker/deno/value", `${clone}/${path}`);
        await git(clone, "add", path);
        await git(clone, "commit", "-qm", "tracked symlink");
        await Deno.remove(`${clone}/${path}`);
        await Deno.symlink("worker/deno/deno.json", `${clone}/${path}`);
      } else {
        await Deno.writeTextFile(`${clone}/${path}`, "repair");
      }
      // A touched Deno path schedules the impacted task for this tree.
      await Deno.writeTextFile(
        `${clone}/worker/deno/lib/foo.ts`,
        "export const foo = 3;\n",
      );
      const gate = () =>
        runBabysitterTreeGate(clone, "main", {
          git: fault === "checkout"
            ? async (args, cwd) => {
              if (args.includes("checkout") && cwd !== clone) {
                return {
                  code: 128,
                  stdout: "",
                  stderr: "checkout object unavailable",
                };
              }
              return await snapshotGit(args, cwd);
            }
            : snapshotGit,
          gitleaks: async () => ({
            kind: "passed",
            summary: "scanner covered separately",
          }),
        });
      const result = await gate();
      assertEquals(
        result.kind,
        fault === "checkout" ? "infrastructure" : "blocked",
        JSON.stringify(result),
      );
      assertStringIncludes(
        "message" in result ? result.message : "",
        fault === "checkout" ? "checkout object unavailable" : path,
      );
      if (fault !== "checkout") {
        await Deno.remove(`${clone}/${path}`);
        await Deno.writeTextFile(`${clone}/payload`, "allowed repair");
        const allowed = await gate();
        assertEquals(allowed.kind, "passed", JSON.stringify(allowed));
        assert(allowed.kind === "passed");
        assert(
          allowed.checksRun.some((c) =>
            c.startsWith("deno task test:impacted --base=")
          ),
        );
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (const tracked of [false, true]) {
  Deno.test(`impacted snapshot deletion updates only an existing index entry (tracked=${tracked})`, async () => {
    const { root, clone } = await impactedRepo();
    try {
      if (tracked) {
        await Deno.writeTextFile(`${clone}/deleted.txt`, "old");
        await git(clone, "add", "deleted.txt");
        await git(clone, "commit", "-qm", "file to delete");
        await Deno.remove(`${clone}/deleted.txt`);
      }
      const index = await Deno.readFile(`${clone}/.git/index`);
      const result = await runImpactedSnapshot({
        cwd: clone,
        root: ".",
        paths: ["deleted.txt"],
        parents: [],
        git: snapshotGit,
        run: async (cwd) => {
          assertEquals(
            await git(
              cwd,
              "ls-tree",
              "--name-only",
              "HEAD",
              "--",
              "deleted.txt",
            ),
            "",
          );
          assertEquals(await git(cwd, "show", "HEAD:worker/deno/value"), "ok");
          return { ok: true, value: undefined };
        },
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(await Deno.readFile(`${clone}/.git/index`), index);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}
