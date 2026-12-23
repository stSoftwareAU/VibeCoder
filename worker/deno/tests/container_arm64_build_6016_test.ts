/**
 * Tests for findArm64BuildViolations in container_manifest.ts (Issue #6016).
 *
 * Every test reads the committed `.github/workflows/container-build.yml` or
 * derives a mutation of it, so the validator is proven against the real
 * workflow and against the shortcuts it must catch: a verification that is
 * commented out, short-circuited, deleted, made unreachable (an early `exit`,
 * an always-false wrapper) or fed from the pin it is meant to check. The last
 * group runs the same image-gate mutations through both production checkers,
 * `findArm64BuildViolations` and `checkContainerBuildRunsAwsEmulator`, which
 * share one owner for the gate (`imageGatedJobProblems`,
 * `imageGatedStepProblems`), and asserts they agree.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { checkContainerBuildRunsAwsEmulator } from "../lib/aws_emulator_workflow_check.ts";
import { findArm64BuildViolations } from "../lib/container_manifest.ts";

const WORKFLOW_URL = new URL(
  "../../../.github/workflows/container-build.yml",
  import.meta.url,
);

const ARM64_JOB = "container-arm64";
const BUILD_STEP = "Build the arm64 image with Docker";
const VERIFY_STEP = "Verify the arm64 Node runtime against the manifest";
const AGENT_STEP =
  "Run the AWS Emulator reference command as agent in a fresh container";
const NODE_MESSAGE = "image's node --version differs from the node pin";
const NPM_MESSAGE = "image's npm --version differs from the npm pin";
const UNREAD_MESSAGE = "is not a shape this check can follow";
const NOT_BUILT_MESSAGE = "never runs docker build -f";

const real = await Deno.readTextFile(WORKFLOW_URL);

/** Replaces the first line matching `predicate` with `mutate(line)`. */
function mutateFirstLine(
  text: string,
  predicate: (line: string) => boolean,
  mutate: (line: string) => string,
): string {
  const lines = text.split("\n");
  const index = lines.findIndex(predicate);
  assert(index !== -1, "probe line not found in the workflow");
  lines[index] = mutate(lines[index]!);
  return lines.join("\n");
}

/** Index of the first line at or after `from` whose trimmed text is `text`. */
function indexFrom(lines: string[], from: number, text: string): number {
  const index = lines.findIndex((line, i) => i >= from && line.trim() === text);
  assert(index !== -1, `"${text}" not found after line ${from + 1}`);
  return index;
}

/** Index of the `- name:` line of a step. */
function stepIndex(lines: string[], name: string): number {
  const index = lines.indexOf(`      - name: ${name}`);
  assert(index !== -1, `step "${name}" not found in the workflow`);
  return index;
}

/** The workflow with `inserted` lines placed right after the step's name. */
function insertInStep(
  text: string,
  name: string,
  inserted: string[],
): string {
  const lines = text.split("\n");
  lines.splice(stepIndex(lines, name) + 1, 0, ...inserted);
  return lines.join("\n");
}

/** The workflow with `inserted` lines placed right after a job's header. */
function insertInJob(
  text: string,
  jobId: string,
  inserted: string[],
): string {
  const lines = text.split("\n");
  const header = lines.indexOf(`  ${jobId}:`);
  assert(header !== -1, `job "${jobId}" not found in the workflow`);
  lines.splice(header + 1, 0, ...inserted);
  return lines.join("\n");
}

/** The workflow with `edit` applied to the lines of one job only. */
function editJob(
  text: string,
  jobId: string,
  edit: (lines: string[]) => string[],
): string {
  const lines = text.split("\n");
  const header = lines.indexOf(`  ${jobId}:`);
  assert(header !== -1, `job "${jobId}" not found in the workflow`);
  let end = lines.findIndex((line, i) => i > header && /^ {2}\S/.test(line));
  if (end === -1) end = lines.length;
  return [
    ...lines.slice(0, header + 1),
    ...edit(lines.slice(header + 1, end)),
    ...lines.slice(end),
  ].join("\n");
}

