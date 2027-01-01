/**
 * `vibecoder python-gate` starts `uv` through the process starter (Issue #6242).
 *
 * Runs the real `vibecoder` found on PATH with a stub `uv` put first.
 *
 * Uses Australian English throughout.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { delimiter, join } from "node:path";
import { writeExecutableScript } from "../lib/executable_script.ts";

Deno.test("python-gate - a uv failure's exit code is reported and uv gets only listed variables", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeExecutableScript(
      join(dir, "uv"),
      `#!/bin/sh
echo "args=$*"
echo "cache=\${UV_CACHE_DIR-unset} secret=\${SECRET_6242_API_KEY-unset}"
exit 7
`,
    );
    const output = await new Deno.Command("vibecoder", {
      args: ["python-gate"],
      cwd: dir,
      env: {
        PATH: `${dir}${delimiter}${Deno.env.get("PATH") ?? ""}`,
        UV_CACHE_DIR: "/cache-6242",
        SECRET_6242_API_KEY: "fake-value",
      },
    }).output();
    assertEquals(output.code, 1);
    assertEquals(
      new TextDecoder().decode(output.stdout),
      "args=lock --check\ncache=/cache-6242 secret=unset\n",
    );
    assertStringIncludes(
      new TextDecoder().decode(output.stderr),
      "python-gate: uv lock --check failed (exit status: 7)",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
