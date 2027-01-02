/**
 * Issue #6445: host-program.yml builds and tests the host program on every host
 * system, quality.yml's gate needs it, and host-program-check.sh fails when the
 * bootstrap misbehaves.
 *
 * Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { equal } from "@std/assert/equal";
import { parse } from "@std/yaml/parse";
import { writeExecutableScript } from "../lib/executable_script.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);
const USES = "./.github/workflows/host-program.yml";
const SCRIPT = ".github/scripts/host-program-check.sh";
const SCRIPT_PATH = `${REPO_ROOT}/.github/scripts/host-program-check.sh`;
const STRICT = "set -euo pipefail";
const PIN_LINE = String
  .raw`pin="$(jq -er '.toolchains[] | select(.id == "rust") | .version' container/tools.json | tr -d '\r')"`;

type Obj = Record<string, unknown>;

function isRecord(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Obj {
  return isRecord(value) ? value : {};
}

function child(value: unknown, key: string): Obj {
  const found = record(value)[key];
  assert(isRecord(found), `${key} must be a map`);
  return found;
}

function stepsOf(workflow: unknown): Obj[] {
  const steps = record(record(record(workflow).jobs)["host-program"]).steps;
  return Array.isArray(steps) ? steps.filter(isRecord) : [];
}

function codeLines(run: unknown): string[] {
  return String(run).split("\n").map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function isCargoTest(lines: string[]): boolean {
  return equal(lines, [
    STRICT,
    PIN_LINE,
    "cd container/vibecoder",
    'cargo "+$pin" test --locked',
  ]);
}

/** One entry per broken invariant of the two parsed workflows. */
function problems(workflow: unknown, quality: unknown): string[] {
  const found: string[] = [];
  const need = (ok: boolean, problem: string) => ok || found.push(problem);
  const top = record(workflow);
  const on = record(top.on);
  const job = record(record(top.jobs)["host-program"]);
  need("workflow_call" in on, "on.workflow_call is missing");
  need(!("pull_request" in on), "on.pull_request must be absent");
  need(!("push" in on), "on.push must be absent");
  need(
    equal(top.permissions, { contents: "read" }),
    "top-level permissions must be contents: read",
  );
  need(!("permissions" in job), "job must set no permissions");
  need(
    equal(record(job.strategy).matrix, {
      os: ["ubuntu-latest", "macos-latest", "windows-latest"],
    }),
    "matrix must be exactly the three systems",
  );
  need(job["runs-on"] === "${{ matrix.os }}", "runs-on must be matrix.os");
  need(!("if" in job), "job must set no if");
  need(
    (job["continue-on-error"] ?? false) === false,
    "job continue-on-error must be false",
  );
  need(
    equal(record(job.defaults).run, { shell: "bash" }),
    "defaults.run must be shell: bash",
  );
  need(!("env" in top) && !("env" in job), "workflow and job must set no env");
  need(
    !("concurrency" in top) && !("concurrency" in job),
    "workflow and job must set no concurrency",
  );

  const steps = stepsOf(workflow);
  for (const step of steps) {
    for (const key of ["if", "shell", "env", "working-directory"]) {
      need(!(key in step), `step must set no ${key}`);
    }
    need(
      (step["continue-on-error"] ?? false) === false,
      "step continue-on-error must be false",
    );
    if (!("uses" in step)) continue;
    const uses = String(step.uses);
    need(/@[0-9a-f]{40}$/.test(uses), "uses must be pinned to a SHA");
    if (uses.startsWith("actions/checkout@")) {
      need(
        record(step.with)["persist-credentials"] === false,
        "checkout must set persist-credentials: false",
      );
    }
  }
  const runs = steps.filter((s) => "run" in s).map((s) => codeLines(s.run));
  need(runs.length <= 3, "unexpected extra run step");
  need(
    equal(runs[0], [STRICT, `${SCRIPT} install`]),
    "install step must run the script",
  );
  need(isCargoTest(runs[1] ?? []), "cargo test step must test the pin");
  need(
    equal(runs[2], [STRICT, `${SCRIPT} missing`]),
    "missing step must run the script",
  );

  const jobs = record(record(quality).jobs);
  const caller = Object.entries(jobs).find(([, j]) => record(j).uses === USES);
  if (!caller) return [...found, "quality.yml has no job calling host-program"];
  need(
    !("continue-on-error" in record(caller[1])),
    "calling job must set no continue-on-error",
  );
  const needs = record(jobs.gate).needs;
  need(
    Array.isArray(needs) && needs.includes(caller[0]),
    "gate must need the calling job",
  );
  return found;
}