/**
 * The step's `[start, end)` line range: its `- name:` line to the next step or
 * the comment that introduces the next step (Issue #6016).
 */
function stepRange(lines: string[], name: string): [number, number] {
  const start = stepIndex(lines, name);
  const indent = lines[start]!.length - lines[start]!.trimStart().length;
  let end = lines.findIndex((line, i) =>
    i > start && line.trim() !== "" &&
    line.length - line.trimStart().length <= indent
  );
  if (end === -1) end = lines.length;
  return [start, end];
}

/** The workflow with `inserted` lines after the step's `set -euo pipefail`. */
function afterStrictMode(
  text: string,
  name: string,
  inserted: string[],
): string {
  const lines = text.split("\n");
  const [start] = stepRange(lines, name);
  const strict = indexFrom(lines, start, "set -euo pipefail");
  lines.splice(strict + 1, 0, ...inserted.map((line) => `          ${line}`));
  return lines.join("\n");
}

/** The workflow with `inserted` lines after the step's last non-blank line. */
function atEndOfStep(
  text: string,
  name: string,
  inserted: string[],
): string {
  const lines = text.split("\n");
  const [start, end] = stepRange(lines, name);
  let last = end - 1;
  while (last > start && lines[last]!.trim() === "") last--;
  lines.splice(last + 1, 0, ...inserted.map((line) => `          ${line}`));
  return lines.join("\n");
}

/** Index of the `if [[ "${<tool>_reported}" ...` line of the arm64 job. */
function comparisonIndex(lines: string[], tool: string): number {
  const index = lines.findIndex((line) =>
    line.includes(`if [[ "\${${tool}_reported}"`)
  );
  assert(index !== -1, `${tool} comparison not found in the workflow`);
  return index;
}

/** The workflow with the `<tool>` comparison block deleted through its `fi`. */
function removeComparisonBlock(text: string, tool: string): string {
  const lines = text.split("\n");
  const start = comparisonIndex(lines, tool);
  const end = indexFrom(lines, start, "fi");
  lines.splice(start, end - start + 1);
  return lines.join("\n");
}

/** The workflow with the `<tool>` comparison's `exit 1` replaced by `true`. */
function replaceComparisonExit(text: string, tool: string): string {
  const lines = text.split("\n");
  const start = comparisonIndex(lines, tool);
  const exit = indexFrom(lines, start, "exit 1");
  lines[exit] = lines[exit]!.replace("exit 1", "true");
  return lines.join("\n");
}

/** The workflow with the first `if: env.IMAGE_CHANGED == 'true'` after `name` set to `gate`. */
function regateStep(text: string, name: string, gate: string): string {
  const lines = text.split("\n");
  const gateLine = indexFrom(
    lines,
    stepIndex(lines, name),
    "if: env.IMAGE_CHANGED == 'true'",
  );
  lines[gateLine] = `        if: ${gate}`;
  return lines.join("\n");
}

/** The violations of a mutation, asserting the mutation changed the workflow. */
function violationsOf(mutated: string): string[] {
  assert(mutated !== real, "the mutation did not change the workflow");
  return findArm64BuildViolations(mutated);
}

/** Asserts some violation names each of `needles`. */
function assertReports(violations: string[], ...needles: string[]): void {
  assert(violations.length > 0, "expected a violation, got a clean pass");
  for (const needle of needles) {
    assert(
      violations.some((violation) => violation.includes(needle)),
      `no violation mentions "${needle}": ${violations.join(" | ")}`,
    );
  }
}

Deno.test("findArm64BuildViolations - the committed workflow builds the arm64 image and checks its Node pin", () => {
  assertStringIncludes(real, "ubuntu-24.04-arm");
  assertEquals(findArm64BuildViolations(real), []);
});

