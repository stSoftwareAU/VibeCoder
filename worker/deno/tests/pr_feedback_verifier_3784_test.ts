import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { verifyFeedbackFix } from "../lib/pr_feedback_verifier.ts";
import {
  parseReviewReply,
  type PrePrVerifierInput,
  type PrePrVerifierResult,
  runPrePrVerifier,
} from "../lib/pre_pr_verifier.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";
import { prResponseMessagePath } from "../lib/pr_branch_preparation.ts";
import {
  ARITHMETIC,
  LINT,
  rebuttalFixture,
  STALE,
} from "./support/review_rebuttal_fixture.ts";
import { gitOk } from "./support/git_repo_fixture.ts";
import { scrubUntrustedText } from "../lib/prompt_delimiter.ts";
import { earlierFindingGaps } from "../lib/earlier_findings.ts";

Deno.test("feedback verifier - full review and rebuttal reach the disposable verifier without consuming the reply", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const replyPath = prResponseMessagePath(dir);
    await Deno.writeTextFile(replyPath, "Rebuttal: check both callers.");
    const commentBody = "**`a.ts:1`**: problem\n\n**Fix:** every caller";
    let received: PrePrVerifierInput | undefined;
    const result = await verifyFeedbackFix({
      branchName: "issue-42-fix-body",
      workerName: "worker",
      githubUser: "bot",
      repo: "a/b",
      prNumber: 42,
      repoPath: dir,
      commentBody,
      timeoutSeconds: 12,
      logger: makeRecordingLogger().logger,
    }, {
      runGh: () =>
        Promise.resolve(
          JSON.stringify({
            baseRefName: "milestone/fix",
            headRefName: "foreign-branch",
            title: "Review fix",
            body: "PR claims",
          }),
        ),
      ask: () => {
        throw new Error("injected verifier should own the run");
      },
      verify: (input) => {
        received = input;
        return Promise.resolve({
          status: "checked",
          review: parseReviewReply(
            '{"summary":"clean","findings":[],"testChanges":"none","earlierFindings":[{"index":1,"verdict":"fixed","note":"Checked current code and contract."}]}',
          ),
        });
      },
    });
    assert(result.ok);
    assertEquals(received?.previousFindings, [commentBody]);
    assertEquals(received?.baseRef, "origin/milestone/fix");
    assertEquals(received?.summaryContent, "PR claims");
    assertStringIncludes(received!.issueBody, "check both callers");
    assertEquals(
      await Deno.readTextFile(replyPath),
      "Rebuttal: check both callers.",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feedback verifier - malformed and blocking results fail closed", async () => {
  const dir = await Deno.makeTempDir();
  const input = {
    branchName: "issue-42-fix-body",
    workerName: "worker",
    githubUser: "bot",
    repo: "a/b",
    prNumber: 42,
    repoPath: dir,
    commentBody: "fix both",
    timeoutSeconds: 12,
    logger: makeRecordingLogger().logger,
  };
  const clean = parseReviewReply(
    '{"summary":"clean","findings":[],"testChanges":"none","earlierFindings":[{"index":1,"verdict":"fixed","note":"Checked current code and contract."}]}',
  );
  try {
    for (
      const outcome of [
        {
          status: "checked",
          review: {
            ...clean,
            findings: [{
              file: "a.ts",
              line: 1,
              problem: "partial",
              fix: "both",
            }],
          },
        },
      ] satisfies PrePrVerifierResult[]
    ) {
      const result = await verifyFeedbackFix(input, {
        runGh: () =>
          Promise.resolve(
            '{"baseRefName":"main","headRefName":"foreign-branch","title":"PR","body":"claims"}',
          ),
        ask: () => {
          throw new Error("unused");
        },
        verify: () => Promise.resolve(outcome),
      });
      assertEquals(result.ok, false);
      if (!result.ok) assertStringIncludes(result.error.message, "partial");
    }
    for (
      const metadata of ["not JSON", "{}", '{"baseRefName":"main","title":"x"}']
    ) {
      const result = await verifyFeedbackFix(input, {
        runGh: () => Promise.resolve(metadata),
        ask: () => {
          throw new Error("must not run");
        },
      });
      assertEquals(result.ok, false);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feedback verifier - an unavailable verifier is logged and does not block (Issue #4509)", async () => {
  const dir = await Deno.makeTempDir();
  const reason =
    "verifier reply was not usable: Expected ',' or '}' after property value in JSON at position 2022";
  const { logger, records } = makeRecordingLogger();
  try {
    const result = await verifyFeedbackFix({
      branchName: "issue-42-fix-body",
      workerName: "worker",
      githubUser: "bot",
      repo: "a/b",
      prNumber: 42,
      repoPath: dir,
      commentBody: "fix both",
      timeoutSeconds: 12,
      logger,
    }, {
      runGh: () =>
        Promise.resolve(
          '{"baseRefName":"main","headRefName":"foreign-branch","title":"PR","body":"claims"}',
        ),
      ask: () => {
        throw new Error("unused");
      },
      verify: () => Promise.resolve({ status: "not_checked", reason }),
    });
    assertEquals(result.ok, true);
    const warnings = records.filter(([message]) =>
      message.startsWith("Review-fix verifier not checked")
    );
    assertEquals(warnings.length, 1);
    assertEquals(
      (warnings[0]?.[1] as { reason?: string } | undefined)?.reason,
      reason,
    );
    assertEquals(
      records.some(([message]) => message === "Review-fix verifier verdicts"),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const owned of ["marker", "own-branch"] as const) {
  Deno.test(`feedback verifier - ${owned} summary repair replaces stale live claims before publication`, async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.mkdir(`${dir}/docs/archive/pr-summaries`, { recursive: true });
      await Deno.writeTextFile(
        `${dir}/docs/archive/pr-summaries/pr-summary-42.md`,
        "## Summary\n\nCorrected claims from the current branch.\n",
      );
      let received: PrePrVerifierInput | undefined;
      const input = {
        repo: "a/b",
        prNumber: 99,
        repoPath: dir,
        branchName: "issue-42-fix-body",
        workerName: "worker",
        githubUser: "bot",
        commentBody: "Fix the outdated description",
        timeoutSeconds: 12,
        logger: makeRecordingLogger().logger,
      };
      const result = await verifyFeedbackFix(input, {
        runGh: (args) => {
          // Issue #6564: the summary read at the PR head; no stacked child.
          if (args[0] === "api" && args[1]?.includes("/contents/")) {
            throw new Error("gh: Not Found (HTTP 404)");
          }
          assertEquals(
            args.slice(0, 2),
            ["pr", "view"],
            "verification must not edit GitHub",
          );
          return Promise.resolve(JSON.stringify({
            baseRefName: "main",
            headRefName: input.branchName,
            headRefOid: "a".repeat(40),
            title: "Review fix",
            files: [],
            body: "Stale live claims" +
              (owned === "marker" ? "\n<!-- vibe-worker-issue-42 -->" : ""),
          }));
        },
        ask: () => {
          throw new Error("injected verifier should own the run");
        },
        verify: (actual) => {
          received = actual;
          return Promise.resolve({
            status: "checked",
            review: parseReviewReply(
              '{"summary":"clean","findings":[],"testChanges":"none","earlierFindings":[{"index":1,"verdict":"fixed","note":"Checked current code and contract."}]}',
            ),
          });
        },
      });
      assert(result.ok);
      assertStringIncludes(
        received!.summaryContent,
        "Corrected claims from the current branch.",
      );
      assertStringIncludes(
        received!.issueBody,
        "Corrected claims from the current branch.",
      );
      assertEquals(
        received!.summaryContent.includes("Stale live claims"),
        false,
      );
      assertEquals(received!.issueBody.includes("Stale live claims"), false);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("feedback verifier - candidate errors name the PR and branch and never run verification", async () => {
  for (const throws of [false, true]) {
    let verified = false;
    const result = await verifyFeedbackFix({
      repo: "a/b",
      prNumber: 99,
      repoPath: "/unused",
      branchName: "issue-42-fix-body",
      workerName: "worker",
      githubUser: "bot",
      commentBody: "fix",
      timeoutSeconds: 12,
      logger: makeRecordingLogger().logger,
    }, {
      runGh: () =>
        Promise.resolve(
          '{"baseRefName":"main","headRefName":"issue-42-fix-body","title":"PR","body":"stale"}',
        ),
      buildCandidate: () => {
        if (throws) throw new Error("summary unreadable");
        return Promise.resolve({
          ok: false,
          error: new Error("facts malformed"),
        });
      },
      ask: () => {
        throw new Error("must not ask");
      },
      verify: () => {
        verified = true;
        throw new Error("must not verify");
      },
    });
    assertEquals(verified, false);
    assert(!result.ok);
    assertStringIncludes(result.error.message, "PR #99 on issue-42-fix-body");
    assertStringIncludes(
      result.error.message,
      throws ? "summary unreadable" : "facts malformed",
    );
  }
});

Deno.test("feedback verifier - repository-grounded arithmetic, stale-anchor and lint rebuttals need no production edit", async () => {
  const f = await rebuttalFixture();
  try {
    for (const finding of [ARITHMETIC, STALE, LINT]) {
      await Deno.writeTextFile(
        prResponseMessagePath(f.clone),
        "The proposed change would violate the contract.",
      );
      const verdicts = [f.disproof(finding)];
      const result = await verifyFeedbackFix({
        repo: "a/b",
        prNumber: 42,
        repoPath: f.clone,
        branchName: "feature",
        workerName: "worker",
        githubUser: "bot",
        commentBody: finding,
        settlementOnly: true,
        timeoutSeconds: 10,
        logger: makeRecordingLogger().logger,
      }, {
        runGh: async () =>
          JSON.stringify({
            baseRefName: "main",
            headRefName: "foreign",
            title: "Signed display",
            body: "Display signed adjustments.",
          }),
        ask: f.deps(verdicts).ask,
        verify: (input) =>
          runPrePrVerifier({ ...input, baseRef: f.baseSha }, f.deps(verdicts)),
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(result.settlementVerified, true);
      assertStringIncludes(
        result.evidenceReply!,
        "Finding 1 independently disproved",
      );
      assertStringIncludes(result.evidenceReply!, f.headSha);
      assertEquals(
        (await gitOk(
          ["status", "--porcelain", "--untracked-files=no"],
          f.clone,
        )).trim(),
        "",
      );
      assertEquals(
        (await gitOk(["rev-parse", "HEAD"], f.clone)).trim(),
        f.headSha,
      );
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("feedback verifier - a disproof copied from the scrubbed prompt still names its finding", async () => {
  // The prompt scrub rewrites `${{ … }}`, so the verifier can only copy the
  // rewritten form; a finding that differs in any other way must still block.
  const finding = (secret: string) =>
    "**`ci.yml:89`**: Secret read added to a workflow: " +
    `"GH_TOKEN: \${{ secrets.${secret} }}".\n\n**Fix:** Keep the old row.`;
  const f = await rebuttalFixture();
  try {
    for (
      const [copied, settled] of [
        [scrubUntrustedText(finding("ACTIONS_PUSH")), true],
        [scrubUntrustedText(finding("OTHER")), false],
      ] as const
    ) {
      await Deno.writeTextFile(
        prResponseMessagePath(f.clone),
        "The row only renames a key; it reads no new secret.",
      );
      const deps = f.deps([f.disproof(copied)]);
      let prompt = "";
      const result = await verifyFeedbackFix({
        repo: "a/b",
        prNumber: 42,
        repoPath: f.clone,
        branchName: "feature",
        workerName: "worker",
        githubUser: "bot",
        commentBody: finding("ACTIONS_PUSH"),
        settlementOnly: true,
        timeoutSeconds: 10,
        logger: makeRecordingLogger().logger,
      }, {
        runGh: () =>
          Promise.resolve(JSON.stringify({
            baseRefName: "main",
            headRefName: "foreign",
            title: "Rename a key",
            body: "Rename a key.",
          })),
        ask: deps.ask,
        verify: (input) =>
          runPrePrVerifier({ ...input, baseRef: f.baseSha }, {
            ...deps,
            ask: (request) => {
              prompt = JSON.stringify(request);
              return deps.ask(request);
            },
          }),
      });
      // What the verifier is shown is the rewritten row, not the posted one.
      assertStringIncludes(prompt, "$｛｛ secrets.ACTIONS_PUSH ｝｝");
      assertEquals(result.ok, settled);
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("feedback verifier - missing/duplicate verdicts, fabricated evidence and outages cannot clear a no-change rebuttal", async () => {
  const f = await rebuttalFixture();
  try {
    const good = f.disproof(ARITHMETIC);
    for (
      const verdicts of [[], [good, good], [{
        ...good,
        evidence: {
          ...good.evidence!,
          sources: [{ file: "adjust.ts", quote: "invented proof" }],
        },
      }]]
    ) {
      const result = await verifyFeedbackFix({
        repo: "a/b",
        prNumber: 42,
        repoPath: f.clone,
        branchName: "feature",
        workerName: "w",
        githubUser: "bot",
        commentBody: ARITHMETIC,
        settlementOnly: true,
        timeoutSeconds: 10,
        logger: makeRecordingLogger().logger,
      }, {
        runGh: async () =>
          JSON.stringify({
            baseRefName: "main",
            headRefName: "foreign",
            title: "Signed display",
            body: "Display signed adjustments.",
          }),
        ask: f.deps(verdicts).ask,
        verify: async () => ({
          status: "checked",
          review: f.review(verdicts),
          revisions: { headSha: f.headSha, baseSha: f.baseSha },
        }),
      });
      assertEquals(result.ok, false);
      if (!result.ok) {
        assertStringIncludes(result.error.message, "Earlier finding 1");
      }
    }
    const result = await verifyFeedbackFix({
      repo: "a/b",
      prNumber: 42,
      repoPath: f.clone,
      branchName: "feature",
      workerName: "w",
      githubUser: "bot",
      commentBody: ARITHMETIC,
      settlementOnly: true,
      timeoutSeconds: 10,
      logger: makeRecordingLogger().logger,
    }, {
      runGh: async () =>
        JSON.stringify({
          baseRefName: "main",
          headRefName: "foreign",
          title: "PR",
          body: "body",
        }),
      ask: f.deps([]).ask,
      verify: async () => ({
        status: "not_checked",
        reason: "verifier offline",
      }),
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "verifier offline");
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("feedback verifier - an unresolved earlier finding is reported once", async () => {
  const expected = "fix both";
  const gap = earlierFindingGaps([expected], []);
  const result = await verifyFeedbackFix({
    repo: "a/b",
    prNumber: 42,
    repoPath: "/unused",
    branchName: "feature",
    workerName: "w",
    githubUser: "bot",
    commentBody: expected,
    timeoutSeconds: 10,
    logger: makeRecordingLogger().logger,
  }, {
    runGh: () =>
      Promise.resolve(
        '{"baseRefName":"main","headRefName":"foreign","title":"PR","body":"body"}',
      ),
    ask: () => {
      throw new Error("unused");
    },
    verify: () =>
      Promise.resolve({
        status: "checked",
        review: {
          ...parseReviewReply(
            '{"summary":"unresolved","findings":[],"testChanges":"none"}',
          ),
          findings: gap,
        },
      }),
  });
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.message.split("Earlier finding 1").length - 1, 1);
    assertStringIncludes(result.error.message, "returned no verdict");
  }
});

const QUOTA_SKIP =
  "Skipped gh pr view: GraphQL primary quota exhausted until 2026-12-31T22:28:04Z";

function metadataInput(dir: string, settlementOnly = false) {
  return {
    branchName: "issue-42-fix-body",
    workerName: "worker",
    githubUser: "bot",
    repo: "a/b",
    prNumber: 42,
    repoPath: dir,
    commentBody: "**`a.ts:1`**: problem\n\n**Fix:** every caller",
    timeoutSeconds: 12,
    logger: makeRecordingLogger().logger,
    settlementOnly,
  };
}

Deno.test("feedback verifier - a refused gh pr view falls back to REST and the verifier's verdict is returned (Issue #6536)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const calls: string[][] = [];
    let received: PrePrVerifierInput | undefined;
    let candidateFiles: unknown;
    const result = await verifyFeedbackFix(metadataInput(dir), {
      runGh: (args) => {
        calls.push(args);
        if (args[0] === "pr") return Promise.reject(new Error(QUOTA_SKIP));
        if (args[1] === "repos/a/b/pulls/42") {
          return Promise.resolve(JSON.stringify({
            baseRefName: "main",
            headRefName: "issue-42-fix-body",
            title: "Review fix",
            body: "PR claims",
          }));
        }
        if (args[1] === "repos/a/b/pulls/42/files?per_page=100") {
          // Two pages, and a path holding a newline stays whole.
          return Promise.resolve('"src/a.ts"\n"odd\\nname.ts"\n"docs/b.md"\n');
        }
        return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
      },
      buildCandidate: (_input, _deps, pr) => {
        candidateFiles = pr.files;
        return Promise.resolve({
          ok: true,
          value: { kind: "ineligible", reason: "test" },
        });
      },
      ask: () => {
        throw new Error("injected verifier should own the run");
      },
      verify: (input) => {
        received = input;
        return Promise.resolve({
          status: "checked",
          review: parseReviewReply(
            '{"summary":"clean","findings":[],"testChanges":"none","earlierFindings":[{"index":1,"verdict":"fixed","note":"Checked current code and contract."}]}',
          ),
        });
      },
    });
    assert(result.ok);
    assertEquals(result.settlementVerified, true);
    assertEquals(result.notCheckedReason, undefined);
    assertEquals(received?.baseRef, "origin/main");
    assertEquals(received?.issueTitle, "Review fix");
    assertEquals(candidateFiles, [
      { path: "src/a.ts" },
      { path: "odd\nname.ts" },
      { path: "docs/b.md" },
    ]);
    // Every fallback read is a REST `gh api` call, which the quota latch
    // lets through.
    assertEquals(calls.slice(1).map((c) => c[0]), ["api", "api"]);
    assert(calls[2]!.includes("--paginate"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feedback verifier - a verifier that blocks after the REST fallback still blocks (Issue #6536)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const result = await verifyFeedbackFix(metadataInput(dir), {
      runGh: (args) =>
        args[0] === "pr"
          ? Promise.reject(new Error(QUOTA_SKIP))
          : Promise.resolve(
            args[1]!.endsWith("/files?per_page=100")
              ? ""
              : '{"baseRefName":"main","headRefName":"h","title":"t","body":""}',
          ),
      ask: () => {
        throw new Error("unused");
      },
      verify: () =>
        Promise.resolve({
          status: "checked",
          review: parseReviewReply(
            '{"summary":"gap","findings":[{"file":"a.ts","line":1,"problem":"partial","fix":"both"}],"testChanges":"none","earlierFindings":[{"index":1,"verdict":"not fixed","note":"Still broken."}]}',
          ),
        }),
    });
    assertEquals(result.ok, false);
    assertEquals(result.notCheckedReason, undefined);
    if (!result.ok) assertStringIncludes(result.error.message, "partial");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feedback verifier - when both PR reads fail the result is not checked, with the reason (Issue #6536)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const failing of ["metadata", "files"]) {
      for (const settlementOnly of [false, true]) {
        const result = await verifyFeedbackFix(
          metadataInput(dir, settlementOnly),
          {
            runGh: (args) => {
              if (args[0] === "pr") {
                return Promise.reject(new Error(QUOTA_SKIP));
              }
              const isFiles = args[1]!.endsWith("/files?per_page=100");
              if ((failing === "files") === isFiles) {
                return Promise.reject(new Error("HTTP 502 from REST"));
              }
              return Promise.resolve(
                '{"baseRefName":"main","headRefName":"h","title":"t","body":""}',
              );
            },
            ask: () => {
              throw new Error("must not run");
            },
            verify: () => {
              throw new Error("the verifier must not run without metadata");
            },
          },
        );
        const label = `${failing} read fails, settlementOnly=${settlementOnly}`;
        assertEquals(result.ok, !settlementOnly, label);
        assertStringIncludes(result.notCheckedReason ?? "", QUOTA_SKIP, label);
        assertStringIncludes(
          result.notCheckedReason ?? "",
          "HTTP 502 from REST",
          label,
        );
        if (result.ok) assertEquals(result.settlementVerified, false, label);
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feedback verifier - malformed REST metadata still fails closed (Issue #6536)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (
      const [meta, files] of [
        ["not JSON", ""],
        ["{}", ""],
        [
          '{"baseRefName":"main","headRefName":"h","title":"t","body":""}',
          "42",
        ],
        ['{"baseRefName":"main","headRefName":"h","title":"t","body":""}', "x"],
      ]
    ) {
      const result = await verifyFeedbackFix(metadataInput(dir), {
        runGh: (args) =>
          args[0] === "pr"
            ? Promise.reject(new Error(QUOTA_SKIP))
            : Promise.resolve(
              args[1]!.endsWith("/files?per_page=100") ? files! : meta!,
            ),
        ask: () => {
          throw new Error("must not run");
        },
        verify: () => {
          throw new Error("must not run");
        },
      });
      assertEquals(result.ok, false, `${meta} / ${files}`);
      assertEquals(result.notCheckedReason, undefined, `${meta} / ${files}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
