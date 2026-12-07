/**
 * Tests for the delivered-fix overlap pre-filter (Issue #5691).
 */
import { assert, assertEquals } from "@std/assert";
import {
  classifyDeliveredFixOverlap,
  COMPARE_FILE_LIMIT,
  describeDeliveredFixOverlap,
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

Deno.test("classify: an unrelated code file is shared-code, not independent", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: [
        "worker/deno/lib/unrelated_feature.ts",
        "docs/INTERNALS.md",
      ],
      complete: true,
    }),
    {
      status: "shared-code",
      files: [
        "worker/deno/lib/delivered_fix_guard.ts",
        "worker/deno/lib/prompt_builder.ts",
        "worker/deno/lib/prompt_manager.ts",
        "worker/deno/tests/ci_fix_prompt_v4_test.ts",
        "worker/deno/tests/delivered_fix_parity_5691_test.ts",
      ],
    },
  );
});

Deno.test("classify: a branch that changes only excluded paths is independent", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: REAL_DELIVERED,
      branchFiles: ["docs/notes.md", "README.md", "deno.lock"],
      complete: true,
    }),
    { status: "independent" },
  );
});

Deno.test("classify: a base that delivered only excluded paths is independent", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["docs/MERGE.md", "README.md", "deno.lock"],
      branchFiles: ["src/replay.ts", "src/replay_test.ts"],
      complete: true,
    }),
    { status: "independent" },
  );
});

Deno.test("classify: a cross-file consumer is shared-code naming the delivered files", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["src/budget_test.ts", "src/budget.ts", "docs/a.md"],
      branchFiles: ["src/replay.ts", "src/replay_test.ts"],
      complete: true,
    }),
    { status: "shared-code", files: ["src/budget.ts", "src/budget_test.ts"] },
  );
});

Deno.test("classify: shared-code with an incomplete list is still shared-code", () => {
  const deliveredFiles = [
    "src/budget.ts",
    ...Array.from(
      { length: COMPARE_FILE_LIMIT - 1 },
      (_, i) => `docs/page_${i}.md`,
    ),
  ];
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles,
      branchFiles: ["src/replay.ts"],
      complete: false,
    }),
    { status: "shared-code", files: ["src/budget.ts"] },
  );
});

Deno.test("describe: shared-code names the delivered files and the differently named consumer", () => {
  assertEquals(
    describeDeliveredFixOverlap({
      status: "shared-code",
      files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"],
    }),
    "changes code or tests while the base delivered code or tests " +
      "(a.ts, b.ts, c.ts, d.ts, e.ts and 2 more); " +
      "a stale consumer can sit in a differently named file",
  );
  assertEquals(
    describeDeliveredFixOverlap({ status: "shared-code", files: ["a.ts"] }),
    "changes code or tests while the base delivered code or tests (a.ts); " +
      "a stale consumer can sit in a differently named file",
  );
});

Deno.test("classify: delivered prose and lockfiles only is independent", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["README.md", "deno.lock"],
      branchFiles: ["README.md", "deno.lock", "worker/deno/lib/x_thing.ts"],
      complete: true,
    }),
    { status: "independent" },
  );
});

Deno.test("classify: short and common stems never match by stem", () => {
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["src/a/mod.rs"],
      branchFiles: ["src/b/mod.rs"],
      complete: true,
    }),
    { status: "shared-code", files: ["src/a/mod.rs"] },
  );
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: ["lib/index.ts"],
      branchFiles: ["tests/index_test.ts"],
      complete: true,
    }),
    { status: "shared-code", files: ["lib/index.ts"] },
  );
});