Deno.test("findArm64BuildViolations - reports a workflow with no arm64 job", () => {
  const mutated = real.replace(
    "runs-on: ubuntu-24.04-arm",
    "runs-on: ubuntu-latest",
  );
  const violations = violationsOf(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "arm64 runner");
});

Deno.test("findArm64BuildViolations - unreadable YAML is reported, never a clean pass", () => {
  const violations = findArm64BuildViolations("jobs: [unclosed");
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "could not be read");
  assertStringIncludes(violations[0]!, "(Issue #6016)");
});

Deno.test("findArm64BuildViolations - a document that is not a workflow is reported, never a clean pass", () => {
  for (const text of ["", "just a string", "jobs: 3", "- a\n- b"]) {
    const violations = findArm64BuildViolations(text);
    assertEquals(violations.length, 1, text);
    assertStringIncludes(violations[0]!, "could not be read");
  }
});

Deno.test("findArm64BuildViolations - a probe commented out, short-circuited or deleted is reported", () => {
  const isProbe = (tool: string) => (line: string) =>
    line.includes(`${tool}_reported=$(docker run --rm --entrypoint ${tool}`);
  for (const tool of ["node", "npm"]) {
    const message = tool === "node" ? NODE_MESSAGE : NPM_MESSAGE;
    const commented = violationsOf(
      mutateFirstLine(
        real,
        isProbe(tool),
        (line) => line.replace(/^(\s*)/, "$1# "),
      ),
    );
    assertReports(commented, message, UNREAD_MESSAGE);

    const shortCircuited = violationsOf(
      mutateFirstLine(real, isProbe(tool), (line) => `${line} || true`),
    );
    assertReports(shortCircuited, message, UNREAD_MESSAGE);

    const deleted = violationsOf(
      mutateFirstLine(real, isProbe(tool), () => "          true"),
    );
    assertReports(deleted, message, UNREAD_MESSAGE);
  }
});

Deno.test("findArm64BuildViolations - a comparison block deleted from the arm64 job is reported", () => {
  for (const tool of ["node", "npm"]) {
    const violations = violationsOf(removeComparisonBlock(real, tool));
    assertReports(violations, `image's ${tool} --version differs`);
  }
});

Deno.test("findArm64BuildViolations - a comparison whose exit 1 became true is reported", () => {
  for (const tool of ["node", "npm"]) {
    const violations = violationsOf(replaceComparisonExit(real, tool));
    assertReports(violations, `image's ${tool} --version differs`);
  }
});

Deno.test("findArm64BuildViolations - a comparison with a mismatch message but no exit is reported", () => {
  const lines = real.split("\n");
  const start = comparisonIndex(lines, "node");
  const exit = indexFrom(lines, start, "exit 1");
  lines.splice(exit, 1);
  const violations = violationsOf(lines.join("\n"));
  assertReports(violations, NODE_MESSAGE);
  assert(!violations.some((violation) => violation.includes(NPM_MESSAGE)));
});

Deno.test("findArm64BuildViolations - an arm64 job that never builds the image is reported", () => {
  const lines = real.split("\n");
  const echoIndex = lines.findIndex((line) =>
    line.includes("docker build (arm64)")
  );
  assert(echoIndex !== -1, "arm64 build echo not found in the workflow");
  const buildIndex = echoIndex + 1;
  assert(
    lines[buildIndex]!.includes("docker build -f"),
    "the line after the arm64 echo is not the docker build command",
  );
  lines[buildIndex] = `${lines[buildIndex]} || true`;
  assertReports(
    violationsOf(lines.join("\n")),
    NOT_BUILT_MESSAGE,
    UNREAD_MESSAGE,
  );
});

