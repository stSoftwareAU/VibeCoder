/**
 * Tests for `pr_body_sync.ts` — refreshing a PR's body from a rewritten
 * summary on a review-fix run (Issue #3089).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  buildBundlePrSection,
  parseBundleMarker,
} from "../lib/issue_bundling.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  assemblePrBody,
  buildSummaryDigestMarker,
  PR_SUMMARY_DIGEST_PREFIX,
  prSummaryDigest,
  runPrBodySync,
  summaryDigestFromBody,
  type SyncPrBodyDeps,
  syncPrBodyFromSummary,
  type SyncPrBodyInput,
} from "../lib/pr_body_sync.ts";
import {
  assignmentIdFromBody,
  buildAssignmentIdMarker,
  buildSubAgentTierMarker,
  extractClosingIssueNumbers,
  hasGithubClosingReference,
  WORKER_PR_MARKER_PREFIX,
} from "../lib/pr_body.ts";
import { guardPrBodyProposal } from "../lib/babysitter_pr_body_guard.ts";
import { maskMarkdownCode } from "../lib/markdown_code_spans.ts";
import { runFixtureGit } from "./support/no_host_git_config.ts";
import {
  APPLIED_BUMP_NOTE_PREFIX,
  MILESTONE_CHILD_BUMP_NOTE,
} from "../lib/bump_deps.ts";
import {
  type GitCommandOptions,
  type GitCommandOutput,
  runGitCommand,
} from "../lib/git_timeout.ts";
import type { Logger, Result } from "../types.ts";
import { GITHUB_ISSUE_BODY_MAX_CHARS } from "../lib/idle_task_body_limit.ts";

const noop = () => {};
const logger: Logger = {
  info: noop,
  warn: noop,
  error: noop,
  debug: noop,
  security: noop,
  skipReason: noop,
  timing: noop,
  scanSummary: noop,
  workerSummary: noop,
};

const REPO = "owner/repo";
const PR_NUMBER = 7;
const ISSUE_NUMBER = 42;
const BEFORE_SHA = "1234567890abcdef1234567890abcdef12345678";
/** A head another run pushed after this checkout was made. */
const NEWER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const HEAD_SHA = "abcdef0123456789abcdef0123456789abcdef01";
/** The run's own worker branch — also the PR head the fixtures report. */
const BRANCH = "issue-42-fix-thing";

function marker(issueNumber: number): string {
  return `${WORKER_PR_MARKER_PREFIX}${issueNumber} -->`;
}

