import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  generateMcpConfig,
  playwrightQuarantinedPackages,
} from "../setup/screenshot.ts";
import {
  findBrowserInstallViolations,
  parseContainerManifest,
} from "../lib/container_manifest.ts";
import { assertBrowserSmokeNetwork } from "../../../.github/scripts/browser-security-smoke.ts";
import { browserProbeExists } from "../setup/playwright_fs_compat.ts";
import { verifiedMcpArgs } from "../setup/playwright_mcp_launcher.ts";
import { classifyIssueRouting } from "../lib/issue_routing_classifier.ts";
import {
  PLAYWRIGHT_BROWSER_REVISION,
  PLAYWRIGHT_BROWSER_VERSION,
} from "../setup/playwright_bundle.ts";
import { ROUTE_ISSUE_VIBECODER_REPO } from "../commands/route_issue.ts";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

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

Deno.test("security bundle rejects the original vulnerable browser selection", () => {
  assertEquals(playwrightQuarantinedPackages(), [
    { name: "@playwright/mcp", version: "0.0.88" },
    { name: "playwright", version: "1.66.1" },
  ]);
});

Deno.test("MCP refuses unsafe and unverified binaries with an accepted control", () => {
  const args = [
    "run",
    "--no-config",
    "--no-lock",
    "npm:@playwright/mcp@0.0.88",
    "--browser",
    "chromium",
  ];
  const path =
    "/opt/playwright-browsers/chromium-1260/chrome-linux-arm64/chrome";
  assertEquals(
    verifiedMcpArgs(args, path, "Google Chrome for Testing 161.0.8219.4"),
    [...args, "--executable-path", path],
  );
  for (
    const version of [
      "Chromium 149.0.7827.0",
      "Google Chrome for Testing 160.0.8195.19",
      "Google Chrome for Testing 162.0.0.1",
      "",
      "x".repeat(100_000),
      `Chromium ${"1".repeat(100_000)}!`,
    ]
  ) {
    assertThrows(
      () => verifiedMcpArgs(args, path, version),
      Error,
      "unverified Chromium version",
    );
  }
  for (
    const override of [["--executable-path", "/old/chrome"], [
      "--executable-path=/old/chrome",
    ]]
  ) {
    assertThrows(
      () =>
        verifiedMcpArgs(
          [...args, ...override],
          path,
          "Google Chrome for Testing 161.0.8219.4",
        ),
      Error,
      "executable override",
    );
  }
  assertThrows(
    () =>
      verifiedMcpArgs(
        args,
        "chromium",
        "Google Chrome for Testing 161.0.8219.4",
      ),
    Error,
    "absolute executable path",
  );
});

Deno.test("browser manifest refuses unsafe versions and incorrect revisions", async () => {
  const root = new URL("../../../", import.meta.url);
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("container/tools.json", root)),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", root),
  );
  const tool = raw.tools.find((entry: { name: string }) =>
    entry.name === "playwright-core"
  );
  tool.version = "1.66.1";
  tool.browserVersion = "161.0.8219.4";
  tool.browserRevision = "1260";
  tool.ffmpegRevision = "1013";
  const check = () =>
    findBrowserInstallViolations(
      containerfile,
      parseContainerManifest(JSON.stringify(raw)),
      "/opt/playwright-browsers",
    );
  assertEquals(check(), []);
  for (
    const [field, wrong] of [
      ["version", "1.61.0-alpha-1778188671000"],
      ["version", "1.67.0-alpha-2026-12-17"],
      ["browserVersion", "160.0.8195.19"],
      ["browserVersion", "162.0.0.1"],
      ["browserRevision", "1259"],
      ["ffmpegRevision", "1011"],
    ]
  ) {
    const before = tool[field!];
    tool[field!] = wrong;
    assert(
      check().some((problem) => problem.includes(field!)),
      `must refuse ${field}=${wrong}`,
    );
    tool[field!] = before;
  }
});

Deno.test("optional WSL probe keeps Deno denial without hiding other failures", () => {
  const marker = "/proc/sys/fs/binfmt_misc/WSLInterop";
  assertEquals(browserProbeExists(marker, () => true), true);
  assertEquals(browserProbeExists(marker, () => false), false);
  const denied = () => {
    throw new Deno.errors.NotCapable("special proc read denied");
  };
  assertEquals(browserProbeExists(marker, denied), false);
  assertThrows(
    () => browserProbeExists("/protected/file", denied),
    Deno.errors.NotCapable,
    "special proc read denied",
  );
  assertThrows(
    () =>
      browserProbeExists(marker, () => {
        throw new Error("disk failure");
      }),
    Error,
    "disk failure",
  );
});