Deno.test("classify: incomplete lists with no overlap are unknown naming the 300 limit", () => {
  const result = classifyDeliveredFixOverlap({
    deliveredFiles: REAL_DELIVERED,
    branchFiles: ["docs/notes.md"],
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
const JQ = [
  "--jq",
  'if (.files|type) == "array" then [.files[].filename] else "missing files" end',
];

/** Answers only the exact `gh api <url> --jq <filter>` args; anything else rejects. */
function fakeGh(
  answers: Record<string, string | Error>,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    const url = args[1] ?? "";
    const answer = answers[url];
    if (
      answer === undefined ||
      JSON.stringify(args) !== JSON.stringify(["api", url, ...JQ])
    ) {
      return Promise.reject(new Error(`unexpected gh args ${args.join(" ")}`));
    }
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  };
}

Deno.test("fetch: reads the delivered and branch compares in the right orientation", async () => {
  // Swapping the two sides would report prompt_builder.ts instead.
  const gh = fakeGh({
    [DELIVERED_URL]: JSON.stringify(REAL_DELIVERED),
    [BRANCH_URL]: JSON.stringify(["worker/deno/tests/prompt_builder_test.ts"]),
  });
  assertEquals(await fetchDeliveredFixOverlap("o/r", "main", "feature", gh), {
    status: "overlap",
    files: ["worker/deno/tests/prompt_builder_test.ts"],
  });
});

Deno.test("fetch: a docs-only branch is independent", async () => {
  const gh = fakeGh({
    [DELIVERED_URL]: JSON.stringify(REAL_DELIVERED),
    [BRANCH_URL]: JSON.stringify(["docs/notes.md"]),
  });
  assertEquals(await fetchDeliveredFixOverlap("o/r", "main", "feature", gh), {
    status: "independent",
  });
});

Deno.test("fetch: a differently named code file is shared-code", async () => {
  const gh = fakeGh({
    [DELIVERED_URL]: JSON.stringify(["src/budget.ts", "src/budget_test.ts"]),
    [BRANCH_URL]: JSON.stringify(["src/replay.ts", "src/replay_test.ts"]),
  });
  assertEquals(await fetchDeliveredFixOverlap("o/r", "main", "feature", gh), {
    status: "shared-code",
    files: ["src/budget.ts", "src/budget_test.ts"],
  });
});

Deno.test("fetch: malformed JSON is unknown naming the cause", async () => {
  const gh = fakeGh({
    [DELIVERED_URL]: "not json",
    [BRANCH_URL]: "[]",
  });
  const result = await fetchDeliveredFixOverlap("o/r", "main", "feature", gh);
  assertEquals(result.status, "unknown");
  assert(result.status === "unknown" && result.detail.includes("JSON"));
});

Deno.test("fetch: a compare answer without a files key is unknown naming files", async () => {
  const gh = fakeGh({
    [DELIVERED_URL]: JSON.stringify("missing files"),
    [BRANCH_URL]: "[]",
  });
  const result = await fetchDeliveredFixOverlap("o/r", "main", "feature", gh);
  assertEquals(result.status, "unknown");
  assert(result.status === "unknown" && result.detail.includes("files"));
});

Deno.test("fetch: non-string array member is unknown", async () => {
  const gh = fakeGh({
    [DELIVERED_URL]: "[1]",
    [BRANCH_URL]: "[]",
  });
  assertEquals(
    (await fetchDeliveredFixOverlap("o/r", "main", "feature", gh)).status,
    "unknown",
  );
});

Deno.test("fetch: a gh error is unknown carrying the HTTP status", async () => {
  const gh = fakeGh({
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

Deno.test("fetch: invalid repo and option-shaped refs are unknown naming the validation", async () => {
  const sentinel = "SENTINEL gh was called";
  const gh = (): Promise<string> => Promise.reject(new Error(sentinel));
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
  for (const result of [badRepo, badBase, badHead]) {
    assert(result.status === "unknown" && !result.detail.includes(sentinel));
  }
});

Deno.test("fetch: exactly 300 delivered files with no overlap is unknown", async () => {
  const delivered = Array.from(
    { length: COMPARE_FILE_LIMIT },
    (_, i) => `src/generated_module_${i}.ts`,
  );
  assertEquals(COMPARE_FILE_LIMIT, 300);
  const gh = fakeGh({
    [DELIVERED_URL]: JSON.stringify(delivered),
    [BRANCH_URL]: JSON.stringify(["docs/notes.md"]),
  });
  assertEquals(
    (await fetchDeliveredFixOverlap("o/r", "main", "feature", gh)).status,
    "unknown",
  );
});

Deno.test("classify: hostile test-marker-shaped paths return promptly with the right result", () => {
  const run = 20_000;
  // A long run of test markers ending in a rejecting character: no marker is
  // stripped, and the two identical stems overlap.
  const noMarker = `${"_test".repeat(run)}x.ts`;
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: [`a/${noMarker}`],
      branchFiles: [`b/${noMarker}`],
      complete: true,
    }),
    { status: "overlap", files: [`b/${noMarker}`] },
  );
  // A long run of the shared marker character then a rejecting one.
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: [`a/x${"_".repeat(run)}!.ts`],
      branchFiles: ["b/unrelated_feature.ts"],
      complete: true,
    }),
    { status: "shared-code", files: [`a/x${"_".repeat(run)}!.ts`] },
  );
  // Exactly one trailing marker is stripped from each side, so both reduce
  // to `_test` repeated run - 1 times and share a stem.
  const spec = `tests/${"_test".repeat(run - 1)}.spec.ts`;
  assertEquals(
    classifyDeliveredFixOverlap({
      deliveredFiles: [`lib/${"_test".repeat(run)}.ts`],
      branchFiles: [spec],
      complete: true,
    }),
    { status: "overlap", files: [spec] },
  );
});

Deno.test("fetch: a hostile repo name is rejected promptly as unknown", async () => {
  const gh = (): Promise<string> => Promise.reject(new Error("SENTINEL"));
  const result = await fetchDeliveredFixOverlap(
    `${"a".repeat(20_000)}/${"b".repeat(20_000)}!`,
    "main",
    "feature",
    gh,
  );
  assertEquals(result.status, "unknown");
  assert(result.status === "unknown" && result.detail.includes("invalid repo"));
});
