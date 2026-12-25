import { assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";

const SCRIPT = new URL("../../../container/verify-graft.sh", import.meta.url);

async function probe(options: {
  version?: string;
  buildExit?: number;
  queryExit?: number;
  missingSource?: boolean;
} = {}) {
  const dir = await Deno.makeTempDir({ prefix: "graft-smoke-" });
  try {
    await Deno.mkdir(`${dir}/scratch`);
    // The real CLI emits the source after build/ask; no remote service is used.
    await writeExecutableScript(
      `${dir}/graft`,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "--version" ]]; then
  echo "$PROBE_VERSION"
elif [[ " $* " == *" build "* ]]; then
  exit "$PROBE_BUILD_EXIT"
elif [[ " $* " == *" ask "* ]]; then
  if [[ "$PROBE_SOURCE" == yes ]]; then cat greeting.ts; else echo 'No matching source'; fi
  exit "$PROBE_QUERY_EXIT"
else
  echo 'Unexpected graft invocation' >&2
  exit 2
fi
`,
    );
    const result = await new Deno.Command("bash", {
      args: [SCRIPT.pathname, "0.31.0"],
      env: {
        PATH: `${dir}:${Deno.env.get("PATH")}`,
        TMPDIR: `${dir}/scratch`,
        PROBE_VERSION: options.version ?? "0.31.0",
        PROBE_BUILD_EXIT: String(options.buildExit ?? 0),
        PROBE_QUERY_EXIT: String(options.queryExit ?? 0),
        PROBE_SOURCE: options.missingSource ? "no" : "yes",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const remaining = [];
    for await (const entry of Deno.readDir(`${dir}/scratch`)) {
      remaining.push(entry.name);
    }
    assertEquals(
      remaining,
      [],
      "the graph probe must remove its temporary repository",
    );
    return {
      code: result.code,
      error: new TextDecoder().decode(result.stderr),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("Graft smoke accepts a pinned CLI that builds and retrieves the source", async () => {
  assertEquals(await probe(), { code: 0, error: "" });
});

Deno.test("Graft smoke refuses a different effective version", async () => {
  const result = await probe({ version: "0.25.0" });
  assertEquals(result.code, 1);
  assertStringIncludes(result.error, "graft reports 0.25.0, expected 0.31.0");
});

Deno.test("Graft smoke propagates graph build failure", async () => {
  assertEquals((await probe({ buildExit: 73 })).code, 73);
});

Deno.test("Graft smoke propagates query failure even when source was printed", async () => {
  assertEquals((await probe({ queryExit: 74 })).code, 74);
});

Deno.test("Graft smoke refuses a successful query without the requested source", async () => {
  const result = await probe({ missingSource: true });
  assertEquals(result.code, 1);
  assertStringIncludes(result.error, "Graft did not retrieve the probe source");
});
