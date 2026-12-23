/**
 * A reviewer's genuine disproof must survive formatting differences in its copy
 * of a structured earlier finding (Issue #6137): separators are formatting,
 * while the location, problem and Fix must match word for word.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { reviewForPostWithEvidence } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import {
  type EarlierFinding,
  earlierFindingGaps,
} from "../lib/earlier_findings.ts";
import {
  ARITHMETIC,
  rebuttalFixture,
} from "./support/review_rebuttal_fixture.ts";
import { git } from "./support/git_repo_fixture.ts";

const P = "Negative adjustments are invalid.";
const F = "Clamp the shared adjustment to zero.";
const record: EarlierFinding = {
  file: "adjust.ts",
  line: 1,
  problem: P,
  fix: F,
};
const LABELLED = `adjust.ts:1\n\nProblem: ${P}\n\nFix: ${F}`;

type Fixture = Awaited<ReturnType<typeof rebuttalFixture>>;

/** Drive the real posting path with a disproof whose copy is `finding`. */
async function check(f: Fixture, finding: string, previous: EarlierFinding) {
  const pr = {
    repo: "owner/repo",
    number: 7,
    url: "https://github.com/owner/repo/pull/7",
    headSha: f.headSha,
    baseRef: "main",
    kind: "fleet" as const,
    previousFindings: [previous],
    checklistState: { expected: [], problem: null },
    testChanges: { edited: [], removed: [] },
  };
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]!.includes("/commits/")) return f.baseSha;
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
    throw new Error(`Unexpected GitHub operation: ${args.join(" ")}`);
  };
  const verdict = f.disproof(ARITHMETIC);
  verdict.evidence!.finding = finding;
  const { review } = await reviewForPostWithEvidence(
    f.review([verdict]),
    pr,
    gh,
  );
  return review;
}

/** A claim as it appears in an assertion message, cut short if hostile. */
function shown(claim: string): string {
  return JSON.stringify(claim.slice(0, 300));
}

async function accepted(f: Fixture, claim: string, previous = record) {
  const review = await check(f, claim, previous);
  assertEquals(review.findings, [], `expected accepted: ${shown(claim)}`);
  assertEquals(
    review.earlierFindings![0]!.verdict,
    "disproved",
    `expected accepted: ${shown(claim)}`,
  );
}

async function refused(f: Fixture, claim: string, previous = record) {
  const message = `expected refused: ${shown(claim)}`;
  const review = await check(f, claim, previous);
  assertEquals(review.findings.length, 1, message);
  assertEquals(review.findings[0]!.file, "(earlier review)", message);
  const verdict = review.earlierFindings![0]!;
  assertEquals(verdict.verdict, "not fixed", message);
  assertStringIncludes(
    verdict.note,
    "Disproof evidence was not verified",
    message,
  );
}

