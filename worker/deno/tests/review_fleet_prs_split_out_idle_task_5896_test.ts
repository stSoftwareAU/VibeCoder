/**
 * A split-out issue filed by the fleet reviewer carries `idle-task`, applied
 * at creation through `guardedLabelArgs`, never `work-on`, so the worker picks
 * it up without a human adding a label (Issue #5896). The label is ensured
 * once per repository per call.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type {
  FableReview,
  UnrelatedIssue,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { fileUnrelatedIssues } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { guardedLabelArgs } from "../lib/guarded_issue_labels.ts";

const PR = {
  repo: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
};

const issue = (n: number): UnrelatedIssue => ({
  title: `Split-out finding number ${n} in the guard`,
  file: "lib/guard.ts",
  line: n,
  body: `Defect ${n}.`,
});

const review = (unrelatedIssues: UnrelatedIssue[]): FableReview => ({
  summary: "ok",
  findings: [],
  testChanges: "none",
  testChangeNotes: [],
  unrelatedIssues,
  checklist: [],
});

const ALREADY_EXISTS =
  'label with name "idle-task" already exists; use `--force` to update its color and description';

/** A `gh` fake answering by argv; `labelCreate` decides the label call. */
function fakeGh(
  opts: { labelCreate?: () => string; open?: unknown[] } = {},
) {
  const calls: string[][] = [];
  let next = 100;
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    if (key === "issue list") {
      return Promise.resolve(JSON.stringify(opts.open ?? []));
    }
    if (key === "label create") {
      try {
        return Promise.resolve(opts.labelCreate?.() ?? "");
      } catch (e) {
        return Promise.reject(e);
      }
    }
    if (key === "issue create") {
      return Promise.resolve(`https://github.com/owner/repo/issues/${next++}`);
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls };
}

const labelsOf = (args: string[]) =>
  args.flatMap((a, i) => args[i - 1] === "--label" ? [a] : []);

Deno.test("three split-out issues in one repo are all filed with idle-task, never work-on, and the label is ensured once", async () => {
  const { gh, calls } = fakeGh();
  const filed = await fileUnrelatedIssues(
    PR,
    review([issue(1), issue(2), issue(3)]),
    gh,
  );
  assertEquals(filed.map((f) => f.number), [100, 101, 102]);
  const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
  assertEquals(creates.length, 3);
  for (const c of creates) {
    assertEquals(labelsOf(c), ["idle-task"]);
    assert(!c.includes("work-on"));
  }
  const labelCreates = calls.filter((c) => c[0] === "label");
  assertEquals(labelCreates.length, 1);
  const [, , name, ...rest] = labelCreates[0]!;
  assertEquals(name, "idle-task");
  assertEquals(rest.slice(-2), ["-R", "owner/repo"]);
  assert(rest.includes("--color"));
  assert(rest.includes("--description"));
  // The label exists before the first issue is created.
  const firstCreate = calls.findIndex((c) =>
    c[1] === "create" && c[0] === "issue"
  );
  assert(calls.findIndex((c) => c[0] === "label") < firstCreate);
});

Deno.test("a label that already exists is success: issues are still filed with idle-task", async () => {
  const { gh, calls } = fakeGh({
    labelCreate: () => {
      throw new Error(ALREADY_EXISTS);
    },
  });
  const filed = await fileUnrelatedIssues(PR, review([issue(1), issue(2)]), gh);
  assertEquals(filed.length, 2);
  const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
  assertEquals(creates.map(labelsOf), [["idle-task"], ["idle-task"]]);
});

Deno.test("any other label-create failure is reported and the issue is not filed", async () => {
  const { gh, calls } = fakeGh({
    labelCreate: () => {
      throw new Error("gh label create: HTTP 403: Resource not accessible");
    },
  });
  const errors: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  let filed;
  try {
    filed = await fileUnrelatedIssues(PR, review([issue(1)]), gh);
  } finally {
    console.error = original;
  }
  assertEquals(filed, []);
  assertEquals(
    calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
    0,
  );
  assert(errors.some((e) => e.includes("HTTP 403")));
});

Deno.test("an issue already open under the same title is linked, not recreated or relabelled", async () => {
  const i = issue(1);
  const { gh, calls } = fakeGh({
    open: [{
      number: 55,
      url: "https://github.com/owner/repo/issues/55",
      title: i.title,
    }],
  });
  const filed = await fileUnrelatedIssues(PR, review([i]), gh);
  assertEquals(filed.map((f) => f.number), [55]);
  assertEquals(calls.filter((c) => c[1] === "create").length, 0);
  assertEquals(calls.filter((c) => c[0] === "label").length, 0);
});

Deno.test("guardedLabelArgs refuses work-on, so the guard is the chokepoint", () => {
  assertThrows(() => guardedLabelArgs(["work-on"], "x"), Error, "work-on");
});
