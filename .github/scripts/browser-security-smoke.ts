/** Synthetic, offline browser/MCP acceptance probe for issue 6046. */
import { generateMcpConfig } from "../../worker/deno/setup/screenshot.ts";
import {
  PLAYWRIGHT_BROWSER_REVISION,
  PLAYWRIGHT_BROWSER_VERSION,
} from "../../worker/deno/setup/playwright_bundle.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function png(path: string) {
  const bytes = await Deno.readFile(path);
  check(
    bytes.length > 100 &&
      [...bytes.slice(0, 8)].join(",") === "137,80,78,71,13,10,26,10",
    `Invalid screenshot: ${path}`,
  );
}

async function mcp(
  cwd: string,
  cache: string,
  executable: string,
  url: string,
) {
  const cfg = JSON.parse(generateMcpConfig({
    scriptDir: cwd,
    browserEnvironment: {
      baked: true,
      browsersPath: cache,
      profileDir: `${cwd}/../profile`,
    },
  })).mcpServers.playwright;
  const shutdown = new AbortController();
  const child = new Deno.Command(cfg.command, {
    args: cfg.args,
    cwd,
    env: { ...cfg.env, CHROMIUM_PATH: executable },
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
    signal: AbortSignal.any([AbortSignal.timeout(120_000), shutdown.signal]),
  }).spawn();
  const writer = child.stdin.getWriter();
  const lines = child.stdout.pipeThrough(new TextDecoderStream());
  // Responses are read as they arrive; a bounded call rejects a dead server.
  let buffer = "";
  let nextId = 0;
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  const reader = (async () => {
    for await (const chunk of lines) {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const response = JSON.parse(line);
        pending.get(response.id)?.(response);
        pending.delete(response.id);
      }
    }
  })();
  async function call(method: string, params: unknown) {
    const id = ++nextId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, resolve);
      timer = setTimeout(
        () => reject(new Error(`MCP timeout: ${method}`)),
        30_000,
      );
    });
    try {
      await writer.write(
        new TextEncoder().encode(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        ),
      );
      const response = await result;
      check(
        !response.error,
        `MCP ${method}: ${JSON.stringify(response.error)}`,
      );
      return response.result as {
        isError?: boolean;
        content?: { text?: string }[];
        serverInfo?: { name: string; version: string };
      };
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  try {
    const initialized = await call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "browser-security-probe", version: "1" },
    });
    check(
      initialized.serverInfo?.name === "Playwright" &&
        initialized.serverInfo.version === "1.67.0-alpha-2026-12-17",
      `Unexpected MCP server: ${JSON.stringify(initialized.serverInfo)}`,
    );
    console.log(`MCP server: ${JSON.stringify(initialized.serverInfo)}`);
    await writer.write(
      new TextEncoder().encode(
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      ),
    );
    const nav = await call("tools/call", {
      name: "browser_navigate",
      arguments: { url },
    });
    check(!nav.isError, `MCP navigation: ${JSON.stringify(nav)}`);
    // Navigation returns a snapshot file link; request the inline snapshot.
    const snapshot = await call("tools/call", {
      name: "browser_snapshot",
      arguments: {},
    });
    check(!snapshot.isError, `MCP snapshot: ${JSON.stringify(snapshot)}`);
    check(
      snapshot.content?.some((item) =>
        item.text?.includes('heading "Patched browser probe"')
      ),
      `MCP did not render the synthetic heading: ${JSON.stringify(snapshot)}`,
    );
    const shot = await call("tools/call", {
      name: "browser_take_screenshot",
      arguments: { filename: "docs/evidence/browser.png" },
    });
    check(!shot.isError, `MCP screenshot: ${JSON.stringify(shot)}`);
    await png(`${cwd}/docs/evidence/browser.png`);
    console.log(
      `MCP navigation + PNG: ${executable || "stable installer default"}`,
    );
  } finally {
    await writer.close();
    // Stop MCP explicitly; stdin EOF alone leaves it alive under Deno.
    shutdown.abort();
    const status = await child.status;
    await reader;
    check(status.success, `MCP exited ${status.code}`);
  }
}