async function makeRepo(
  opts: { withSummary?: boolean; summary?: string; facts?: string } = {},
): Promise<string> {
  const root = await Deno.makeTempDir();
  if (opts.withSummary ?? true) {
    await Deno.mkdir(`${root}/docs/archive/pr-summaries`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/docs/archive/pr-summaries/pr-summary-${ISSUE_NUMBER}.md`,
      opts.summary ??
        `## Summary\n\nRewritten summary text. Closes #${ISSUE_NUMBER}.\n`,
    );
  }
  if (opts.facts !== undefined) {
    await Deno.mkdir(`${root}/docs/archive/pr-summaries`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/docs/archive/pr-summaries/pr-summary-${ISSUE_NUMBER}.facts.json`,
      opts.facts,
    );
  }
  return root;
}

interface GhCall {
  args: string[];
  bodyFileContent?: string;
}

/** Records every `gh` call; captures `--body-file` content before cleanup. */
function stubGh(ghCalls: GhCall[], opts: { throwOnEdit?: boolean } = {}) {
  return async (args: string[]): Promise<string> => {
    // Issue #6564: the summary read at the PR head. Absent there, so no stacked
    // child; left out of `ghCalls`, which counts what the sync does to the PR.
    if (args[0] === "api" && args[1]?.includes("/contents/")) {
      throw new Error("gh: Not Found (HTTP 404)");
    }
    if (args[0] === "pr" && args[1] === "edit") {
      const idx = args.indexOf("--body-file");
      let bodyFileContent: string | undefined;
      const bodyFilePath = idx !== -1 ? args[idx + 1] : undefined;
      if (bodyFilePath) {
        bodyFileContent = await Deno.readTextFile(bodyFilePath);
      }
      ghCalls.push({ args, bodyFileContent });
      if (opts.throwOnEdit) {
        throw new Error("gh pr edit failed");
      }
      return "";
    }
    ghCalls.push({ args });
    return "";
  };
}

interface GitStubOptions {
  diffChanged?: boolean;
  diffFails?: boolean;
  headSha?: string;
  /**
   * [ancestor, descendant] pairs for which `merge-base --is-ancestor
   * <ancestor> <descendant>` should report success (exit 0). Models real
   * git ancestry instead of a fixed answer, so a caller that swaps the two
   * SHAs gets the opposite result (PR #3353 review, round 3). Any argv not
   * in this list reports "not an ancestor" (exit 1) — fails closed, since
   * most tests never reach this branch.
   */
  ancestorPairs?: Array<[string, string]>;
  /** When true, `merge-base` itself fails (ok: false) — models exit 128 when the compared SHA is not in the local checkout. */
  mergeBaseFails?: boolean;
}

function stubGit(gitCalls: string[][], opts: GitStubOptions = {}) {
  return (
    args: string[],
    _options?: GitCommandOptions,
  ): Promise<Result<GitCommandOutput>> => {
    gitCalls.push(args);
    if (args[0] === "diff") {
      if (opts.diffFails) {
        return Promise.resolve({
          ok: false,
          error: new Error("git diff boom"),
        });
      }
      const summaryPath = args[args.length - 1] ?? "";
      return Promise.resolve({
        ok: true,
        value: {
          code: 0,
          stdout: (opts.diffChanged ?? true) ? summaryPath : "",
          stderr: "",
        },
      });
    }
    if (args[0] === "rev-parse") {
      return Promise.resolve({
        ok: true,
        value: { code: 0, stdout: `${opts.headSha ?? HEAD_SHA}\n`, stderr: "" },
      });
    }
    if (args[0] === "merge-base") {
      if (opts.mergeBaseFails) {
        return Promise.resolve({
          ok: false,
          error: new Error("fatal: Not a valid commit name"),
        });
      }
      const [ancestor, descendant] = args.slice(2);
      const isAncestor = (opts.ancestorPairs ?? []).some(
        ([a, d]) => a === ancestor && d === descendant,
      );
      return Promise.resolve({
        ok: true,
        value: { code: isAncestor ? 0 : 1, stdout: "", stderr: "" },
      });
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

function baseBody(issueNumber: number): string {
  return `## Summary\n\nOriginal summary. Closes #${issueNumber}.\n\n---\n\n` +
    `🤖 Processed by: old-worker\n${marker(issueNumber)}`;
}

function viewJson(
  body: string,
  files: string[] = [],
  headRefOid: string = HEAD_SHA,
  headRefName: string = BRANCH,
): string {
  return JSON.stringify({
    body,
    files: files.map((path) => ({ path })),
    headRefOid,
    headRefName,
  });
}

// --- assemblePrBody -------------------------------------------------------

Deno.test("assemblePrBody - uses the summary content when present", () => {
  const body = assemblePrBody({
    summaryContent: "## Summary\n\nDid the thing. Closes #42.",
    issueNumber: 42,
    extraSections: "",
    footer: "\n---\n\nfooter",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertStringIncludes(body, "Did the thing.");
  assertStringIncludes(body, "footer");
  assertStringIncludes(body, marker(42));
});

Deno.test("assemblePrBody - falls back to a minimal body when the summary is empty", () => {
  const body = assemblePrBody({
    summaryContent: "",
    issueNumber: 42,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertStringIncludes(body, "## Summary");
  assertStringIncludes(body, "Closes #42.");
});

Deno.test("assemblePrBody - appends a closing keyword when the summary lacks one", () => {
  const body = assemblePrBody({
    summaryContent: "## Summary\n\nDid the thing, no closing keyword here.",
    issueNumber: 42,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertStringIncludes(body, "Closes #42");
});

Deno.test("assemblePrBody - criteria-less Part of preserves the non-closing decision", () => {
  for (
    const [summary, closes] of [
      ["Part of #42", false],
      ["Part of\n#42", false],
      ["Part of #42. Example: `Closes #42`", false],
      ["Part of #42\n\n```text\nCloses #42\n```", false],
      ["`Part of #42`", true],
      ["```text\nPart of #42\n```", true],
      ["Part of #99", true],
      ["Refs #42", true],
      ["Finished the change", true],
      ["Part of #42. Closes #42", true],
      [
        "Part of #42\n\n## Acceptance Criteria\n\n- **met** — done — evidence: test",
        true,
      ],
    ] as const
  ) {
    const body = assemblePrBody({
      summaryContent: summary,
      issueNumber: 42,
      extraSections: "",
      footer: "footer",
      summaryDigest: "deadbeef",
      subAgentTier: undefined,
    });
    assertEquals(hasGithubClosingReference(body, 42), closes, summary);
    assertStringIncludes(body, marker(42));
    assertStringIncludes(body, buildSummaryDigestMarker("deadbeef"));
    assertEquals(body.includes("## Not closing #42"), false);
  }
});

Deno.test("assemblePrBody - partial and missing still withhold closure beside Part of", () => {
  for (const status of ["partial", "missing"]) {
    const body = assemblePrBody({
      summaryContent:
        `Part of #42\n\n## Acceptance Criteria\n\n- **${status}** — unfinished — reason: outstanding`,
      issueNumber: 42,
      extraSections: "",
      footer: "",
      summaryDigest: "deadbeef",
      subAgentTier: undefined,
    });
    assertEquals(hasGithubClosingReference(body, 42), false);
    assertStringIncludes(body, "## Not closing #42");
    assertStringIncludes(body, "unfinished");
  }
});

Deno.test("assemblePrBody - babysitter and body sync agree for Part-of-only summary", () => {
  const summary = "## Summary\n\nPart of #42";
  const body = assemblePrBody({
    summaryContent: summary,
    issueNumber: 42,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  const guarded = guardPrBodyProposal({
    proposal: summary,
    summary,
    liveBody: body,
    repo: REPO,
    headRefName: BRANCH,
  });
  assertEquals(hasGithubClosingReference(body, 42), false);
  assertEquals(hasGithubClosingReference(guarded, 42), false);
});

Deno.test("assemblePrBody - records the summary digest marker right after the worker marker", () => {
  const digest = "a".repeat(64);
  const body = assemblePrBody({
    summaryContent: "## Summary\n\nDid the thing. Closes #42.",
    issueNumber: 42,
    extraSections: "",
    footer: "\n---\n\nfooter",
    summaryDigest: digest,
    subAgentTier: undefined,
  });
  const markerIdx = body.indexOf(marker(42));
  const digestMarker = buildSummaryDigestMarker(digest);
  const digestIdx = body.indexOf(digestMarker);
  assert(markerIdx !== -1, "expected worker marker to be present");
  assert(digestIdx !== -1, "expected digest marker to be present");
  assert(
    digestIdx > markerIdx,
    "expected digest marker to follow the worker marker",
  );
  assertEquals(
    body.slice(markerIdx + marker(42).length, digestIdx + digestMarker.length)
      .trim(),
    digestMarker,
  );
  assertEquals(summaryDigestFromBody(body), digest);
});

// --- Issue #4808: a closing keyword inside Markdown code does not count ----

Deno.test("assemblePrBody - a close held only in a code span is re-asserted in prose (Issue #4808)", () => {
  const body = assemblePrBody({
    summaryContent:
      "## Summary\n\nDid the thing, see `Closes #42` for the form.",
    issueNumber: 42,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertEquals(
    extractClosingIssueNumbers(maskMarkdownCode(body)).includes(42),
    true,
  );
});

Deno.test("assemblePrBody - a withheld closure is not re-asserted by the appender (Issue #4808)", () => {
  const body = assemblePrBody({
    summaryContent:
      "## Summary\n\nDid part of the thing.\n\n## Acceptance Criteria\n\n" +
      "- **partial** — Deliver the CLI — evidence: one path — reason: another remains",
    issueNumber: 42,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertStringIncludes(body, "## Not closing #42");
  assertEquals(
    extractClosingIssueNumbers(maskMarkdownCode(body)).includes(42),
    false,
  );
});

// --- Issue #4783: closing keywords the summary quotes for another issue -----

const GOVERNING_ISSUE = 4637;

/** A summary whose one met criterion quotes a closing keyword for #4674. */
function quotingSummary(lead: string): string {
  return `## Summary\n\nDid the thing.${lead}\n\n` +
    "## Acceptance Criteria\n\n" +
    "- **met** — final body and GitHub closing references do not close #4674 — " +
    "evidence: `x` — reviewer: met\n";
}

Deno.test("assemblePrBody - Issue #4783: a summary quoting another issue's closing keyword does not close it", () => {
  const body = assemblePrBody({
    summaryContent: quotingSummary(""),
    issueNumber: GOVERNING_ISSUE,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  // Only the appended governing reference closes an issue.
  assertEquals(extractClosingIssueNumbers(body), [GOVERNING_ISSUE]);
  assertStringIncludes(body, "#4674");
  assertStringIncludes(body, "do not `close` #4674");
});

Deno.test("assemblePrBody - Issue #4783: the governing issue's own closing keyword is kept unwrapped", () => {
  const body = assemblePrBody({
    summaryContent: quotingSummary("\n\nCloses #4637."),
    issueNumber: GOVERNING_ISSUE,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertEquals(extractClosingIssueNumbers(body), [GOVERNING_ISSUE]);
  assertStringIncludes(body, "Closes #4637");
  assertStringIncludes(body, "do not `close` #4674");
});

Deno.test("assemblePrBody - Issue #4783: a withheld close quotes unmet criteria without closing another issue", () => {
  const summary = "## Summary\n\nPart of #4637. Partial delivery.\n\n" +
    "## Acceptance Criteria\n\n" +
    "- **missing** — final body and GitHub closing references do not close #4674 — " +
    "reason: the export is absent\n";
  const body = assemblePrBody({
    summaryContent: summary,
    issueNumber: GOVERNING_ISSUE,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertEquals(extractClosingIssueNumbers(body), []);
  assertStringIncludes(body, "Part of #4637");
  assertStringIncludes(body, "do not `close` #4674");
});

Deno.test("assemblePrBody - Issue #4783: colon and full-URL closing forms for another issue are neutralised", () => {
  const summary = "## Summary\n\nDid the thing.\n\n" +
    "## Acceptance Criteria\n\n" +
    "- **met** — do not close: #4674 and never Closes https://github.com/o/r/issues/4674 — " +
    "evidence: `x` — reviewer: met\n";
  const body = assemblePrBody({
    summaryContent: summary,
    issueNumber: GOVERNING_ISSUE,
    extraSections: "",
    footer: "",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertEquals(extractClosingIssueNumbers(body), [GOVERNING_ISSUE]);
  assertStringIncludes(body, "do not `close`: #4674");
  assertStringIncludes(body, "`Closes` https://github.com/o/r/issues/4674");
  assertEquals(/close[sd]?\s*:\s*#4674/i.test(body), false);
  assertEquals(/closes\s+https:\/\//.test(body), false);
});

// --- subAgentTier (Issue #3403) --------------------------------------------

/** Every occurrence of the sub-agent tier marker in `body`. */
function tierMarkerOccurrences(body: string): string[] {
  return body.match(/<!-- vibe-sub-agent-tier tier="[a-z]+" -->/g) ?? [];
}

Deno.test("assemblePrBody - carries exactly one tier marker, even when the summary quotes a different one", () => {
  const body = assemblePrBody({
    summaryContent: `## Summary\n\nQuoting the marker: ${
      buildSubAgentTierMarker("sonnet")
    }\n\nDid the thing. Closes #42.`,
    issueNumber: 42,
    extraSections: "",
    footer: "\n---\n\nfooter",
    summaryDigest: "deadbeef",
    subAgentTier: "haiku",
  });
  assertEquals(tierMarkerOccurrences(body), [buildSubAgentTierMarker("haiku")]);
});

Deno.test("assemblePrBody - carries no tier marker when subAgentTier is undefined", () => {
  const body = assemblePrBody({
    summaryContent: "## Summary\n\nDid the thing. Closes #42.",
    issueNumber: 42,
    extraSections: "",
    footer: "\n---\n\nfooter",
    summaryDigest: "deadbeef",
    subAgentTier: undefined,
  });
  assertEquals(tierMarkerOccurrences(body), []);
});

// --- prSummaryDigest / summaryDigestFromBody -------------------------------

Deno.test("prSummaryDigest - produces 64 lowercase hex characters", async () => {
  const digest = await prSummaryDigest("## Summary\n\nSome content.\n");
  assertEquals(digest.length, 64);
  assert(
    /^[0-9a-f]{64}$/.test(digest),
    `expected lowercase hex, got ${digest}`,
  );
});

Deno.test("prSummaryDigest - same content yields the same digest", async () => {
  const a = await prSummaryDigest("## Summary\n\nSame content.\n");
  const b = await prSummaryDigest("## Summary\n\nSame content.\n");
  assertEquals(a, b);
});

Deno.test("prSummaryDigest - different content yields a different digest", async () => {
  const a = await prSummaryDigest("## Summary\n\nContent A.\n");
  const b = await prSummaryDigest("## Summary\n\nContent B.\n");
  assert(a !== b);
});

Deno.test("summaryDigestFromBody - returns undefined when no marker is present", () => {
  assertEquals(summaryDigestFromBody(baseBody(ISSUE_NUMBER)), undefined);
});

Deno.test("summaryDigestFromBody - ignores a malformed marker (not 64 hex characters)", () => {
  const body = `${
    baseBody(ISSUE_NUMBER)
  }\n${PR_SUMMARY_DIGEST_PREFIX}abc123" -->`;
  assertEquals(summaryDigestFromBody(body), undefined);
});

Deno.test("summaryDigestFromBody - the last occurrence wins when the summary quotes an earlier marker", () => {
  const earlier = "b".repeat(64);
  const real = "c".repeat(64);
  const body =
    `## Summary\n\nQuoting an old marker: ${
      buildSummaryDigestMarker(earlier)
    }\n\n` +
    `${baseBody(ISSUE_NUMBER)}\n${buildSummaryDigestMarker(real)}`;
  assertEquals(summaryDigestFromBody(body), real);
});

// --- syncPrBodyFromSummary -------------------------------------------------

Deno.test("sync - summary changed: edits the PR once with the refreshed body", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    assertEquals(ghCalls.length, 1);
    const editCall = ghCalls[0];
    assert(editCall, "expected one gh call to have been recorded");
    assertEquals(editCall.args[0], "pr");
    assertEquals(editCall.args[1], "edit");
    const newBody = editCall.bodyFileContent ?? "";
    assertStringIncludes(newBody, "Rewritten summary text.");
    assertStringIncludes(newBody, marker(ISSUE_NUMBER));
    assertStringIncludes(newBody, "Processed by:");
    assertStringIncludes(newBody, `Closes #${ISSUE_NUMBER}`);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync repair preserves Part of without closure entries", async () => {
  const summary = "## Summary\n\nPart of #42";
  const repoPath = await makeRepo({ summary });
  try {
    const pr = { body: baseBody(ISSUE_NUMBER) };
    const result = await syncPrBodyFromSummary({
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath,
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    }, {
      runGhCommand: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return viewJson(pr.body, ["src/a.ts"]);
        }
        if (args[0] === "pr" && args[1] === "edit") {
          const bodyFileIndex = args.indexOf("--body-file");
          const bodyFilePath = bodyFileIndex < 0
            ? undefined
            : args[bodyFileIndex + 1];
          if (!bodyFilePath) throw new Error("missing PR body file");
          pr.body = await Deno.readTextFile(bodyFilePath);
          return "";
        }
        if (args[0] === "api" && args[1]?.includes("/contents/")) {
          throw new Error("gh: Not Found (HTTP 404)");
        }
        throw new Error(`unexpected gh command: ${args.join(" ")}`);
      },
      runGitCommand: stubGit([], { diffChanged: true }),
      logger,
    });
    assert(result.ok);
    const body = pr.body;
    assertStringIncludes(body, "Part of #42");
    assertEquals(hasGithubClosingReference(body, 42), false);
    const guarded = guardPrBodyProposal({
      proposal: body,
      summary,
      liveBody: pr.body,
      repo: REPO,
      headRefName: BRANCH,
    });
    assertEquals(hasGithubClosingReference(guarded, 42), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync repair keeps a partial criterion from closing the issue (Issue #4644)", async () => {
  const summary =
    `## Summary\n\nCloses #${ISSUE_NUMBER}\n\n## Acceptance Criteria\n\n` +
    "- **partial** — Deliver the CLI — evidence: one path — reason: another remains";
  const repoPath = await makeRepo({ summary });
  try {
    const calls: GhCall[] = [];
    const result = await syncPrBodyFromSummary({
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath,
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    }, {
      runGhCommand: (args) =>
        args[0] === "pr" && args[1] === "view"
          ? Promise.resolve(viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]))
          : stubGh(calls)(args),
      runGitCommand: stubGit([], { diffChanged: true }),
      logger,
    });
    assert(result.ok);
    const body = calls[0]?.bodyFileContent ?? "";
    assertStringIncludes(body, `Part of #${ISSUE_NUMBER}`);
    assertStringIncludes(body, "Deliver the CLI");
    assertEquals(/(?:closes|fixes|resolves)\s+#42\b/i.test(body), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a legacy body with no tier marker gets none added (Issue #3403)", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          // `baseBody` carries no summary-digest marker and no tier marker —
          // the legacy shape from before either existed.
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(ghCalls.length, 1);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertEquals(tierMarkerOccurrences(newBody), []);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a live body carrying the haiku tier marker rebuilds with exactly one haiku marker (Issue #3403)", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    // An OLD digest, so the recorded digest differs from the current
    // summary file's content and the sync proceeds via the digest path
    // (not the legacy before-push-SHA path).
    const oldDigest = "0".repeat(64);
    const liveBody = `${baseBody(ISSUE_NUMBER)}\n${
      buildSummaryDigestMarker(oldDigest)
    }\n${buildSubAgentTierMarker("haiku")}`;
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody, ["src/a.ts"]));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(ghCalls.length, 1);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertEquals(tierMarkerOccurrences(newBody), [
      buildSubAgentTierMarker("haiku"),
    ]);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - summary unchanged: skips without editing", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(baseBody(ISSUE_NUMBER)));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: false }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "summary unchanged",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - no worker marker: skips without editing or diffing", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            // Not the run's branch: a PR nobody authored with the worker
            // stays skipped even though its body is marker-less (Issue #3804).
            viewJson(
              "## Summary\n\nA PR nobody authored with the worker.",
              [],
              HEAD_SHA,
              "feature/hand-raised",
            ),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "no worker marker",
      });
    }
    assertEquals(ghCalls.length, 0);
    assertEquals(gitCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

// --- Issue #3804: adopting an agent-raised PR on the run's own branch -------

/** An agent's own draft: marker-less, closing the issue, with a closure block. */
const AGENT_DRAFT = "## Summary\n\nAgent draft. Closes #42.\n\n" +
  "## Test Plan\n\n- ran the tests\n\nCloses #42\n";

Deno.test("syncPrBodyFromSummary - Issue #3804: adopts a marker-less agent draft on the run's own branch", async () => {
  const repoPath = await makeRepo({
    summary: criterionSummary("missing", "missing"),
  });
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const issueCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(AGENT_DRAFT, ["src/a.ts"]));
        }
        if (args[0] === "issue") {
          issueCalls.push(args);
          if (args[1] === "view") return Promise.resolve(GAP_ISSUE_JSON);
          if (args[1] === "list") return Promise.resolve("[]");
          if (args[1] === "create") {
            return Promise.resolve("https://github.com/owner/repo/issues/99\n");
          }
          return Promise.resolve("");
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls),
      logger,
    };

    // No beforeSha: adoption must not need the before-push SHA.
    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        workerName: "worker-a",
        githubUser: "ghuser",
        branchName: BRANCH,
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    assertEquals(ghCalls.length, 1);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, marker(ISSUE_NUMBER));
    assert(
      summaryDigestFromBody(newBody) !== undefined,
      "expected the summary-digest marker in the adopted body",
    );
    assertStringIncludes(newBody, `Part of #${ISSUE_NUMBER}`);
    assertStringIncludes(newBody, `## Not closing #${ISSUE_NUMBER}`);
    assertEquals(newBody.includes(`Closes #${ISSUE_NUMBER}`), false);
    // Issue #4146: the gap is never filed as a follow-up issue.
    assertEquals(issueCalls.filter((args) => args[1] === "create").length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #3804: does not adopt when the head is another worker branch", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(AGENT_DRAFT, [], HEAD_SHA, "issue-42-fix-thing"),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit([]),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        workerName: "worker-a",
        githubUser: "ghuser",
        branchName: "issue-99-other",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "no worker marker",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #3804: does not adopt a marker-less PR on a non-worker branch", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(
              AGENT_DRAFT,
              [],
              HEAD_SHA,
              "feature/not-a-worker-branch",
            ),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit([]),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        workerName: "worker-a",
        githubUser: "ghuser",
        branchName: "feature/not-a-worker-branch",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "no worker marker",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #3804: adoptOnly leaves a body that already carries the marker", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          // A stale digest: a rebuild would edit this body, adoptOnly must not.
          return Promise.resolve(viewJson(bodyRecording("0".repeat(64))));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit([]),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        workerName: "worker-a",
        githubUser: "ghuser",
        branchName: BRANCH,
        adoptOnly: true,
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "worker marker present",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

// --- Issue #4712: adoption reads the summary committed at the pushed head ---

/** The uncommitted recovery edit that must never reach an adopted body. */
const UNCOMMITTED_MARKER = "UNCOMMITTED-FIX";
const COMMITTED_TEXT = "Committed summary text. Closes #42.";
const SUMMARY_REL = `docs/archive/pr-summaries/pr-summary-${ISSUE_NUMBER}.md`;

/** Runs `git` in `cwd`; throws on a failed call or a non-zero exit. */
async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const run = await runFixtureGit(args, { cwd });
  if (!run.ok) throw run.error;
  if (run.value.code !== 0) {
    throw new Error(`git ${args.join(" ")}: ${run.value.stderr}`);
  }
  return run.value.stdout.trim();
}

/**
 * A real checkout on `BRANCH`. By default the summary is committed at HEAD;
 * the working tree then holds an uncommitted rewrite carrying
 * `UNCOMMITTED_MARKER`. With `commitSummary: false` HEAD has no summary at all.
 */
async function committedSummaryRepo(
  opts: { commitSummary?: boolean } = {},
): Promise<{ repoPath: string; headSha: string }> {
  const repoPath = await Deno.makeTempDir({ prefix: "pr-body-sync-4712-" });
  await gitIn(repoPath, "init", "-q", "-b", BRANCH);
  // CI runners have no global git identity.
  await gitIn(repoPath, "config", "user.name", "Test");
  await gitIn(repoPath, "config", "user.email", "test@example.com");
  await Deno.writeTextFile(`${repoPath}/README.md`, "base\n");
  await gitIn(repoPath, "add", "-A");
  await gitIn(repoPath, "commit", "-q", "-m", "base");
  await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
    recursive: true,
  });
  if (opts.commitSummary ?? true) {
    await Deno.writeTextFile(
      `${repoPath}/${SUMMARY_REL}`,
      `## Summary\n\n${COMMITTED_TEXT}\n`,
    );
    await gitIn(repoPath, "add", "-A");
    await gitIn(repoPath, "commit", "-q", "-m", "summary");
  }
  await Deno.writeTextFile(
    `${repoPath}/${SUMMARY_REL}`,
    `## Summary\n\n${UNCOMMITTED_MARKER} rewritten text. Closes #42.\n`,
  );
  const headSha = await gitIn(repoPath, "rev-parse", "HEAD");
  return { repoPath, headSha };
}

/** A `git` that runs for real, except `ls-remote`, which reports `remote`. */
function realGitWithRemote(
  remote: Result<GitCommandOutput>,
): typeof runGitCommand {
  return (args, options) =>
    args[0] === "ls-remote"
      ? Promise.resolve(remote)
      : runGitCommand(args, options);
}

/** `ls-remote` output naming `sha` as the pushed head of `BRANCH`. */
function remoteAt(sha: string): Result<GitCommandOutput> {
  return {
    ok: true,
    value: { code: 0, stdout: `${sha}\trefs/heads/${BRANCH}\n`, stderr: "" },
  };
}

/** Deps for an adoption: the PR view is marker-less at `headSha`. */
function adoptionDeps(
  ghCalls: GhCall[],
  headSha: string,
  remote: Result<GitCommandOutput>,
): SyncPrBodyDeps {
  return {
    runGhCommand: (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve(viewJson(AGENT_DRAFT, [], headSha));
      }
      return stubGh(ghCalls)(args);
    },
    runGitCommand: realGitWithRemote(remote),
    logger,
  };
}

/** Input for adopting `BRANCH`, pinned to `committedHeadSha` when given. */
function adoptionInput(
  repoPath: string,
  committedHeadSha?: string,
): SyncPrBodyInput {
  return {
    repo: REPO,
    prNumber: PR_NUMBER,
    repoPath,
    beforeSha: undefined,
    workerName: "worker-a",
    githubUser: "ghuser",
    branchName: BRANCH,
    adoptOnly: true,
    ...(committedHeadSha === undefined ? {} : { committedHeadSha }),
  };
}

Deno.test("syncPrBodyFromSummary - Issue #4712: an adopted body is built from the summary committed at the pushed head", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, headSha, remoteAt(headSha)),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    assertEquals(ghCalls.length, 1);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, COMMITTED_TEXT);
    assertEquals(newBody.includes(UNCOMMITTED_MARKER), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - committed adoption leaves an uncommitted evidence image path unchanged", async () => {
  const { repoPath } = await committedSummaryRepo();
  try {
    const imagePath = "evidence/screenshot.png";
    await Deno.writeTextFile(
      `${repoPath}/${SUMMARY_REL}`,
      `## Summary\n\n${COMMITTED_TEXT}\n\n![Evidence](${imagePath})\n`,
    );
    await gitIn(repoPath, "add", SUMMARY_REL);
    await gitIn(repoPath, "commit", "-q", "-m", "summary with image");
    const headSha = await gitIn(repoPath, "rev-parse", "HEAD");
    await Deno.mkdir(`${repoPath}/evidence`);
    await Deno.writeFile(`${repoPath}/${imagePath}`, new Uint8Array([1]));
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, headSha, remoteAt(headSha)),
    );
    assert(result.ok);
    assertEquals(ghCalls.length, 1);
    assertStringIncludes(
      ghCalls[0]?.bodyFileContent ?? "",
      `![Evidence](${imagePath})`,
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - committed adoption resolves images against the pushed commit", async () => {
  const { repoPath } = await committedSummaryRepo();
  try {
    await Deno.mkdir(`${repoPath}/evidence`);
    await Deno.writeFile(
      `${repoPath}/evidence/committed.png`,
      new Uint8Array([1]),
    );
    await Deno.writeTextFile(
      `${repoPath}/${SUMMARY_REL}`,
      `## Summary\n\n${COMMITTED_TEXT}\n\n![Committed](committed.png)\n\n![Uncommitted](evidence/uncommitted.png)\n`,
    );
    await gitIn(repoPath, "add", SUMMARY_REL, "evidence/committed.png");
    await gitIn(repoPath, "commit", "-q", "-m", "committed evidence");
    const headSha = await gitIn(repoPath, "rev-parse", "HEAD");
    await Deno.writeFile(
      `${repoPath}/evidence/uncommitted.png`,
      new Uint8Array([2]),
    );
    const calls: GhCall[] = [];
    const deps = adoptionDeps(calls, headSha, remoteAt(headSha));
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      {
        ...deps,
        runGhCommand: (args) =>
          args[0] === "pr" && args[1] === "view"
            ? Promise.resolve(
              viewJson(AGENT_DRAFT, ["evidence/committed.png"], headSha),
            )
            : stubGh(calls)(args),
      },
    );
    assert(result.ok);
    const body = calls[0]?.bodyFileContent ?? "";
    assertStringIncludes(
      body,
      `https://github.com/${REPO}/raw/${headSha}/evidence/committed.png`,
    );
    assertStringIncludes(body, "![Uncommitted](evidence/uncommitted.png)");
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - committed image listing failure prevents publication", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const calls: GhCall[] = [];
    const deps = adoptionDeps(calls, headSha, remoteAt(headSha));
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      {
        ...deps,
        runGitCommand: (args, options) =>
          args[0] === "ls-tree" && args.includes("-r")
            ? Promise.resolve({
              ok: true,
              value: { code: 128, stdout: "", stderr: "tree unavailable" },
            })
            : deps.runGitCommand(args, options),
      },
    );
    assert(!result.ok);
    assertStringIncludes(result.error.message, "tree unavailable");
    assertEquals(calls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: without committedHeadSha the working-tree summary is still read", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath),
      adoptionDeps(ghCalls, headSha, remoteAt(headSha)),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(ghCalls.length, 1);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, UNCOMMITTED_MARKER);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: skips when the pushed head moved, leaving the body untouched", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, headSha, remoteAt("1".repeat(40))),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "pushed head moved",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: skips when the pushed head cannot be verified, leaving the body untouched", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, headSha, {
        ok: false,
        error: new Error("fatal: unable to access 'origin'"),
      }),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "pushed head could not be verified",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: skips when the committed head has no summary, leaving the body untouched", async () => {
  const { repoPath, headSha } = await committedSummaryRepo({
    commitSummary: false,
  });
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, headSha, remoteAt(headSha)),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "summary not committed at the pushed head",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: a failed read of the committed object is an error and leaves the body untouched", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    // Well-formed, but not an object in this repository.
    const absentSha = "f".repeat(40);
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, absentSha),
      adoptionDeps(ghCalls, headSha, remoteAt(headSha)),
    );

    assertEquals(result.ok, false);
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

/** A logger that records each `warn` call. */
function warnRecorder(): {
  logger: Logger;
  warns: Array<{ message: string; context: unknown }>;
} {
  const warns: Array<{ message: string; context: unknown }> = [];
  return {
    logger: {
      ...logger,
      warn: (message: string, context?: unknown) => {
        warns.push({ message, context });
      },
    },
    warns,
  };
}

Deno.test("syncPrBodyFromSummary - Issue #4712: skips when the checkout moved off the committed head", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    // A later commit moves the checkout off the head the body was built from.
    await Deno.writeTextFile(`${repoPath}/README.md`, "moved\n");
    await gitIn(repoPath, "add", "README.md");
    await gitIn(repoPath, "commit", "-q", "-m", "move head");
    const movedSha = await gitIn(repoPath, "rev-parse", "HEAD");
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      adoptionDeps(ghCalls, movedSha, remoteAt(headSha)),
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "checkout moved off the committed head",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - allowing a local head ahead still rejects a head outside the committed lineage", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    await gitIn(repoPath, "restore", SUMMARY_REL);
    await gitIn(repoPath, "checkout", "-q", "-b", "diverged", `${headSha}~1`);
    await Deno.writeTextFile(`${repoPath}/README.md`, "diverged\n");
    await gitIn(repoPath, "add", "README.md");
    await gitIn(repoPath, "commit", "-q", "-m", "Diverged local work");
    const localSha = await gitIn(repoPath, "rev-parse", "HEAD");
    const calls: GhCall[] = [];
    const result = await syncPrBodyFromSummary(
      { ...adoptionInput(repoPath, headSha), allowLocalHeadAhead: true },
      adoptionDeps(calls, localSha, remoteAt(headSha)),
    );
    assert(result.ok);
    assertEquals(result.value, {
      status: "skipped",
      reason: "checkout does not extend the committed head",
    });
    assertEquals(calls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - rejects a failed lineage check", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    await gitIn(repoPath, "restore", SUMMARY_REL);
    await Deno.writeTextFile(`${repoPath}/README.md`, "local work\n");
    await gitIn(repoPath, "add", "README.md");
    await gitIn(repoPath, "commit", "-q", "-m", "Local work");
    const localSha = await gitIn(repoPath, "rev-parse", "HEAD");
    const calls: GhCall[] = [];
    const deps = adoptionDeps(calls, localSha, remoteAt(headSha));
    const result = await syncPrBodyFromSummary(
      { ...adoptionInput(repoPath, headSha), allowLocalHeadAhead: true },
      {
        ...deps,
        runGitCommand: (args, options) =>
          args[0] === "merge-base"
            ? Promise.resolve({
              ok: false,
              error: new Error("lineage check failed"),
            })
            : deps.runGitCommand(args, options),
      },
    );
    assert(result.ok);
    assertEquals(result.value, {
      status: "skipped",
      reason: "checkout does not extend the committed head",
    });
    assertEquals(calls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: a non-zero ls-remote exit is not proof of the pushed head", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const { logger: recording, warns } = warnRecorder();
    const deps = adoptionDeps(ghCalls, headSha, {
      ok: true,
      // Stdout names the committed head, so only the exit code can refuse it.
      value: {
        code: 128,
        stdout: `${headSha}\trefs/heads/${BRANCH}\n`,
        stderr: "fatal: could not read from remote",
      },
    });
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      { ...deps, logger: recording },
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "pushed head could not be verified",
      });
    }
    assertEquals(ghCalls.some((c) => c.args[1] === "edit"), false);
    assertEquals(warns.length, 1);
    assertEquals(warns[0]?.context, { repo: REPO, prNumber: PR_NUMBER });
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("syncPrBodyFromSummary - Issue #4712: a moved pushed head is logged with both heads", async () => {
  const { repoPath, headSha } = await committedSummaryRepo();
  try {
    const ghCalls: GhCall[] = [];
    const { logger: recording, warns } = warnRecorder();
    const otherHead = "1".repeat(40);
    const result = await syncPrBodyFromSummary(
      adoptionInput(repoPath, headSha),
      {
        ...adoptionDeps(ghCalls, headSha, remoteAt(otherHead)),
        logger: recording,
      },
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(warns.length, 1);
    assertEquals(warns[0]?.context, {
      repo: REPO,
      prNumber: PR_NUMBER,
      committedHeadSha: headSha,
      remoteHead: otherHead,
    });
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

// --- issueNumberFromMarker: quoted markers in the summary (PR #3353 review) ---

Deno.test("sync - a summary quoting an earlier numeric worker marker is not mistaken for this PR's issue", async () => {
  const repoPath = await makeRepo(); // writes pr-summary-42.md only
  try {
    const quotedMarker = marker(7);
    const liveBody =
      `## Summary\n\nThe marker \`${quotedMarker}\` records the issue.\n\n` +
      `---\n\n🤖 Processed by: old-worker\n${marker(ISSUE_NUMBER)}`;
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    // Pre-fix: issueNumberFromMarker took the FIRST occurrence (7), which
    // has no pr-summary-7.md file, so the broken code would report
    // {status: "skipped", reason: "summary file deleted"} instead.
    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, "Rewritten summary text.");
    assertStringIncludes(newBody, `Closes #${ISSUE_NUMBER}`);
    assertEquals(newBody.includes("Closes #7"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a non-numeric placeholder marker in the summary does not block the real marker", async () => {
  const repoPath = await makeRepo();
  try {
    const placeholder = "<!-- vibe-worker-issue-N -->";
    const liveBody =
      `## Summary\n\nThe marker \`${placeholder}\` records the issue.\n\n` +
      `---\n\n🤖 Processed by: old-worker\n${marker(ISSUE_NUMBER)}`;
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    // Pre-fix: issueNumberFromMarker stopped at the FIRST occurrence of the
    // prefix (the placeholder), whose digits regex failed to match "N", so
    // the broken code would report {status: "skipped", reason: "no worker
    // marker"} instead of reaching the real marker that follows it.
    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

// --- checkout freshness vs the PR's remote head (PR #3353 review) ------------

Deno.test("sync - checkout HEAD differs from the PR's remote head: skips without editing", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          // A concurrent run pushed a newer head after this checkout was
          // made — the remote's headRefOid no longer matches this
          // checkout's local HEAD (which the git stub reports as
          // HEAD_SHA below).
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), [], NEWER_SHA),
          );
        }
        return stubGh(ghCalls)(args);
      },
      // Trap for a swapped argument order (PR #3353 review, round 3): the
      // real ancestry here is "local HEAD_SHA is behind NEWER_SHA", so the pair
      // below only matches if the production code were to call merge-base with
      // the two SHAs swapped — which would wrongly report "is an ancestor" and
      // make this test edit instead of skip.
      runGitCommand: stubGit(gitCalls, {
        diffChanged: true,
        ancestorPairs: [[HEAD_SHA, NEWER_SHA]],
      }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "checkout is not the PR head",
      });
    }
    assertEquals(ghCalls.length, 0);
    assertEquals(
      gitCalls.find((call) => call[0] === "merge-base"),
      ["merge-base", "--is-ancestor", NEWER_SHA, HEAD_SHA],
      "expected the remote (older) head to be checked as the ancestor argument",
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - PR's reported head lags behind this checkout's own verified push: still edits (PR #3353 review, round 2)", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          // GitHub's API has not yet caught up with the push this run just
          // made and verified against the remote: it still reports the
          // PRE-push SHA as headRefOid, while local HEAD is already at the
          // pushed HEAD_SHA (an ancestor relationship, not a divergence).
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), [], BEFORE_SHA),
          );
        }
        return stubGh(ghCalls)(args);
      },
      // Only [BEFORE_SHA, HEAD_SHA] (the remote's stale head is an ancestor
      // of our own verified push) answers "is an ancestor" — a swapped argv
      // would miss this pair, fall through to the default "not an ancestor",
      // and skip instead of editing (PR #3353 review, round 3).
      runGitCommand: stubGit(gitCalls, {
        diffChanged: true,
        ancestorPairs: [[BEFORE_SHA, HEAD_SHA]],
      }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    assertEquals(
      gitCalls.find((call) => call[0] === "merge-base"),
      ["merge-base", "--is-ancestor", BEFORE_SHA, HEAD_SHA],
      "expected the PR's reported (stale) head checked as the ancestor argument",
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - merge-base itself fails: skips without editing (PR #3353 review, round 3)", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          // Remote reports a head that is not reachable from this shallow
          // or stale local checkout at all — merge-base can't even compare
          // them (git exits 128, "fatal: Not a valid commit name").
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), [], NEWER_SHA),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, {
        diffChanged: true,
        mergeBaseFails: true,
      }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "checkout is not the PR head",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - no before-push SHA: skips without editing", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(baseBody(ISSUE_NUMBER)));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "no before-push sha",
      });
    }
    assertEquals(ghCalls.length, 0);
    assertEquals(gitCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - gh pr edit throws: returns an error Result", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]),
          );
        }
        return stubGh(ghCalls, { throwOnEdit: true })(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "Failed to update PR");
    }
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - git diff fails: returns an error Result", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(baseBody(ISSUE_NUMBER)));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffFails: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "Failed to diff");
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - carries over the milestone section and bump-skip note from the existing body", async () => {
  const repoPath = await makeRepo();
  try {
    const existingBody =
      `## Summary\n\nOriginal summary. Closes #${ISSUE_NUMBER}.\n\n` +
      `\n## Milestone\nPart of milestone "Great Milestone" (branch \`milestone/great\`).\n\n` +
      `\n${MILESTONE_CHILD_BUMP_NOTE}\n\n---\n\n🤖 Processed by: old-worker\n${
        marker(ISSUE_NUMBER)
      }`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(existingBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    const editCall = ghCalls[0];
    assert(editCall, "expected one gh call to have been recorded");
    const newBody = editCall.bodyFileContent ?? "";
    assertStringIncludes(newBody, "Great Milestone");
    assertStringIncludes(newBody, MILESTONE_CHILD_BUMP_NOTE);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - carries over the applied-bump note from the existing body", async () => {
  const repoPath = await makeRepo();
  try {
    const appliedLine = `${APPLIED_BUMP_NOTE_PREFIX} (deadbee; \`deno.lock\`)`;
    const existingBody =
      `## Summary\n\nOriginal summary. Closes #${ISSUE_NUMBER}.\n` +
      `\n${appliedLine}\n\n---\n\n🤖 Processed by: old-worker\n${
        marker(ISSUE_NUMBER)
      }`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(existingBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    const editCall = ghCalls[0];
    assert(editCall, "expected one gh call to have been recorded");
    const newBody = editCall.bodyFileContent ?? "";
    assertStringIncludes(newBody, `\n${appliedLine}\n\n---\n`);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - carries over a bundle section and the applied-bump note after it (Issue #6281)", async () => {
  const repoPath = await makeRepo();
  try {
    const appliedLine = `${APPLIED_BUMP_NOTE_PREFIX} (deadbee; \`deno.lock\`)`;
    // The order PR creation writes: the bundle section, then the bump note
    // directly before the footer.
    const bundle = buildBundlePrSection("", [{ number: 13, body: "Fix." }]);
    const existingBody =
      `## Summary\n\nOriginal summary. Closes #${ISSUE_NUMBER}.\n` +
      `${bundle}\n${appliedLine}\n\n---\n\n🤖 Processed by: old-worker\n${
        marker(ISSUE_NUMBER)
      }`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(existingBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, `\n${appliedLine}\n\n---\n`);
    assertEquals(parseBundleMarker(newBody), [13]);
    assertStringIncludes(newBody, "- Part of #13");
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a companion whose own block now marks a criterion missing loses its Closes line (Issue #6281)", async () => {
  const blockFor13 = (lines: string) =>
    `## Acceptance Criteria for #13\n\n${lines}\n`;
  for (
    const [label, summaryBlock, closes] of [
      [
        "missing",
        blockFor13(
          "- met: one. evidence: tests/b_test.ts\n- missing: two. reason: not delivered",
        ),
        false,
      ],
      ["all met", blockFor13("- met: one. evidence: tests/b_test.ts"), true],
    ] as const
  ) {
    const repoPath = await makeRepo({
      summary: `## Summary\n\nCloses #${ISSUE_NUMBER}.\n\n${summaryBlock}`,
    });
    try {
      const bundle = buildBundlePrSection(
        blockFor13("- met: one. evidence: tests/b_test.ts"),
        [{ number: 13, body: "Fix." }],
      );
      assertStringIncludes(bundle, "- Closes #13");
      const existingBody =
        `## Summary\n\nOriginal summary. Closes #${ISSUE_NUMBER}.\n` +
        `${bundle}\n---\n\n🤖 Processed by: old-worker\n${
          marker(ISSUE_NUMBER)
        }`;
      const ghCalls: GhCall[] = [];
      const deps: SyncPrBodyDeps = {
        runGhCommand: (args) => {
          if (args[0] === "pr" && args[1] === "view") {
            return Promise.resolve(viewJson(existingBody));
          }
          return stubGh(ghCalls)(args);
        },
        runGitCommand: stubGit([], { diffChanged: true }),
        logger,
      };
      const result = await syncPrBodyFromSummary(
        {
          repo: REPO,
          prNumber: PR_NUMBER,
          repoPath,
          beforeSha: BEFORE_SHA,
          branchName: BRANCH,
          workerName: "worker-a",
          githubUser: "ghuser",
        },
        deps,
      );
      assert(result.ok, label);
      const newBody = ghCalls[0]?.bodyFileContent ?? "";
      assertEquals(parseBundleMarker(newBody), [13], label);
      assertEquals(newBody.includes("- Closes #13"), closes, label);
      assertEquals(newBody.includes("- Part of #13"), !closes, label);
    } finally {
      await Deno.remove(repoPath, { recursive: true });
    }
  }
});

Deno.test("sync - a summary quoting the applied-bump prefix is not carried over as a note", async () => {
  // Neither quote sits in the worker's note position: one is mid-sentence,
  // the other opens a line but is not followed by the footer rule.
  const quoted =
    `The log says "${APPLIED_BUMP_NOTE_PREFIX} (deadbee)" before the summary.\n` +
    `${APPLIED_BUMP_NOTE_PREFIX} (deadbee)\nfollowed by more prose.\n`;
  const repoPath = await makeRepo({
    summary: `## Summary\n\n${quoted}\nCloses #${ISSUE_NUMBER}.\n`,
  });
  try {
    const existingBody = `## Summary\n\n${quoted}\nCloses #${ISSUE_NUMBER}.\n` +
      `\n---\n\n🤖 Processed by: old-worker\n${marker(ISSUE_NUMBER)}`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(existingBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    const editCall = ghCalls[0];
    assert(editCall, "expected one gh call to have been recorded");
    const newBody = editCall.bodyFileContent ?? "";
    assertEquals(
      newBody.includes(`\n${APPLIED_BUMP_NOTE_PREFIX} (deadbee)\n\n---\n`),
      false,
      "a quoted prefix must not be carried over as a second note",
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - empty repoPath: returns an error without calling gh", async () => {
  const ghCalls: GhCall[] = [];
  const gitCalls: string[][] = [];
  const deps: SyncPrBodyDeps = {
    runGhCommand: stubGh(ghCalls),
    runGitCommand: stubGit(gitCalls),
    logger,
  };

  const result = await syncPrBodyFromSummary(
    {
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath: "",
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    },
    deps,
  );

  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, `PR #${PR_NUMBER}`);
    assertStringIncludes(result.error.message, "No checkout path");
  }
  assertEquals(ghCalls.length, 0);
});

Deno.test("sync - summary file deleted: skips without editing", async () => {
  const repoPath = await makeRepo({ withSummary: false });
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(baseBody(ISSUE_NUMBER)));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "summary file deleted",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - recorded digest of an OLDER summary, no before-push SHA, git stub reports unchanged: still updates", async () => {
  const repoPath = await makeRepo();
  try {
    const oldDigest = await prSummaryDigest(
      "## Summary\n\nOlder summary text.\n",
    );
    const liveBody =
      `## Summary\n\nOlder summary text.\n\n---\n\n🤖 Processed by: old-worker\n${
        marker(ISSUE_NUMBER)
      }\n${buildSummaryDigestMarker(oldDigest)}`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody, ["src/a.ts"]));
        }
        return stubGh(ghCalls)(args);
      },
      // A missed-sync GRQ#5175 shape: the pre-push SHA diff would report
      // "unchanged" (it only catches a change made by *this* run), but the
      // recorded digest is stale regardless.
      runGitCommand: stubGit(gitCalls, { diffChanged: false }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    if (result.ok) {
      assertEquals(result.value, {
        status: "updated",
        issueNumber: ISSUE_NUMBER,
      });
    }
    assertEquals(ghCalls.length, 1);
    assertEquals(
      gitCalls.filter((c) => c[0] === "diff").length,
      0,
      "expected no git diff call when a recorded digest decides staleness",
    );
    const newBody = ghCalls[0]?.bodyFileContent ?? "";
    assertStringIncludes(newBody, "Rewritten summary text.");
    const currentDigest = await prSummaryDigest(
      `## Summary\n\nRewritten summary text. Closes #${ISSUE_NUMBER}.\n`,
    );
    assertEquals(summaryDigestFromBody(newBody), currentDigest);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - recorded digest equals the current summary's digest: skips even though the git stub reports changed", async () => {
  const repoPath = await makeRepo();
  try {
    const currentDigest = await prSummaryDigest(
      `## Summary\n\nRewritten summary text. Closes #${ISSUE_NUMBER}.\n`,
    );
    const liveBody =
      `## Summary\n\nRewritten summary text. Closes #${ISSUE_NUMBER}.\n\n---\n\n🤖 Processed by: old-worker\n${
        marker(ISSUE_NUMBER)
      }\n${buildSummaryDigestMarker(currentDigest)}`;

    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "summary unchanged",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - round trip: a body produced by one sync is skipped as unchanged by the next", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    let live = baseBody(ISSUE_NUMBER);
    const deps: SyncPrBodyDeps = {
      runGhCommand: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return viewJson(live);
        }
        const out = await stubGh(ghCalls)(args);
        const edited = ghCalls.at(-1)?.bodyFileContent;
        if (args[0] === "pr" && args[1] === "edit" && edited) live = edited;
        return out;
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };
    const input = {
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath,
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    };

    const first = await syncPrBodyFromSummary(input, deps);
    assert(first.ok);
    if (first.ok) assertEquals(first.value.status, "updated");
    assertEquals(ghCalls.length, 1);

    const second = await syncPrBodyFromSummary(input, deps);
    assert(second.ok);
    if (second.ok) {
      assertEquals(second.value, {
        status: "skipped",
        reason: "summary unchanged",
      });
    }
    assertEquals(ghCalls.length, 1);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - recorded digest present and summary file deleted: skips without editing", async () => {
  const repoPath = await makeRepo({ withSummary: false });
  try {
    const digest = "d".repeat(64);
    const liveBody = `${baseBody(ISSUE_NUMBER)}\n${
      buildSummaryDigestMarker(digest)
    }`;
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(liveBody));
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };

    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: undefined,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );

    assert(result.ok);
    if (result.ok) {
      assertEquals(result.value, {
        status: "skipped",
        reason: "summary file deleted",
      });
    }
    assertEquals(ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("runPrBodySync - a failed sync warns once and does not fail the caller", async () => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const counting: Logger = {
    ...logger,
    warn: (message) => warnings.push(message),
    error: (message) => errors.push(message),
  };
  await runPrBodySync(
    {
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath: "/tmp/unused",
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    },
    {
      runGhCommand: () => Promise.resolve(""),
      runGitCommand: stubGit([]),
      logger: counting,
    },
    () =>
      Promise.resolve({
        ok: false,
        error: new Error("gh pr edit failed"),
      }),
  );
  assertEquals(warnings, ["PR body sync failed (Issue #3089)"]);
  assertEquals(errors, []);
});

// --- degraded-run section re-derivation (Issue #3350) ---------------------

const OLD_SUMMARY_WITH_FOOTER = [
  `# PR Summary — Issue #${ISSUE_NUMBER}: old title`,
  "",
  "## Summary",
  "",
  `Original summary. Closes #${ISSUE_NUMBER}.`,
  "",
  "---",
  "",
  `🤖 Processed by: old-worker\n${marker(ISSUE_NUMBER)}`,
].join("\n");

async function writeSummary(repoPath: string, text: string): Promise<void> {
  await Deno.writeTextFile(
    `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE_NUMBER}.md`,
    text,
  );
}

function criterionSummary(status: string, reviewer: string): string {
  return `## Summary\n\nDid it. Closes #${ISSUE_NUMBER}.\n\n` +
    `## Acceptance Criteria\n\n- **${status}** — the export works — ` +
    `evidence: \`worker/deno/tests/x_test.ts\` — reviewer: ${reviewer}\n`;
}

/** Runs one sync against `live` with the given issue-view behaviour. */
async function syncWithDegradedLive(opts: {
  summary: string;
  live: string;
  issueView: () => string;
  logger?: Logger;
}) {
  const repoPath = await makeRepo();
  try {
    await writeSummary(repoPath, opts.summary);
    const ghCalls: GhCall[] = [];
    const record = stubGh(ghCalls);
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(opts.live));
        }
        if (args[0] === "issue" && args[1] === "view") {
          ghCalls.push({ args });
          return Promise.resolve(opts.issueView());
        }
        return record(args);
      },
      runGitCommand: stubGit([], { diffChanged: true }),
      logger: opts.logger ?? logger,
    };
    const result = await syncPrBodyFromSummary({
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath,
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    }, deps);
    return { result, ghCalls };
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("sync - makes no issue call when the body carries no degraded-run section (Issue #3350)", async () => {
  const repoPath = await makeRepo();
  try {
    const ghCalls: GhCall[] = [];
    const record = stubGh(ghCalls);
    const live = `## Summary\n\nOld.\n\n---\n\n${marker(ISSUE_NUMBER)}`;
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(viewJson(live));
        }
        return record(args);
      },
      runGitCommand: stubGit([], { diffChanged: true }),
      logger,
    };
    const result = await syncPrBodyFromSummary({
      repo: REPO,
      prNumber: PR_NUMBER,
      repoPath,
      beforeSha: BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
    }, deps);
    assert(result.ok);
    assertEquals(ghCalls.length, 1);
    assertEquals(ghCalls.some((c) => c.args[0] === "issue"), false);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

// --- healthy run's partial-delivery section re-derivation (Issue #3506) ----

const LIVE_REPORTED_GAP = [
  "## ⚠️ Partial delivery — follow-up filed",
  "",
  "This run's PR summary closed out the criteria below as `partial` or " +
  "`missing`. The outstanding items continue in #77:",
  "",
  "- **partial** — the export works",
  "",
  "",
].join("\n");

/** A logger that records each `info` call, for the re-derivation log. */
function recordingLogger() {
  const infos: { message: string; context: unknown }[] = [];
  const recording: Logger = {
    ...logger,
    info: (message, context) => infos.push({ message, context }),
  };
  return { infos, recording };
}

Deno.test("sync - logs no re-derivation when the partial-delivery section is unchanged (Issue #3506)", async () => {
  const { infos, recording } = recordingLogger();
  const { result } = await syncWithDegradedLive({
    summary: criterionSummary("partial", "partial"),
    live: `${LIVE_REPORTED_GAP}\n${OLD_SUMMARY_WITH_FOOTER}`,
    issueView: () =>
      JSON.stringify({
        body: "## Acceptance Criteria\n\n- the export works\n",
      }),
    logger: recording,
  });
  assert(result.ok);
  assertEquals(
    infos.filter((i) => i.message.startsWith("Re-derived")),
    [],
  );
});

Deno.test("Issue #3720: summary refresh preserves the originating assignment", async () => {
  const repoPath = await makeRepo();
  const assignmentId = "3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e6f";
  try {
    const ghCalls: GhCall[] = [];
    const result = await syncPrBodyFromSummary({
      repo: REPO,
      prNumber: PR_NUMBER,
      branchName: BRANCH,
      repoPath,
      beforeSha: BEFORE_SHA,
      workerName: "worker-a",
      githubUser: "ghuser",
    }, {
      runGhCommand: (args) =>
        args[0] === "pr" && args[1] === "view"
          ? Promise.resolve(
            viewJson(
              baseBody(ISSUE_NUMBER) + "\n" +
                buildAssignmentIdMarker(assignmentId),
              ["src/a.ts"],
            ),
          )
          : stubGh(ghCalls)(args),
      runGitCommand: stubGit([], { diffChanged: true }),
      logger,
    });
    assert(result.ok);
    assertEquals(ghCalls.length, 1);
    assertEquals(
      assignmentIdFromBody(ghCalls[0]?.bodyFileContent ?? ""),
      assignmentId,
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

/** Runs one sync against a live body; returns the result and recorded calls. */
async function syncFactsCase(opts: {
  repoPath: string;
  liveBody: string;
  beforeSha?: string | undefined;
}) {
  const ghCalls: GhCall[] = [];
  const gitCalls: string[][] = [];
  const deps: SyncPrBodyDeps = {
    runGhCommand: (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve(viewJson(opts.liveBody));
      }
      return stubGh(ghCalls)(args);
    },
    runGitCommand: stubGit(gitCalls, { diffChanged: true }),
    logger,
  };
  const result = await syncPrBodyFromSummary(
    {
      repo: REPO,
      prNumber: PR_NUMBER,
      beforeSha: "beforeSha" in opts ? opts.beforeSha : BEFORE_SHA,
      branchName: BRANCH,
      workerName: "worker-a",
      githubUser: "ghuser",
      repoPath: opts.repoPath,
    },
    deps,
  );
  return { result, ghCalls, gitCalls };
}

function bodyRecording(digest: string): string {
  return `${baseBody(ISSUE_NUMBER)}\n${buildSummaryDigestMarker(digest)}`;
}

/** `gh issue view --json title,body,labels,author,milestone`, two criteria. */
const GAP_ISSUE_JSON = JSON.stringify({
  title: "Move the data",
  body: "## Acceptance Criteria\n\n- the export works\n- the import works\n",
  labels: [{ name: "work-on" }],
  author: { login: "owner" },
  milestone: { title: "M1" },
});

Deno.test("sync - a stale literal version bump is omitted from the body and later workflow version changes need no edit (Issue #3954, Issue #4972)", async () => {
  const raw =
    "## Summary\n\nVersion bump: `VERSION` 1.2.3 → 1.2.4\n\n## Evidence\n\nRelease evidence: 1.2.3 at commit abc123.\n";
  const repoPath = await makeRepo({ summary: raw });
  try {
    const first = await syncFactsCase({
      repoPath,
      liveBody: bodyRecording(await prSummaryDigest(raw)),
    });
    assert(first.result.ok);
    assertEquals(first.result.value.status, "updated");
    const body = first.ghCalls[0]!.bodyFileContent!;
    assert(!body.includes("Version bump:"));
    assert(!body.includes("updated for this change"));
    assertStringIncludes(body, "Release evidence: 1.2.3 at commit abc123.");
    assert(!body.includes("1.2.4"));
    await Deno.writeTextFile(
      `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE_NUMBER}.md`,
      raw.replace("1.2.3 → 1.2.4", "1.2.4 → 1.2.5"),
    );
    await Deno.writeTextFile(`${repoPath}/VERSION`, "1.2.5\n");
    const second = await syncFactsCase({ repoPath, liveBody: body });
    assert(second.result.ok);
    assertEquals(second.result.value.status, "skipped");
    assertEquals(second.ghCalls.length, 0);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - an over-long summary is published shortened and the edit still happens (Issue #4359)", async () => {
  const filler = "SYNC-FILLER-4359\n".repeat(4000);
  const repoPath = await makeRepo({
    summary: `## Summary\n\n${filler}\n\nCloses #${ISSUE_NUMBER}.\n`,
  });
  try {
    const ghCalls: GhCall[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]),
          );
        }
        return stubGh(ghCalls)(args);
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };
    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );
    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(ghCalls.length, 1);
    const body = ghCalls[0]!.bodyFileContent ?? "";
    assert(
      body.length <= GITHUB_ISSUE_BODY_MAX_CHARS,
      `edited body is ${body.length} characters`,
    );
    assertStringIncludes(body, `pr-summary-${ISSUE_NUMBER}.md`);
    assertStringIncludes(body, marker(ISSUE_NUMBER));
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a non-length gh failure on a long summary is still an error (Issue #4359)", async () => {
  const filler = "SYNC-FILLER-4359\n".repeat(4000);
  const repoPath = await makeRepo({
    summary: `## Summary\n\n${filler}\n\nCloses #${ISSUE_NUMBER}.\n`,
  });
  try {
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return Promise.resolve(
            viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]),
          );
        }
        if (args[0] === "pr" && args[1] === "edit") {
          return Promise.reject(new Error("authentication failed"));
        }
        return Promise.resolve("");
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };
    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );
    assert(!result.ok);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "authentication failed");
      assert(
        !result.error.message.includes("Body is too long"),
        "a real gh failure must stay a gh failure",
      );
    }
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("sync - a length rejection is retried once with a shorter body (Issue #4359)", async () => {
  const filler = "SYNC-FILLER-4359\n".repeat(4000);
  const repoPath = await makeRepo({
    summary: `## Summary\n\n${filler}\n\nCloses #${ISSUE_NUMBER}.\n`,
  });
  try {
    const edits: string[] = [];
    const gitCalls: string[][] = [];
    const deps: SyncPrBodyDeps = {
      runGhCommand: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return viewJson(baseBody(ISSUE_NUMBER), ["src/a.ts"]);
        }
        if (args[0] === "pr" && args[1] === "edit") {
          const idx = args.indexOf("--body-file");
          const content = await Deno.readTextFile(args[idx + 1]!);
          edits.push(content);
          if (edits.length === 1) {
            throw new Error(
              "GraphQL: Body is too long (maximum is 65536 characters) (updatePullRequest)",
            );
          }
          return "";
        }
        return "";
      },
      runGitCommand: stubGit(gitCalls, { diffChanged: true }),
      logger,
    };
    const result = await syncPrBodyFromSummary(
      {
        repo: REPO,
        prNumber: PR_NUMBER,
        repoPath,
        beforeSha: BEFORE_SHA,
        branchName: BRANCH,
        workerName: "worker-a",
        githubUser: "ghuser",
      },
      deps,
    );
    assert(result.ok, `expected ok, got ${JSON.stringify(result)}`);
    assertEquals(edits.length, 2);
    assert(edits[1]!.length < edits[0]!.length);
    assert(edits[1]!.length <= GITHUB_ISSUE_BODY_MAX_CHARS);
    assertStringIncludes(edits[1]!, marker(ISSUE_NUMBER));
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});