/** Lines that make a step's verification or build unreachable or unreadable. */
const UNREACHABLE_LINES: [string, string[]][] = [
  ["an early successful exit", ["exit 0"]],
  ["an early successful exit by status", ["exit"]],
  ["an early return", ["return 0"]],
  ["a no-op command", ["true"]],
  ["a colon no-op", [":"]],
  ["a trap that exits successfully", ["trap 'exit 0' EXIT"]],
  ["a swallowed status", ["false || true"]],
  ["a success exit in a block", ["{ exit 0; }"]],
  ["an unconditional failure that hides the step's exit", ["set +e"]],
  ["an exit under an always-true condition", [
    "if true; then",
    "exit 0",
    "fi",
  ]],
  ["a verification inside an always-false wrapper", [
    "if false; then",
    "echo wrapped",
    "fi",
  ]],
];

Deno.test("findArm64BuildViolations - code that makes the verify step's checks unreachable is reported", () => {
  for (const [name, lines] of UNREACHABLE_LINES) {
    const violations = violationsOf(afterStrictMode(real, VERIFY_STEP, lines));
    assertReports(violations, UNREAD_MESSAGE, NODE_MESSAGE, NPM_MESSAGE);
    assert(violations.length > 0, name);
  }
});

Deno.test("findArm64BuildViolations - code that makes the build unreachable is reported", () => {
  for (const [name, lines] of UNREACHABLE_LINES) {
    const violations = violationsOf(afterStrictMode(real, BUILD_STEP, lines));
    assertReports(violations, UNREAD_MESSAGE, NOT_BUILT_MESSAGE);
    assert(violations.length > 0, name);
  }
});

Deno.test("findArm64BuildViolations - an early exit between the probes and the comparisons is reported", () => {
  const lines = real.split("\n");
  const comparison = comparisonIndex(lines, "node");
  lines.splice(comparison, 0, "          exit 0");
  const violations = violationsOf(lines.join("\n"));
  assertReports(violations, UNREAD_MESSAGE, NODE_MESSAGE, NPM_MESSAGE);
});

Deno.test("findArm64BuildViolations - the whole verification wrapped in a condition is reported", () => {
  for (const condition of ["false", '[[ -z "${IMAGE}" ]]', "true"]) {
    const wrapped = atEndOfStep(
      afterStrictMode(real, VERIFY_STEP, [`if ${condition}; then`]),
      VERIFY_STEP,
      ["fi"],
    );
    assertReports(
      violationsOf(wrapped),
      UNREAD_MESSAGE,
      NODE_MESSAGE,
      NPM_MESSAGE,
    );
  }
});

Deno.test("findArm64BuildViolations - a reported version assigned from the pin beside an unused probe is reported", () => {
  const probe = (line: string) =>
    line.includes("node_reported=$(docker run --rm --entrypoint node");
  const lines = real.split("\n");
  const index = lines.findIndex(probe);
  assert(index !== -1, "node probe not found");
  lines.splice(index + 1, 0, '          node_reported="v${node_pin}"');
  const violations = violationsOf(lines.join("\n"));
  assertReports(violations, UNREAD_MESSAGE, NODE_MESSAGE);
});

Deno.test("findArm64BuildViolations - a comparison before its pin and probe are assigned is reported", () => {
  const lines = real.split("\n");
  const comparison = comparisonIndex(lines, "node");
  const end = indexFrom(lines, comparison, "fi");
  const block = lines.splice(comparison, end - comparison + 1);
  const strict = indexFrom(
    lines,
    stepIndex(lines, VERIFY_STEP),
    "set -euo pipefail",
  );
  lines.splice(strict + 1, 0, ...block);
  const violations = violationsOf(lines.join("\n"));
  assertReports(violations, "compares before", NODE_MESSAGE);
});

Deno.test("findArm64BuildViolations - a verify step that does not open with strict mode is reported", () => {
  const lines = real.split("\n");
  const [start] = stepRange(lines, VERIFY_STEP);
  const strict = indexFrom(lines, start, "set -euo pipefail");
  lines.splice(strict, 1);
  assertReports(
    violationsOf(lines.join("\n")),
    "does not open with set -euo pipefail",
    NODE_MESSAGE,
  );
});

