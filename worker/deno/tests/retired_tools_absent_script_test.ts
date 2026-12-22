/**
 * Tests for `.github/scripts/retired-tools-absent.sh` (Issue #6067).
 *
 * Each test runs the real script in its in-image mode against a temporary
 * root (`RETIRED_TOOLS_ROOT`), so the search is the one the image runs. The
 * host mode needs Docker and is not run here.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);

const SCRIPT = `${REPO_ROOT}/.github/scripts/retired-tools-absent.sh`;

/** Run the script with the given arguments and temporary root. */
async function runScript(args: string[], root: string) {
  const output = await new Deno.Command("bash", {
    args: [SCRIPT, ...args],
    env: { RETIRED_TOOLS_ROOT: root, PATH: Deno.env.get("PATH") ?? "" },
    stdin: "null",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** Create a file under the root, making its parent directories. */
async function touch(root: string, relative: string): Promise<void> {
  const path = `${root}/${relative}`;
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(path, "");
}

/** Run a case against a fresh temporary root, removed afterwards. */
async function withRoot(
  files: string[],
  body: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "retired_tools_absent_" });
  try {
    for (const file of files) await touch(root, file);
    await body(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("retired-tools-absent - an empty root reports floci absent (Issue #6067)", async () => {
  await withRoot([], async (root) => {
    const run = await runScript(["--in-image", "floci"], root);
    assertEquals(run.code, 0, run.stdout + run.stderr);
    assertStringIncludes(run.stdout, "retired tool floci is absent");
  });
});

Deno.test("retired-tools-absent - a floci directory under /usr/local/lib fails (Issue #6067)", async () => {
  await withRoot(["usr/local/lib/floci/application"], async (root) => {
    const run = await runScript(["--in-image", "floci"], root);
    assertEquals(run.code, 1, run.stdout + run.stderr);
    assertStringIncludes(run.stderr, "FAILED: retired tool floci is present");
    assertStringIncludes(run.stderr, `${root}/usr/local/lib/floci`);
  });
});

Deno.test("retired-tools-absent - a case-variant binary fails (Issue #6067)", async () => {
  await withRoot(["usr/local/bin/FLOCI"], async (root) => {
    const run = await runScript(["--in-image", "floci"], root);
    assertEquals(run.code, 1, run.stdout + run.stderr);
    assertStringIncludes(run.stderr, "FAILED: retired tool floci is present");
  });
});

Deno.test("retired-tools-absent - a floci-prefixed file under /tmp fails (Issue #6067)", async () => {
  await withRoot(["tmp/floci-application"], async (root) => {
    const run = await runScript(["--in-image", "floci"], root);
    assertEquals(run.code, 1, run.stdout + run.stderr);
    assertStringIncludes(run.stderr, `${root}/tmp/floci-application`);
  });
});

Deno.test("retired-tools-absent - a look-alike flocinator does not match floci (Issue #6067)", async () => {
  await withRoot(["usr/local/bin/flocinator"], async (root) => {
    const run = await runScript(["--in-image", "floci"], root);
    assertEquals(run.code, 0, run.stdout + run.stderr);
    assertStringIncludes(run.stdout, "retired tool floci is absent");
  });
});

Deno.test("retired-tools-absent - an invalid name is refused before any search (Issue #6067)", async () => {
  await withRoot(["usr/local/bin/flocinator"], async (root) => {
    for (const name of ["../x", "*"]) {
      const refused = await runScript(["--in-image", name], root);
      assertEquals(refused.code, 2, `${name}: ${refused.stderr}`);
      assertStringIncludes(
        refused.stderr,
        `refused: retired tool name '${name}' must match`,
      );
    }
    const control = await runScript(["--in-image", "floci"], root);
    assertEquals(control.code, 0, control.stdout + control.stderr);
  });
});

Deno.test("retired-tools-absent - a search root that does not exist is never reported absent (Issue #6067)", async () => {
  await withRoot([], async (root) => {
    const run = await runScript(["--in-image", "floci"], `${root}/not-there`);
    assertEquals(run.code, 1, run.stdout + run.stderr);
    assertStringIncludes(run.stderr, "did not complete");
    assertEquals(run.stdout.includes("is absent"), false, run.stdout);
  });
});

Deno.test("retired-tools-absent - host mode with no arguments is refused (Issue #6067)", async () => {
  await withRoot([], async (root) => {
    const run = await runScript([], root);
    assertEquals(run.code, 2, run.stdout + run.stderr);
    assertStringIncludes(run.stderr, "usage: retired-tools-absent.sh");
  });
});
