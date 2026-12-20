/**
 * Tests for the `node-release-age` supply-chain rule (Issue #6016). The
 * container's Node pin is outside every advisory feed, so its publish time and
 * advisory record are hand-recorded in `container/tools.json`. Each fixture is
 * the committed manifest with only its `node` toolchain mutated.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { findNodeReleaseAgeGaps } from "../lib/supply_chain_gate.ts";

const REPO_ROOT = new URL("../../../", import.meta.url);
const NOW = new Date("2026-12-19T00:00:00Z");
const HOUR_MS = 3_600_000;

type Record_ = Record<string, unknown>;

async function committedManifestText(): Promise<string> {
  return await Deno.readTextFile(new URL("container/tools.json", REPO_ROOT));
}

/** The committed manifest with its node toolchain edited by `mutate`. */
async function manifestWithNode(
  mutate: (node: Record_) => void,
): Promise<string> {
  const manifest = JSON.parse(await committedManifestText()) as {
    toolchains: Record_[];
  };
  const node = manifest.toolchains.find((t) => t["id"] === "node");
  assert(node, "container/tools.json has no node toolchain");
  mutate(node);
  return JSON.stringify(manifest, null, 2);
}

/** A copy of the committed advisory record, so a fixture can vary one field. */
async function committedAdvisory(): Promise<Record_> {
  const manifest = JSON.parse(await committedManifestText()) as {
    toolchains: Record_[];
  };
  const node = manifest.toolchains.find((t) => t["id"] === "node");
  const advisories = node?.["advisories"] as Record_[] | undefined;
  assert(advisories?.[0], "container/tools.json records no node advisory");
  return { ...advisories[0] };
}

function rules(findings: readonly { rule: string }[]): string[] {
  return findings.map((f) => f.rule);
}

/** A strict UTC `YYYY-MM-DDTHH:MM:SSZ` timestamp, as the manifest records it. */
function strictUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19) + "Z";
}

const youngPublish = () => strictUtc(NOW.getTime() - 2 * HOUR_MS);

/**
 * The committed manifest with its node pin published two hours before NOW and
 * its one advisory varied by `mutate`, so the pin is inside the window.
 */
async function youngPinWithAdvisory(
  mutate: (advisory: Record_) => void,
): Promise<string> {
  const advisory = await committedAdvisory();
  mutate(advisory);
  return await manifestWithNode((node) => {
    node["publishedAt"] = youngPublish();
    node["advisories"] = [advisory];
  });
}

/** Findings for the committed node pin, with its publish time set to `publishedAt`. */
async function findingsForPublishedAt(publishedAt: unknown) {
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = publishedAt;
    node["advisories"] = [];
  });
  return findNodeReleaseAgeGaps(text, NOW);
}

Deno.test("node-release-age - the committed manifest clears the window and is not below its advisory fix (control)", async () => {
  const text = await committedManifestText();
  const node = (JSON.parse(text) as { toolchains: Record_[] }).toolchains.find(
    (t) => t["id"] === "node",
  );
  const publishedMs = Date.parse(String(node?.["publishedAt"]));
  assert(
    !Number.isNaN(publishedMs),
    "container/tools.json node publishedAt does not parse",
  );
  // Derived from the committed publish time, so the control survives the next
  // Node bump: the pin is then 25 hours old, past the 24-hour window.
  assertEquals(
    findNodeReleaseAgeGaps(text, new Date(publishedMs + 25 * HOUR_MS)),
    [],
  );
});

Deno.test("node-release-age - a young routine bump with no advisory waits for the window, and clears at 24 hours", async () => {
  const publishedMs = NOW.getTime() - 2 * HOUR_MS;
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = strictUtc(publishedMs);
    node["advisories"] = [];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "release-age window");
  assertStringIncludes(findings[0]!.message, "24.24.0");

  // Control: the same fixture once it has aged the full 24 hours.
  assertEquals(
    findNodeReleaseAgeGaps(text, new Date(publishedMs + 24 * HOUR_MS)),
    [],
  );
});

Deno.test("node-release-age - a young security fix whose advisory names the pin exactly is admitted", async () => {
  const advisory = await committedAdvisory();
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = youngPublish();
    node["advisories"] = [advisory];
  });
  assertEquals(findNodeReleaseAgeGaps(text, NOW), []);
});

Deno.test("node-release-age - a young release whose advisory names a different fixed version does not exempt the pin", async () => {
  const advisory = { ...(await committedAdvisory()), fixed: "24.23.0" };
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = youngPublish();
    node["advisories"] = [advisory];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "release-age window");
});