Deno.test("findArm64BuildViolations - an echo that redirects into a file or substitutes a command is reported", () => {
  for (
    const line of [
      'echo "x" > /tmp/skip',
      'echo "$(exit 0)"',
      'echo "`true`"',
      'echo "x" >> "$GITHUB_OUTPUT"',
    ]
  ) {
    const violations = violationsOf(
      afterStrictMode(real, VERIFY_STEP, [line]),
    );
    assertReports(violations, UNREAD_MESSAGE, NODE_MESSAGE);
  }
});

Deno.test("findArm64BuildViolations - a verify step whose quoting cannot be read is reported", () => {
  const violations = violationsOf(
    afterStrictMode(real, VERIFY_STEP, ['echo "unclosed']),
  );
  assertReports(violations, UNREAD_MESSAGE, NODE_MESSAGE);
});

Deno.test("findArm64BuildViolations - a step-level if: false or skip condition on a build or verify step is reported", () => {
  for (const gate of ["false", "env.IMAGE_CHANGED != 'true'"]) {
    assertReports(
      violationsOf(regateStep(real, BUILD_STEP, gate)),
      `step "${BUILD_STEP}"'s if:`,
      NOT_BUILT_MESSAGE,
    );
    assertReports(
      violationsOf(regateStep(real, VERIFY_STEP, gate)),
      `step "${VERIFY_STEP}"'s if:`,
      NODE_MESSAGE,
      NPM_MESSAGE,
    );
  }
});

Deno.test("findArm64BuildViolations - a wrapped ${{ }} step gate is not the exact image gate and is reported", () => {
  assertReports(
    violationsOf(
      regateStep(real, BUILD_STEP, "${{ env.IMAGE_CHANGED == 'true' }}"),
    ),
    "must be absent or exactly",
    NOT_BUILT_MESSAGE,
  );
});

Deno.test("findArm64BuildViolations - an if:, continue-on-error or container: on the arm64 job is reported", () => {
  assertReports(
    violationsOf(insertInJob(real, ARM64_JOB, ["    if: false"])),
    "must not have an if:",
  );
  assertReports(
    violationsOf(
      insertInJob(real, ARM64_JOB, ["    continue-on-error: true"]),
    ),
    "must not set continue-on-error",
  );
  assertReports(
    violationsOf(insertInJob(real, ARM64_JOB, ["    container: alpine:3"])),
    "must set no container",
  );
});

Deno.test("findArm64BuildViolations - continue-on-error on an arm64 step is reported", () => {
  for (const name of [BUILD_STEP, VERIFY_STEP]) {
    assertReports(
      violationsOf(
        insertInStep(real, name, ["        continue-on-error: true"]),
      ),
      "must not set continue-on-error",
    );
  }
});

Deno.test("findArm64BuildViolations - an env: override on a build or verify step is reported", () => {
  for (const name of [BUILD_STEP, VERIFY_STEP]) {
    assertReports(
      violationsOf(
        insertInStep(real, name, [
          "        env:",
          '          IMAGE_CHANGED: "false"',
        ]),
      ),
      "must not set env:",
    );
  }
});

Deno.test("findArm64BuildViolations - a constant IMAGE_CHANGED on the arm64 job is reported", () => {
  const mutated = real.replace(
    'IMAGE_CHANGED: "${{ needs.changes.outputs.image }}"',
    'IMAGE_CHANGED: "false"',
  );
  assertReports(violationsOf(mutated), "must set env.IMAGE_CHANGED");
});

Deno.test("findArm64BuildViolations - an arm64 job that does not need changes is reported", () => {
  const mutated = editJob(
    real,
    ARM64_JOB,
    (lines) => lines.filter((line) => line !== "    needs: changes"),
  );
  assertReports(violationsOf(mutated), "must need changes");
});

Deno.test("findArm64BuildViolations - an arm64 step writing GITHUB_ENV is reported", () => {
  const mutated = mutateFirstLine(
    real,
    (line) => line.includes("the arm64 build is skipped (Issue #6016)"),
    (line) => `${line}\n          echo IMAGE_CHANGED=false >> "$GITHUB_ENV"`,
  );
  assertReports(violationsOf(mutated), "may write GITHUB_ENV or GITHUB_PATH");
});

