/**
 * Tests for advisory_identity.ts — advisory id normalisation and cross-feed
 * aliasing of dependency observations (Issue #5717).
 *
 * Covers: id normalisation per feed, junk and overlong ids, dependency keys,
 * alias intersection, repeated observations collapsing, transitive merges,
 * the same advisory on two packages, fail-closed on unrecognised ids, and
 * severity and knownExploited merging.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  type AdvisoryObservation,
  dependabotDependencyKey,
  dependencyKey,
  groupByAdvisory,
  maxSeverity,
  mergeObservations,
  normaliseAdvisoryId,
  sharesAdvisory,
} from "../lib/advisory_identity.ts";

const base: AdvisoryObservation = {
  source: "deno-audit",
  aliases: ["GHSA-7rjr-3q55-vv33"],
  ecosystem: "npm",
  packageName: "left-pad",
  resolvedVersions: ["1.3.0"],
  inventory: "worker/deno/deno.json",
  severity: "high",
  sourceUrl: "https://example.test/deno-audit",
  knownExploited: false,
};

Deno.test("normaliseAdvisoryId canonicalises each feed's id form", () => {
  assertEquals(normaliseAdvisoryId("cve-2024-1234"), "CVE-2024-1234");
  assertEquals(normaliseAdvisoryId("  CVE-2023-123456 "), "CVE-2023-123456");
  assertEquals(
    normaliseAdvisoryId("GHSA-7RJR-3Q55-VV33"),
    "GHSA-7rjr-3q55-vv33",
  );
  assertEquals(
    normaliseAdvisoryId("ghsa-7rjr-3q55-vv33"),
    "GHSA-7rjr-3q55-vv33",
  );
  assertEquals(normaliseAdvisoryId("rustsec-2024-0001"), "RUSTSEC-2024-0001");
});

Deno.test("normaliseAdvisoryId rejects junk and overlong ids", () => {
  assertEquals(normaliseAdvisoryId(""), null);
  assertEquals(normaliseAdvisoryId("not-an-id"), null);
  assertEquals(normaliseAdvisoryId("CVE-2024-12"), null);
  assertEquals(normaliseAdvisoryId("GHSA-aaaa-aaaa-aaaa"), null);
  assertEquals(normaliseAdvisoryId("GHSA-7rjr-3q55-vv3"), null);
  assertEquals(normaliseAdvisoryId("CVE-2024-" + "1".repeat(60)), null);
});

Deno.test("dependencyKey lower-cases the ecosystem and trims both fields", () => {
  assertEquals(dependencyKey(" NPM ", " left-pad "), "npm:left-pad");
  assertThrows(() => dependencyKey("", "left-pad"), Error, "ecosystem");
  assertThrows(() => dependencyKey("npm", "  "), Error, "packageName");
});

Deno.test("sharesAdvisory matches on any normalised id", () => {
  assert(
    sharesAdvisory(["ghsa-7rjr-3q55-vv33"], [
      "GHSA-7RJR-3Q55-VV33",
      "CVE-2024-0001",
    ]),
  );
  assert(!sharesAdvisory(["CVE-2024-0001"], ["CVE-2024-0002"]));
});

Deno.test("repeated observation of the same advisory collapses to one group", () => {
  assertEquals(mergeObservations([base, base]), [{
    dependencyKey: "npm:left-pad",
    aliases: ["GHSA-7rjr-3q55-vv33"],
    resolvedVersions: ["1.3.0"],
    inventories: ["worker/deno/deno.json"],
    severity: "high",
    sourceUrls: ["https://example.test/deno-audit"],
    sources: ["deno-audit"],
    knownExploited: false,
  }]);
});

Deno.test("cross-feed aliases merge transitively into one group", () => {
  const dependabot: AdvisoryObservation = {
    ...base,
    source: "dependabot",
    aliases: ["GHSA-7rjr-3q55-vv33"],
    resolvedVersions: ["1.3.0"],
    sourceUrl: "https://example.test/dependabot",
    severity: "high",
  };
  const denoAudit: AdvisoryObservation = {
    ...base,
    aliases: ["CVE-2024-0001", "ghsa-7rjr-3q55-vv33"],
    resolvedVersions: ["1.3.1"],
    severity: "moderate",
  };
  const rustsec: AdvisoryObservation = {
    ...base,
    source: "rustsec",
    aliases: ["RUSTSEC-2024-0002", "cve-2024-0001"],
    resolvedVersions: ["1.3.1", "1.4.0"],
    inventory: "worker/deno/deno.lock",
    sourceUrl: "https://example.test/rustsec",
    severity: "low",
  };
  assertEquals(mergeObservations([dependabot, rustsec, denoAudit]), [{
    dependencyKey: "npm:left-pad",
    aliases: ["CVE-2024-0001", "GHSA-7rjr-3q55-vv33", "RUSTSEC-2024-0002"],
    resolvedVersions: ["1.3.0", "1.3.1", "1.4.0"],
    inventories: ["worker/deno/deno.json", "worker/deno/deno.lock"],
    severity: "high",
    sourceUrls: [
      "https://example.test/deno-audit",
      "https://example.test/dependabot",
      "https://example.test/rustsec",
    ],
    sources: ["deno-audit", "dependabot", "rustsec"],
    knownExploited: false,
  }]);
});

Deno.test("the same advisory on two packages stays two groups, sorted by key", () => {
  const right: AdvisoryObservation = { ...base, packageName: "right-pad" };
  const groups = mergeObservations([right, base]);
  assertEquals(groups.map((g) => g.dependencyKey), [
    "npm:left-pad",
    "npm:right-pad",
  ]);
});

Deno.test("an observation with no recognised id throws, naming its source and package", () => {
  const junk: AdvisoryObservation = {
    ...base,
    source: "dependabot",
    aliases: ["not-an-id"],
  };
  assertThrows(() => mergeObservations([junk]), Error, "dependabot");
  assertThrows(() => mergeObservations([junk]), Error, "left-pad");
});

Deno.test("severity takes the highest rank and knownExploited is a union", () => {
  const moderate: AdvisoryObservation = { ...base, severity: "moderate" };
  const critical: AdvisoryObservation = {
    ...base,
    severity: "critical",
    knownExploited: true,
  };
  const high: AdvisoryObservation = { ...base, severity: "high" };
  const [group] = mergeObservations([moderate, critical, high]);
  assertEquals(group?.severity, "critical");
  assertEquals(group?.knownExploited, true);
});

Deno.test("maxSeverity picks the highest rank and is unknown when empty", () => {
  assertEquals(maxSeverity([]), "unknown");
  assertEquals(maxSeverity(["low", "critical", "high"]), "critical");
  assertEquals(maxSeverity(["unknown", "moderate"]), "moderate");
});

Deno.test("groupByAdvisory joins transitively within one key only", () => {
  const items = [
    { key: "npm:a", aliases: ["CVE-2026-0001"] },
    { key: "npm:a", aliases: ["CVE-2026-0002"] },
    { key: "npm:a", aliases: ["CVE-2026-0001", "CVE-2026-0002"] },
    { key: "npm:b", aliases: ["CVE-2026-0001"] },
  ];
  const groups = groupByAdvisory(items, (i) => i);
  assertEquals(groups.map((g) => g.length).sort(), [1, 3]);
  assertEquals(groups.find((g) => g.length === 1)![0]!.key, "npm:b");
});

Deno.test("dependabotDependencyKey maps Dependabot ecosystems to lifecycle keys", () => {
  assertEquals(dependabotDependencyKey("npm", "lodash"), "npm:lodash");
  assertEquals(dependabotDependencyKey("Rust", "serde"), "crates.io:serde");
  assertEquals(dependabotDependencyKey(" npm ", " lodash "), "npm:lodash");
  assertEquals(dependabotDependencyKey("pip", "requests"), null);
  assertEquals(dependabotDependencyKey("npm", "  "), null);
  assertEquals(dependabotDependencyKey("rust", ""), null);
});