async function readYaml(name: string): Promise<unknown> {
  return parse(
    await Deno.readTextFile(`${REPO_ROOT}/.github/workflows/${name}`),
  );
}

const readBoth = () =>
  Promise.all([readYaml("host-program.yml"), readYaml("quality.yml")]);

Deno.test("host-program workflow holds its invariants (Issue #6445)", async () => {
  assertEquals(problems(...await readBoth()), []);
});

type Mutation = [string, string, (workflow: Obj, quality: Obj) => void];

const job = (w: Obj) => child(child(w, "jobs"), "host-program");

function step(w: Obj, index: number): Obj {
  const found = stepsOf(w)[index];
  assert(found, `step ${index} must exist`);
  return found;
}

function editRun(w: Obj, index: number, from: string, to: string): void {
  const run = String(step(w, index).run);
  assertStringIncludes(run, from);
  step(w, index).run = run.replace(from, to);
}

const MUTATIONS: Mutation[] = [
  ["drop windows-latest", "matrix", (w) => {
    child(child(job(w), "strategy"), "matrix").os = [
      "ubuntu-latest",
      "macos-latest",
    ];
  }],
  ["add matrix.exclude", "matrix", (w) => {
    child(child(job(w), "strategy"), "matrix").exclude = [
      { os: "windows-latest" },
    ];
  }],
  ["fixed runs-on", "runs-on", (w) => job(w)["runs-on"] = "ubuntu-latest"],
  ["soft job", "job continue-on-error", (w) => {
    job(w)["continue-on-error"] = true;
  }],
  ["workflow concurrency", "concurrency", (w) => {
    w.concurrency = { group: "x", "cancel-in-progress": true };
  }],
  ["job concurrency", "concurrency", (w) => {
    job(w).concurrency = { group: "x", "cancel-in-progress": true };
  }],
  ["step if", "no if", (w) => step(w, 1).if = "false"],
  ["soft step", "step continue-on-error", (w) => {
    step(w, 1)["continue-on-error"] = true;
  }],
  ["|| true", "cargo test step", (w) => {
    editRun(w, 2, "--locked", "--locked || true");
  }],
  ["no --locked", "cargo test step", (w) => editRun(w, 2, " --locked", "")],
  ["another tool's pin", "cargo test step", (w) => {
    editRun(w, 2, '"rust"', '"deno"');
  }],
  ["missing step deleted", "missing step", (w) => {
    job(w).steps = stepsOf(w).slice(0, -1);
  }],
  ["install echoed", "install step", (w) => {
    editRun(w, 1, SCRIPT, `echo ${SCRIPT}`);
  }],
  ["write permission", "permissions", (w) => {
    w.permissions = { contents: "write" };
  }],
  ["credentials persisted", "persist-credentials", (w) => {
    delete child(step(w, 0), "with")["persist-credentials"];
  }],
  ["unpinned action", "pinned", (w) => step(w, 0).uses = "actions/checkout@v7"],
  ["pull_request", "pull_request", (w) => child(w, "on").pull_request = null],
  ["push", "on.push", (w) => child(w, "on").push = null],
  ["gate need dropped", "gate must need", (_, q) => {
    const gate = child(child(q, "jobs"), "gate");
    assert(Array.isArray(gate.needs));
    gate.needs = gate.needs.filter((id) => id !== "host-program");
  }],
  ["soft caller", "calling job", (_, q) => {
    child(child(q, "jobs"), "host-program")["continue-on-error"] = true;
  }],
  ["caller removed", "no job calling", (_, q) => {
    delete child(q, "jobs")["host-program"];
  }],
];

