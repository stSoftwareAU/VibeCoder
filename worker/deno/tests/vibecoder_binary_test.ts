/**
 * Tests for the wrapper that reaches the worker's Rust binary. They run the
 * real binary, so they also prove the test run was given one.
 *
 * Australian English spelling used throughout.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { runVibecoder } from "../lib/vibecoder_binary.ts";

const CRATE = new URL("../../../container/vibecoder/", import.meta.url);

Deno.test("runVibecoder - runs the version this checkout builds", async () => {
  const manifest = await Deno.readTextFile(new URL("Cargo.toml", CRATE));
  const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1];
  assertEquals(
    await runVibecoder(["--version"], 30_000),
    `vibecoder ${version}`,
  );
});

Deno.test("runVibecoder - a refusal is thrown with what the binary said", async () => {
  await assertRejects(
    () => runVibecoder(["no-such-subcommand"], 30_000),
    Error,
    "unknown subcommand: no-such-subcommand",
  );
});

Deno.test("runVibecoder - a missing binary fails loud and says how to build it", async () => {
  await assertRejects(
    () => runVibecoder(["--version"], 30_000, "/nonexistent/vibecoder"),
    Error,
    "cargo install --locked --path container/vibecoder",
  );
});