Deno.test("disproof copy - formatting variants of a structured finding are accepted", async () => {
  const f = await rebuttalFixture();
  try {
    for (
      const claim of [
        LABELLED,
        `adjust.ts:1 — ${P}\n\nFix: ${F}`,
        `adjust.ts:1: ${P}\n\n**Fix:** ${F}`,
        `adjust.ts:1\n${P}\nFix: ${F}`,
        `**\`adjust.ts:1\`**: ${P}\n\nFix: ${F}`,
        `\`adjust.ts:1\`\n\n**Problem:** ${P}\n\n**Fix:** ${F}`,
        `adjust.ts:1\n**Problem**: ${P}\n**Fix**: ${F}`,
        `**\`adjust.ts:1\`:** ${P}\n\n**Fix**: ${F}`,
        ARITHMETIC,
      ]
    ) await accepted(f, claim);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - a changed location, problem or Fix is refused", async () => {
  const f = await rebuttalFixture();
  try {
    await accepted(f, LABELLED);
    for (
      const claim of [
        `adjust.ts:1\n\nProblem: Positive adjustments are invalid.\n\nFix: ${F}`,
        `adjust.ts:1\n\nProblem: ${P}\n\nFix: Delete the shared adjustment.`,
        `adjust.ts:2\n\nProblem: ${P}\n\nFix: ${F}`,
        `adjust.ts:11\n\nProblem: ${P}\n\nFix: ${F}`,
        `sync.ts:1\n\nProblem: ${P}\n\nFix: ${F}`,
        `adjust.ts:1\n\nProblem: ${P}`,
        `adjust.ts:1\n\nProblem: ${P}\n\n${F}`,
        `adjust.ts:1\n\nProblem: ${P} Also negative totals.\n\nFix: ${F}`,
        `adjust.ts:1\n\nProblem: ${P}\n\nFix: ${F} Then drop the ledger.`,
      ]
    ) await refused(f, claim);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - a carried-forward gap is matched by its own text or the original", async () => {
  const f = await rebuttalFixture();
  try {
    const gap = earlierFindingGaps([record], [{
      index: 1,
      verdict: "partly",
      note: "half done",
    }])[0]!;
    const copy = `Problem: ${gap.problem}\n\nFix: ${gap.fix}`;
    await accepted(f, `(earlier review):0\n\n${copy}`, gap);
    await accepted(f, `(earlier review)\n\n${copy}`, gap);
    await accepted(f, LABELLED, gap);
    const other = `(earlier review):0\n\n${
      copy.replace(P, "Positive adjustments are invalid.")
    }`;
    assert(!other.includes(P));
    await refused(f, other, gap);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - a gap whose original has no Fix is matched with the gap's own Fix", async () => {
  const f = await rebuttalFixture();
  try {
    const bare: EarlierFinding = { file: "adjust.ts", line: 1, problem: P };
    const gap = earlierFindingGaps([bare], [])[0]!;
    const copy = `(earlier review):0\n\nProblem: ${gap.problem}`;
    await accepted(f, `${copy}\n\nFix: ${gap.fix}`, gap);
    await accepted(f, `adjust.ts:1\n\nProblem: ${P}`, gap);
    await refused(f, `${copy}\n\nFix: ${F}`, gap);
    await refused(f, `${copy}\n\nFix: ${gap.fix} Then more.`, gap);
    // The worker's own Fix never stands in for a Fix the original has.
    const withFix = earlierFindingGaps([record], [])[0]!;
    await refused(f, `${copy}\n\nFix: ${gap.fix}`, withFix);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - a whole-file finding takes no line or line 0", async () => {
  const f = await rebuttalFixture();
  try {
    const whole = { ...record, line: 0 };
    await accepted(f, `adjust.ts\n\nProblem: ${P}\n\nFix: ${F}`, whole);
    await accepted(f, `adjust.ts:0 — ${P}\n\nFix: ${F}`, whole);
    await refused(f, `adjust.ts:1 — ${P}\n\nFix: ${F}`, whole);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - multi-paragraph Fix and regex characters are matched literally", async () => {
  const f = await rebuttalFixture();
  try {
    const long = {
      ...record,
      fix: "Clamp the shared adjustment.\n\nAlso update the ledger.",
    };
    const copy = `adjust.ts:1\n\nProblem: ${P}\n\nFix: ${long.fix}`;
    await accepted(f, copy, long);
    await refused(
      f,
      copy.replace("Also update the ledger.", "Also delete the ledger."),
      long,
    );
    const odd = { ...record, problem: "`a.b(c)*` is wrong [here]." };
    const literal = `adjust.ts:1\n\nProblem: ${odd.problem}\n\nFix: ${F}`;
    await accepted(f, literal, odd);
    await refused(f, literal.replace("a.b", "aXb"), odd);
    const labelled = { ...record, problem: "Problem: totals drift." };
    await accepted(
      f,
      `adjust.ts:1\n\nProblem: totals drift.\n\nFix: ${F}`,
      labelled,
    );
    await accepted(
      f,
      `adjust.ts:1\n\nProblem: Problem: totals drift.\n\nFix: ${F}`,
      labelled,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - a finding stored without a Fix is matched on location and problem", async () => {
  const f = await rebuttalFixture();
  try {
    const bare: EarlierFinding = { file: "adjust.ts", line: 1, problem: P };
    await accepted(f, `adjust.ts:1\n\nProblem: ${P}`, bare);
    for (
      const claim of [
        LABELLED,
        `adjust.ts:1\n\nProblem: Positive adjustments are invalid.`,
      ]
    ) await refused(f, claim, bare);
  } finally {
    await f.cleanup();
  }
});

Deno.test("disproof copy - hostile claims are refused", async () => {
  const f = await rebuttalFixture();
  try {
    await refused(f, `adjust.ts:1${" ".repeat(200_000)}!`);
    await refused(f, `(earlier review)${" ".repeat(200_000)}!`);
  } finally {
    await f.cleanup();
  }
});
