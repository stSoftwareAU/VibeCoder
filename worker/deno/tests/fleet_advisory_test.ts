import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type FleetAdvisoryDeps,
  runFleetAdvisory,
} from "../lib/fleet_advisory.ts";

const LOCK = JSON.stringify({ version: "5", npm: { "pkg@1.0.0": {} } });
const CONFIG = JSON.stringify({ minimumDependencyAge: "P2D" });

function deps(files: Record<string, string>): FleetAdvisoryDeps {
  return {
    readTextFile: (path) =>
      path in files
        ? Promise.resolve(files[path]!)
        : Promise.reject(new Deno.errors.NotFound(path)),
    listFiles: (root) =>
      Promise.resolve(
        Object.keys(files).filter((path) =>
          root === "." ? !path.startsWith("base/") : path.startsWith(`${root}/`)
        ).map((path) => root === "." ? path : path.slice(root.length + 1)),
      ),
    qualify: {
      readTextFile: (path) =>
        path in files
          ? Promise.resolve(files[path]!)
          : Promise.reject(new Deno.errors.NotFound(path)),
      appendTextFile: () => Promise.resolve(),
      osv: {
        fetch:
          (() =>
            Promise.resolve(Response.json({ results: [{}] }))) as typeof fetch,
        fetchTimeData: () =>
          Promise.resolve({ "1.0.0": "2026-12-02T00:00:00Z" }),
        fetchCrateVersions: () =>
          Promise.reject(new Error("no Cargo lookup expected")),
        now: new Date("2026-12-03T00:00:00Z"),
      },
      fetchCrateIndex: () =>
        Promise.reject(new Error("no Cargo lookup expected")),
      cargoExposure: () =>
        Promise.reject(new Error("no Cargo resolution expected")),
    },
    track: null,
  };
}

Deno.test("fleet discovery unions base and candidate inventories and reports explicit exclusions", async () => {
  const h = deps({
    "deno.lock": LOCK,
    "base/deno.lock": LOCK,
    "service/Cargo.lock": "version = 4",
    "base/old/Cargo.lock": "version = 4",
    "fixtures/deno.lock": LOCK,
    "base/quality/dependency-audit.json": JSON.stringify({
      exclude: ["fixtures/deno.lock"],
    }),
  });
  const result = await runFleetAdvisory(
    ["inventory", "--base-root", "base"],
    h,
  );
  assertEquals(result.success, true);
  assertEquals(JSON.parse(result.message), {
    inventories: ["deno.lock", "old/Cargo.lock", "service/Cargo.lock"],
    excluded: ["fixtures/deno.lock"],
  });
});

Deno.test("fleet qualification uses the base age and preserves unknown inventory failures", async () => {
  const h = deps({
    "base/deno.lock": JSON.stringify({ version: "5", npm: {} }),
    "deno.lock": LOCK,
    "base/deno.json": CONFIG,
    "deno.json": JSON.stringify({ minimumDependencyAge: "PT0H" }),
  });
  const refused = await runFleetAdvisory([
    "qualify",
    "--inventory",
    "deno.lock",
    "--base-root",
    "base",
  ], h);
  assertEquals(refused.success, false);
  assertStringIncludes(
    refused.message,
    "younger than the 48h minimum dependency age",
  );
  h.qualify.osv.fetchTimeData = () =>
    Promise.resolve({ "1.0.0": "2026-11-01T00:00:00Z" });
  assertEquals(
    (await runFleetAdvisory([
      "qualify",
      "--inventory",
      "deno.lock",
      "--base-root",
      "base",
    ], h)).success,
    true,
  );
  h.listFiles = () => Promise.reject(new Error("git inventory read failed"));
  const failed = await runFleetAdvisory(["inventory"], h);
  assertEquals(failed.success, false);
  assertStringIncludes(failed.message, "git inventory read failed");
});

Deno.test("fleet reporting refuses PR writes and malformed or empty inventory policy", async () => {
  const h = deps({});
  const refused = await runFleetAdvisory(["track", "--repo", "org/repo"], h);
  assertEquals(refused.success, false);
  assertStringIncludes(
    refused.message,
    "trusted default-branch reporting process",
  );
  const empty = await runFleetAdvisory(["inventory"], h);
  assertEquals(empty.success, false);
  assertStringIncludes(empty.message, "no supported dependency inventories");
  for (
    const invalid of [
      "null",
      '{"exclude":["../deno.lock"]}',
      '{"cargoMinimumAgeHours":-1}',
      '{"unknown":true}',
    ]
  ) {
    const result = await runFleetAdvisory(
      ["inventory"],
      deps({ "deno.lock": LOCK, "quality/dependency-audit.json": invalid }),
    );
    assertEquals(result.success, false, invalid);
    assertStringIncludes(result.message, "dependency-audit.json");
  }
  assertEquals(
    (await runFleetAdvisory(
      ["inventory"],
      deps({ "deno.lock": LOCK, "quality/dependency-audit.json": "{}" }),
    )).success,
    true,
  );
});

Deno.test("trusted fleet reporting reaches the canonical default-branch reconciliation", async () => {
  const files = {
    "deno.lock": JSON.stringify({ version: "5", npm: {} }),
    "deno.json": CONFIG,
  };
  const h = deps(files);
  h.track = {
    readTextFile: h.readTextFile,
    osv: h.qualify.osv,
    now: h.qualify.osv.now,
    cargoExposure: h.qualify.cargoExposure,
    gh: (args) => {
      let value: unknown;
      if (args[0] === "repo") {
        value = {
          visibility: "PUBLIC",
          defaultBranchRef: { name: "main" },
        };
      } else if (args[0] === "issue" && args[1] === "list") value = [];
      else if (
        args[0] === "api" && args[1]!.includes("git/ref/heads/")
      ) value = { object: { sha: "a".repeat(40) } };
      else if (args[0] === "api" && args[1]!.includes("/contents/")) {
        const path = args[1]!.split("/contents/")[1]!.split("?")[0]!;
        const text = files[path as keyof typeof files];
        if (text === undefined) {
          throw new Error(
            `unexpected snapshot path ${path}`,
          );
        }
        value = { type: "file", encoding: "base64", content: btoa(text) };
      } else throw new Error(`unexpected tracker operation ${args.join(" ")}`);
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify(value),
        stderr: "",
      });
    },
  };
  const result = await runFleetAdvisory(["track", "--repo", "org/repo"], h);
  assertEquals(result.success, true);
  assertEquals(
    result.message,
    "advisory-track: no tracking issue changes needed",
  );
});
