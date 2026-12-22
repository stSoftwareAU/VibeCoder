/**
 * End-to-end pickup of a reviewer-filed split-out issue (Issue #5896): the
 * issue `fileUnrelatedIssues` files is claimed by `collectIdleTaskCandidates`
 * at the idle-task tier without a human adding a label, because the reviewer
 * App is a trusted `idle-task` adder via `authorisedCommenters`.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  FableReview,
  reviewBody,
  UnrelatedIssue,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import {
  decidePostOutcome,
  fileUnrelatedIssues,
  headStillCurrent,
  reviewForPostWithEvidence,
} from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { effectiveTestPolicy } from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";
import {
  ARITHMETIC,
  rebuttalFixture,
} from "./support/review_rebuttal_fixture.ts";
import { git } from "./support/git_repo_fixture.ts";
import {
  collectFiled,
  filingGh,
  recordedReply,
  REVIEWER,
} from "./support/split_out_pickup.ts";

const PR = {
  repo: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
};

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

async function fileReview(
  gh: (args: string[]) => Promise<string>,
  filedReview: FableReview = review,
) {
  const cacheDir = await Deno.makeTempDir();
  const original = console.error;
  console.error = () => {};
  try {
    return await fileUnrelatedIssues(PR, filedReview, gh, cacheDir);
  } finally {
    console.error = original;
    await Deno.remove(cacheDir, { recursive: true });
  }
}

Deno.test("a reviewer-filed split-out issue is claimed at the idle-task tier", async () => {
  const { gh, filed } = filingGh();
  const result = await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(result[0]!.number, filed[0]!.number);

  const candidates = await collectFiled(filed[0]!, REVIEWER);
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
  assertEquals(await collectFiled(filed[0]!, "stranger"), []);
});

Deno.test("when the label ensure fails the issue is filed unlabelled and not claimed", async () => {
  const { gh, filed } = filingGh({
    labelError: "gh label create: HTTP 403: Resource not accessible",
  });
  await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.labels, []);
  assertEquals(await collectFiled(filed[0]!, REVIEWER), []);
});

Deno.test("the log4j eval case (K3) is approved, filed with idle-task and claimed", async () => {
  const k3 = await recordedReply("K3", "candidate");
  assertEquals(k3.decision, "approve");
  assertEquals(k3.findings, []);
  assertEquals(k3.unrelatedIssues!.length, 1);
  // The recorded reply is condensed: the title stands in for the body.
  const log4j = k3.unrelatedIssues![0]!;
  const { gh, filed } = filingGh();
  await fileReview(gh, {
    ...review,
    unrelatedIssues: [{ ...log4j, body: log4j.title }],
  });
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.title.includes("log4j-core 2.14.1"), true);
  assertEquals(filed[0]!.labels.includes("idle-task"), true);
  assertEquals(filed[0]!.labels.includes("work-on"), false);

  const candidates = await collectFiled(filed[0]!, REVIEWER);
  assertEquals(candidates.length, 1);
  assertEquals(candidates[0]!.number, filed[0]!.number);
  assertEquals(candidates[0]!.source, "idle-task");
});

Deno.test("posting - scoped feature, dependency, CI, rollup and docs improvements survive unrelated debt; material findings still send back", async () => {
  const f = await rebuttalFixture();
  try {
    const guard = await import(
      new URL(`${f.clone}/lib/guard.ts`, "file://").href
    );
    assertEquals(guard.parse('{"ok":true}'), { ok: true });
    assertEquals(
      guard.parse("{"),
      [],
      "The unrelated legacy parser swallows malformed data as an empty success.",
    );
    assertEquals(
      (await git(["show", `${f.baseSha}:lib/guard.ts`], f.clone)).stdout,
      (await git(["show", `${f.headSha}:lib/guard.ts`], f.clone)).stdout,
    );
    const pr = {
      ...PR,
      headSha: f.headSha,
      baseRef: "main",
      kind: "fleet" as const,
      previousFindings: [{
        file: "adjust.ts",
        line: 1,
        problem: "Negative adjustments are invalid.",
        fix: "Clamp the shared adjustment to zero.",
      }],
      checklistState: { expected: [], problem: null },
      testChanges: { edited: [], removed: [] },
    };
    const calls: string[][] = [];
    let liveBase = f.baseSha;
    const gh = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1]!.includes("/commits/")) return liveBase;
      if (args[0] === "api" && args[1]!.includes("/contents/")) {
        const url = new URL(args[1]!, "https://api.github.com/");
        const file = decodeURIComponent(url.pathname.split("/contents/")[1]!);
        const r = await git(
          ["show", `${url.searchParams.get("ref")}:${file}`],
          f.clone,
        );
        if (r.code !== 0) throw new Error(r.stderr);
        return r.stdout;
      }
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify([{
          number: 300,
          title: unrelated.title,
          url: "https://github.com/owner/repo/issues/300",
        }]);
      }
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({
          headRefOid: f.headSha,
          baseRefOid: liveBase,
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        });
      }
      throw new Error(`Unexpected GitHub operation: ${args.join(" ")}`);
    };
    for (
      const lane of [
        "feature",
        "maintenance/dependency",
        "CI repair",
        "milestone/rollup",
        "documentation",
      ]
    ) {
      const raw = {
        ...f.review([f.disproof(ARITHMETIC)]),
        summary: `Safe scoped ${lane} improvement`,
        unrelatedIssues: [unrelated],
      };
      const checked = await reviewForPostWithEvidence(raw, pr, gh);
      const decision = await decidePostOutcome(
        pr,
        checked.review,
        [],
        effectiveTestPolicy({}),
        gh,
      );
      assert(!("retry" in decision));
      assertEquals(decision.outcome, "approved");
      const filed = await fileReview(gh, checked.review);
      assertEquals(filed.map((i) => i.number), [300]);
      const body = reviewBody(decision.outcome, decision.review, [], filed);
      assertStringIncludes(body, "#300");
      assertStringIncludes(body, "Finding 1 independently disproved");
      assertStringIncludes(body, "ledger from -3 to 0");
      for (
        const problem of [
          "Material regression: display changes -3 to 0",
          "Missed approved acceptance: signed ledger must remain -3",
        ]
      ) {
        const blocked = await reviewForPostWithEvidence(
          {
            ...raw,
            findings: [{
              file: "display.ts",
              line: 2,
              problem,
              fix: "Preserve signed values",
            }],
          },
          pr,
          gh,
        );
        const sent = await decidePostOutcome(
          pr,
          blocked.review,
          [],
          effectiveTestPolicy({}),
          gh,
        );
        assert(!("retry" in sent));
        assertEquals(sent.outcome, "changes_requested");
        assertStringIncludes(
          reviewBody(sent.outcome, sent.review, []),
          problem,
        );
      }
    }
    assertEquals(
      calls.some((a) => a[0] === "issue" && a[1] === "create"),
      false,
    );
    assertEquals(
      (await headStillCurrent({ ...pr, evidenceBaseSha: f.baseSha }, gh)).ok,
      true,
    );
    liveBase = f.headSha;
    const stale = await headStillCurrent(
      { ...pr, evidenceBaseSha: f.baseSha },
      gh,
    );
    assertEquals(stale.ok, false);
    if (!stale.ok) assertStringIncludes(stale.reason, "base changed");
    liveBase = f.baseSha;
    const fabricated = f.disproof(ARITHMETIC);
    fabricated.evidence!.sources[0]!.quote = "invented code";
    const unsupported = await reviewForPostWithEvidence(
      f.review([fabricated]),
      pr,
      gh,
    );
    const blocked = await decidePostOutcome(
      pr,
      unsupported.review,
      [],
      effectiveTestPolicy({}),
      gh,
    );
    assert(!("retry" in blocked));
    assertEquals(blocked.outcome, "changes_requested");
    assertEquals(
      reviewBody(blocked.outcome, blocked.review, []).includes(
        "Finding 1 independently disproved",
      ),
      false,
    );
  } finally {
    await f.cleanup();
  }
});
