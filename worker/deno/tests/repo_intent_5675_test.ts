/** Repo INTENT.md as reviewer checklist items (Issue #5675). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  INTENT_CHECKLIST,
  INTENT_ITEMS,
  intentLoadFromGitShow,
  intentLoadFromText,
  intentReview,
} from "../lib/repo_intent.ts";
import { checklistGapFindings } from "../lib/review_checklists.ts";
import { reviewForPost } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { decideOutcome } from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";

const RULE = "config.json is the sole control of behaviour";

Deno.test("intentLoadFromText: null and blank are absent, text is loaded", () => {
  assertEquals(intentLoadFromText(null), { kind: "absent" });
  assertEquals(intentLoadFromText("  \n\t"), { kind: "absent" });
  assertEquals(intentLoadFromText(RULE), { kind: "loaded", text: RULE });
});

Deno.test("intentLoadFromGitShow: ok, not found, other failure, unspawnable", () => {
  assertEquals(
    intentLoadFromGitShow({ code: 0, stdout: RULE, stderr: "" }),
    { kind: "loaded", text: RULE },
  );
  assertEquals(
    intentLoadFromGitShow({
      code: 128,
      stdout: "",
      stderr: "fatal: path 'INTENT.md' does not exist in 'abc'",
    }),
    { kind: "absent" },
  );
  assertEquals(
    intentLoadFromGitShow({
      code: 128,
      stdout: "",
      stderr: "fatal: path 'INTENT.md' exists on disk, but not in 'abc'",
    }),
    { kind: "absent" },
  );
  const failed = intentLoadFromGitShow({
    code: 128,
    stdout: "",
    stderr: "\nfatal: bad object abc\nmore",
  });
  assertEquals(failed, {
    kind: "unreadable",
    reason: "git show failed: fatal: bad object abc",
  });
  assertEquals(intentLoadFromGitShow(null), {
    kind: "unreadable",
    reason: "git could not be spawned",
  });
});

Deno.test("intentReview loaded: quotes the rule and owes both items", () => {
  const r = intentReview({ kind: "loaded", text: `${RULE}\n\n` });
  assertEquals(r.retry, false);
  assertStringIncludes(r.markdown, RULE);
  assertStringIncludes(r.markdown, `Checklist \`${INTENT_CHECKLIST}\``);
  for (const item of INTENT_ITEMS) assertStringIncludes(r.markdown, item);
  assertEquals(
    r.state.expected,
    INTENT_ITEMS.map((item) => ({ checklist: INTENT_CHECKLIST, item })),
  );
});

Deno.test("intentReview: the fence outlasts backticks in the text", () => {
  const text = "Rule:\n```ts\nconst a = 1;\n````\nend";
  const { markdown } = intentReview({ kind: "loaded", text });
  assertStringIncludes(markdown, `\n\`\`\`\`\`\n${text}\n\`\`\`\`\``);
});

Deno.test("intentReview: absent owes nothing; unreadable retries with the cause", () => {
  assertEquals(intentReview({ kind: "absent" }), {
    markdown: "",
    state: { problem: null, expected: [] },
    retry: false,
  });
  const r = intentReview({ kind: "unreadable", reason: "gh api failed: 502" });
  assertEquals(r.retry, true);
  assertEquals(r.markdown, "");
  assertEquals(r.state.expected, []);
  assertStringIncludes(r.retryReason ?? "", "gh api failed: 502");
  assertStringIncludes(r.retryReason ?? "", "INTENT.md");
});

Deno.test("an unanswered intent checklist is a blocking gap", () => {
  const { state } = intentReview({ kind: "loaded", text: RULE });
  const gaps = checklistGapFindings(state, []);
  assert(gaps.length > 0);
  for (const item of INTENT_ITEMS) {
    assert(gaps.some((g) => g.problem.includes(item.slice(0, 40))));
  }
});

const CLEAN = { summary: "Looks right.", findings: [], testChanges: "none" };

Deno.test("a missing intent verdict sends the PR back; no INTENT.md approves the same reply", () => {
  const { state } = intentReview({ kind: "loaded", text: RULE });
  const missing = {
    summary: "Contradicts intent.",
    findings: [{
      file: "src/a.ts",
      line: 3,
      problem: `INTENT.md says "${RULE}" but the diff reads behaviour from env`,
    }],
    testChanges: "none",
    checklist: [
      {
        checklist: INTENT_CHECKLIST,
        item: INTENT_ITEMS[0],
        verdict: "missing",
        note: "contradicts",
      },
      {
        checklist: INTENT_CHECKLIST,
        item: INTENT_ITEMS[1],
        verdict: "not applicable",
        note: "no tests",
      },
    ],
  };
  const sent = reviewForPost(missing, {
    checklistState: state,
    previousFindings: [],
  });
  assertEquals(decideOutcome(sent, []), "changes_requested");
  assertStringIncludes(JSON.stringify(sent.findings), RULE);

  const absent = intentReview({ kind: "absent" }).state;
  const ok = reviewForPost(CLEAN, {
    checklistState: absent,
    previousFindings: [],
  });
  assertEquals(decideOutcome(ok, []), "approved");

  // Control: the same clean reply against a loaded INTENT.md is not approved.
  const unanswered = reviewForPost(CLEAN, {
    checklistState: state,
    previousFindings: [],
  });
  assertEquals(decideOutcome(unanswered, []), "changes_requested");
});
