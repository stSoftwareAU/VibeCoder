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