Deno.test("findArm64BuildViolations - a BASH_ENV in the arm64 job env is reported", () => {
  const mutated = insertInJob(real, ARM64_JOB, []).replace(
    "      IMAGE: vibe-coder:ci-arm64",
    "      IMAGE: vibe-coder:ci-arm64\n      BASH_ENV: /tmp/skip.sh",
  );
  assertReports(violationsOf(mutated), "env must not set BASH_ENV");
});

Deno.test("findArm64BuildViolations - a shell that does not run the body is reported, an explicit bash is accepted", () => {
  const defaults = ["    defaults:", "      run:"];
  const badStep = insertInStep(real, VERIFY_STEP, ["        shell: cat {0}"]);
  assertReports(violationsOf(badStep), "shell", NODE_MESSAGE, NPM_MESSAGE);

  const badJob = insertInJob(real, ARM64_JOB, [
    ...defaults,
    "        shell: cat {0}",
  ]);
  assertReports(violationsOf(badJob), "shell");

  for (
    const shell of [
      "bash",
      "bash -e {0}",
      "bash --noprofile --norc -eo pipefail {0}",
    ]
  ) {
    assertEquals(
      findArm64BuildViolations(
        insertInStep(real, VERIFY_STEP, [`        shell: ${shell}`]),
      ),
      [],
      shell,
    );
    assertEquals(
      findArm64BuildViolations(
        insertInJob(real, ARM64_JOB, [...defaults, `        shell: ${shell}`]),
      ),
      [],
      shell,
    );
  }
});

/** The two production checkers of the container image gate. */
const CHECKERS = [
  {
    label: "checkContainerBuildRunsAwsEmulator",
    job: "container",
    step: AGENT_STEP,
    problems: (text: string) =>
      checkContainerBuildRunsAwsEmulator(parseYaml(text)),
  },
  {
    label: "findArm64BuildViolations",
    job: ARM64_JOB,
    step: VERIFY_STEP,
    problems: (text: string) => findArm64BuildViolations(text),
  },
];

/** A gate configuration, as the mutation each checker's own job and step receive. */
interface GateCase {
  name: string;
  accepted: boolean;
  apply: (text: string, job: string, step: string) => string;
}