/** A Docker networking regression must fail the live probe itself. */
export function assertBrowserSmokeNetwork(
  interfaces: { address: string }[],
): void {
  check(
    interfaces.length > 0 &&
      interfaces.every(({ address }) =>
        address.startsWith("127.") || address === "::1"
      ),
    "Browser smoke requires loopback-only networking",
  );
}

if (import.meta.main) {
  const { chromium } = await import("@vibe/patched-browser");
  assertBrowserSmokeNetwork(Deno.networkInterfaces());
  const root = await Deno.makeTempDir({ prefix: "browser-6046-" });
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0 },
    () =>
      new Response(
        "<!doctype html><title>Security probe</title><h1>Patched browser probe</h1>",
        { headers: { "content-type": "text/html" } },
      ),
  );
  try {
    const url = `http://127.0.0.1:${server.addr.port}/`;
    const cache = Deno.env.get("PLAYWRIGHT_BROWSERS_PATH");
    const explicit = Deno.env.get("CHROMIUM_PATH");
    check(cache && explicit, "Image must declare both browser paths");
    check(
      chromium.executablePath().includes(
        `chromium-${PLAYWRIGHT_BROWSER_REVISION}/`,
      ),
      "Incorrect default Chromium revision",
    );
    for (const executablePath of [explicit, undefined]) {
      const browser = await chromium.launch({
        executablePath,
        args: ["--no-sandbox"],
      });
      try {
        check(
          browser.version() === PLAYWRIGHT_BROWSER_VERSION,
          `Unexpected browser ${browser.version()}`,
        );
        const page = await browser.newPage();
        check((await page.goto(url))?.ok(), "Synthetic navigation failed");
        check(
          await page.locator("h1").textContent() === "Patched browser probe",
          "Unexpected rendered heading",
        );
        await page.screenshot({ path: `${root}/direct.png` });
        await png(`${root}/direct.png`);
        console.log(
          JSON.stringify({
            arch: Deno.build.arch,
            version: browser.version(),
            revision: PLAYWRIGHT_BROWSER_REVISION,
            executable: executablePath ?? "default headless shell",
          }),
        );
      } finally {
        await browser.close();
      }
    }
    // Old cache revisions and a PATH browser must not win default resolution.
    const stale = `${root}/browsers`;
    await Deno.mkdir(`${stale}/chromium-1259`, { recursive: true });
    await Deno.writeTextFile(
      `${stale}/chromium-1259/chrome`,
      "unusable old browser",
    );
    await Deno.symlink(
      `${cache}/chromium-${PLAYWRIGHT_BROWSER_REVISION}`,
      `${stale}/chromium-${PLAYWRIGHT_BROWSER_REVISION}`,
    );
    const poison = `${root}/poison`;
    await Deno.mkdir(poison);
    await Deno.writeTextFile(
      `${poison}/chromium`,
      "#!/bin/sh\nprintf 'Chromium 149.0.7827.0\\n'\nexit 0\n",
      { mode: 0o755 },
    );
    const path = Deno.env.get("PATH");
    check(path, "Image PATH is missing");
    Deno.env.set("PATH", `${poison}:${path}`);
    const refusedConfig =
      JSON.parse(generateMcpConfig({ scriptDir: root })).mcpServers.playwright;
    const refused = await new Deno.Command(refusedConfig.command, {
      args: refusedConfig.args,
      env: { ...refusedConfig.env, CHROMIUM_PATH: `${poison}/chromium` },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(20_000),
    }).output();
    const refusal = new TextDecoder().decode(refused.stderr);
    check(
      refused.code === 1 &&
        refusal.includes("unverified Chromium version"),
      `The real launcher must refuse an old explicit browser (exit ${refused.code}): ${refusal}`,
    );
    console.log("Old CHROMIUM_PATH refused by the runtime version guard");
    for (const executable of [explicit, ""]) {
      const cwd = await Deno.makeTempDir({ dir: root, prefix: "mcp-" });
      await Deno.mkdir(`${cwd}/docs/evidence`, { recursive: true });
      await mcp(cwd, stale, executable, url);
    }
    console.log(
      `Browser security smoke passed: ${PLAYWRIGHT_BROWSER_VERSION}, revision ${PLAYWRIGHT_BROWSER_REVISION}`,
    );
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
}