Deno.test("each broken invariant is reported alone (Issue #6445)", async (t) => {
  const [workflow, quality] = await readBoth();
  for (const [name, fragment, mutate] of MUTATIONS) {
    await t.step(name, () => {
      const w = record(structuredClone(workflow));
      const q = record(structuredClone(quality));
      mutate(w, q);
      const found = problems(w, q);
      assertEquals(found.length, 1, JSON.stringify(found));
      assertStringIncludes(found[0] ?? "", fragment);
    });
  }
});

async function check(
  script: string,
  mode: string,
  root: string,
  extraEnv: Record<string, string> = {},
) {
  const out = await new Deno.Command("/bin/bash", {
    args: [script, mode],
    clearEnv: true,
    env: {
      PATH: `${root}/decoys:${Deno.env.get("PATH") ?? ""}`,
      HOME: root,
      TMPDIR: `${root}/tmp`,
      ...extraEnv,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder();
  return {
    code: out.code,
    output: text.decode(out.stdout) + text.decode(out.stderr),
  };
}

/**
 * Run the real script in a throwaway checkout whose setup.sh is `setup`. With
 * `only`, PATH holds just those host tools and the `decoys`.
 */
async function run(
  mode: string,
  {
    setup = "",
    version = "2.0.0",
    env = {},
    decoys = {},
    only = undefined as string[] | undefined,
  } = {},
) {
  const root = await Deno.makeTempDir();
  try {
    for (
      const dir of [
        ".github/scripts",
        "infra/host",
        "container/vibecoder",
        "decoys",
        "tmp",
      ]
    ) {
      await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    }
    await Deno.copyFile(SCRIPT_PATH, `${root}/${SCRIPT}`);
    await Deno.copyFile(
      `${REPO_ROOT}/infra/host/find-python.sh`,
      `${root}/infra/host/find-python.sh`,
    );
    await Deno.writeTextFile(
      `${root}/container/vibecoder/Cargo.toml`,
      `[package]\nname = "vibecoder"\nversion = "${version}"\n`,
    );
    await writeExecutableScript(
      `${root}/setup.sh`,
      `#!/bin/bash\nset -eu\n${setup}\n`,
    );
    for (const tool of ["rustc", "cargo", "rustup", "cc", "gcc", "clang"]) {
      await writeExecutableScript(
        `${root}/decoys/${tool}`,
        "#!/bin/bash\nexit 0",
      );
    }
    const bin = `${root}/${only ? "only" : "decoys"}`;
    await Deno.mkdir(bin, { recursive: true });
    for (const tool of only ?? []) {
      const out = await new Deno.Command("/bin/sh", {
        args: ["-c", 'command -v "$1"', "sh", tool],
      }).output();
      const found = new TextDecoder().decode(out.stdout).trim();
      assert(found.startsWith("/"), `${tool} must be on this host`);
      await Deno.symlink(found, `${bin}/${tool}`);
    }
    for (const [name, script] of Object.entries<string>(decoys)) {
      await writeExecutableScript(`${bin}/${name}`, script);
    }
    const path: Record<string, string> = only ? { PATH: bin } : {};
    return await check(`${root}/${SCRIPT}`, mode, root, { ...path, ...env });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const PROGRAM = '"$VIBE_STATE_DIR/bin/vibecoder"';
const installs = (version: string) =>
  `[[ "$*" == "--bootstrap" ]] || exit 9
mkdir -p "$VIBE_STATE_DIR/bin"
printf '#!/bin/bash\\necho "vibecoder ${version}"\\n' >${PROGRAM}
chmod +x ${PROGRAM}`;

Deno.test("install passes for the Cargo.toml version (Issue #6445)", async () => {
  const result = await run("install", { setup: installs("2.0.0") });
  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, "installed vibecoder 2.0.0");
});

Deno.test("install fails for another version (Issue #6445)", async () => {
  const result = await run("install", { setup: installs("1.9.9") });
  assertEquals(result.code, 1, result.output);
  assertStringIncludes(
    result.output,
    'installed "vibecoder 1.9.9", expected "vibecoder 2.0.0"',
  );
});

Deno.test("install fails when the bootstrap fails (Issue #6445)", async () => {
  const result = await run("install", { setup: "exit 1" });
  assert(result.code !== 0, result.output);
  assert(!result.output.includes("installed vibecoder"), result.output);
});

Deno.test("install fails when Cargo.toml has no version (Issue #6445)", async () => {
  const result = await run("install", {
    setup: installs("2.0.0"),
    version: "",
  });
  assertEquals(result.code, 1, result.output);
  assertStringIncludes(
    result.output,
    "no version in container/vibecoder/Cargo.toml",
  );
});

const RUST =
  "Rust: Rust 1.99.1 is not installed, and rustup is not installed. x";
const LINKER = "C linker: no C linker is installed. x";
const MSVC =
  "C linker: the Visual Studio C++ build tools are not installed (x). x";
const says = (lines: string[], status: number) =>
  lines.map((line) => `echo '${line}' >&2\n`).join("") + `exit ${status}`;

const PROBE = `for tool in rustc cargo rustup cc gcc clang; do
  if command -v "$tool" >/dev/null; then echo "FOUND $tool"; fi
done
if [[ -e "$CARGO_HOME" ]]; then echo "FOUND cargo home"; fi
if python3 -c 'import tomllib'; then echo "python ok"; fi
`;

Deno.test("missing hides the build tools and accepts either linker message (Issue #6445)", async () => {
  for (const linker of [LINKER, MSVC]) {
    const result = await run("missing", {
      setup: PROBE + says([RUST, linker], 1),
    });
    assertEquals(result.code, 0, result.output);
    assertStringIncludes(
      result.output,
      "stopped with exit 1, naming Rust and the C linker",
    );
    assertStringIncludes(result.output, "python ok");
    assert(!result.output.includes("FOUND"), result.output);
  }
});

Deno.test("missing fails on a wrong bootstrap result (Issue #6445)", async (t) => {
  const installed = `mkdir -p "$VIBE_STATE_DIR/bin"\n: >${PROGRAM}\n`;
  const cases: [string, string][] = [
    [says([RUST, LINKER], 0), "the bootstrap exited 0, expected 1"],
    [says([RUST, LINKER], 2), "the bootstrap exited 2, expected 1"],
    [says([LINKER], 1), "did not name Rust as missing"],
    [says([RUST, "C linker: ok"], 1), "did not name the C linker as missing"],
    [installed + says([RUST, LINKER], 1), "the bootstrap installed a program"],
  ];
  for (const [setup, message] of cases) {
    await t.step(message, async () => {
      const result = await run("missing", { setup });
      assertEquals(result.code, 1, result.output);
      assertStringIncludes(result.output, message);
    });
  }
});

Deno.test("missing reports a toolchain beside Python, not ignores it (Issue #6445)", async () => {
  // The Windows branch puts Python's own directory, here decoys/, on the
  // hidden path.
  const result = await run("missing", {
    env: { OS: "Windows_NT", SYSTEMROOT: "/none" },
    decoys: {
      cygpath: '#!/bin/bash\necho "$2"',
      powershell: "#!/bin/bash\nexit 1",
      python3: "#!/bin/bash\nexit 0",
    },
  });
  assertEquals(result.code, 1, result.output);
  assertStringIncludes(result.output, "rustc is not hidden: ");
});

Deno.test("missing stops when the runner lacks Python or a tool (Issue #6445)", async (t) => {
  const base = ["dirname", "mktemp", "rm"];
  const cases: [string, string[], Record<string, string>][] = [
    ["no Python 3.11 or newer on this runner", base, {}],
    [
      "no uname on this runner",
      [...base, "mkdir", "ln", "bash", "cat", "chmod"],
      { python3: "#!/bin/bash\nexit 0" },
    ],
  ];
  for (const [message, only, decoys] of cases) {
    await t.step(message, async () => {
      const result = await run("missing", { only, decoys });
      assertEquals(result.code, 1, result.output);
      assertStringIncludes(result.output, message);
    });
  }
});

Deno.test("missing matches the real bootstrap's messages (Issue #6445)", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/tmp`);
    const result = await check(SCRIPT_PATH, "missing", root);
    assertEquals(result.code, 0, result.output);
    assertStringIncludes(
      result.output,
      "stopped with exit 1, naming Rust and the C linker",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("an unknown mode prints the usage (Issue #6445)", async () => {
  const result = await run("other");
  assertEquals(result.code, 1, result.output);
  assertStringIncludes(
    result.output,
    "usage: host-program-check.sh install|missing",
  );
});