const GATE_CASES: GateCase[] = [
  {
    name: "explicit bash on the step",
    accepted: true,
    apply: (text, _job, step) =>
      insertInStep(text, step, ["        shell: bash"]),
  },
  {
    name: "explicit bash as the job's default shell",
    accepted: true,
    apply: (text, job) =>
      insertInJob(text, job, [
        "    defaults:",
        "      run:",
        "        shell: bash",
      ]),
  },
  {
    name: "explicit bash as the workflow's default shell",
    accepted: true,
    apply: (text) =>
      text.replace(
        "\npermissions:\n",
        "\ndefaults:\n  run:\n    shell: bash\npermissions:\n",
      ),
  },
  {
    name: "a step shell that does not run the body",
    accepted: false,
    apply: (text, _job, step) =>
      insertInStep(text, step, ["        shell: cat {0}"]),
  },
  {
    name: "a step shell that only syntax-checks the body",
    accepted: false,
    apply: (text, _job, step) =>
      insertInStep(text, step, ["        shell: bash -n {0}"]),
  },
  {
    name: "a job default shell that does not run the body",
    accepted: false,
    apply: (text, job) =>
      insertInJob(text, job, [
        "    defaults:",
        "      run:",
        "        shell: bash -n {0}",
      ]),
  },
  {
    name: "a workflow default shell that does not run the body",
    accepted: false,
    apply: (text) =>
      text.replace(
        "\npermissions:\n",
        "\ndefaults:\n  run:\n    shell: cat {0}\npermissions:\n",
      ),
  },
  {
    name: "an if: on the job",
    accepted: false,
    apply: (text, job) => insertInJob(text, job, ["    if: false"]),
  },
  {
    name: "continue-on-error on the job",
    accepted: false,
    apply: (text, job) =>
      insertInJob(text, job, ["    continue-on-error: true"]),
  },
  {
    name: "continue-on-error on the step",
    accepted: false,
    apply: (text, _job, step) =>
      insertInStep(text, step, ["        continue-on-error: true"]),
  },
  {
    name: "an image gate on the step other than the exact one",
    accepted: false,
    apply: (text, _job, step) => regateStep(text, step, "false"),
  },
  {
    name: "an env: on the step",
    accepted: false,
    apply: (text, _job, step) =>
      insertInStep(text, step, ["        env:", "          IMAGE: other"]),
  },
  {
    name: "a container: on the job",
    accepted: false,
    apply: (text, job) => insertInJob(text, job, ["    container: alpine:3"]),
  },
  {
    name: "a BASH_ENV in the job env",
    accepted: false,
    apply: (text, job) =>
      editJob(
        text,
        job,
        (lines) =>
          lines.flatMap((line) =>
            line.startsWith("      IMAGE: ")
              ? [line, "      BASH_ENV: /tmp/skip.sh"]
              : [line]
          ),
      ),
  },
  {
    name: "a constant IMAGE_CHANGED",
    accepted: false,
    apply: (text, job) =>
      editJob(
        text,
        job,
        (lines) =>
          lines.map((line) =>
            line.startsWith("      IMAGE_CHANGED:")
              ? '      IMAGE_CHANGED: "false"'
              : line
          ),
      ),
  },
  {
    name: "no needs: changes",
    accepted: false,
    apply: (text, job) =>
      editJob(
        text,
        job,
        (lines) => lines.filter((line) => line !== "    needs: changes"),
      ),
  },
  {
    name: "a step that writes GITHUB_ENV",
    accepted: false,
    apply: (text, job) =>
      editJob(
        text,
        job,
        (lines) => {
          const at = lines.indexOf("          set -euo pipefail");
          assert(at !== -1, "no strict-mode line in the job");
          return [
            ...lines.slice(0, at + 1),
            '          echo "IMAGE_CHANGED=false" >> "$GITHUB_ENV"',
            ...lines.slice(at + 1),
          ];
        },
      ),
  },
  {
    name: "an if: on the changes job",
    accepted: false,
    apply: (text) => insertInJob(text, "changes", ["    if: false"]),
  },
  {
    name: "a workflow env",
    accepted: false,
    apply: (text) =>
      text.replace(
        "\npermissions:\n",
        "\nenv:\n  BASH_ENV: /tmp/skip.sh\npermissions:\n",
      ),
  },
];

Deno.test("the arm64 and container checkers agree on every shared image-gate configuration", () => {
  for (const checker of CHECKERS) {
    assertEquals(
      checker.problems(real),
      [],
      `${checker.label} refuses the committed workflow`,
    );
  }
  for (const gateCase of GATE_CASES) {
    for (const checker of CHECKERS) {
      const mutated = gateCase.apply(real, checker.job, checker.step);
      assert(
        mutated !== real,
        `${gateCase.name}: the mutation changed nothing for ${checker.label}`,
      );
      const problems = checker.problems(mutated);
      assertEquals(
        problems.length === 0,
        gateCase.accepted,
        `${checker.label} on "${gateCase.name}": ${problems.join(" | ")}`,
      );
    }
  }
});

const GEMINI_STEP =
  "Smoke-test the Gemini CLI provider on the arm64 Node runtime";
const GEMINI_MESSAGE =
  "the Gemini CLI provider's --version does not contain the gemini pin";
const GEMINI_PROBE_PREFIX = "gemini_reported=$(docker run";

/** Whether a line is the arm64 job's Gemini CLI probe. */
const isGeminiProbe = (line: string) => line.includes(GEMINI_PROBE_PREFIX);

