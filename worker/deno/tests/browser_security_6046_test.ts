import { assertEquals } from "@std/assert";
import { generateMcpConfig } from "../setup/screenshot.ts";

Deno.test("MCP security launch routes through the patched browser verifier", () => {
  const server = JSON.parse(generateMcpConfig({
    scriptDir: "/workspace",
    browserEnvironment: {
      baked: true,
      browsersPath: "/opt/playwright-browsers",
      profileDir: "/tmp/browser-security-profile",
    },
  })).mcpServers.playwright;
  const verifier = server.args.findIndex((arg: string) =>
    arg.endsWith("/playwright_mcp_launcher.ts")
  );
  assertEquals(
    verifier > 0,
    true,
    "MCP must verify its selected browser before launch",
  );
  assertEquals(server.args[verifier + 1], "run");
});
