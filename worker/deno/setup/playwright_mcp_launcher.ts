/** Verify the browser before giving MCP any navigation input (issue 6046). */
import { installConsoleRedaction } from "../lib/console_redaction.ts";
import { PLAYWRIGHT_BROWSER_VERSION } from "./playwright_bundle.ts";

/** Preserve the permission flags and force the independently verified executable. */
export function verifiedMcpArgs(
  args: readonly string[],
  executable: string,
  versionOutput: string,
): string[] {
  if (!executable.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(executable)) {
    throw new Error("MCP requires an absolute executable path");
  }
  if (
    args.some((arg) =>
      arg === "--executable-path" || arg.startsWith("--executable-path=")
    )
  ) {
    throw new Error("MCP executable override must pass browser verification");
  }
  const version =
    /^(?:Chromium|Google Chrome(?: for Testing)?|Chrome Headless Shell|HeadlessChrome) (\d+\.\d+\.\d+\.\d+)(?:\s|$)/
      .exec(versionOutput.trim())?.[1];
  if (version !== PLAYWRIGHT_BROWSER_VERSION) {
    throw new Error(
      `MCP refused unverified Chromium version; expected ${PLAYWRIGHT_BROWSER_VERSION}`,
    );
  }
  return [...args, "--executable-path", executable];
}

if (import.meta.main) {
  installConsoleRedaction();
  try {
    const { chromium } = await import("@vibe/patched-browser");
    const executable = Deno.env.get("CHROMIUM_PATH") ||
      chromium.executablePath();
    const probe = await new Deno.Command(executable, {
      args: ["--version"],
      signal: AbortSignal.timeout(10_000),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!probe.success) throw new Error("Chromium version probe failed");
    const args = verifiedMcpArgs(
      Deno.args,
      executable,
      new TextDecoder().decode(probe.stdout),
    );
    console.error(
      `Verified Chromium ${PLAYWRIGHT_BROWSER_VERSION}: ${executable}`,
    );
    const child = new Deno.Command(Deno.execPath(), {
      args,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();
    const signals: Deno.Signal[] = Deno.build.os === "windows"
      ? ["SIGINT"]
      : ["SIGINT", "SIGTERM"];
    const stop = () => child.kill("SIGTERM");
    for (const signal of signals) Deno.addSignalListener(signal, stop);
    let code: number;
    try {
      code = (await child.status).code;
    } finally {
      for (const signal of signals) Deno.removeSignalListener(signal, stop);
    }
    Deno.exit(code);
  } catch (error) {
    console.error(
      `MCP_BROWSER_REFUSED: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    Deno.exit(1);
  }
}
