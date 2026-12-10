/**
 * A split-out issue filed by the fleet reviewer carries `idle-task`, applied
 * at creation through `guardedLabelArgs`, never `work-on`, so the worker picks
 * it up without a human adding a label (Issue #5896).
 */
import { assert, assertEquals } from "@std/assert";
import type {
  FableReview,
  UnrelatedIssue,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { fileUnrelatedIssues } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";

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

const NOT_FOUND = "could not add label: 'idle-task' not found";

/**
 * A `gh` fake modelling GitHub: `issue create --label idle-task` fails unless
 * the label exists, and the filed issues' labels are recorded in `filed`.
 */
function fakeGh(
  opts: {
    labelExists?: boolean;
    labelCreateError?: string;
    open?: unknown[];
  } = {},
) {
  let labelExists = opts.labelExists ?? false;
  const filed: { labels: string[] }[] = [];
  let next = 100;
  const gh = (args: string[]): Promise<string> => {
    const key = `${args[0]} ${args[1]}`;
    if (key === "issue list") {
      return Promise.resolve(JSON.stringify(opts.open ?? []));
    }
    if (key === "label list") {
      return Promise.resolve(labelExists ? "idle-task\n" : "");
    }
    if (key === "api -X" || key === "label create") {
      if (opts.labelCreateError) {
        return Promise.reject(new Error(opts.labelCreateError));
      }
      labelExists = true;
      return Promise.resolve("");
    }
    if (key === "issue create") {
      const labels = labelsOf(args);
      if (labels.includes("idle-task") && !labelExists) {
        return Promise.reject(new Error(NOT_FOUND));
      }
      filed.push({ labels });
      return Promise.resolve(`https://github.com/owner/repo/issues/${next++}`);
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, filed };
}

const labelsOf = (args: string[]) =>
  args.flatMap((a, i) => args[i - 1] === "--label" ? [a] : []);

async function file(
  gh: (args: string[]) => Promise<string>,
  issues: UnrelatedIssue[],
) {
  const cacheDir = await Deno.makeTempDir();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  try {
    const result = await fileUnrelatedIssues(PR, review(issues), gh, cacheDir);
    return { result, errors };
  } finally {
    console.error = original;
    await Deno.remove(cacheDir, { recursive: true });
  }
}

Deno.test("three split-out issues are all filed labelled idle-task, never work-on", async () => {
  const { gh, filed } = fakeGh();
  const { result } = await file(gh, [issue(1), issue(2), issue(3)]);
  assertEquals(result.map((f) => f.number), [100, 101, 102]);
  assertEquals(filed.map((f) => f.labels), [
    ["idle-task"],
    ["idle-task"],
    ["idle-task"],
  ]);
});

Deno.test("a label that already exists is success: issues are still filed with idle-task", async () => {
  const { gh, filed } = fakeGh({
    labelExists: true,
    labelCreateError: ALREADY_EXISTS,
  });
  const { result, errors } = await file(gh, [issue(1), issue(2)]);
  assertEquals(result.length, 2);
  assertEquals(filed.map((f) => f.labels), [["idle-task"], ["idle-task"]]);
  assertEquals(errors, []);
});

Deno.test("any other label failure is reported and the issue is still filed, unlabelled", async () => {
  const { gh, filed } = fakeGh({
    labelCreateError: "gh label create: HTTP 403: Resource not accessible",
  });
  const { result, errors } = await file(gh, [issue(1)]);
  assertEquals(result.length, 1);
  assertEquals(filed, [{ labels: [] }]);
  assert(
    errors.some((e) => e.includes("owner/repo") && e.includes("HTTP 403")),
  );
});

Deno.test("an issue already open under the same title is linked, not recreated", async () => {
  const i = issue(1);
  const { gh, filed } = fakeGh({
    open: [{
      number: 55,
      url: "https://github.com/owner/repo/issues/55",
      title: i.title,
    }],
  });
  const { result } = await file(gh, [i]);
  assertEquals(result.map((f) => f.number), [55]);
  assertEquals(filed, []);
});
