/**
 * Shared fixtures for the Issue #5896 split-out tests: a `gh` fake that records
 * filed issues, a collector that runs `collectIdleTaskCandidates` against a
 * filed issue as GitHub would hold it, and the recorded eval replies from
 * `evals/review_scope_5896`.
 */
import type { EarlierVerdict } from "../../lib/earlier_findings.ts";
import { collectIdleTaskCandidates } from "../../lib/collect_idle_task_candidates.ts";
import { IssueCache } from "../../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../../lib/config_defaults.ts";
import {
  createIssueFetcher,
  type FindIssuesOptions,
} from "../../lib/issue_finder_common.ts";
import type { WorkerConfig } from "../../types.ts";

export const REVIEWER = "fleet-reviewer[bot]";
/** The host's GitHub user in `collectFiled`. */
export const FLEET_USER = "bot";
const CREATED_AT = "2024-04-01T00:00:00Z";

export interface Filed {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

const flagValues = (args: string[], flag: string) =>
  args.flatMap((a, i) => args[i - 1] === flag ? [a] : []);

/** `gh` fake for filing: records each created issue's title, body, labels. */
export function filingGh(
  options: { labelError?: string; firstNumber?: number } = {},
) {
  const { labelError, firstNumber = 700 } = options;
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
      const number = firstNumber + filed.length;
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
export async function collectFiled(
  filed: Filed,
  actor: string,
  overrides: Partial<WorkerConfig> = {},
) {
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
    githubUser: FLEET_USER,
    ghCommandFn: gh,
    cache: new IssueCache(cacheDir, 600),
  };
  try {
    return await collectIdleTaskCandidates(
      "owner/repo",
      { ...makeConfig(workDir), ...overrides },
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

export interface RecordedReply {
  decision: string;
  findings: unknown[];
  unrelatedIssues?: { title: string; file: string; line: number }[];
  earlierFindings?: EarlierVerdict[];
  action?: string;
  splitOutFile?: { title: string; body: string }[];
  summaryIssueLink?: string;
}

/** One arm's recorded reply to one eval case (evals/review_scope_5896). */
export async function recordedReply(
  id: string,
  role: "candidate" | "baseline" | "babysitter",
  run = "20261210",
): Promise<RecordedReply> {
  const results = JSON.parse(
    await Deno.readTextFile(
      new URL(
        `../../../../evals/review_scope_5896/results-${run}.json`,
        import.meta.url,
      ),
    ),
  );
  const arm = Object.keys(results.arms).find((name) =>
    results.arms[name].role === role
  )!;
  return results.replies[arm][id];
}
