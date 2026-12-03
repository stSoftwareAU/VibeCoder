/**
 * Tests for the delivered-fix overlap pre-filter (Issue #5691).
 */
import { assert, assertEquals } from "@std/assert";
import {
  classifyDeliveredFixOverlap,
  COMPARE_FILE_LIMIT,
  fetchDeliveredFixOverlap,
} from "../lib/delivered_fix_overlap.ts";

/** Real compare output observed on this issue's run (base delivered side). */
const REAL_DELIVERED = [
  "docs/INTERNALS.md",
  "docs/archive/pr-summaries/pr-summary-5691.md",
  "prompts/ci_fix/prompt.md",
  "worker/deno/lib/delivered_fix_guard.ts",
  "worker/deno/lib/prompt_builder.ts",
  "worker/deno/lib/prompt_manager.ts",
  "worker/deno/tests/ci_fix_prompt_v4_test.ts",
  "worker/deno/tests/delivered_fix_parity_5691_test.ts",
];

Deno.test("classify: exact path overlap reports that path", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: [
        "worker/deno/lib/prompt_manager.ts",
        "worker/deno/lib/unrelated_feature.ts",
      ],
      complete: true,
    }),
    { status: "overlap", files: ["worker/deno/lib/prompt_manager.ts"] },
  );
});

Deno.test("classify: a branch test overlaps its delivered module by stem", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: ["worker/deno/tests/prompt_builder_test.ts"],
      complete: true,
    }),
    {
      status: "overlap",
      files: ["worker/deno/tests/prompt_builder_test.ts"],
    },
  );
});

Deno.test("classify: overlap files are sorted and deduplicated", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: [
        "worker/deno/lib/prompt_manager.ts",
        "worker/deno/lib/delivered_fix_guard.ts",
        "worker/deno/lib/prompt_manager.ts",
      ],
      complete: true,
    }),
    {
      status: "overlap",
      files: [
        "worker/deno/lib/delivered_fix_guard.ts",
        "worker/deno/lib/prompt_manager.ts",
      ],
    },
  );
});

Deno.test("classify: unrelated branch and excluded docs are independent", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: [
        "worker/deno/lib/unrelated_feature.ts",
        "docs/INTERNALS.md",
      ],
      complete: true,
    }),
    { status: "independent", deliveredFiles: 5 },
  );
});

Deno.test("classify: delivered prose and lockfiles only is independent with 0", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["README.md", "deno.lock"],
      branchFiles: ["README.md", "deno.lock", "worker/deno/lib/x_thing.ts"],
      complete: true,
    }),
    { status: "independent", deliveredFiles: 0 },
  );
});

Deno.test("classify: short and common stems never match by stem", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["src/a/mod.rs"],
      branchFiles: ["src/b/mod.rs"],
      complete: true,
    }),
    { status: "independent", deliveredFiles: 1 },
  );
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["lib/index.ts"],
      branchFiles: ["tests/index_test.ts"],
      complete: true,
    }),
    { status: "independent", deliveredFiles: 1 },
  );
});

Deno.test("classify: incomplete lists with no overlap are unknown naming the 300 limit", () => {
  const result = classifyDeliveredFixOverlap({
    deliveredFiles: REAL_DELIVERED,
    branchFiles: ["worker/deno/lib/unrelated_feature.ts"],
    complete: false,
  });
  assertEquals(result.status, "unknown");
  assert(result.status === "unknown" && result.detail.includes("300"));
});

Deno.test("classify: incomplete lists with overlap still report overlap", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: ["worker/deno/lib/prompt_builder.ts"],
      complete: false,
    }),
    { status: "overlap", files: ["worker/deno/lib/prompt_builder.ts"] },
  );
});

const DELIVERED_URL = "repos/o/r/compare/feature...main";
const BRANCH_URL = "repos/o/r/compare/main...feature";
const JQ = ["--jq", "[.files[]?.filename]"];