Deno.test("findArm64BuildViolations - the committed workflow smoke-tests the Gemini CLI provider", () => {
  assertStringIncludes(real, `      - name: ${GEMINI_STEP}`);
  assertEquals(findArm64BuildViolations(real), []);
});

Deno.test("findArm64BuildViolations - a Gemini CLI smoke step deleted is reported", () => {
  const lines = real.split("\n");
  const [start, end] = stepRange(lines, GEMINI_STEP);
  lines.splice(start, end - start);
  const violations = violationsOf(lines.join("\n"));
  assertEquals(violations.length, 1);
  assertReports(violations, GEMINI_MESSAGE);
});

Deno.test("findArm64BuildViolations - a Gemini CLI probe commented out is reported", () => {
  const commented = violationsOf(
    mutateFirstLine(
      real,
      isGeminiProbe,
      (line) => line.replace(/^(\s*)/, "$1# "),
    ),
  );
  assertReports(commented, GEMINI_MESSAGE, UNREAD_MESSAGE);
});

Deno.test("findArm64BuildViolations - a Gemini CLI probe that does not run the fragment is reported", () => {
  const unfragmented = violationsOf(
    mutateFirstLine(
      real,
      isGeminiProbe,
      (line) =>
        line.replace("bash /src/providers/gemini.sh > /dev/null && ", ""),
    ),
  );
  assertReports(unfragmented, GEMINI_MESSAGE, UNREAD_MESSAGE);
});

Deno.test("findArm64BuildViolations - a Gemini CLI comparison whose exit 1 became true is reported", () => {
  assertReports(
    violationsOf(replaceComparisonExit(real, "gemini")),
    GEMINI_MESSAGE,
    UNREAD_MESSAGE,
  );
});

Deno.test("findArm64BuildViolations - a Gemini CLI comparison deleted is reported", () => {
  const violations = violationsOf(removeComparisonBlock(real, "gemini"));
  assertEquals(violations.length, 1);
  assertReports(violations, GEMINI_MESSAGE);
});

Deno.test("findArm64BuildViolations - a Gemini CLI pin read from toolchains or an exact compare is reported", () => {
  const fromToolchains = mutateFirstLine(
    real,
    (line) => line.startsWith("          gemini_pin=$(jq"),
    (line) => line.replace(".providers[]", ".toolchains[]"),
  );
  assertReports(
    violationsOf(fromToolchains),
    GEMINI_MESSAGE,
    UNREAD_MESSAGE,
  );

  const exactCompare = mutateFirstLine(
    real,
    (line) => line.includes('if [[ "${gemini_reported}"'),
    () => '          if [[ "${gemini_reported}" != "${gemini_pin}" ]]; then',
  );
  assertReports(violationsOf(exactCompare), GEMINI_MESSAGE, UNREAD_MESSAGE);
});

Deno.test("findArm64BuildViolations - a Gemini CLI comparison before its probe is reported", () => {
  const lines = real.split("\n");
  const comparison = comparisonIndex(lines, "gemini");
  const end = indexFrom(lines, comparison, "fi");
  const block = lines.splice(comparison, end - comparison + 1);
  const probe = lines.findIndex(isGeminiProbe);
  assert(probe !== -1, "gemini probe not found");
  lines.splice(probe, 0, ...block);
  assertReports(
    violationsOf(lines.join("\n")),
    "compares before",
    GEMINI_MESSAGE,
  );
});

Deno.test("findArm64BuildViolations - an early exit 0 in the Gemini CLI step is reported", () => {
  assertReports(
    violationsOf(afterStrictMode(real, GEMINI_STEP, ["exit 0"])),
    UNREAD_MESSAGE,
    GEMINI_MESSAGE,
  );
});

Deno.test("findArm64BuildViolations - a Gemini CLI step gated if: false is reported", () => {
  assertReports(
    violationsOf(regateStep(real, GEMINI_STEP, "false")),
    `step "${GEMINI_STEP}"'s if:`,
    GEMINI_MESSAGE,
  );
});
