/**
 * The container runs the worker from a staged copy of `worker/deno` alone
 * (Issue #515), so nothing it loads or reads may assume the rest of the
 * checkout sits beside it. A static import of `container/tools.json` stops
 * every command there, the container reaper included (Issues #2081, #6017).
 */

import { assertEquals } from "@std/assert";
import containerTools from "../../../container/tools.json" with {
  type: "json",
};
import { CONTAINER_IMAGE_STAMP_ENV } from "../lib/container_stamp.ts";
import { runningImageShellcheckPin } from "../lib/pre_push_gate.ts";
import {
  CONTAINER_DENO_VERSION,
  CONTAINER_RUST_VERSION,
  GITLEAKS_PIN,
  MARKDOWNLINT_CLI2_VERSION,
  NPM_PIN,
  SHELLCHECK_PIN,
} from "../lib/workflow_tool_pins.ts";

const WORKER_DIR = new URL("../", import.meta.url);

Deno.test("staged worker - mod.ts loads no module from outside worker/deno (Issue #6017)", async () => {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", "--frozen", "--lock=deno.lock", "mod.ts"],
    cwd: WORKER_DIR,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  const graph = JSON.parse(new TextDecoder().decode(stdout)) as {
    modules: { specifier: string }[];
  };
  const local = graph.modules.map((m) => m.specifier)
    .filter((s) => s.startsWith("file:"));
  assertEquals(local.length > 100, true, "the module graph was not read");
  assertEquals(local.filter((s) => !s.startsWith(WORKER_DIR.href)), []);
});

Deno.test("staged worker - the image's ShellCheck pin is read from VIBE_BASE_DIR (Issue #6017)", async () => {
  const base = await Deno.makeTempDir({ prefix: "vibe_staged_6017_" });
  try {
    await Deno.mkdir(`${base}/container`);
    await Deno.writeTextFile(
      `${base}/container/tools.json`,
      JSON.stringify({ toolchains: [{ id: "shellcheck", version: "0.0.1" }] }),
    );
    const env: Record<string, string> = {
      VIBE_BASE_DIR: base,
      [CONTAINER_IMAGE_STAMP_ENV]: "test",
    };
    assertEquals(await runningImageShellcheckPin((k) => env[k]), "0.0.1");
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("workflow tool pins - every pin equals container/tools.json (Issue #6017)", () => {
  const tool = (id: string) =>
    containerTools.toolchains.find((t) => t.id === id)!;
  const pin = (id: string) => ({
    version: tool(id).version,
    sha256: { amd64: tool(id).sha256!.amd64 },
  });
  assertEquals(SHELLCHECK_PIN, pin("shellcheck"));
  assertEquals(GITLEAKS_PIN, pin("gitleaks"));
  assertEquals(MARKDOWNLINT_CLI2_VERSION, tool("markdownlint-cli2").version);
  assertEquals(CONTAINER_RUST_VERSION, tool("rust").version);
  assertEquals(NPM_PIN, {
    version: tool("npm").version,
    sha256: { noarch: tool("npm").sha256!.noarch },
  });
  assertEquals(
    `bin-${CONTAINER_DENO_VERSION}`,
    containerTools.images.find((i) => i.provides.includes("deno"))!.tag,
  );
});
