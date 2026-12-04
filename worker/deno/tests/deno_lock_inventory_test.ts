/**
 * Tests for deno_lock_inventory.ts — deno.lock package inventory (Issue #5717).
 */
import { assertEquals, assertThrows } from "@std/assert";
import { parseDenoLockInventory } from "../lib/deno_lock_inventory.ts";

const FIXTURE = JSON.stringify({
  version: "5",
  specifiers: { "npm:@scope/pkg@2.0.0": "2.0.0" },
  jsr: {
    "@std/yaml@1.0.12": { integrity: "x" },
    "@std/assert@1.0.18": { integrity: "y" },
  },
  npm: {
    "mdurl@1.0.1": { integrity: "a" },
    "@scope/pkg@2.0.0": { integrity: "b" },
    "foo@1.2.3_bar@4.5.6": { integrity: "c" },
    "foo@1.2.3_baz@7.8.9": { integrity: "d" },
    "@scope/other@3.0.0-rc.1_@scope/pkg@2.0.0": { integrity: "e" },
  },
});

Deno.test("parseDenoLockInventory reads scoped, peer-suffixed and jsr entries", () => {
  const { packages, uncoveredJsr, exposureByPackage } = parseDenoLockInventory(
    FIXTURE,
  );
  assertEquals({ packages, uncoveredJsr }, {
    packages: [
      { ecosystem: "npm", name: "@scope/other", version: "3.0.0-rc.1" },
      { ecosystem: "npm", name: "@scope/pkg", version: "2.0.0" },
      { ecosystem: "npm", name: "foo", version: "1.2.3" },
      { ecosystem: "npm", name: "mdurl", version: "1.0.1" },
    ],
    uncoveredJsr: ["@std/assert@1.0.18", "@std/yaml@1.0.12"],
  });
  assertEquals(exposureByPackage.get("foo@1.2.3"), [
    JSON.stringify(["instance", "npm:foo@1.2.3_bar@4.5.6", "c"]),
    JSON.stringify(["instance", "npm:foo@1.2.3_baz@7.8.9", "d"]),
  ]);
});

Deno.test("parseDenoLockInventory accepts version 4 and tolerates absent sections", () => {
  assertEquals(
    parseDenoLockInventory(JSON.stringify({ version: "4", npm: {} })),
    { packages: [], uncoveredJsr: [], exposureByPackage: new Map() },
  );
});

Deno.test("parseDenoLockInventory throws on invalid JSON", () => {
  assertThrows(
    () => parseDenoLockInventory("{nope"),
    Error,
    "deno.lock is not valid JSON",
  );
});

Deno.test("parseDenoLockInventory throws on a non-object document", () => {
  assertThrows(
    () => parseDenoLockInventory("[]"),
    Error,
    "deno.lock is not a JSON object",
  );
});

Deno.test("parseDenoLockInventory throws on a missing or unsupported version", () => {
  assertThrows(
    () => parseDenoLockInventory("{}"),
    Error,
    "unsupported deno.lock version: missing",
  );
  assertThrows(
    () => parseDenoLockInventory('{"version":"3"}'),
    Error,
    'unsupported deno.lock version: "3"',
  );
});

Deno.test("parseDenoLockInventory throws on a non-object section", () => {
  assertThrows(
    () => parseDenoLockInventory('{"version":"5","npm":[]}'),
    Error,
    'deno.lock section "npm" is not an object',
  );
  assertThrows(
    () => parseDenoLockInventory('{"version":"5","jsr":"x"}'),
    Error,
    'deno.lock section "jsr" is not an object',
  );
});

Deno.test("parseDenoLockInventory throws on an unparseable npm key", () => {
  for (const key of ["noversion", "@scope/noversion", "name@"]) {
    assertThrows(
      () =>
        parseDenoLockInventory(
          JSON.stringify({ version: "5", npm: { [key]: {} } }),
        ),
      Error,
      `unparseable deno.lock npm key: ${key}`,
    );
  }
});

Deno.test("parseDenoLockInventory parses the real worker deno.lock", async () => {
  const text = await Deno.readTextFile(
    new URL("../deno.lock", import.meta.url),
  );
  const inventory = parseDenoLockInventory(text);
  assertEquals(
    inventory.packages.some((p) =>
      p.name === "commonmark" && p.version === "0.31.2"
    ),
    true,
  );
  assertEquals(inventory.uncoveredJsr.includes("@std/assert@1.0.18"), true);
});
