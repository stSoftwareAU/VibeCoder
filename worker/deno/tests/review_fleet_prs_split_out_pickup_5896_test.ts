/**
 * End-to-end pickup of a reviewer-filed split-out issue (Issue #5896): the
 * issue `fileUnrelatedIssues` files is claimed by `collectIdleTaskCandidates`
 * at the idle-task tier without a human adding a label, because the reviewer
 * App is a trusted `idle-task` adder via `authorisedCommenters`.
 */
import { assertEquals } from "@std/assert";
import type {
  FableReview,
  UnrelatedIssue,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { fileUnrelatedIssues } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { collectIdleTaskCandidates } from "../lib/collect_idle_task_candidates.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  createIssueFetcher,
  type FindIssuesOptions,
} from "../lib/issue_finder_common.ts";
import type { WorkerConfig } from "../types.ts";

const REVIEWER = "fleet-reviewer[bot]";
const PR = {
  repo: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
};
const CREATED_AT = "2024-04-01T00:00:00Z";

const unrelated: UnrelatedIssue = {
  title: "Split-out finding in the guard",
  file: "lib/guard.ts",
  line: 12,
  body: "The guard drops an error.",
};

const review: FableReview = {
  summary: "ok",
  findings: [],
  testChanges: "none",
  testChangeNotes: [],
  unrelatedIssues: [unrelated],
  checklist: [],
};

interface Filed {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

const flagValues = (args: string[], flag: string) =>
  args.flatMap((a, i) => args[i - 1] === flag ? [a] : []);

/** `gh` fake for filing: records each created issue's title, body, labels. */
function filingGh(labelError?: string) {
  let labelExists = false;
  const filed: Filed[] = [];
  const gh = (args: string[]): Promise<string> => {
    const key = `${args[0]} ${args[1]}`;
    if (key === "issue list") return Promise.resolve("[]");
    if (key === "label list") {
      return Promise.resolve(labelExists ? "idle-task\n" : "");
    }
    if (key === "api -X" || key === "label create") {
      if (labelError) return Promise.reject(new Error(labelError));
      labelExists = true;
      return Promise.resolve("");
    }
    if (key === "issue create") {
      const labels = flagValues(args, "--label");
      if (labels.includes("idle-task") && !labelExists) {
        return Promise.reject(new Error("'idle-task' not found"));
      }
      const number = 700 + filed.length;
      filed.push({
        number,
        title: flagValues(args, "--title")[0] ?? "",
        body: flagValues(args, "--body")[0] ?? "",
        labels,
      });
      return Promise.resolve(`https://github.com/owner/repo/issues/${number}`);
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, filed };
}

async function fileReview(gh: (args: string[]) => Promise<string>) {
  const cacheDir = await Deno.makeTempDir();
  const original = console.error;
  console.error = () => {};
  try {
    return await fileUnrelatedIssues(PR, review, gh, cacheDir);
  } finally {
    console.error = original;
    await Deno.remove(cacheDir, { recursive: true });
  }
}

function makeConfig(workDir: string): WorkerConfig {
  return {
    ...buildDefaultWorkerConfig(),
    fleetPrSlots: 1,
    repos: ["owner/repo"],
    issueLabels: ["help-wanted"],
    allowedAuthors: ["alice"],
    authorisedCommenters: [REVIEWER],
    shuffleRepos: false,
    workDir,
  };
}

/** Run the collector against the filed issue as GitHub would hold it. */
async function collect(filed: Filed, actor: string) {
  const issues = filed.labels.includes("idle-task")
    ? [{
      number: filed.number,
      title: filed.title,
      url: `https://github.com/owner/repo/issues/${filed.number}`,
      assignees: [],
      labels: filed.labels.map((name) => ({ name })),
      createdAt: CREATED_AT,
      author: { login: actor },
      milestone: null,
    }]
    : [];
  const timeline = filed.labels.includes("idle-task")
    ? [{
      event: "labeled",
      label: { name: "idle-task" },
      actor: { login: actor },
      created_at: CREATED_AT,
    }]
    : [];
  const gh = (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (command.includes("issue list")) {
      return Promise.resolve(JSON.stringify(issues));
    }
    if (command.includes("issue view") && command.includes("title,body")) {
      return Promise.resolve(
        JSON.stringify({ title: filed.title, body: filed.body }),
      );
    }
    if (command.includes("timeline")) {
      return Promise.resolve(JSON.stringify(timeline));
    }
    return Promise.resolve("[]");
  };
  const cacheDir = await Deno.makeTempDir({ prefix: "split-out-pickup-" });
  const workDir = await Deno.makeTempDir({
    prefix: "split-out-pickup-workdir-",
  });
  const options: FindIssuesOptions = {
    githubUser: "bot",
    ghCommandFn: gh,
    cache: new IssueCache(cacheDir, 600),
  };
  try {
    return await collectIdleTaskCandidates(
      "owner/repo",
      makeConfig(workDir),
      options,
      [],
      [],
      createIssueFetcher(gh),
      [],
    );
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
    await Deno.remove(workDir, { recursive: true });
  }
}

Deno.test("a reviewer-filed split-out issue is claimed at the idle-task tier", async () => {
  const { gh, filed } = filingGh();
  const result = await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(result[0]!.number, filed[0]!.number);

  const candidates = await collect(filed[0]!, REVIEWER);
  assertEquals(candidates.length, 1);
  const c = candidates[0]!;
  assertEquals(c.number, filed[0]!.number);
  assertEquals(c.source, "idle-task");
  assertEquals(c.labelIndex, 299);
});

Deno.test("the same filed issue labelled by an untrusted actor is not claimed", async () => {
  const { gh, filed } = filingGh();
  await fileReview(gh);
  assertEquals(filed[0]!.labels.includes("idle-task"), true);
  assertEquals(await collect(filed[0]!, "stranger"), []);
});

Deno.test("when the label ensure fails the issue is filed unlabelled and not claimed", async () => {
  const { gh, filed } = filingGh(
    "gh label create: HTTP 403: Resource not accessible",
  );
  await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.labels, []);
  assertEquals(await collect(filed[0]!, REVIEWER), []);
});