Deno.test("node-release-age - an old pin still affected by the committed advisory is refused, naming the advisory and its fixed version", async () => {
  const advisory = await committedAdvisory();
  const text = await manifestWithNode((node) => {
    node["version"] = "24.22.1";
    node["publishedAt"] = "2026-11-01T00:00:00Z";
    node["advisories"] = [advisory];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(
    findings[0]!.message,
    "nodejs-security-release-2026-12-09",
  );
  assertStringIncludes(findings[0]!.message, "24.24.0");
});

Deno.test("node-release-age - an advisory whose fixed version is on a later major is no floor for the pin", async () => {
  const advisory = { ...(await committedAdvisory()), fixed: "26.1.0" };
  const text = await manifestWithNode((node) => {
    node["advisories"] = [advisory];
  });
  assertEquals(findNodeReleaseAgeGaps(text, NOW), []);
});

Deno.test("node-release-age - a missing publishedAt fails closed", async () => {
  const text = await manifestWithNode((node) => {
    delete node["publishedAt"];
    node["advisories"] = [];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "publishedAt");
  assertStringIncludes(findings[0]!.message, "fails closed");
});

Deno.test("node-release-age - an unparseable publishedAt fails closed", async () => {
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = "not-a-date";
    node["advisories"] = [];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "publishedAt");
  assertStringIncludes(findings[0]!.message, "fails closed");
});

Deno.test("node-release-age - a publishedAt that is not a strict UTC timestamp naming a real date is refused, and the strict form is accepted", async () => {
  // Each value Date.parse would read as a time, or that the loose form accepts.
  const refused = [
    "2026",
    "1",
    "Dec 9 2026",
    "2026-12-09",
    "2026-13-09T08:56:39Z",
    "2026-02-30T08:56:39Z",
    "2026-12-09T08:56:39+00:00",
    "2026-12-09T08:56:39.000Z",
  ];
  for (const publishedAt of refused) {
    const findings = await findingsForPublishedAt(publishedAt);
    assertEquals(rules(findings), ["node-release-age"], publishedAt);
    assertStringIncludes(findings[0]!.message, "publishedAt");
    assertStringIncludes(findings[0]!.message, "fails closed");
  }
  // Control: the strict form of the same date, a ten-day-old release, is
  // admitted.
  assertEquals(await findingsForPublishedAt("2026-12-09T08:56:39Z"), []);
});

Deno.test("node-release-age - advisories given as an object rather than an array is a finding", async () => {
  const advisory = await committedAdvisory();
  const text = await manifestWithNode((node) => {
    node["advisories"] = advisory;
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories must be an array");
});

Deno.test("node-release-age - a node toolchain with no advisories key is a finding, and an empty array is admitted", async () => {
  const missing = await manifestWithNode((node) => {
    delete node["advisories"];
  });
  const findings = findNodeReleaseAgeGaps(missing, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories is missing");

  // Control: an empty array, with the pin already past the window, is admitted.
  const empty = await manifestWithNode((node) => {
    node["advisories"] = [];
  });
  assertEquals(findNodeReleaseAgeGaps(empty, NOW), []);
});

Deno.test("node-release-age - a pin that is not a plain X.Y.Z release is a finding naming the pin, and the plain pin is admitted", async () => {
  const prerelease = await manifestWithNode((node) => {
    node["version"] = "24.24.0-rc.1";
  });
  const findings = findNodeReleaseAgeGaps(prerelease, NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "24.24.0-rc.1");
  assertStringIncludes(findings[0]!.message, "X.Y.Z");

  // Control: the committed plain pin, 24.24.0, is admitted.
  assertEquals(findNodeReleaseAgeGaps(await committedManifestText(), NOW), []);
});

Deno.test("node-release-age - a young pin whose advisory has an empty id gets the id finding and the window finding, with no exemption", async () => {
  const text = await youngPinWithAdvisory((advisory) => {
    advisory["id"] = "";
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age", "node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories[0].id");
  assertStringIncludes(findings[1]!.message, "release-age window");

  // Control: the committed record, with its id legal, grants the exemption.
  assertEquals(
    findNodeReleaseAgeGaps(await youngPinWithAdvisory(() => {}), NOW),
    [],
  );
});

Deno.test("node-release-age - a young pin whose advisory has an http url gets the url finding and the window finding, with no exemption", async () => {
  const text = await youngPinWithAdvisory((advisory) => {
    advisory["url"] =
      "http://nodejs.org/en/blog/vulnerability/december-2026-security-releases";
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age", "node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories[0].url");
  assertStringIncludes(findings[1]!.message, "release-age window");

  // Control: the committed https url grants the exemption.
  assertEquals(
    findNodeReleaseAgeGaps(await youngPinWithAdvisory(() => {}), NOW),
    [],
  );
});

Deno.test("node-release-age - a young pin whose advisory has an empty affected gets the affected finding and the window finding, with no exemption", async () => {
  const text = await youngPinWithAdvisory((advisory) => {
    advisory["affected"] = "";
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age", "node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories[0].affected");
  assertStringIncludes(findings[1]!.message, "release-age window");

  // Control: the committed non-empty affected range grants the exemption.
  assertEquals(
    findNodeReleaseAgeGaps(await youngPinWithAdvisory(() => {}), NOW),
    [],
  );
});

Deno.test("node-release-age - a young pin whose advisory has no fixed gets the fixed finding and the window finding, and the committed record grants the exemption", async () => {
  const { fixed: _omitted, ...withoutFixed } = await committedAdvisory();
  const text = await manifestWithNode((node) => {
    node["publishedAt"] = youngPublish();
    node["advisories"] = [withoutFixed];
  });
  const findings = findNodeReleaseAgeGaps(text, NOW);
  assertEquals(rules(findings), ["node-release-age", "node-release-age"]);
  assertStringIncludes(findings[0]!.message, "advisories[0].fixed");
  assertStringIncludes(findings[1]!.message, "release-age window");

  // Control: the committed record, with its fixed version, grants the exemption.
  assertEquals(
    findNodeReleaseAgeGaps(await youngPinWithAdvisory(() => {}), NOW),
    [],
  );
});

Deno.test("node-release-age - a manifest that does not parse is a finding, not a pass", () => {
  const findings = findNodeReleaseAgeGaps("{ not json", NOW);
  assertEquals(rules(findings), ["node-release-age"]);
  assertStringIncludes(findings[0]!.message, "did not parse");
});
