/**
 * Pure pieces of the Cargo Git compatibility check (Issue #6354).
 *
 * Australian English spelling used throughout.
 */

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  defaultTransport,
  installToolchain,
  platformOf,
  toolchainPins,
} from "../../../.github/scripts/cargo-git-compat.ts";

const repo = new URL("../../../", import.meta.url);

async function json(path: string) {
  return JSON.parse(await Deno.readTextFile(new URL(path, repo)));
}

/** The real toolchains file, and the real manifest pinned to `name`. */
async function inputs(name: "baseline" | "candidate" = "baseline") {
  const compat = await json(".github/scripts/cargo-git-compat-toolchains.json");
  const manifest = await json("container/tools.json");
  const rust = manifest.toolchains.find((t: { id: string }) => t.id === "rust");
  rust.version = compat[name].version;
  rust.sha256.amd64 = compat[name].sha256["linux-amd64"];
  rust.sha256.arm64 = compat[name].sha256["linux-arm64"];
  return { compat, manifest, rust };
}

Deno.test("platformOf maps the fleet's platforms and refuses others (Issue #6354)", () => {
  assertEquals(platformOf("linux", "x86_64"), {
    key: "linux-amd64",
    target: "x86_64-unknown-linux-gnu",
  });
  assertEquals(platformOf("linux", "aarch64"), {
    key: "linux-arm64",
    target: "aarch64-unknown-linux-gnu",
  });
  assertEquals(platformOf("darwin", "aarch64"), {
    key: "darwin-arm64",
    target: "aarch64-apple-darwin",
  });
  assertThrows(
    () => platformOf("darwin", "x86_64"),
    Error,
    "unsupported platform: darwin/x86_64",
  );
});

Deno.test("toolchainPins accepts the repository's own files (Issue #6354)", async () => {
  const manifest = await json("container/tools.json");
  const pins = toolchainPins(
    await json(".github/scripts/cargo-git-compat-toolchains.json"),
    manifest,
  );
  const rust = manifest.toolchains.find((t: { id: string }) => t.id === "rust");
  assertEquals(pins[pins.image].version, rust.version);
});

Deno.test("toolchainPins accepts a manifest on either entry (Issue #6354)", async () => {
  for (const name of ["baseline", "candidate"] as const) {
    const { compat, manifest } = await inputs(name);
    assertEquals(toolchainPins(compat, manifest).image, name);
  }
});

Deno.test("toolchainPins refuses a third Rust version (Issue #6354)", async () => {
  const { compat, manifest, rust } = await inputs();
  rust.version = "1.100.1";
  assertThrows(
    () => toolchainPins(compat, manifest),
    Error,
    "pins Rust 1.100.1: record the version in cargo-git-compat-toolchains.json",
  );
});

Deno.test("toolchainPins refuses a known version with another digest (Issue #6354)", async () => {
  const { compat, manifest, rust } = await inputs();
  rust.sha256.arm64 = "0".repeat(64);
  assertThrows(
    () => toolchainPins(compat, manifest),
    Error,
    "sha256.arm64 for Rust 1.99.1 differs from baseline.sha256.linux-arm64",
  );
});

Deno.test("toolchainPins refuses a missing darwin digest (Issue #6354)", async () => {
  const { compat, manifest } = await inputs();
  delete compat.candidate.sha256["darwin-arm64"];
  assertThrows(
    () => toolchainPins(compat, manifest),
    Error,
    "candidate.sha256.darwin-arm64 (version 1.101.0)",
  );
});

Deno.test("defaultTransport switches to the Git CLI at 1.101 (Issue #6354)", () => {
  assertEquals(defaultTransport("1.99.1"), "builtin");
  assertEquals(defaultTransport("1.100.1"), "builtin");
  assertEquals(defaultTransport("1.101.0"), "git-cli");
  assertEquals(defaultTransport("2.0.0"), "git-cli");
});

Deno.test("installToolchain refuses a wrong archive before unpacking it (Issue #6354)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe_6354_" });
  try {
    const { compat } = await inputs();
    await assertRejects(
      () =>
        installToolchain(
          compat.baseline,
          platformOf("linux", "x86_64"),
          root,
          (_url, destination) =>
            Deno.writeTextFile(destination, "not the archive"),
        ),
      Error,
      "SHA-256 mismatch for rust-1.99.1-x86_64-unknown-linux-gnu.tar.gz",
    );
    const left = [];
    for await (const entry of Deno.readDir(root)) left.push(entry.name);
    assertEquals(left, ["rust-1.99.1-x86_64-unknown-linux-gnu.tar.gz"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
