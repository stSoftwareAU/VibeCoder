/**
 * Tests for the container's Node.js 24 runtime pin (Issue #6016): the
 * manifest, the Containerfile and `.node-version` must agree on one release at
 * or above the 24.24.0 security floor, and the pinned checksums must be the
 * release's PGP-signed SHASUMS256 values.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  findContainerfileViolations,
  parseContainerManifest,
} from "../lib/container_manifest.ts";
import {
  clearsMinimumAge,
  DEFAULT_TOOL_QUARANTINE_HOURS,
} from "../lib/tool_release_age.ts";

const REPO_ROOT = new URL("../../../", import.meta.url);

// Digests are from each release's PGP-signed SHASUMS256 block (signer key
// 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356, Antoine du Hamel).
const SIGNED_NODE_RELEASES: Record<
  string,
  { publishedAt: string; amd64: string; arm64: string }
> = {
  "24.24.0": {
    publishedAt: "2026-12-09T08:56:39Z",
    amd64: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
    arm64: "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31",
  },
};

const SECURITY_FLOOR = "24.24.0";

function parseVersion(version: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`not an exact x.y.z version: "${version}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

function nodePinDisagreements(pins: {
  manifest: string;
  containerfileArg: string | undefined;
  nodeVersionFile: string;
}): string[] {
  const out: string[] = [];
  if (pins.containerfileArg !== pins.manifest) {
    out.push(
      `Containerfile ARG NODE_VERSION is ${
        pins.containerfileArg === undefined
          ? "missing"
          : `"${pins.containerfileArg}"`
      } but the manifest pins "${pins.manifest}"`,
    );
  }
  if (pins.nodeVersionFile !== pins.manifest) {
    out.push(
      `.node-version is "${pins.nodeVersionFile}" but the manifest pins "${pins.manifest}"`,
    );
  }
  return out;
}

async function readCommitted() {
  const manifestText = await Deno.readTextFile(
    new URL("container/tools.json", REPO_ROOT),
  );
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  const manifest = parseContainerManifest(manifestText);
  const node = manifest.toolchains.find((t) => t.id === "node");
  assert(node, "container/tools.json has no node toolchain");
  const arg = (name: string) =>
    new RegExp(`^ARG ${name}="([^"]*)"`, "m").exec(containerfile)?.[1];
  const nodeVersionFile = (
    await Deno.readTextFile(new URL(".node-version", REPO_ROOT))
  ).trim();
  return {
    manifest,
    containerfile,
    version: node.version,
    sha256: node.sha256 as Record<string, string>,
    containerfileArg: arg("NODE_VERSION"),
    containerfileAmd64: arg("NODE_SHA256_AMD64"),
    containerfileArm64: arg("NODE_SHA256_ARM64"),
    nodeVersionFile,
  };
}

Deno.test("Node pin - manifest, Containerfile and .node-version agree at or above the 24.24.0 security floor", async () => {
  const c = await readCommitted();
  assertEquals(
    nodePinDisagreements({
      manifest: c.version,
      containerfileArg: c.containerfileArg,
      nodeVersionFile: c.nodeVersionFile,
    }),
    [],
  );
  const [major] = parseVersion(c.version);
  assert(major === 24, `Node must stay on the 24 line (got ${c.version})`);
  assert(
    compareVersions(c.version, SECURITY_FLOOR) >= 0,
    `Node ${c.version} is below the ${SECURITY_FLOOR} security floor`,
  );
});

Deno.test("Node pin - checksums are the release's signed SHASUMS256 values", async () => {
  const c = await readCommitted();
  const signed = SIGNED_NODE_RELEASES[c.version];
  assert(
    signed,
    `Node ${c.version} has no recorded signed SHASUMS256 entry`,
  );
  assertEquals(c.sha256["amd64"], signed.amd64);
  assertEquals(c.sha256["arm64"], signed.arm64);
  assertEquals(c.containerfileAmd64, signed.amd64);
  assertEquals(c.containerfileArm64, signed.arm64);
});

Deno.test("nodePinDisagreements - reports a .node-version that lags the image", () => {
  const lag = nodePinDisagreements({
    manifest: "24.24.0",
    containerfileArg: "24.24.0",
    nodeVersionFile: "24.22.1",
  });
  assertEquals(lag.length, 1);
  assertStringIncludes(lag[0]!, ".node-version");
  assertStringIncludes(lag[0]!, "24.22.1");

  const missing = nodePinDisagreements({
    manifest: "24.24.0",
    containerfileArg: undefined,
    nodeVersionFile: "24.24.0",
  });
  assertEquals(missing.length, 1);
  assertStringIncludes(missing[0]!, "Containerfile");

  assertEquals(
    nodePinDisagreements({
      manifest: "24.24.0",
      containerfileArg: "24.24.0",
      nodeVersionFile: "24.24.0",
    }),
    [],
  );
});

Deno.test("findContainerfileViolations - reports a Node version or checksum ARG that drifts from the manifest", async () => {
  const c = await readCommitted();
  assertEquals(
    findContainerfileViolations(c.containerfile, c.manifest)
      .filter((v) => v.includes("NODE_")),
    [],
  );

  const staleVersion = c.containerfile.replace(
    `ARG NODE_VERSION="${c.version}"`,
    `ARG NODE_VERSION="24.22.1"`,
  );
  assert(staleVersion !== c.containerfile, "NODE_VERSION ARG not replaced");
  assert(
    findContainerfileViolations(staleVersion, c.manifest)
      .some((v) => v.includes("NODE_VERSION")),
    "a drifted NODE_VERSION must be reported",
  );

  const badSha = c.containerfile.replace(
    `ARG NODE_SHA256_ARM64="${c.containerfileArm64}"`,
    `ARG NODE_SHA256_ARM64="${"0".repeat(64)}"`,
  );
  assert(badSha !== c.containerfile, "NODE_SHA256_ARM64 ARG not replaced");
  assert(
    findContainerfileViolations(badSha, c.manifest)
      .some((v) => v.includes("NODE_SHA256_ARM64")),
    "a drifted NODE_SHA256_ARM64 must be reported",
  );
});

Deno.test("Node pin - the adopted release cleared the 24-hour release-age window", async () => {
  // 24.24.0 was ten days old when adopted, so the advisory exemption
  // (SECURITY.md, Issue #5878) was not needed.
  const c = await readCommitted();
  const signed = SIGNED_NODE_RELEASES[c.version];
  assert(signed, `Node ${c.version} has no recorded release date`);
  const published = Date.parse(signed.publishedAt);
  assert(
    clearsMinimumAge(
      published,
      Date.parse("2026-12-19T00:00:00Z"),
      DEFAULT_TOOL_QUARANTINE_HOURS,
    ),
  );
  assertEquals(
    clearsMinimumAge(
      published,
      published + 23 * 3_600_000,
      DEFAULT_TOOL_QUARANTINE_HOURS,
    ),
    false,
  );
});