function fakeGh(
  answers: Record<string, string | Error>,
): { gh: (args: string[]) => Promise<string>; calls: string[][] } {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const url = args[1] ?? "";
    assertEquals(args, ["api", url, ...JQ]);
    const answer = answers[url];
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected URL ${url}`));
    }
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  };
  return { gh, calls };
}

Deno.test("fetch: queries delivered and branch compares in the right orientation", async () => {
  const { gh, calls } = fakeGh({
    [DELIVERED_URL]: JSON.stringify(REAL_DELIVERED),
    [BRANCH_URL]: JSON.stringify(["worker/deno/tests/prompt_builder_test.ts"]),
  });
  assertEquals(await fetchDeliveredFixOverlap("o/r", "main", "feature", gh), {
    status: "overlap",
    files: ["worker/deno/tests/prompt_builder_test.ts"],
  });
  assertEquals(calls.map((c) => c[1]).sort(), [DELIVERED_URL, BRANCH_URL]);
});

Deno.test("fetch: independent branch is independent", async () => {
  const { gh } = fakeGh({
    [DELIVERED_URL]: JSON.stringify(REAL_DELIVERED),
    [BRANCH_URL]: JSON.stringify(["worker/deno/lib/unrelated_feature.ts"]),
  });
  assertEquals(await fetchDeliveredFixOverlap("o/r", "main", "feature", gh), {
    status: "independent",
    deliveredFiles: 5,
  });
});

Deno.test("fetch: malformed JSON is unknown naming the cause", async () => {
  const { gh } = fakeGh({
    [DELIVERED_URL]: "not json",
    [BRANCH_URL]: "[]",
  });
  const result = await fetchDeliveredFixOverlap("o/r", "main", "feature", gh);
  assertEquals(result.status, "unknown");
  assert(result.status === "unknown" && result.detail.includes("JSON"));
});

Deno.test("fetch: non-string array member is unknown", async () => {
  const { gh } = fakeGh({
    [DELIVERED_URL]: "[1]",
    [BRANCH_URL]: "[]",
  });
  assertEquals(
    (await fetchDeliveredFixOverlap("o/r", "main", "feature", gh)).status,
    "unknown",
  );
});

Deno.test("fetch: a gh error is unknown carrying the HTTP status", async () => {
  const { gh } = fakeGh({
    [DELIVERED_URL]: new Error(
      "HTTP 404: Not Found (https://api.github.com/repos/o/r/compare/x...y)",
    ),
    [BRANCH_URL]: "[]",
  });
  const result = await fetchDeliveredFixOverlap("o/r", "main", "feature", gh);
  assertEquals(result.status, "unknown");
  assert(
    result.status === "unknown" &&
      result.detail.includes("HTTP 404: Not Found"),
  );
});

Deno.test("fetch: invalid repo and option-shaped ref never call gh", async () => {
  const { gh, calls } = fakeGh({});
  const badRepo = await fetchDeliveredFixOverlap("o/r;rm", "main", "f", gh);
  assertEquals(badRepo.status, "unknown");
  assert(badRepo.status === "unknown" && badRepo.detail.includes("repo"));
  const badBase = await fetchDeliveredFixOverlap(
    "o/r",
    "--upload-pack=x",
    "f",
    gh,
  );
  assertEquals(badBase.status, "unknown");
  assert(badBase.status === "unknown" && badBase.detail.includes("base"));
  const badHead = await fetchDeliveredFixOverlap(
    "o/r",
    "main",
    "--upload-pack=x",
    gh,
  );
  assertEquals(badHead.status, "unknown");
  assert(badHead.status === "unknown" && badHead.detail.includes("head"));
  assertEquals(calls.length, 0);
});

Deno.test("fetch: exactly 300 delivered files with no overlap is unknown", async () => {
  const delivered = Array.from(
    { length: COMPARE_FILE_LIMIT },
    (_, i) => `src/generated_module_${i}.ts`,
  );
  assertEquals(COMPARE_FILE_LIMIT, 300);
  const { gh } = fakeGh({
    [DELIVERED_URL]: JSON.stringify(delivered),
    [BRANCH_URL]: JSON.stringify(["worker/deno/lib/unrelated_feature.ts"]),
  });
  assertEquals(
    (await fetchDeliveredFixOverlap("o/r", "main", "feature", gh)).status,
    "unknown",
  );
});
