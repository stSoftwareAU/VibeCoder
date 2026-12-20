/**
 * Issue #6016: tests for the `node-version-drift` rule, `findNodeVersionDrift`
 * in `worker/deno/lib/supply_chain_gate.ts`.
 */

import { assertEquals } from "@std/assert";
import { findNodeVersionDrift } from "../lib/supply_chain_gate.ts";

const REPO_ROOT = new URL("../../../", import.meta.url);

Deno.test("findNodeVersionDrift - reports a .node-version that drifts from the Node in the manifest", async () => {
  const manifestText = await Deno.readTextFile(
    new URL("container/tools.json", REPO_ROOT),
  );
  const nodeVersionFile = (
    await Deno.readTextFile(new URL(".node-version", REPO_ROOT))
  ).trim();
  assertEquals(findNodeVersionDrift(nodeVersionFile, manifestText), []);
  const drift = findNodeVersionDrift("24.22.1\n", manifestText);
  assertEquals(drift.map((f) => f.rule), ["node-version-drift"]);
  assertEquals(drift[0]!.file, ".node-version");
  const unreadable = findNodeVersionDrift(nodeVersionFile, "{");
  assertEquals(unreadable.map((f) => f.file), ["container/tools.json"]);
});
