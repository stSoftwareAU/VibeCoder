import { assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";

const ROOT = new URL("../../../", import.meta.url);

// npm accepts a local package with a bin entry without consulting a registry.
// Exercise its real global replacement and PATH resolution in a private prefix.
async function installFixture(options: {
  checksum?: string;
  reported?: string;
  missingPin?: boolean;
} = {}) {
  const dir = await Deno.makeTempDir({ prefix: "vibe-npm-" });
  try {
    await Deno.mkdir(`${dir}/package`);
    await Deno.mkdir(`${dir}/prefix/bin`, { recursive: true });
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/package/package.json`,
      JSON.stringify({
        name: "npm",
        version: "3.4.5",
        bin: { npm: "npm.js" },
      }),
    );
    await Deno.writeTextFile(
      `${dir}/package/npm.js`,
      `#!/usr/bin/env node\nconsole.log(${
        JSON.stringify(options.reported ?? "3.4.5")
      });\n`,
    );
    const tar = await new Deno.Command("tar", {
      args: ["-czf", `${dir}/npm.tgz`, "-C", dir, "package"],
      stdin: "null",
    }).output();
    assertEquals(tar.code, 0);
    const bytes = await Deno.readFile(`${dir}/npm.tgz`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
      .join("");
    await Deno.writeTextFile(
      `${dir}/tools.json`,
      JSON.stringify({
        toolchains: [{
          id: "npm",
          version: "3.4.5",
          sha256: options.missingPin ? {} : {
            noarch: options.checksum ?? sha256,
          },
        }],
      }),
    );
    // The external fetch returns our package; installation uses the real npm.
    await writeExecutableScript(
      `${dir}/bin/curl`,
      `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then cp '${dir}/npm.tgz' "$2"; exit; fi
  shift
done
exit 2
`,
    );
    const result = await new Deno.Command("bash", {
      args: [new URL("container/toolchains/npm.sh", ROOT).pathname],
      env: {
        PATH: `${dir}/prefix/bin:${dir}/bin:${Deno.env.get("PATH")}`,
        TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
        CURL_RETRY: "",
        npm_config_prefix: `${dir}/prefix`,
        npm_config_cache: `${dir}/cache`,
        npm_config_offline: "true",
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code: result.code,
      out: new TextDecoder().decode(result.stdout),
      err: new TextDecoder().decode(result.stderr),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("npm installer replaces the bundled npm and resolves the manifest version on PATH", async () => {
  const result = await installFixture();
  assertEquals(result.code, 0, result.err);
  assertStringIncludes(result.out, "[npm] Installed 3.4.5");
});

Deno.test("npm installer refuses changed bytes before installation", async () => {
  const result = await installFixture({ checksum: "0".repeat(64) });
  assertEquals(result.code, 1);
  assertStringIncludes(result.err, "did NOT match");
});

Deno.test("npm installer refuses a missing checksum", async () => {
  const result = await installFixture({ missingPin: true });
  assertEquals(result.code, 1);
  assertStringIncludes(result.err, "npm noarch checksum is missing");
});

Deno.test("npm installer refuses an effective version different from its manifest", async () => {
  const result = await installFixture({ reported: "3.4.4" });
  assertEquals(result.code, 1);
  assertStringIncludes(result.err, "npm on PATH reports 3.4.4, expected 3.4.5");
});
