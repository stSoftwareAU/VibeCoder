import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import manifest from "../../../container/tools.json" with { type: "json" };
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

type Step = Record<string, unknown>;
function steps(): Step[] {
  const spec = WORKFLOW_SPECS.find((item) => item.id === "shellcheck")!;
  return (parse(spec.template) as { jobs: { shellcheck: { steps: Step[] } } })
    .jobs.shellcheck.steps;
}

function installationProblems(source: Step[]): string[] {
  const install = source.find((step) => step.name === "Install ShellCheck");
  if (!install) return ["missing verified ShellCheck installation"];
  const pin = manifest.toolchains.find((tool) => tool.id === "shellcheck")!;
  const env = install.env as Record<string, unknown> | undefined;
  const problems = [];
  if (env?.SHELLCHECK_VERSION !== pin.version) {
    problems.push("ShellCheck version differs from the container");
  }
  if (env?.SHELLCHECK_SHA256 !== pin.sha256.amd64) {
    problems.push("ShellCheck archive differs from the container");
  }
  if (
    Object.keys(install).some((key) => !["name", "env", "run"].includes(key))
  ) problems.push("ShellCheck installation must be unconditional");
  const lines = String(install.run).split("\n").map((line) => line.trim());
  if (
    !lines.includes(
      'echo "${SHELLCHECK_SHA256}  ${archive}" | sha256sum -c -',
    ) ||
    !lines.includes(
      '"$RUNNER_TEMP/bin/shellcheck" --version | grep -Fx "version: ${SHELLCHECK_VERSION}"',
    )
  ) {
    problems.push("ShellCheck download and effective version must be verified");
  }
  return problems;
}

Deno.test("generated ShellCheck parity rejects altered pins and skipped verification", () => {
  const correct = steps();
  assertEquals(installationProblems(correct), []);
  for (
    const [key, value, error] of [
      [
        "SHELLCHECK_VERSION",
        "0.0.0",
        "ShellCheck version differs from the container",
      ],
      [
        "SHELLCHECK_SHA256",
        "0".repeat(64),
        "ShellCheck archive differs from the container",
      ],
    ]
  ) {
    const altered = structuredClone(correct);
    const install = altered.find((step) => step.name === "Install ShellCheck")!;
    (install.env as Record<string, unknown>)[key!] = value;
    assertEquals(installationProblems(altered), [error]);
  }
  assertEquals(
    installationProblems(
      correct.filter((step) => step.name !== "Install ShellCheck"),
    ),
    ["missing verified ShellCheck installation"],
  );
  for (
    const extra of [{ if: false }, { "continue-on-error": true }, {
      shell: "sh",
    }]
  ) {
    const altered = structuredClone(correct);
    Object.assign(
      altered.find((step) => step.name === "Install ShellCheck")!,
      extra,
    );
    assertEquals(installationProblems(altered), [
      "ShellCheck installation must be unconditional",
    ]);
  }
  for (
    const old of ["sha256sum -c -", '"$RUNNER_TEMP/bin/shellcheck" --version']
  ) {
    const altered = structuredClone(correct);
    const install = altered.find((step) => step.name === "Install ShellCheck")!;
    install.run = String(install.run).replace(old, "echo unverified");
    assertEquals(installationProblems(altered), [
      "ShellCheck download and effective version must be verified",
    ]);
  }
});

Deno.test("generated ShellCheck installs the container version and same AMD64 archive", () => {
  const install = steps().find((step) => step.name === "Install ShellCheck");
  assert(install, "missing verified ShellCheck installation");
  const pin = manifest.toolchains.find((tool) => tool.id === "shellcheck")!;
  assertEquals(install.env, {
    SHELLCHECK_VERSION: pin.version,
    SHELLCHECK_SHA256: pin.sha256.amd64,
  });
  assertEquals(install.if, undefined);
  assertStringIncludes(
    String(install.run),
    'echo "${SHELLCHECK_SHA256}  ${archive}" | sha256sum -c -',
  );
});

Deno.test("generated ShellCheck scans supported names and executable shebangs, including spaces", async () => {
  const run = steps().find((step) => step.name === "Run ShellCheck")?.run;
  assertEquals(typeof run, "string");
  const dir = await Deno.makeTempDir({ prefix: "shellcheck-template-" });
  try {
    await Deno.mkdir(`${dir}/.git`);
    await Deno.writeTextFile(`${dir}/.git/ignored.sh`, "if then\n");
    await Deno.writeTextFile(`${dir}/ignored.go`, "if then\n");
    await Deno.writeTextFile(`${dir}/mvnw`, "#!/bin/sh\nif then\n");
    const check = () =>
      new Deno.Command("bash", {
        args: ["-euo", "pipefail", "-c", String(run)],
        cwd: dir,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
    assertEquals((await check()).code, 0);
    for (
      const name of [
        "with spaces.sh",
        "example.bash",
        "example.ksh",
        "example.zsh",
        ".bashrc",
        ".profile",
        "executable",
      ]
    ) {
      await Deno.writeTextFile(`${dir}/${name}`, "#!/bin/sh\nif then\n");
      if (name === "executable") await Deno.chmod(`${dir}/${name}`, 0o755);
      const result = await check();
      assertEquals(result.code, 1, name);
      assertStringIncludes(new TextDecoder().decode(result.stdout), "SC1073");
      await Deno.writeTextFile(`${dir}/${name}`, "#!/bin/sh\necho safe\n");
      assertEquals((await check()).code, 0, name);
      await Deno.remove(`${dir}/${name}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