Deno.test("browser smoke rejects network-enabled containers with a loopback control", () => {
  assertBrowserSmokeNetwork([{ address: "127.0.0.1" }, { address: "::1" }]);
  assertThrows(
    () =>
      assertBrowserSmokeNetwork([{ address: "127.0.0.1" }, {
        address: "172.17.0.2",
      }]),
    Error,
    "loopback-only networking",
  );
  assertThrows(
    () => assertBrowserSmokeNetwork([]),
    Error,
    "loopback-only networking",
  );
});

Deno.test("MCP verifier config argument reads the pinned worker import map", async () => {
  const server =
    JSON.parse(generateMcpConfig({ scriptDir: "/workspace" })).mcpServers
      .playwright;
  const configArg = server.args.find((arg: string) =>
    arg.startsWith("--config=")
  );
  assertEquals(typeof configArg, "string");
  const config = JSON.parse(
    await Deno.readTextFile(configArg.slice("--config=".length)),
  );
  assertEquals(
    config.imports["@vibe/patched-browser"],
    "npm:playwright-core@1.66.1",
  );
});

Deno.test("baked MCP launch refuses dependency downloads with a host control", () => {
  for (const baked of [true, false]) {
    const server = JSON.parse(generateMcpConfig({
      scriptDir: "/workspace",
      browserEnvironment: {
        baked,
        browsersPath: "/opt/playwright-browsers",
        profileDir: "/tmp/browser-offline-profile",
      },
    })).mcpServers.playwright;
    assertEquals(
      server.args.filter((arg: string) => arg === "--cached-only").length,
      baked ? 2 : 0,
      "The baked verifier and MCP child must both require cached dependencies",
    );
  }
});

Deno.test("fleet browser remediation drafts route to their owning repositories", async () => {
  // The advisory's minimum patched stable version; no module holds it.
  const CVE_2026_155242_FIXED_CHROME = "159.0.8154.112";
  const drafts = [
    { repo: "stSoftwareAU/GRQ-validation", file: "GRQ-validation.md" },
    {
      repo: "stSoftwareAU/GRQ-FX-validation",
      file: "GRQ-FX-validation.md",
    },
    { repo: "stSoftwareAU/NEAT-AI-Explore", file: "NEAT-AI-Explore.md" },
  ];
  const productRepos = [
    ...drafts.map((draft) => draft.repo),
    "stSoftwareAU/GRQ-AutoTrader",
  ];
  // The provenance record must link every routed draft.
  const routing = flat(
    section(
      await readRepoDoc("docs/security/chromium-6046-provenance.md"),
      "Routing the remediations",
    ),
  );
  for (const { repo, file } of drafts) {
    assertStringIncludes(routing, `(routing-6046/${file})`);
    const markdown = await readRepoDoc(
      `docs/security/routing-6046/${file}`,
    );
    // The runbook files each draft with its first line as the title and the
    // file from the third line onward as the body.
    const lines = markdown.split("\n");
    assert(lines[0]!.startsWith("# "), `${file} must start with a # title`);
    assertEquals(lines[1], "", `${file} must leave line 2 empty`);
    const title = lines[0]!.slice(2);
    const body = lines.slice(2).join("\n");
    const decision = classifyIssueRouting(
      { title, body },
      ROUTE_ISSUE_VIBECODER_REPO,
      { vibeCoderRepo: ROUTE_ISSUE_VIBECODER_REPO, productRepos },
    );
    assertEquals(
      [
        decision.owner_repository,
        decision.subject_repository,
        decision.issue_kind,
      ],
      [repo, repo, "implementation"],
      decision.reason,
    );
    assertStringIncludes(
      flat(section(markdown, "Exposure")),
      CVE_2026_155242_FIXED_CHROME,
    );
    assertStringIncludes(
      flat(section(markdown, "Required change")),
      `${PLAYWRIGHT_BROWSER_VERSION}, revision ${PLAYWRIGHT_BROWSER_REVISION}`,
    );
    assertStringIncludes(
      flat(section(markdown, "Acceptance")),
      "is numerically higher but lacks the fix",
    );
  }
});
