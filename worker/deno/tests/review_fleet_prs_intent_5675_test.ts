/** The gate reads INTENT.md at the base ref only (Issue #5675). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  pass,
  type SearchPr,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { INTENT_CHECKLIST, INTENT_ITEMS } from "../lib/repo_intent.ts";

const b64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const contents = (text: string) =>
  JSON.stringify({
    type: "file",
    size: new TextEncoder().encode(text).length,
    encoding: "base64",
    content: b64(text),
  });

const BASE_RULE = "config.json is the sole control of behaviour";
const HEAD_RULE = "environment variables may also steer behaviour";

function pr(baseRefName: string): SearchPr {
  return {
    number: 7,
    title: "PR 7",
    url: "https://github.com/acme/app/pull/7",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: { enabledAt: "2026-10-05T00:00:00Z" },
    headRefOid: "head-7",
    baseRefName,
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: baseRefName },
    },
    author: { login: "VibeCoderST" },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: { state: "SUCCESS" },
          checkSuites: { nodes: [] },
        },
      }],
    },
    reviews: { nodes: [] },
  };
}

// `intentReply` answers a read of INTENT.md at a ref: a string is the file, an
// Error is thrown as the gh failure. Other contents paths are not found.
async function runGate(
  files: string[],
  intentReply: (ref: string) => string | Error,
  baseRef = "main",
) {
  const gh = (args: string[]): Promise<string> => {
    if (args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ ...pr(baseRef), body: "" }],
          },
        },
      }));
    }
    if (args[1]?.endsWith("/files")) {
      return Promise.resolve(JSON.stringify(
        files.map((filename) => ({
          filename,
          status: "modified",
          additions: 1,
          deletions: 0,
        })),
      ));
    }
    if (args[1]?.includes("/contents/INTENT.md")) {
      const reply = intentReply(args[1].split("?ref=")[1]!);
      return typeof reply === "string"
        ? Promise.resolve(reply)
        : Promise.reject(reply);
    }
    if (args[1]?.includes("/contents/")) {
      return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
    }
    if (args[1]?.endsWith("/comments")) return Promise.resolve("[]");
    return Promise.resolve("");
  };
  const dir = await Deno.makeTempDir();
  try {
    const result = await pass(
      new Set(["acme/app"]),
      new Set(["VibeCoderST"]),
      "nleck",
      { gh, dir },
    );
    return result;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const NOT_FOUND = new Error("gh: Not Found (HTTP 404)");

Deno.test("gate: the base INTENT.md rule and intent items reach the entry", async () => {
  const { ready } = await runGate(
    ["src/a.ts"],
    () => contents(`# Intent\n${BASE_RULE}\n`),
  );
  assertEquals(ready.length, 1);
  assertStringIncludes(ready[0]!.reviewChecklists, BASE_RULE);
  for (const item of INTENT_ITEMS) {
    assert(
      ready[0]!.checklistState.expected.some((e) =>
        e.checklist === INTENT_CHECKLIST && e.item === item
      ),
    );
  }
});

Deno.test("gate: a PR that edits INTENT.md is judged on the base copy, read at the base ref only", async () => {
  const { ready } = await runGate(
    ["INTENT.md", "src/a.ts"],
    (ref) => {
      if (ref === "release/1") return contents(BASE_RULE);
      if (ref === "head-7") return contents(HEAD_RULE);
      return NOT_FOUND;
    },
    "release/1",
  );
  assertEquals(ready.length, 1);
  assertStringIncludes(ready[0]!.reviewChecklists, BASE_RULE);
  assert(!ready[0]!.reviewChecklists.includes(HEAD_RULE));
});

Deno.test("gate: no INTENT.md means no intent section and the PR is still ready", async () => {
  const { ready, skipped } = await runGate(["src/a.ts"], () => NOT_FOUND);
  assertEquals(ready.length, 1);
  assert(!ready[0]!.reviewChecklists.includes("INTENT.md"));
  assertEquals(
    ready[0]!.checklistState.expected.filter((e) =>
      e.checklist === INTENT_CHECKLIST
    ),
    [],
  );
  assertEquals(skipped["intent-unreadable"], undefined);
});

for (const blank of ["", " \n\t"]) {
  Deno.test(`gate: ${blank === "" ? "empty" : "whitespace-only"} INTENT.md leaves the PR ready without intent items`, async () => {
    const { ready, skipped } = await runGate(
      ["src/a.ts"],
      () => contents(blank),
    );
    assertEquals(ready.length, 1);
    assert(!ready[0]!.reviewChecklists.includes("INTENT.md"));
    assertEquals(
      ready[0]!.checklistState.expected.filter((e) =>
        e.checklist === INTENT_CHECKLIST
      ),
      [],
    );
    assertEquals(skipped["intent-unreadable"], undefined);
  });
}

Deno.test("gate: a failed INTENT.md fetch skips the PR instead of approving unchecked", async () => {
  const { ready, skipped, upkeep } = await runGate(
    ["src/a.ts"],
    () => new Error("gh: Bad Gateway (HTTP 502)"),
  );
  assertEquals(ready.length, 0);
  assertEquals(skipped["intent-unreadable"], 1);
  assertEquals(upkeep.length, 1);
  assertStringIncludes(upkeep[0]!, "intent not read, retried next pass");
  assertStringIncludes(upkeep[0]!, "HTTP 502");
});

Deno.test("gate: undecodable INTENT.md content skips the PR", async () => {
  for (
    const bad of [
      JSON.stringify({ encoding: "base64", content: "" }),
      JSON.stringify({ encoding: "base64", content: "!!not base64!!" }),
      JSON.stringify({ encoding: "base64", content: btoa("\xff\xfe\xfd") }),
    ]
  ) {
    const { ready, skipped, upkeep } = await runGate(["src/a.ts"], () => bad);
    assertEquals(ready.length, 0);
    assertEquals(skipped["intent-unreadable"], 1);
    assertStringIncludes(upkeep[0]!, "could not decode");
  }
});
