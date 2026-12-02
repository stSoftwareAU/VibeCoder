/**
 * Tests for the work fingerprint (Issue #5726).
 */

import { assertEquals, assertNotEquals } from "@std/assert";
import {
  computeWorkFingerprint,
  formatWorkFingerprintToken,
  parseWorkFingerprint,
} from "../lib/work_fingerprint.ts";

const entry = (blob: string, path: string) => `100644 blob ${blob}\t${path}`;
const HANDOVER = ".vibe/handover.md";
const tree = (handover: string, src = "aaa") =>
  [entry(src, "src/a.ts"), entry("bbb", "src/b.ts"), entry(handover, HANDOVER)]
    .join("\n") + "\n";

Deno.test("fingerprint: same tree gives the same 12-hex fingerprint", async () => {
  const a = await computeWorkFingerprint(tree("h1"), [HANDOVER]);
  const b = await computeWorkFingerprint(tree("h1"), [HANDOVER]);
  assertEquals(a, b);
  assertEquals(/^[0-9a-f]{12}$/.test(a), true);
});

Deno.test("fingerprint: a changed blob changes it", async () => {
  const a = await computeWorkFingerprint(tree("h1", "aaa"), [HANDOVER]);
  const b = await computeWorkFingerprint(tree("h1", "ccc"), [HANDOVER]);
  assertNotEquals(a, b);
});

Deno.test("fingerprint: the excluded handover entry is not progress", async () => {
  const a = await computeWorkFingerprint(tree("h1"), [HANDOVER]);
  const b = await computeWorkFingerprint(tree("h2"), [HANDOVER]);
  assertEquals(a, b);
  assertNotEquals(
    await computeWorkFingerprint(tree("h1"), []),
    await computeWorkFingerprint(tree("h2"), []),
  );
});

Deno.test("fingerprint: line order and blank lines are irrelevant", async () => {
  const lines = tree("h1").trim().split("\n");
  const shuffled = [...lines].reverse().join("\n\n") + "\n";
  assertEquals(
    await computeWorkFingerprint(tree("h1"), [HANDOVER]),
    await computeWorkFingerprint(shuffled, [HANDOVER]),
  );
});

Deno.test("fingerprint: token round-trips and malformed tokens are rejected", async () => {
  const fp = await computeWorkFingerprint(tree("h1"), [HANDOVER]);
  assertEquals(
    parseWorkFingerprint(
      `no PR (\`timeout\`) ${formatWorkFingerprintToken(fp)}`,
    ),
    fp,
  );
  assertEquals(parseWorkFingerprint("work=XYZ"), undefined);
  assertEquals(parseWorkFingerprint("work=0123456789a"), undefined);
});
