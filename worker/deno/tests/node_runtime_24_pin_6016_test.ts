/**
 * Tests for the container's Node.js 24 runtime pin (Issue #6016): the
 * manifest, the Containerfile and `.node-version` must agree on one release at
 * or above the 24.24.0 security floor, and the pinned checksums must be the
 * release's PGP-signed SHASUMS256 values.
 */

import { assert, assertEquals } from "@std/assert";
import {
  findContainerfileViolations,
  parseContainerManifest,
} from "../lib/container_manifest.ts";
import { compareSemver, parseSemver } from "../lib/osv_advisory_scan.ts";
import { findNodeVersionDrift } from "../lib/supply_chain_gate.ts";
import {
  CONTAINER_IMAGE_INPUTS,
  resolveContainerImageReference,
} from "../lib/container_image_hash.ts";
import {
  clearsMinimumAge,
  DEFAULT_TOOL_QUARANTINE_HOURS,
} from "../lib/tool_release_age.ts";

const REPO_ROOT = new URL("../../../", import.meta.url);

// Digests were copied from the release's PGP-signed SHASUMS256 block (signer
// key 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356, Antoine du Hamel) and verified
// with gpg when the pin was raised. The test checks the committed pins against
// that record, not the signature itself.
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
  const nodeVersionFile = (
    await Deno.readTextFile(new URL(".node-version", REPO_ROOT))
  ).trim();
  return {
    manifestText,
    manifest,
    containerfile,
    version: node.version,
    sha256: node.sha256 as Record<string, string>,
    containerfileArg: /^ARG NODE_VERSION="([^"]*)"$/m.exec(containerfile)?.[1],
    containerfileAmd64: /^ARG NODE_SHA256_AMD64="([^"]*)"$/m.exec(containerfile)
      ?.[1],
    containerfileArm64: /^ARG NODE_SHA256_ARM64="([^"]*)"$/m.exec(containerfile)
      ?.[1],
    nodeVersionFile,
  };
}

Deno.test("Node pin - the image, manifest and .node-version are at or above the 24.24.0 security floor", async () => {
  // Agreement between the three is checked by workflow_hardening_test.ts
  // (Issue #4403) and findContainerfileViolations; this checks only the floor.
  const c = await readCommitted();
  const floor = parseSemver(SECURITY_FLOOR);
  assert(floor, `security floor "${SECURITY_FLOOR}" must parse`);
  const sources: Record<string, string | undefined> = {
    "container/tools.json node version": c.version,
    "Containerfile ARG NODE_VERSION": c.containerfileArg,
    ".node-version": c.nodeVersionFile,
  };
  for (const [source, value] of Object.entries(sources)) {
    const parsed = parseSemver(value ?? "");
    assert(parsed, `${source} "${value}" must be an exact x.y.z version`);
    assert(
      parsed.major === 24,
      `${source} "${value}" must stay on the Node 24 line`,
    );
    assert(
      compareSemver(parsed, floor) >= 0,
      `${source} "${value}" is below the ${SECURITY_FLOOR} security floor`,
    );
  }
});

Deno.test("Node pin - checksums match the digests recorded from the release's signed SHASUMS256", async () => {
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

Deno.test("findNodeVersionDrift - reports a .node-version that drifts from the manifest's Node", async () => {
  const c = await readCommitted();
  assertEquals(findNodeVersionDrift(c.nodeVersionFile, c.manifestText), []);
  const drift = findNodeVersionDrift("24.22.1\n", c.manifestText);
  assertEquals(drift.map((f) => f.rule), ["node-version-drift"]);
  assertEquals(drift[0]!.file, ".node-version");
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

Deno.test("Node pin - the old 24.22.1 definition cannot reuse the committed image tag", async () => {
  // A stale vibe-coder:<hash> tag built on 24.22.1 must not satisfy the
  // committed definition, so the image is rebuilt rather than reused.
  const c = await readCommitted();
  const root = await Deno.makeTempDir({ prefix: "node-pin-6016-" });
  try {
    for (const input of CONTAINER_IMAGE_INPUTS) {
      const target = `${root}/${input}`;
      await Deno.mkdir(target.slice(0, target.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.copyFile(new URL(input, REPO_ROOT), target);
    }
    const committed = await resolveContainerImageReference(root);
    assertEquals(
      committed,
      await resolveContainerImageReference(new URL(".", REPO_ROOT).pathname),
    );

    for (const input of ["container/Containerfile", "container/tools.json"]) {
      const text = await Deno.readTextFile(`${root}/${input}`);
      const stale = text.replaceAll(`"${c.version}"`, `"24.22.1"`);
      assert(stale !== text, `${input} does not name ${c.version}`);
      await Deno.writeTextFile(`${root}/${input}`, stale);
    }
    const old = await resolveContainerImageReference(root);
    assert(
      old !== committed,
      `24.22.1 and ${c.version} both resolve to ${committed}`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
